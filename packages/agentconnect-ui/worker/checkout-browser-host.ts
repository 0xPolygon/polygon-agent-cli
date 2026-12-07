// Our own hosted browser for checkouts: one Cloudflare container per checkout
// running packages/checkout-browser (headless Chromium behind its routing
// proxy), owned by one Durable Object. The object starts the container with a
// control token only it knows, forwards the worker's calls to the container's
// control API, and stops the container once the checkout is closed or idle.
//
// It has no route. Only this worker reaches it, through the CHECKOUT_BROWSER
// binding; the container's control API isn't reachable from the internet.

import { z } from 'zod/v4';

// What the container's /browser/run answers: a script's result, or why it failed.
const PlaywrightResult = z.object({
  success: z.boolean(),
  result: z.unknown().optional(),
  error: z.string().optional()
});
export type PlaywrightResult = z.infer<typeof PlaywrightResult>;

const OpenBody = z.object({ caBundles: z.array(z.string()).optional() });

const PORT = 8080;
// How long the container gets to answer its health check after starting.
const START_MS = 60_000;
// Idle time before the object stops the container, whatever the browser does.
const IDLE_MS = 15 * 60_000;
const TOKEN = 'token';

interface HostStorage {
  get<T>(key: string): Promise<T | undefined>;
  put<T>(key: string, value: T): Promise<void>;
  deleteAll(): Promise<void>;
  setAlarm(time: number): Promise<void>;
  deleteAlarm(): Promise<void>;
}

interface HostState {
  storage: HostStorage;
  container?: Container;
}

/** The browser has closed (idle, closed, or its container stopped): a new checkout is needed. */
export class BrowserClosedError extends Error {
  constructor() {
    super('The browser has closed');
  }
}

const json = (status: number, body?: unknown) =>
  body === undefined ? new Response(null, { status }) : Response.json(body, { status });

export class CheckoutBrowserHost {
  private readonly storage: HostStorage;
  private readonly container: Container | undefined;

  constructor(state: HostState) {
    this.storage = state.storage;
    this.container = state.container;
  }

  // The container's control API, with its token.
  private async control(method: string, path: string, body?: unknown): Promise<Response> {
    const token = await this.storage.get<string>(TOKEN);
    if (!this.container?.running || !token) return json(410, { error: 'The browser has closed' });
    return this.container.getTcpPort(PORT).fetch(`http://container${path}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        ...(body !== undefined ? { 'content-type': 'application/json' } : {})
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {})
    });
  }

  private async open(caBundles: string[]): Promise<Response> {
    const container = this.container;
    if (!container) return json(503, { error: 'Containers are not enabled for this worker' });
    if (container.running) return json(409, { error: 'The browser is already open' });
    const token = Array.from(crypto.getRandomValues(new Uint8Array(32)), (b) =>
      b.toString(16).padStart(2, '0')
    ).join('');
    await this.storage.put(TOKEN, token);
    container.start({ enableInternet: true, env: { CONTROL_TOKEN: token } });
    // A container that exits is gone: forget its token so calls answer 410.
    container.monitor().then(
      () => this.storage.deleteAll(),
      () => this.storage.deleteAll()
    );
    const until = Date.now() + START_MS;
    for (;;) {
      const up = await container
        .getTcpPort(PORT)
        .fetch('http://container/health')
        .then((r) => r.ok)
        .catch(() => false);
      if (up) break;
      if (Date.now() >= until) {
        await this.close();
        return json(504, { error: "The browser didn't start in time" });
      }
      await new Promise((r) => setTimeout(r, 500));
    }
    await this.storage.setAlarm(Date.now() + IDLE_MS);
    const started = await this.control('POST', '/browser', {
      caBundles,
      idleSeconds: IDLE_MS / 1000
    });
    if (!started.ok) await this.close();
    return started;
  }

  private async close(): Promise<void> {
    await this.control('DELETE', '/browser').catch(() => {});
    if (this.container?.running) await this.container.destroy().catch(() => {});
    await this.storage.deleteAlarm();
    await this.storage.deleteAll();
  }

  /**
   *   POST   /open           {caBundles?}            start the container and its browser
   *   POST   /run            {code, args, timeoutSec} run one of the worker's scripts
   *   PUT    /payment-route  {proxyUrl, caBundle, hosts}
   *   DELETE /payment-route
   *   POST   /close
   */
  async fetch(request: Request): Promise<Response> {
    const route = `${request.method} ${new URL(request.url).pathname}`;
    const body = request.method === 'POST' || request.method === 'PUT' ? await request.text() : '';
    const data: unknown = body ? JSON.parse(body) : {};
    switch (route) {
      case 'POST /open':
        return this.open(OpenBody.safeParse(data).data?.caBundles ?? []);
      case 'POST /close':
        await this.close();
        return json(204);
      case 'POST /run':
      case 'PUT /payment-route':
      case 'DELETE /payment-route': {
        const path = route === 'POST /run' ? '/browser/run' : '/browser/payment-route';
        const res = await this.control(
          request.method,
          path,
          request.method === 'DELETE' ? undefined : data
        );
        if (res.status !== 410) await this.storage.setAlarm(Date.now() + IDLE_MS);
        return res;
      }
      default:
        return json(404);
    }
  }

  /** Idle: stop the container. */
  async alarm(): Promise<void> {
    await this.close();
  }
}

/** The worker's side: opens, drives and closes checkout browsers in containers. */
export class ContainerBrowsers {
  constructor(private readonly ns: DurableObjectNamespace) {}

  private stub(id: string) {
    return this.ns.get(this.ns.idFromName(id));
  }

  private async call(id: string, method: string, path: string, body?: unknown) {
    const res = await this.stub(id).fetch(`https://checkout-browser${path}`, {
      method,
      ...(body !== undefined
        ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }
        : {})
    });
    if (res.status === 410) throw new BrowserClosedError();
    if (!res.ok) {
      // The control API never echoes what it was sent: its message is safe to keep.
      const err = z.object({ error: z.string() }).safeParse(await res.json().catch(() => null));
      throw new Error(
        `Checkout browser ${method} ${path} failed: ${res.status} ${err.data?.error ?? ''}`
      );
    }
    const text = await res.text();
    return text ? (JSON.parse(text) as unknown) : null;
  }

  /** A new browser, trusting these CA bundles; its id. */
  async open(caBundles: string[] = []): Promise<string> {
    const id = `cb_${crypto.randomUUID()}`;
    await this.call(id, 'POST', '/open', { caBundles });
    return id;
  }

  /** Runs one of the worker's fixed scripts; `args` reach it as data, never as code. */
  run(id: string, code: string, args: unknown, timeoutSec = 60): Promise<PlaywrightResult> {
    return this.call(id, 'POST', '/run', { code, args: args ?? {}, timeoutSec }).then((res) =>
      PlaywrightResult.parse(res)
    );
  }

  async close(id: string): Promise<void> {
    await this.call(id, 'POST', '/close');
  }
}
