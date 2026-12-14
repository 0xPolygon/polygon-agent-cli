import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  BrowserClosedError,
  CheckoutBrowserHost,
  ContainerBrowsers
} from './checkout-browser-host.ts';

/** Cloudflare's container as the object uses it, with the control API behind its port. */
function fakeContainer(
  opts: {
    healthyAfter?: number;
    never?: boolean;
    // Delays a browsing script's answer (a script already on its way when a payment holds the page).
    onRun?: (code: unknown) => Promise<void>;
  } = {}
) {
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
        if (path === '/browser/run') {
          await opts.onRun?.(init.body ? JSON.parse(init.body as string).code : undefined);
          return Response.json({ success: true, result: 'ok' });
        }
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
    delete: async (k: string) => data.delete(k),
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
    const res = await call(host, 'POST', '/open', {
      caBundles: ['PEM'],
      paymentHosts: ['pay.example.com']
    });
    expect(res.status).toBe(201);
    expect(env().CONTROL_TOKEN).toMatch(/^[0-9a-f]{64}$/);
    expect(seen).toEqual([
      {
        method: 'POST',
        path: '/browser',
        auth: `Bearer ${env().CONTROL_TOKEN}`,
        body: { caBundles: ['PEM'], paymentHosts: ['pay.example.com'], idleSeconds: 900 }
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

  it('stays up while waiting, and stops the container once idle for 15 minutes', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const { container } = fakeContainer();
    const storage = fakeStorage();
    const host = new CheckoutBrowserHost({ storage, container });
    await call(host, 'POST', '/open', {});
    // An owner taking 14 minutes to approve: each wake-up keeps the browser and re-arms.
    vi.advanceTimersByTime(14 * 60_000);
    await host.alarm();
    expect(container.running).toBe(true);
    expect(storage.alarm).toBe(Date.now() + 30_000);
    vi.advanceTimersByTime(61_000);
    await host.alarm();
    vi.useRealTimers();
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

  describe('paying', () => {
    const route = {
      proxyUrl: 'https://u:p@proxy.test:8443',
      caBundle: 'PEM',
      hosts: ['pay.example.com']
    };
    async function opened() {
      const f = fakeContainer();
      const host = new CheckoutBrowserHost({ storage: fakeStorage(), container: f.container });
      await call(host, 'POST', '/open', {});
      return { host, ...f };
    }

    // Takes the hold a payment starts with; its id.
    const hold = async (host: CheckoutBrowserHost) => {
      const res = await call(host, 'POST', '/hold');
      expect(res.status).toBe(200);
      return ((await res.json()) as { holdId: string }).holdId;
    };

    // The hold a payment starts with, bound to the owner's approval.
    const held = async (host: CheckoutBrowserHost, actionId = 'a1') => {
      const holdId = await hold(host);
      expect((await call(host, 'PUT', '/hold', { holdId, actionId })).status).toBe(204);
      return holdId;
    };

    it('gives the claim to the first caller only, and only to the approval the hold is bound to', async () => {
      const { host } = await opened();
      expect((await call(host, 'POST', '/payment/claim', { actionId: 'a1' })).status).toBe(409);
      await held(host);
      expect((await call(host, 'POST', '/payment/claim', { actionId: 'other' })).status).toBe(409);
      expect((await call(host, 'POST', '/payment/claim', { actionId: 'a1' })).status).toBe(204);
      expect((await call(host, 'POST', '/payment/claim', { actionId: 'a1' })).status).toBe(409);
      expect((await call(host, 'POST', '/payment/claim', {})).status).toBe(400);
    });

    it("can't be closed while a payment is claimed, except by that payment's cleanup", async () => {
      const { host } = await opened();
      await held(host);
      expect((await call(host, 'POST', '/close')).status).toBe(204);
      const claimed = await opened();
      await held(claimed.host);
      await call(claimed.host, 'POST', '/payment/claim', { actionId: 'a1' });
      expect((await call(claimed.host, 'POST', '/close')).status).toBe(409);
      expect((await call(claimed.host, 'POST', '/hold')).status).toBe(409);
      expect((await call(claimed.host, 'POST', '/close', { payment: true })).status).toBe(204);
      expect((await call(claimed.host, 'POST', '/hold')).status).toBe(410);
    });

    it('cannot be held or claimed on a closed browser', async () => {
      const { host } = await opened();
      await call(host, 'POST', '/close');
      expect((await call(host, 'POST', '/hold')).status).toBe(410);
      expect((await call(host, 'POST', '/payment/claim', { actionId: 'a1' })).status).toBe(410);
    });

    it('holds the page for one payment request at a time, and gives it back until claimed', async () => {
      const { host } = await opened();
      const holdId = await hold(host);
      expect((await call(host, 'POST', '/hold')).status).toBe(409);
      // Bound once, and only by its own id: a second approval can't take over the hold.
      expect((await call(host, 'PUT', '/hold', { holdId: 'other', actionId: 'a1' })).status).toBe(
        409
      );
      expect((await call(host, 'PUT', '/hold', { holdId, actionId: 'a1' })).status).toBe(204);
      expect((await call(host, 'PUT', '/hold', { holdId, actionId: 'a2' })).status).toBe(409);
      expect((await call(host, 'DELETE', '/hold?holdId=other')).status).toBe(409);
      expect((await call(host, 'DELETE', `/hold?holdId=${holdId}`)).status).toBe(204);
      expect((await call(host, 'POST', '/run', { code: 'x' })).status).toBe(200);
      const claimed = await held(host, 'a3');
      await call(host, 'POST', '/payment/claim', { actionId: 'a3' });
      expect((await call(host, 'DELETE', `/hold?holdId=${claimed}`)).status).toBe(409);
      expect((await call(host, 'POST', '/hold')).status).toBe(409);
    });

    describe('a hold whose request to pay died', () => {
      afterEach(() => vi.useRealTimers());

      it('is replaced once old enough with no approval bound, and not before', async () => {
        vi.useFakeTimers({ toFake: ['Date'] });
        const { host } = await opened();
        const stale = await hold(host);
        vi.advanceTimersByTime(60_000);
        expect((await call(host, 'POST', '/hold')).status).toBe(409);
        vi.advanceTimersByTime(61_000);
        const fresh = await hold(host);
        // The replacement is a fresh hold: fresh again, so refused again.
        expect((await call(host, 'POST', '/hold')).status).toBe(409);
        // The request that lost its hold, if still alive, can neither bind nor release the new one.
        expect((await call(host, 'PUT', '/hold', { holdId: stale, actionId: 'a1' })).status).toBe(
          409
        );
        expect((await call(host, 'DELETE', `/hold?holdId=${stale}`)).status).toBe(409);
        expect((await call(host, 'PUT', '/hold', { holdId: fresh, actionId: 'a2' })).status).toBe(
          204
        );
        expect((await call(host, 'POST', '/payment/claim', { actionId: 'a1' })).status).toBe(409);
        expect((await call(host, 'POST', '/payment/claim', { actionId: 'a2' })).status).toBe(204);
      });

      it('is never replaced once an approval is bound, whatever its age', async () => {
        vi.useFakeTimers({ toFake: ['Date'] });
        const { host } = await opened();
        await held(host);
        vi.advanceTimersByTime(60 * 60_000);
        expect((await call(host, 'POST', '/hold')).status).toBe(409);
        expect((await call(host, 'POST', '/payment/claim', { actionId: 'a1' })).status).toBe(204);
      });
    });

    it("refuses browsing scripts while held and once claimed, and the payment's own before", async () => {
      const { host, seen } = await opened();
      expect((await call(host, 'POST', '/run', { code: 'x', payment: true })).status).toBe(409);
      const holdId = await hold(host);
      expect((await call(host, 'POST', '/run', { code: 'x' })).status).toBe(409);
      expect((await call(host, 'POST', '/run', { code: 'x', payment: true })).status).toBe(200);
      await call(host, 'PUT', '/hold', { holdId, actionId: 'a1' });
      await call(host, 'POST', '/payment/claim', { actionId: 'a1' });
      expect((await call(host, 'POST', '/run', { code: 'x' })).status).toBe(409);
      expect((await call(host, 'POST', '/run', { code: 'x', payment: true })).status).toBe(200);
      // The flag is the object's business: the container never sees it.
      expect(seen.at(-1)?.body).toEqual({ code: 'x' });
    });

    it('waits for a browsing script already on its way before the hold is granted', async () => {
      let finish: () => void = () => {};
      const gate = new Promise<void>((r) => (finish = r));
      const f = fakeContainer({ onRun: (code) => (code === 'slow' ? gate : Promise.resolve()) });
      const host = new CheckoutBrowserHost({ storage: fakeStorage(), container: f.container });
      await call(host, 'POST', '/open', {});
      const running = call(host, 'POST', '/run', { code: 'slow' });
      await new Promise((r) => setTimeout(r, 0));
      let granted = false;
      const hold = call(host, 'POST', '/hold').then((r) => {
        granted = true;
        return r.status;
      });
      await new Promise((r) => setTimeout(r, 10));
      // The page is already refused to new scripts, but the hold isn't answered until the old one ends.
      expect((await call(host, 'POST', '/run', { code: 'x' })).status).toBe(409);
      expect(granted).toBe(false);
      finish();
      expect(await hold).toBe(200);
      expect((await running).status).toBe(200);
    });

    it('sets a payment route once, and only for a claimed payment', async () => {
      const { host, seen } = await opened();
      expect((await call(host, 'PUT', '/payment-route', route)).status).toBe(409);
      await held(host);
      await call(host, 'POST', '/payment/claim', { actionId: 'a1' });
      expect(
        (await call(host, 'PUT', '/payment-route', { ...route, noRestart: true })).status
      ).toBe(204);
      expect(seen.at(-1)).toMatchObject({
        method: 'PUT',
        path: '/browser/payment-route',
        body: { noRestart: true }
      });
      const before = seen.length;
      expect((await call(host, 'PUT', '/payment-route', route)).status).toBe(409);
      expect(seen).toHaveLength(before);
      expect((await call(host, 'DELETE', '/payment-route')).status).toBe(204);
    });
  });

  it('says so without containers', async () => {
    const host = new CheckoutBrowserHost({ storage: fakeStorage() });
    expect((await call(host, 'POST', '/open', {})).status).toBe(503);
  });
});

describe('ContainerBrowsers', () => {
  it('reports a taken claim as false, and a closed browser as closed', async () => {
    const f = fakeContainer();
    const host = new CheckoutBrowserHost({ storage: fakeStorage(), container: f.container });
    const ns = {
      idFromName: (n: string) => n,
      get: () => ({
        fetch: (url: string, init?: RequestInit) => host.fetch(new Request(url, init))
      })
    } as unknown as DurableObjectNamespace;
    const browsers = new ContainerBrowsers(ns);
    const id = await browsers.open();
    expect(await browsers.claim(id, 'a1')).toBe(false);
    const holdId = await browsers.hold(id);
    await expect(browsers.hold(id)).rejects.toMatchObject({ status: 409 });
    await browsers.bindApproval(id, holdId, 'a1');
    expect(await browsers.claim(id, 'a2')).toBe(false);
    expect(await browsers.claim(id, 'a1')).toBe(true);
    expect(await browsers.claim(id, 'a1')).toBe(false);
    await expect(browsers.close(id)).rejects.toMatchObject({ status: 409 });
    await browsers.close(id, { payment: true });
    await expect(browsers.claim(id, 'a3')).rejects.toBeInstanceOf(BrowserClosedError);
  });

  /** The namespace, routing each name to its own object over a fake container. */
  function namespace() {
    const hosts = new Map<string, CheckoutBrowserHost>();
    const ns = {
      idFromName: (name: string) => name,
      get: (name: string) => {
        const host =
          hosts.get(name) ??
          new CheckoutBrowserHost({ storage: fakeStorage(), container: fakeContainer().container });
        hosts.set(name, host);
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
