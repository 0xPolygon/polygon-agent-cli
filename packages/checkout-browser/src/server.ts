// The container's control API, for the agentconnect worker only: it reaches
// the container through its Durable Object and sends the bearer token the
// container was started with. Pages in the browser can't reach it: the route
// proxy refuses loopback, and they don't know the token.
//
//   POST   /browser                {caBundles?, paymentHosts?, idleSeconds?}
//                                  start the browser; paymentHosts are refused
//                                  until a payment route covers them (never direct)
//   POST   /browser/run            {code, args?, timeoutSec?}       run a script
//   PUT    /browser/payment-route  {proxyUrl, caBundle, hosts, noRestart?}
//                                  pay through VGS, once per browser; answers
//                                  {restarted, trustedCas}; 409 if already set,
//                                  or if noRestart and the CA is new to the browser
//   DELETE /browser/payment-route                                   stop paying through VGS
//   DELETE /browser                                                 close it
//   GET    /health

import { timingSafeEqual } from 'node:crypto';
import http from 'node:http';

import type { CheckoutBrowser } from './browser.ts';

import { CaBundleError, ConflictError } from './browser.ts';
import { RouteError } from './route-proxy.ts';

const MAX_BODY = 1_000_000;

class HttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

async function body(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > MAX_BODY) throw new HttpError(413, 'Body too large');
    chunks.push(chunk);
  }
  if (size === 0) return {};
  try {
    const v = JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
    if (v && typeof v === 'object' && !Array.isArray(v)) return v as Record<string, unknown>;
  } catch {
    // fall through
  }
  throw new HttpError(400, 'Body must be a JSON object');
}

const strings = (v: unknown, name: string): string[] => {
  if (!Array.isArray(v) || v.some((x) => typeof x !== 'string')) {
    throw new HttpError(400, `${name} must be a list of strings`);
  }
  return v as string[];
};

const string = (v: unknown, name: string): string => {
  if (typeof v !== 'string' || !v) throw new HttpError(400, `${name} is required`);
  return v;
};

export function controlServer(browser: CheckoutBrowser, token: string): http.Server {
  const expected = Buffer.from(`Bearer ${token}`);
  const authorized = (req: http.IncomingMessage) => {
    const got = Buffer.from(req.headers.authorization ?? '');
    return got.length === expected.length && timingSafeEqual(got, expected);
  };

  // Closes an idle browser, as Kernel did after its timeout. Only the
  // worker's own calls count as activity: a health check doesn't.
  let idle: NodeJS.Timeout | undefined;
  let idleMs = 15 * 60_000;
  const touch = () => {
    clearTimeout(idle);
    if (browser.open) idle = setTimeout(() => void browser.close(), idleMs);
  };

  const handle = async (req: http.IncomingMessage): Promise<[number, unknown?]> => {
    const route = `${req.method} ${(req.url ?? '').split('?')[0]}`;
    if (route === 'GET /health') return [200, { ok: true, open: browser.open }];
    if (!authorized(req)) throw new HttpError(401, 'Unauthorized');
    switch (route) {
      case 'POST /browser': {
        const b = await body(req);
        if (browser.open) throw new HttpError(409, 'The browser is already open');
        if (typeof b.idleSeconds === 'number' && b.idleSeconds > 0) idleMs = b.idleSeconds * 1000;
        await browser.start(b.caBundles === undefined ? [] : strings(b.caBundles, 'caBundles'), {
          paymentHosts: b.paymentHosts === undefined ? [] : strings(b.paymentHosts, 'paymentHosts')
        });
        return [201, { open: true }];
      }
      case 'POST /browser/run': {
        const b = await body(req);
        if (!browser.open) throw new HttpError(410, 'The browser has closed');
        const timeout =
          typeof b.timeoutSec === 'number' ? Math.min(Math.max(b.timeoutSec, 1), 300) : 60;
        return [200, await browser.run(string(b.code, 'code'), b.args ?? {}, timeout)];
      }
      case 'PUT /browser/payment-route': {
        const b = await body(req);
        if (!browser.open) throw new HttpError(410, 'The browser has closed');
        if (b.noRestart !== undefined && typeof b.noRestart !== 'boolean') {
          throw new HttpError(400, 'noRestart must be a boolean');
        }
        return [
          200,
          await browser.route(
            {
              proxyUrl: string(b.proxyUrl, 'proxyUrl'),
              caBundle: string(b.caBundle, 'caBundle'),
              hosts: strings(b.hosts, 'hosts')
            },
            { noRestart: b.noRestart === true }
          )
        ];
      }
      case 'DELETE /browser/payment-route':
        browser.unroute();
        return [204];
      case 'DELETE /browser':
        await browser.close();
        return [204];
      default:
        throw new HttpError(404, 'Not found');
    }
  };

  return http.createServer((req, res) => {
    const active = (req.url ?? '').split('?')[0] !== '/health' && authorized(req);
    handle(req).then(
      ([status, out]) => {
        if (active) touch();
        if (out === undefined) res.writeHead(status).end();
        else res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(out));
      },
      (thrown: unknown) => {
        const err =
          thrown instanceof CaBundleError || thrown instanceof RouteError
            ? new HttpError(400, thrown.message)
            : thrown instanceof ConflictError
              ? new HttpError(409, thrown.message)
              : thrown;
        const status = err instanceof HttpError ? err.status : 500;
        // Never echo request bodies: they can hold the session's proxy password.
        const message = err instanceof HttpError ? err.message : 'Internal error';
        if (!(err instanceof HttpError))
          console.error('[checkout-browser]', (err as Error)?.message);
        res
          .writeHead(status, { 'content-type': 'application/json' })
          .end(JSON.stringify({ error: message }));
      }
    );
  });
}
