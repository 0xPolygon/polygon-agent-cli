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

const OpenBody = z.object({
  caBundles: z.array(z.string()).optional(),
  paymentHosts: z.array(z.string()).optional()
});
const ClaimBody = z.object({ actionId: z.string().min(1) });
const HoldBody = z.object({ holdId: z.string().min(1), actionId: z.string().min(1) });
const HoldId = z.object({ holdId: z.string().min(1) });
// The container's answer to a payment route: the CAs its browser trusts, by fingerprint.
const RouteResult = z.object({ restarted: z.boolean(), trustedCas: z.array(z.string()) });

export interface PaymentRoute {
  proxyUrl: string;
  caBundle: string;
  hosts: string[];
}

const PORT = 8080;
// How long the container gets to answer its health check after starting.
const START_MS = 60_000;
// Idle time before the object stops the container, whatever the browser does.
const IDLE_MS = 15 * 60_000;
// Cloudflare unloads an object nothing has called for about a minute, and its
// container stops with it. While the browser is open the object wakes itself
// this often, so an owner can take minutes to approve a payment.
const KEEPALIVE_MS = 30_000;
const IDLE_AT = 'idleAt';
const TOKEN = 'token';
const PAYMENT = 'payment';
const ROUTED = 'routed';
const HOLD = 'hold';
// A hold with no approval bound is taken over after this long: its request to
// pay died (cancelled, or its release failed) and nobody else would give it back.
const STALE_HOLD_MS = 2 * 60_000;

interface HostStorage {
  get<T>(key: string): Promise<T | undefined>;
  put<T>(key: string, value: T): Promise<void>;
  delete(key: string): Promise<unknown>;
  deleteAll(): Promise<void>;
  setAlarm(time: number): Promise<void>;
  deleteAlarm(): Promise<void>;
}

interface HostState {
  storage: HostStorage;
  container?: Container;
}

/** The object or its container refused (a status the caller may act on). */
export class BrowserHostError extends Error {
  constructor(
    public readonly status: number,
    message: string
  ) {
    super(message);
  }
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
  // Browsing scripts on their way to the container: a hold waits for them.
  private readonly browsing = new Set<Promise<unknown>>();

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

  private async open(caBundles: string[], paymentHosts: string[]): Promise<Response> {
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
    await this.active();
    const started = await this.control('POST', '/browser', {
      caBundles,
      paymentHosts,
      idleSeconds: IDLE_MS / 1000
    });
    if (!started.ok) await this.close();
    return started;
  }

  // A call to the container's control API; it counts as activity.
  private async forward(method: string, path: string, body?: unknown): Promise<Response> {
    const res = await this.control(method, path, body);
    if (res.status !== 410) await this.active();
    return res;
  }

  // Activity: the browser closes IDLE_MS after the last of it.
  private async active(): Promise<void> {
    await this.storage.put(IDLE_AT, Date.now() + IDLE_MS);
    await this.storage.setAlarm(Date.now() + KEEPALIVE_MS);
  }

  private async close(): Promise<void> {
    await this.control('DELETE', '/browser').catch(() => {});
    if (this.container?.running) await this.container.destroy().catch(() => {});
    await this.storage.deleteAlarm();
    await this.storage.deleteAll();
  }

  // The page is held still from the moment a payment is asked for until it
  // ends: no browsing script runs, so nothing can change what the owner
  // approves. The first hold wins (reads and writes with no other I/O between
  // them are atomic under the object's input gate), and it waits for scripts
  // already on their way to the container, which the container's own run lock
  // then finishes before the payment's first probe.
  private async hold(): Promise<Response> {
    if (!(await this.storage.get<string>(TOKEN)))
      return json(410, { error: 'The browser has closed' });
    const held = await this.storage.get<{ id: string; actionId?: string; at: number }>(HOLD);
    const abandoned =
      held !== undefined && held.actionId === undefined && Date.now() - held.at > STALE_HOLD_MS;
    if ((await this.storage.get(PAYMENT)) !== undefined || (held !== undefined && !abandoned)) {
      return json(409, { error: 'Another payment request already holds the page' });
    }
    // The id ties bind and release to this request, so a request that lost a
    // stale hold can't bind or release the hold that replaced it.
    const holdId = crypto.randomUUID();
    await this.storage.put(HOLD, { id: holdId, at: Date.now() });
    await Promise.allSettled([...this.browsing]);
    return json(200, { holdId });
  }

  // Ties the hold to the owner's approval: only that approval can claim it.
  private async bind(holdId: string, actionId: string): Promise<Response> {
    const hold = await this.storage.get<{ id: string; actionId?: string; at: number }>(HOLD);
    if (
      !hold ||
      hold.id !== holdId ||
      hold.actionId !== undefined ||
      (await this.storage.get(PAYMENT)) !== undefined
    ) {
      return json(409, { error: 'There is no open hold to bind' });
    }
    await this.storage.put(HOLD, { ...hold, actionId });
    return json(204);
  }

  // Gives the page back, e.g. when the agent's request to pay was refused. A
  // claimed payment can't be released.
  private async release(holdId: string): Promise<Response> {
    if ((await this.storage.get(PAYMENT)) !== undefined) {
      return json(409, { error: 'A payment is in progress' });
    }
    const hold = await this.storage.get<{ id: string }>(HOLD);
    if (hold && hold.id !== holdId) return json(409, { error: 'Another request holds the page' });
    await this.storage.delete(HOLD);
    return json(204);
  }

  // The one serialisation point for paying: the first claim wins, and only by
  // the approval the hold was bound to. The read and the write have no other
  // I/O between them, so the object's input gate makes them atomic. The claim
  // lasts until the object is closed.
  private async claim(actionId: string): Promise<Response> {
    if (!(await this.storage.get<string>(TOKEN)))
      return json(410, { error: 'The browser has closed' });
    const existing = await this.storage.get<{ actionId: string }>(PAYMENT);
    if (existing) return json(409, { error: 'A payment was already claimed' });
    const hold = await this.storage.get<{ actionId?: string }>(HOLD);
    if (!hold || hold.actionId !== actionId) {
      return json(409, { error: 'This approval does not hold the page' });
    }
    await this.storage.put(PAYMENT, { actionId, claimedAt: Date.now() });
    return json(204);
  }

  /**
   *   POST   /open           {caBundles?}            start the container and its browser
   *   POST   /hold           hold the page for a payment -> {holdId}; 409 if claimed or held (an unbound hold over 2 min old is replaced)
   *   PUT    /hold           {holdId, actionId}      bind this hold to the owner's approval, once
   *   DELETE /hold?holdId=   give this hold back; 409 once claimed or if another request holds the page
   *   POST   /payment/claim  {actionId}              the one claim to pay, by the bound approval; 409 if taken
   *   POST   /run            {code, args, timeoutSec, payment?} run one of the worker's scripts;
   *                          409 while the page is held or claimed, unless it is the payment's own
   *   PUT    /payment-route  {proxyUrl, caBundle, hosts, noRestart?}  claimed payments only, once
   *   DELETE /payment-route
   *   POST   /close          {payment?}              409 while a payment is claimed, unless it is the payment's own
   */
  async fetch(request: Request): Promise<Response> {
    const route = `${request.method} ${new URL(request.url).pathname}`;
    const body = request.method === 'POST' || request.method === 'PUT' ? await request.text() : '';
    const data: unknown = body ? JSON.parse(body) : {};
    switch (route) {
      case 'POST /open': {
        const opened = OpenBody.safeParse(data).data;
        return this.open(opened?.caBundles ?? [], opened?.paymentHosts ?? []);
      }
      case 'POST /close': {
        // Only the payment's own cleanup closes a claimed browser: a cancel
        // decided from a stale checkout list would cut the payment off mid-way.
        const own = z.looseObject({ payment: z.boolean().optional() }).safeParse(data).data;
        if (own?.payment !== true && (await this.storage.get(PAYMENT)) !== undefined) {
          return json(409, { error: 'A payment is in progress' });
        }
        await this.close();
        return json(204);
      }
      case 'POST /hold':
        return this.hold();
      case 'PUT /hold': {
        const bound = HoldBody.safeParse(data);
        return bound.success
          ? this.bind(bound.data.holdId, bound.data.actionId)
          : json(400, { error: 'holdId and actionId are required' });
      }
      case 'DELETE /hold': {
        const holdId = new URL(request.url).searchParams.get('holdId');
        return holdId ? this.release(holdId) : json(400, { error: 'holdId is required' });
      }
      case 'POST /payment/claim': {
        const claim = ClaimBody.safeParse(data);
        return claim.success
          ? this.claim(claim.data.actionId)
          : json(400, { error: 'actionId is required' });
      }
      case 'POST /run': {
        const { payment, ...script } = z
          .looseObject({ payment: z.boolean().optional() })
          .parse(data);
        const locked =
          (await this.storage.get(HOLD)) !== undefined ||
          (await this.storage.get(PAYMENT)) !== undefined;
        // Nothing but the payment's own scripts may touch the page once it is held.
        if (locked !== (payment === true)) {
          return json(409, {
            error: locked ? 'The page is held for a payment' : 'No payment is held'
          });
        }
        const sent = this.forward('POST', '/browser/run', script);
        // Added before anything else runs, so a hold that follows waits for it.
        if (!locked) {
          this.browsing.add(sent);
          void sent.finally(() => this.browsing.delete(sent)).catch(() => {});
        }
        return sent;
      }
      case 'PUT /payment-route': {
        if ((await this.storage.get(PAYMENT)) === undefined) {
          return json(409, { error: 'No payment is claimed' });
        }
        if (await this.storage.get(ROUTED)) return json(409, { error: 'A route was already set' });
        const res = await this.forward('PUT', '/browser/payment-route', data);
        if (res.ok) await this.storage.put(ROUTED, true);
        return res;
      }
      case 'DELETE /payment-route':
        return this.forward('DELETE', '/browser/payment-route');
      default:
        return json(404);
    }
  }

  /** Keeps the object loaded while the browser is open; stops the container once idle. */
  async alarm(): Promise<void> {
    if (!(await this.storage.get<string>(TOKEN))) return;
    const idleAt = await this.storage.get<number>(IDLE_AT);
    if (idleAt === undefined || Date.now() >= idleAt) return this.close();
    await this.storage.setAlarm(Date.now() + KEEPALIVE_MS);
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
      throw new BrowserHostError(
        res.status,
        `Checkout browser ${method} ${path} failed: ${res.status} ${err.data?.error ?? ''}`
      );
    }
    const text = await res.text();
    return text ? (JSON.parse(text) as unknown) : null;
  }

  /**
   * A new browser, trusting these CA bundles; its id. `paymentHosts` are
   * unreachable from it until a payment route covers them.
   */
  async open(caBundles: string[] = [], opts: { paymentHosts?: string[] } = {}): Promise<string> {
    const id = `cb_${crypto.randomUUID()}`;
    await this.call(id, 'POST', '/open', { caBundles, paymentHosts: opts.paymentHosts ?? [] });
    return id;
  }

  /** Runs one of the worker's fixed scripts; `args` reach it as data, never as code. */
  run(
    id: string,
    code: string,
    args: unknown,
    timeoutSec = 60,
    opts: { payment?: boolean } = {}
  ): Promise<PlaywrightResult> {
    return this.call(id, 'POST', '/run', {
      code,
      args: args ?? {},
      timeoutSec,
      ...(opts.payment ? { payment: true } : {})
    }).then((res) => PlaywrightResult.parse(res));
  }

  /** Holds the page still for a payment; its hold id. A BrowserHostError 409 if it already is. */
  async hold(id: string): Promise<string> {
    return HoldId.parse(await this.call(id, 'POST', '/hold')).holdId;
  }

  /** Ties this hold to the owner's approval, which alone can then claim it. */
  async bindApproval(id: string, holdId: string, actionId: string): Promise<void> {
    await this.call(id, 'PUT', '/hold', { holdId, actionId });
  }

  /** Gives this hold back to the agent (refused once claimed). */
  async release(id: string, holdId: string): Promise<void> {
    await this.call(id, 'DELETE', `/hold?holdId=${encodeURIComponent(holdId)}`);
  }

  /** The one claim to pay in this browser, by the bound approval: false if refused. */
  async claim(id: string, actionId: string): Promise<boolean> {
    try {
      await this.call(id, 'POST', '/payment/claim', { actionId });
      return true;
    } catch (err) {
      if (err instanceof BrowserHostError && err.status === 409) return false;
      throw err;
    }
  }

  /**
   * Sends the payment hosts through the session's proxy, never restarting the
   * browser (that would reload the page). A BrowserHostError 409 means the
   * browser doesn't trust the session's CA.
   */
  async setRoute(id: string, route: PaymentRoute): Promise<{ trustedCas: string[] }> {
    return RouteResult.parse(
      await this.call(id, 'PUT', '/payment-route', { ...route, noRestart: true })
    );
  }

  async clearRoute(id: string): Promise<void> {
    await this.call(id, 'DELETE', '/payment-route');
  }

  /** Closes the browser. Refused (409) while a payment is claimed, unless `payment` says it is that payment's cleanup. */
  async close(id: string, opts: { payment?: boolean } = {}): Promise<void> {
    await this.call(id, 'POST', '/close', opts.payment ? { payment: true } : undefined);
  }
}
