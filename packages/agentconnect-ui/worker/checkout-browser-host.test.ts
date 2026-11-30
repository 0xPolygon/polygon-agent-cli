import { describe, expect, it } from 'vitest';

import {
  BrowserClosedError,
  CheckoutBrowserHost,
  ContainerBrowsers
} from './checkout-browser-host.ts';

/** Cloudflare's container as the object uses it, with the control API behind its port. */
function fakeContainer(opts: { healthyAfter?: number; never?: boolean } = {}) {
  const seen: { method: string; path: string; auth: string | null; body: unknown }[] = [];
  let env: Record<string, string> = {};
  let health = 0;
  let exit: () => void = () => {};
  const c = {
    running: false,
    started: 0,
    destroyed: 0,
    start(o: { enableInternet: boolean; env?: Record<string, string> }) {
      expect(o.enableInternet).toBe(true);
      env = o.env ?? {};
      c.running = true;
      c.started++;
    },
    monitor: () => new Promise<void>((r) => (exit = r)),
    async destroy() {
      c.running = false;
      c.destroyed++;
      exit();
    },
    getTcpPort: (port: number) => ({
      async fetch(url: string, init: RequestInit = {}) {
        expect(port).toBe(8080);
        const path = new URL(url).pathname;
        if (path === '/health') {
          if (opts.never || health++ < (opts.healthyAfter ?? 0)) throw new Error('not up');
          return new Response('{"ok":true}');
        }
        const auth = new Headers(init.headers).get('authorization');
        seen.push({
          method: init.method ?? 'GET',
          path,
          auth,
          body: init.body ? JSON.parse(init.body as string) : undefined
        });
        if (auth !== `Bearer ${env.CONTROL_TOKEN}`) return new Response(null, { status: 401 });
        if (path === '/browser/run') return Response.json({ success: true, result: 'ok' });
        return new Response(null, { status: init.method === 'POST' ? 201 : 204 });
      }
    })
  };
  return { container: c as unknown as Container & typeof c, seen, env: () => env };
}

function fakeStorage() {
  const data = new Map<string, unknown>();
  const s = {
    alarm: null as number | null,
    get: async <T>(k: string) => data.get(k) as T | undefined,
    put: async (k: string, v: unknown) => void data.set(k, v),
    deleteAll: async () => data.clear(),
    setAlarm: async (t: number) => void (s.alarm = t),
    deleteAlarm: async () => void (s.alarm = null),
    size: () => data.size
  };
  return s;
}

const call = (host: CheckoutBrowserHost, method: string, path: string, body?: unknown) =>
  host.fetch(
    new Request(`https://checkout-browser${path}`, {
      method,
      ...(body !== undefined ? { body: JSON.stringify(body) } : {})
    })
  );

describe('CheckoutBrowserHost', () => {
  it('starts the container with a token of its own, then the browser', async () => {
    const { container, seen, env } = fakeContainer({ healthyAfter: 2 });
    const storage = fakeStorage();
    const host = new CheckoutBrowserHost({ storage, container });
    const res = await call(host, 'POST', '/open', { caBundles: ['PEM'] });
    expect(res.status).toBe(201);
    expect(env().CONTROL_TOKEN).toMatch(/^[0-9a-f]{64}$/);
    expect(seen).toEqual([
      {
        method: 'POST',
        path: '/browser',
        auth: `Bearer ${env().CONTROL_TOKEN}`,
        body: { caBundles: ['PEM'], idleSeconds: 900 }
      }
    ]);
    expect(storage.alarm).toBeGreaterThan(Date.now());
    expect((await call(host, 'POST', '/open', {})).status).toBe(409);
  });

  it("forwards the worker's scripts with the token, and keeps the browser from idling out", async () => {
    const { container, seen } = fakeContainer();
    const storage = fakeStorage();
    const host = new CheckoutBrowserHost({ storage, container });
    await call(host, 'POST', '/open', {});
    storage.alarm = 0;
    const res = await call(host, 'POST', '/run', {
      code: 'return 1',
      args: { a: 1 },
      timeoutSec: 5
    });
    expect(await res.json()).toEqual({ success: true, result: 'ok' });
    expect(seen.at(-1)).toMatchObject({
      path: '/browser/run',
      body: { code: 'return 1', args: { a: 1 }, timeoutSec: 5 }
    });
    expect(storage.alarm).toBeGreaterThan(Date.now());
  });

  it('closes the browser and stops the container, and answers 410 after', async () => {
    const { container, seen } = fakeContainer();
    const storage = fakeStorage();
    const host = new CheckoutBrowserHost({ storage, container });
    await call(host, 'POST', '/open', {});
    expect((await call(host, 'POST', '/close')).status).toBe(204);
    expect(seen.at(-1)).toMatchObject({ method: 'DELETE', path: '/browser' });
    expect(container.destroyed).toBe(1);
    expect(storage.size()).toBe(0);
    expect(storage.alarm).toBeNull();
    expect((await call(host, 'POST', '/run', { code: 'x' })).status).toBe(410);
  });

  it('stops the container when it sits idle', async () => {
    const { container } = fakeContainer();
    const storage = fakeStorage();
    const host = new CheckoutBrowserHost({ storage, container });
    await call(host, 'POST', '/open', {});
    await host.alarm();
    expect(container.running).toBe(false);
    expect((await call(host, 'POST', '/run', { code: 'x' })).status).toBe(410);
  });

  it('answers 410 once the container has exited on its own', async () => {
    const { container } = fakeContainer();
    const storage = fakeStorage();
    const host = new CheckoutBrowserHost({ storage, container });
    await call(host, 'POST', '/open', {});
    container.running = false;
    expect((await call(host, 'POST', '/run', { code: 'x' })).status).toBe(410);
  });

  it('says so without containers', async () => {
    const host = new CheckoutBrowserHost({ storage: fakeStorage() });
    expect((await call(host, 'POST', '/open', {})).status).toBe(503);
  });
});

describe('ContainerBrowsers', () => {
  /** The namespace, routing each name to its own object over a fake container. */
  function namespace() {
    const hosts = new Map<string, CheckoutBrowserHost>();
    const ns = {
      idFromName: (name: string) => name,
      get: (name: string) => {
        if (!hosts.has(name)) {
          hosts.set(
            name,
            new CheckoutBrowserHost({
              storage: fakeStorage(),
              container: fakeContainer().container
            })
          );
        }
        const host = hosts.get(name)!;
        return { fetch: (url: string, init?: RequestInit) => host.fetch(new Request(url, init)) };
      }
    };
    return { ns: ns as unknown as DurableObjectNamespace, hosts };
  }

  it('opens one container per browser, runs scripts in it, and closes it', async () => {
    const { ns, hosts } = namespace();
    const browsers = new ContainerBrowsers(ns);
    const a = await browsers.open();
    const b = await browsers.open();
    expect(a).toMatch(/^cb_/);
    expect(a).not.toBe(b);
    expect(hosts.size).toBe(2);
    expect(await browsers.run(a, 'return 1', {})).toEqual({ success: true, result: 'ok' });
    await browsers.close(a);
    await expect(browsers.run(a, 'return 1', {})).rejects.toBeInstanceOf(BrowserClosedError);
    expect(await browsers.run(b, 'return 1', {})).toEqual({ success: true, result: 'ok' });
  });
});
