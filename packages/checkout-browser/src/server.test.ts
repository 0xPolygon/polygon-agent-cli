import type { AddressInfo } from 'node:net';

import { afterEach, describe, expect, it } from 'vitest';

import type { CheckoutBrowser } from './browser.ts';

import { CaBundleError, ConflictError } from './browser.ts';
import { RouteError } from './route-proxy.ts';
import { controlServer } from './server.ts';

const TOKEN = 'x'.repeat(40);

/** The browser as the server uses it, recording calls. */
function fakeBrowser() {
  const calls: unknown[][] = [];
  const b = {
    open: false,
    async start(ca: string[], opts: { paymentHosts?: string[] } = {}) {
      if (opts.paymentHosts?.includes('bad host'))
        throw new RouteError('A payment host is not valid');
      calls.push(['start', ca, opts.paymentHosts]);
      b.open = true;
    },
    async run(code: string, args: unknown, timeout: number) {
      if (code === 'busy') throw new ConflictError('A script is still running');
      calls.push(['run', code, args, timeout]);
      return { success: true, result: 1 };
    },
    async route(r: { caBundle: string }, opts: { noRestart?: boolean }) {
      if (r.caBundle === 'BAD') throw new CaBundleError('No certificate in the CA bundle');
      if (r.caBundle === 'INVALID') throw new RouteError('A route needs 1 to 20 hosts');
      if (r.caBundle === 'NEW' && opts.noRestart) throw new ConflictError('The route needs a CA');
      calls.push(['route', r, opts]);
      return { restarted: false };
    },
    unroute() {
      calls.push(['unroute']);
    },
    async close() {
      calls.push(['close']);
      b.open = false;
    }
  };
  return { browser: b as unknown as CheckoutBrowser, calls };
}

let close: (() => void) | undefined;
afterEach(() => close?.());

async function serve() {
  const fake = fakeBrowser();
  const server = controlServer(fake.browser, TOKEN);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  close = () => server.close();
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const call = (method: string, path: string, body?: unknown, token = TOKEN) =>
    fetch(base + path, {
      method,
      headers: { authorization: `Bearer ${token}` },
      ...(body === undefined ? {} : { body: JSON.stringify(body) })
    });
  return { ...fake, call };
}

describe('control server', () => {
  it('answers health without a token, and nothing else', async () => {
    const { call, calls } = await serve();
    expect((await call('GET', '/health', undefined, '')).status).toBe(200);
    expect((await call('POST', '/browser', {}, 'wrong')).status).toBe(401);
    expect((await call('POST', '/browser/run', { code: 'x' }, '')).status).toBe(401);
    expect(calls).toEqual([]);
  });

  it('starts, runs, routes and closes the browser', async () => {
    const { call, calls } = await serve();
    expect((await call('POST', '/browser/run', { code: 'return 1' })).status).toBe(410);
    expect((await call('POST', '/browser', { caBundles: ['PEM'] })).status).toBe(201);
    expect((await call('POST', '/browser', {})).status).toBe(409);
    const run = await call('POST', '/browser/run', {
      code: 'return 1',
      args: { a: 1 },
      timeoutSec: 9999
    });
    expect(await run.json()).toEqual({ success: true, result: 1 });
    const route = {
      proxyUrl: 'https://RS1:s@vgs.example:8443',
      caBundle: 'PEM',
      hosts: ['api.stripe.com']
    };
    expect(await (await call('PUT', '/browser/payment-route', route)).json()).toEqual({
      restarted: false
    });
    expect((await call('DELETE', '/browser/payment-route')).status).toBe(204);
    expect((await call('DELETE', '/browser')).status).toBe(204);
    expect(calls).toEqual([
      ['start', ['PEM'], []],
      ['run', 'return 1', { a: 1 }, 300],
      ['route', route, { noRestart: false }],
      ['unroute'],
      ['close']
    ]);
  });

  it('passes paymentHosts to the browser, and answers 400 without starting when they are bad', async () => {
    const { call, calls, browser } = await serve();
    expect((await call('POST', '/browser', { paymentHosts: 'pay.example' })).status).toBe(400);
    expect((await call('POST', '/browser', { paymentHosts: [1] })).status).toBe(400);
    expect((await call('POST', '/browser', { paymentHosts: ['bad host'] })).status).toBe(400);
    expect(calls).toEqual([]);
    expect(browser.open).toBe(false);
    expect((await call('POST', '/browser', { paymentHosts: ['pay.example'] })).status).toBe(201);
    expect(calls).toEqual([['start', [], ['pay.example']]]);
  });

  it('answers 409 for a busy browser and a route that needs a restart, 400 for a refused route', async () => {
    const { call } = await serve();
    await call('POST', '/browser', {});
    expect((await call('POST', '/browser/run', { code: 'busy' })).status).toBe(409);
    const route = { proxyUrl: 'https://RS1:s@h', hosts: ['h'] };
    expect(
      (await call('PUT', '/browser/payment-route', { ...route, caBundle: 'NEW', noRestart: true }))
        .status
    ).toBe(409);
    expect(
      (await call('PUT', '/browser/payment-route', { ...route, caBundle: 'NEW', noRestart: 'yes' }))
        .status
    ).toBe(400);
    expect(
      (await call('PUT', '/browser/payment-route', { ...route, caBundle: 'INVALID' })).status
    ).toBe(400);
  });

  it('refuses malformed requests without echoing them', async () => {
    const { call } = await serve();
    await call('POST', '/browser', {});
    const bad = await call('PUT', '/browser/payment-route', {
      proxyUrl: 'https://RS1:s3cret@h',
      hosts: 'x'
    });
    expect(bad.status).toBe(400);
    expect(await bad.text()).not.toContain('s3cret');
    expect((await call('POST', '/browser/run', {})).status).toBe(400);
    const badCa = await call('PUT', '/browser/payment-route', {
      proxyUrl: 'https://RS1:s3cret@h',
      caBundle: 'BAD',
      hosts: ['h']
    });
    expect(badCa.status).toBe(400);
    expect(await badCa.json()).toEqual({ error: 'No certificate in the CA bundle' });
    expect((await call('GET', '/nope')).status).toBe(404);
  });
});
