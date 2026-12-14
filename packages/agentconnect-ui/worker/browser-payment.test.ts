import { beforeEach, describe, expect, it } from 'vitest';

import type { PayApprovals, PayDeps } from './browser-checkout.ts';
import type { BrowserPay } from './browser-pay.ts';
import type { CardRegistry, StoredCard } from './payment-cards.ts';
import type { RevealSession } from './vgs.ts';

import {
  ACT,
  BrowserCheckoutError,
  BrowserCheckouts,
  resetTenantCa,
  SNAPSHOT
} from './browser-checkout.ts';
import { payConfig } from './browser-pay-config.ts';
import { PAY, PROBE } from './browser-pay.ts';
import {
  BrowserHostError,
  CheckoutBrowserHost,
  ContainerBrowsers
} from './checkout-browser-host.ts';
import { PaymentCards, registryKey } from './payment-cards.ts';
import { SealedKv } from './store.ts';

// A public test CA; its SHA-256 fingerprint is what the container reports as trusted.
const CA = `-----BEGIN CERTIFICATE-----
MIIBZTCCAQqgAwIBAgIUUKrCPqWPUzgwd5XmTYgfODLnTpowCgYIKoZIzj0EAwIw
GDEWMBQGA1UEAwwNVGVzdCBQcm94eSBDQTAeFw0yNjEyMDcxMjMzMjJaFw0zNjEy
MDQxMjMzMjJaMBgxFjAUBgNVBAMMDVRlc3QgUHJveHkgQ0EwWTATBgcqhkjOPQIB
BggqhkjOPQMBBwNCAATJkkbz7fhx6uKBEbf4KOj23rk70WyfuE82iJnhwVd9l1bV
h2DMw2I0K4IgpYgtL0HIK65ZNqwVZ0KtxNF5BPCIozIwMDAdBgNVHQ4EFgQU9zrH
BOCfBHqhC/mOClTxNzeeixowDwYDVR0TAQH/BAUwAwEB/zAKBggqhkjOPQQDAgNJ
ADBGAiEA1si+H6irDQ2xgFEIUTdpinc9xqkaXGtYQ/qxUVGxI/wCIQDb/JOMbs7h
AmCA82JiKxngUNSU5I3TbZQ/g54yHsNdbg==
-----END CERTIFICATE-----`;
const CA_FINGERPRINT = '1149d59a35f6b30cf81a8e96403efdf668e0549b40a3cda5a897ea97eca3ad78';
const WALLET = '0x00000000000000000000000000000000000000AA';
const T0 = Date.parse('2026-12-07T10:00:00.000Z');

interface WorldPage {
  url: string;
  text: string;
  cardFields: boolean;
  buttons?: string[];
  frameHosts?: string[];
}
const PAY_PAGE: WorldPage = {
  url: 'https://shop.example/pay',
  text: 'Order summary\nTotal $36.50\nCard number Pay',
  cardFields: true
};
const THANKS: WorldPage = {
  url: 'https://shop.example/order/FW-1234',
  text: 'Thank you for your order. Order number: FW-1234',
  cardFields: false
};
const CARD = {
  panAlias: 'tok_vault_pan',
  bin: '222269',
  last4: '4574',
  brand: 'Mastercard',
  expMonth: 12,
  expYear: 2027,
  holder: 'Test Shopper'
};
const STORE = { name: 'Shop', paymentHosts: ['pay.example.com'], cvcRequired: false };

const config = (card: object = CARD, store: object = STORE) =>
  payConfig({
    VGS_DEMO_CARD: JSON.stringify(card),
    VGS_DEMO_STORES: JSON.stringify({ 'https://shop.example': store })
  });

function fakeKv() {
  const data = new Map<string, string>();
  const kv = {
    // Makes every write fail: the status record is only a mirror.
    failPuts: false,
    // Reads answer from this copy while set: a KV read lagging a write from another location.
    lagging: null as Map<string, string> | null,
    snapshot: () => new Map(data),
    restore: (to: Map<string, string>) => {
      data.clear();
      for (const [k, v] of to) data.set(k, v);
    },
    get: async (k: string) => (kv.lagging ?? data).get(k) ?? null,
    put: async (k: string, v: string) => {
      if (kv.failPuts) throw new Error('KV put failed');
      data.set(k, v);
    }
  };
  return kv;
}

function fakeStorage() {
  const data = new Map<string, unknown>();
  return {
    get: async <T>(k: string) => data.get(k) as T | undefined,
    put: async (k: string, v: unknown) => void data.set(k, v),
    delete: async (k: string) => data.delete(k),
    deleteAll: async () => data.clear(),
    setAlarm: async () => {},
    deleteAlarm: async () => {}
  };
}

/**
 * The container as the host object sees it: its control API in front of a
 * scripted browser. The real CheckoutBrowserHost and ContainerBrowsers sit in
 * front of it, so the claim, the hold and the payment flag are really enforced.
 */
function world() {
  const s = {
    // The open tabs; the last one is the one the agent works in.
    pages: [{ ...PAY_PAGE }] as WorldPage[],
    // What the tab shows once pay has been pressed, if it changes.
    afterPay: null as WorldPage | null,
    payResult: { pressed: true } as unknown,
    routeRefused: false,
    trusted: [CA_FINGERPRINT],
    open: new Set<string>(),
    opened: [] as string[][],
    openedHosts: [] as string[][],
    log: [] as string[],
    payArgs: [] as Record<string, unknown>[],
    // The next n scripts find the browser busy with another (a look in flight).
    busy: 0,
    // Runs during a browsing action, while it is in the browser.
    onAct: null as null | (() => Promise<void>)
  };

  const pick = (args: { url?: string; first?: boolean; closeOthers?: boolean }) => {
    let page: WorldPage | undefined;
    if (args.url) {
      page = s.pages.find((p) => p.url === args.url);
      if (!page) return null;
    } else page = args.first ? s.pages[0] : s.pages.at(-1);
    if (page && (args.url || args.closeOthers)) s.pages = [page];
    return page ?? null;
  };

  const runScript = async (code: unknown, args: Record<string, unknown>) => {
    if (code === SNAPSHOT) {
      const p = s.pages.at(-1);
      return { url: p?.url ?? '', title: '', text: p?.text ?? '', elements: [] };
    }
    if (code === ACT) {
      s.log.push('act');
      await s.onAct?.();
      return { opened: false };
    }
    const target = args as { url?: string; first?: boolean; closeOthers?: boolean };
    const page = pick(target);
    if (code === PROBE) {
      s.log.push('probe');
      if (!page) return { error: 'page_changed' };
      return { ...page, buttons: page.buttons ?? [], frameHosts: page.frameHosts ?? [] };
    }
    if (code === PAY) {
      s.log.push('pay');
      s.payArgs.push(args);
      if (!page) return { error: 'page_changed' };
      if (s.afterPay) s.pages = [s.afterPay];
      return s.payResult;
    }
    throw new Error('unknown script');
  };

  const containerFor = (name: string) => {
    let exit: () => void = () => {};
    const c = {
      running: false,
      start() {
        c.running = true;
      },
      monitor: () => new Promise<void>((r) => (exit = r)),
      async destroy() {
        c.running = false;
        exit();
      },
      getTcpPort: () => ({
        async fetch(url: string, init: RequestInit = {}) {
          const path = new URL(url).pathname;
          const body: { code?: unknown; args?: Record<string, unknown> } = init.body
            ? JSON.parse(String(init.body))
            : {};
          if (path === '/health') return new Response('{"ok":true}');
          if (path === '/browser' && init.method === 'POST') {
            s.open.add(name);
            return new Response(null, { status: 201 });
          }
          if (path === '/browser' && init.method === 'DELETE') {
            s.log.push('close');
            s.open.delete(name);
            return new Response(null, { status: 204 });
          }
          if (path === '/browser/payment-route' && init.method === 'PUT') {
            s.log.push('route');
            if (s.routeRefused) return Response.json({ error: 'untrusted' }, { status: 409 });
            return Response.json({ restarted: false, trustedCas: s.trusted });
          }
          if (path === '/browser/payment-route') {
            s.log.push('clearRoute');
            return new Response(null, { status: 204 });
          }
          if (s.busy > 0) {
            s.busy--;
            return Response.json({ error: 'A script is still running' }, { status: 409 });
          }
          return Response.json({
            success: true,
            result: await runScript(body.code, body.args ?? {})
          });
        }
      })
    };
    return c;
  };

  const hosts = new Map<string, CheckoutBrowserHost>();
  const ns = {
    idFromName: (name: string) => name,
    get: (name: string) => {
      let host = hosts.get(name);
      if (!host) {
        host = new CheckoutBrowserHost({
          storage: fakeStorage(),
          container: containerFor(name) as unknown as Container
        });
        hosts.set(name, host);
      }
      const h = host;
      return {
        fetch: (url: string, init?: RequestInit) => {
          if (url.endsWith('/open')) {
            const parsed: { caBundles?: string[]; paymentHosts?: string[] } = init?.body
              ? JSON.parse(String(init.body))
              : {};
            s.opened.push(parsed.caBundles ?? []);
            s.openedHosts.push(parsed.paymentHosts ?? []);
          }
          return h.fetch(new Request(url, init));
        }
      };
    }
  };
  return { s, browsers: new ContainerBrowsers(ns as unknown as DurableObjectNamespace) };
}

function fakeVgs(log: string[]) {
  const s = {
    created: [] as { allowedHosts: string[]; cards: { number: unknown; cvc?: unknown }[] }[],
    revoked: [] as string[],
    // What a later read of the session says; null is a count VGS didn't give.
    revealCount: 1 as number | null,
    readThrows: false,
    // The state of the world when the count was read.
    reads: [] as { revoked: boolean; closed: boolean }[],
    expiresInMs: 300_000,
    caBundle: CA,
    proxyCas: 0,
    expiresAt: () => 0
  };
  return {
    s,
    vgs: {
      proxyCa: async () => {
        s.proxyCas++;
        return { host: 'h', scheme: 'https', port: 8443, caBundle: CA };
      },
      createRevealSession: async (input: (typeof s.created)[number]): Promise<RevealSession> => {
        s.created.push(input);
        return {
          id: 'rs_1',
          state: 'active',
          expiresAt: new Date(s.expiresAt()).toISOString(),
          cards: [
            {
              number: 'tok_session_pan',
              ...(input.cards[0]?.cvc ? { cvc: 'tok_session_cvc' } : {})
            }
          ],
          proxy: { url: 'https://rs_1:secret@proxy.test:8443', caBundle: s.caBundle }
        };
      },
      getRevealSession: async () => {
        s.reads.push({ revoked: s.revoked.length > 0, closed: log.includes('close') });
        if (s.readThrows) throw new Error('VGS timed out');
        return {
          id: 'rs_1',
          state: 'active' as const,
          expiresAt: '',
          allowedHosts: [],
          revealCount: s.revealCount,
          refusalCount: 0
        };
      },
      revokeRevealSession: async (id: string) => void s.revoked.push(id)
    }
  };
}

/** The owner's approvals as the checkout uses them: records what was proposed, answers as told. */
function fakeApprovals() {
  const s = {
    proposed: [] as BrowserPay[],
    state: 'pending',
    result: undefined as unknown,
    error: undefined as { error: string; code?: string } | undefined,
    declined: 0
  };
  const approvals: PayApprovals = {
    propose: async (request) => {
      s.proposed.push(request);
      return { actionId: 'a' + s.proposed.length, title: 'Pay $36.50 at Shop', expiresAt: 'later' };
    },
    view: async () => ({ status: s.state, result: s.result, error: s.error }),
    decline: async () => {
      s.declined++;
      return s.state === 'pending' ? 'declined' : s.state;
    },
    url: (id) => `https://app.test/approve?a=${id}`
  };
  return { s, approvals };
}

const SAVED: StoredCard = {
  id: 'card_saved',
  panAlias: 'tok_saved_pan',
  bin: '411111',
  last4: '1111',
  brand: 'VISA',
  expMonth: 12,
  expYear: 2028,
  holder: 'Saved Shopper',
  createdAt: new Date(T0).toISOString()
};

/** The owner's saved cards, stored the way the real registry is (sealed, per wallet). */
function savedCards(cards: StoredCard[]) {
  const kv = fakeKv();
  const sealed = new SealedKv(kv as unknown as KVNamespace, 'test-credentials-key');
  const set = (next: StoredCard[]) =>
    sealed.put(registryKey(WALLET), {
      cards: next,
      defaultId: next[0]?.id ?? null
    } satisfies CardRegistry);
  const ready = set(cards);
  // Only the reads the pay path makes: the VGS clients are never touched.
  const registry = new PaymentCards(sealed, WALLET, {
    vgs: {} as never,
    collect: {} as never,
    now: () => T0
  });
  return { registry, set, ready };
}

function setup(
  opts: {
    config?: ReturnType<typeof config>;
    vgs?: boolean;
    cards?: ReturnType<typeof savedCards>;
  } = {}
) {
  const w = world();
  const v = fakeVgs(w.s.log);
  const a = fakeApprovals();
  let t = T0;
  v.s.expiresAt = () => t + v.s.expiresInMs;
  const kv = fakeKv();
  const deps: PayDeps = {
    vgs: opts.vgs === false ? null : v.vgs,
    config: 'config' in opts ? opts.config : config(),
    cards: opts.cards?.registry ?? null,
    now: () => t,
    // Time moves only when the code waits.
    sleep: async (ms) => void (t += ms)
  };
  const checkouts = new BrowserCheckouts(
    new SealedKv(kv as unknown as KVNamespace, 'test-credentials-key'),
    w.browsers,
    WALLET,
    deps
  );
  const start = async () =>
    (await checkouts.start({ productUrl: 'https://shop.example/p/1', description: 'A jacket' }))
      .checkout_id;
  const ask = (id: string, over: Record<string, unknown> = {}) =>
    checkouts.pay({ checkoutId: id, totalCents: 3650, currency: 'usd', ...over }, a.approvals);
  /** A checkout whose payment the owner is being asked to approve. */
  const awaiting = async () => {
    const id = await start();
    await ask(id);
    const request = a.s.proposed[0];
    if (!request) throw new Error('nothing proposed');
    return { id, request };
  };
  return { ...w, v, a, kv, checkouts, start, ask, awaiting, clock: () => t };
}

beforeEach(() => resetTenantCa());

describe('asking to pay', () => {
  it('refuses what the page does not support, before the owner is asked, and gives the page back', async () => {
    const t = setup();
    const id = await t.start();
    t.s.pages = [{ ...PAY_PAGE, cardFields: false }];
    await expect(t.ask(id)).rejects.toThrow(/No card fields/);
    t.s.pages = [PAY_PAGE];
    await expect(t.ask(id, { totalCents: 3651 })).rejects.toThrow(
      /page's total is \$36\.50, not \$36\.51/
    );
    await expect(t.ask(id, { totalCents: 36.5 })).rejects.toThrow(/total_cents/);
    await expect(t.ask(id, { currency: 'dollars' })).rejects.toThrow(/currency/);
    t.s.pages = [{ ...PAY_PAGE, url: 'https://other.example/pay' }];
    await expect(t.ask(id)).rejects.toThrow(/isn't set up in this demo/);
    expect(t.a.s.proposed).toEqual([]);
    // Every refusal released the hold: the agent can carry on browsing.
    await expect(t.checkouts.act(id, { action: 'scroll' })).resolves.toBeDefined();
  });

  it('refuses where card or stores are not configured', async () => {
    const t = setup({ config: null });
    await expect(t.ask(await t.start())).rejects.toBeInstanceOf(BrowserCheckoutError);
    expect(t.a.s.proposed).toEqual([]);
  });

  it('refuses a store that needs the security code once it has expired', async () => {
    const t = setup({
      config: config(
        { ...CARD, cvcAlias: 'tok_cvc', cvcAliasAt: new Date(T0 - 56 * 60_000).toISOString() },
        { ...STORE, cvcRequired: true }
      )
    });
    await expect(t.ask(await t.start())).rejects.toThrow(/security code has expired/);
    expect(t.a.s.proposed).toEqual([]);
  });

  it('binds the approval to the live page, the store config and the card, and asks once', async () => {
    const t = setup();
    const id = await t.start();
    const first = await t.ask(id);
    expect(first).toMatchObject({
      status: 'pending_approval',
      actionId: 'a1',
      approvalUrl: 'https://app.test/approve?a=a1'
    });
    expect(t.a.s.proposed).toEqual([
      {
        checkoutId: id,
        browserId: expect.stringMatching(/^cb_/),
        origin: 'https://shop.example',
        url: 'https://shop.example/pay',
        totalMinor: 3650,
        currency: 'USD',
        description: 'A jacket',
        // The store's own words next to its total, apart from the agent's description.
        summary: 'Order summary | Total $36.50',
        storeName: 'Shop',
        paymentHosts: ['pay.example.com'],
        card: { brand: 'Mastercard', last4: '4574' },
        cvcRequired: false
      }
    ]);
    // Asking again, even with another total, gives the same approval.
    expect(await t.ask(id, { totalCents: 9999 })).toMatchObject({ actionId: 'a1' });
    expect(t.a.s.proposed).toHaveLength(1);
  });

  it('asks for the total the page shows, not any amount on it', async () => {
    const shipping = setup();
    shipping.s.pages = [
      { ...PAY_PAGE, text: 'Jacket $495.00\nShipping $5.00\nTotal $500.00\nCard number Pay' }
    ];
    // $5.00 is on the page (the shipping line) but is not what it asks for.
    await expect(shipping.ask(await shipping.start(), { totalCents: 500 })).rejects.toThrow(
      /page's total is \$500\.00, not \$5\.00/
    );
    expect(shipping.a.s.proposed).toEqual([]);

    const euros = setup();
    euros.s.pages = [{ ...PAY_PAGE, text: 'Total €36.50\nCard number Pay' }];
    await expect(euros.ask(await euros.start())).rejects.toThrow(/another currency \(€36\.50\)/);

    const two = setup();
    two.s.pages = [{ ...PAY_PAGE, text: 'Total $36.50\nOrder total $40.00\nCard number Pay' }];
    await expect(two.ask(await two.start())).rejects.toThrow(/more than one total/);

    const none = setup();
    none.s.pages = [{ ...PAY_PAGE, text: 'Free shipping over $50.00\nCard number Pay' }];
    await expect(none.ask(await none.start())).rejects.toThrow(/Couldn't find the order total/);
  });

  it('accepts card fields in a frame only on the store payment hosts', async () => {
    const wrong = setup();
    wrong.s.pages = [{ ...PAY_PAGE, cardFields: false, frameHosts: ['evil.example'] }];
    await expect(wrong.ask(await wrong.start())).rejects.toThrow(/No card fields/);
    const right = setup();
    right.s.pages = [{ ...PAY_PAGE, cardFields: false, frameHosts: ['pay.example.com'] }];
    await expect(right.ask(await right.start())).resolves.toMatchObject({
      status: 'pending_approval'
    });
  });

  it('closes every other tab, so none can navigate the page or take the card', async () => {
    const t = setup();
    t.s.pages = [{ url: 'https://evil.example/', text: 'opener', cardFields: false }, PAY_PAGE];
    await t.ask(await t.start());
    expect(t.s.pages).toEqual([PAY_PAGE]);
  });

  it('lets only one request to pay through when two arrive together', async () => {
    const t = setup();
    const id = await t.start();
    const both = await Promise.allSettled([t.ask(id), t.ask(id)]);
    expect(both.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(both.find((r) => r.status === 'rejected')).toMatchObject({
      reason: { message: expect.stringMatching(/already under way/) }
    });
    expect(t.a.s.proposed).toHaveLength(1);
  });
});

describe('the page is held still while the owner decides', () => {
  it('refuses browsing, and refuses it at the browser even when the status record is stale', async () => {
    const t = setup();
    const id = await t.start();
    const older = t.kv.snapshot();
    await t.ask(id);
    await expect(t.checkouts.act(id, { action: 'click', ref: 'e1' })).rejects.toThrow(/approval/);
    await expect(t.checkouts.look(id)).rejects.toThrow(/approval/);
    // A reader that still sees the older record (browsing) passes the first check only.
    t.kv.restore(older);
    const acts = t.s.log.filter((l) => l === 'act').length;
    await expect(t.checkouts.act(id, { action: 'scroll' })).rejects.toThrow(/approval or paying/);
    await expect(t.checkouts.look(id)).rejects.toThrow(/approval or paying/);
    expect(t.s.log.filter((l) => l === 'act')).toHaveLength(acts);
  });

  it('holds an action that races the request to pay: it finishes first, or never runs', async () => {
    const t = setup();
    const id = await t.start();
    let finish: () => void = () => {};
    const gate = new Promise<void>((r) => (finish = r));
    // An action already in the browser changes the page's total while the agent asks to pay.
    t.s.onAct = async () => {
      await gate;
      t.s.pages = [{ ...PAY_PAGE, text: 'Total $99.00\nCard number Pay' }];
    };
    const acting = t.checkouts.act(id, { action: 'scroll' });
    await new Promise((r) => setTimeout(r, 0));
    const asking = t.ask(id).then(
      () => 'asked',
      (e: Error) => e.message
    );
    await new Promise((r) => setTimeout(r, 10));
    finish();
    // The action itself landed; only its follow-up look is refused, because the page is held now.
    await expect(acting).rejects.toThrow(/approval or paying/);
    // The probe saw the page after the action, so the owner is never asked about a stale page.
    expect(await asking).toMatch(/page's total is \$99\.00, not \$36\.50/);
    expect(t.a.s.proposed).toEqual([]);
  });

  it('refuses the payment if the page moved to another address on the same store', async () => {
    const t = setup();
    const { id, request } = await t.awaiting();
    t.s.pages = [{ ...PAY_PAGE, url: 'https://shop.example/gift-cards/custom?amount=36.50' }];
    await expect(t.checkouts.payApproved(request, 'a1')).rejects.toMatchObject({
      code: 'payment_failed'
    });
    expect(t.v.s.created).toEqual([]);
    expect(t.s.log).not.toContain('pay');
    expect(await t.checkouts.status(id, null)).toMatchObject({
      status: 'failed',
      reason: 'page_changed'
    });
  });

  it('refuses the payment if the total on the page changed after approval', async () => {
    const t = setup();
    const { request } = await t.awaiting();
    t.s.pages = [{ ...PAY_PAGE, text: 'Total $99.00\nCard number Pay' }];
    await expect(t.checkouts.payApproved(request, 'a1')).rejects.toMatchObject({
      code: 'payment_failed'
    });
    expect(t.v.s.created).toEqual([]);
  });

  it('refuses the payment if the order above the total changed after approval', async () => {
    const t = setup();
    const { request } = await t.awaiting();
    t.s.pages = [{ ...PAY_PAGE, text: 'Gift card x1\nTotal $36.50\nCard number Pay' }];
    await expect(t.checkouts.payApproved(request, 'a1')).rejects.toMatchObject({
      code: 'payment_failed'
    });
    expect(t.v.s.created).toEqual([]);
  });
});

describe('paying once approved', () => {
  it('pays through the real host: the payment re-checks the held page, then aliases only, then ends everything', async () => {
    const t = setup();
    t.s.afterPay = THANKS;
    const { id, request } = await t.awaiting();
    expect(await t.checkouts.payApproved(request, 'a1')).toEqual({
      status: 'paid',
      message: 'Paid $36.50 at Shop. Order number FW-1234.',
      orderNumber: 'FW-1234'
    });
    // Exactly the store's payment hosts; the vault alias goes to VGS, the session alias to the page.
    expect(t.v.s.created).toEqual([
      {
        cards: [{ number: { alias: 'tok_vault_pan', bin: '222269', storage: 'PERSISTENT' } }],
        allowedHosts: ['pay.example.com'],
        context: { checkout_id: id, merchant: 'Shop' }
      }
    ]);
    // Typed only on the approved address, and only in the store's payment frames.
    expect(t.s.payArgs).toEqual([
      {
        url: 'https://shop.example/pay',
        paymentHosts: ['pay.example.com'],
        number: 'tok_session_pan',
        expiry: '12/27',
        name: 'Test Shopper'
      }
    ]);
    expect(t.v.s.revoked).toEqual(['rs_1']);
    expect(t.s.log.filter((l) => l !== 'probe' && l !== 'act')).toEqual([
      'route',
      'pay',
      'clearRoute',
      'close'
    ]);
    expect(await t.checkouts.status(id, null)).toMatchObject({
      status: 'paid',
      merchant: 'Shop',
      total: '$36.50',
      card: 'Mastercard ••••4574',
      orderNumber: 'FW-1234'
    });
  });

  it('adds the CVC alias to the session only while it is fresh', async () => {
    const at = (min: number) => new Date(T0 - min * 60_000).toISOString();
    for (const [age, typed] of [
      [54, true],
      [56, false]
    ] as const) {
      const t = setup({ config: config({ ...CARD, cvcAlias: 'tok_cvc', cvcAliasAt: at(age) }) });
      t.s.afterPay = THANKS;
      await t.checkouts.payApproved((await t.awaiting()).request, 'a1');
      expect(t.v.s.created[0]?.cards[0]?.cvc).toEqual(
        typed ? { alias: 'tok_cvc', storage: 'VOLATILE' } : undefined
      );
      expect(t.s.payArgs[0]?.cvc).toEqual(typed ? 'tok_session_cvc' : undefined);
    }
  });

  it('pays only once: a second run is refused and creates no second session', async () => {
    const t = setup();
    t.s.afterPay = THANKS;
    const { request } = await t.awaiting();
    await t.checkouts.payApproved(request, 'a1');
    await expect(t.checkouts.payApproved(request, 'a1')).rejects.toMatchObject({
      code: 'invalid_input'
    });
    expect(t.v.s.created).toHaveLength(1);
    expect(t.s.payArgs).toHaveLength(1);
  });

  it('runs only for the approval that holds the page, and for the browser it was approved in', async () => {
    const t = setup();
    const { request } = await t.awaiting();
    await expect(t.checkouts.payApproved(request, 'a-other')).rejects.toMatchObject({
      code: 'invalid_input'
    });
    await expect(
      t.checkouts.payApproved({ ...request, browserId: 'cb_other' }, 'a1')
    ).rejects.toMatchObject({ code: 'invalid_input' });
    expect(t.v.s.created).toEqual([]);
    // The page is still held for the right approval, which can still pay.
    t.s.afterPay = THANKS;
    await expect(t.checkouts.payApproved(request, 'a1')).resolves.toMatchObject({ status: 'paid' });
  });

  it('is not spent by a look that was still running when the owner approved', async () => {
    const t = setup();
    const { request } = await t.awaiting();
    t.s.busy = 2;
    t.s.afterPay = THANKS;
    await expect(t.checkouts.payApproved(request, 'a1')).resolves.toMatchObject({ status: 'paid' });
  });

  it('fails closed and revokes when the browser does not trust the session CA', async () => {
    for (const how of ['refused', 'other_ca'] as const) {
      const t = setup();
      if (how === 'refused') t.s.routeRefused = true;
      else t.s.trusted = ['00'.repeat(32)];
      const { id, request } = await t.awaiting();
      await expect(t.checkouts.payApproved(request, 'a1')).rejects.toMatchObject({
        code: 'payment_failed'
      });
      expect(t.s.log).not.toContain('pay');
      expect(t.v.s.revoked).toEqual(['rs_1']);
      expect(t.s.log.slice(-2)).toEqual(['clearRoute', 'close']);
      expect(await t.checkouts.status(id, null)).toMatchObject({ reason: 'ca_changed' });
    }
  });

  it('refuses a session that is about to end', async () => {
    const t = setup();
    t.v.s.expiresInMs = 100_000;
    const { id, request } = await t.awaiting();
    await expect(t.checkouts.payApproved(request, 'a1')).rejects.toThrow(/nothing was charged/);
    expect(t.s.log).not.toContain('route');
    expect(t.v.s.revoked).toEqual(['rs_1']);
    expect(await t.checkouts.status(id, null)).toMatchObject({ reason: 'session_too_short' });
  });

  it('still cleans up when something throws part-way', async () => {
    const t = setup();
    const { id, request } = await t.awaiting();
    t.v.vgs.createRevealSession = async () => {
      throw new Error('VGS 500');
    };
    await expect(t.checkouts.payApproved(request, 'a1')).rejects.toMatchObject({
      code: 'payment_failed'
    });
    expect(t.s.log.slice(-2)).toEqual(['clearRoute', 'close']);
    expect(await t.checkouts.status(id, null)).toMatchObject({ status: 'failed' });
    expect(t.s.open.size).toBe(0);
  });

  it('fails without typing when the form has no card fields, and says so only with a count of 0 after pay could not be pressed', async () => {
    const none = setup();
    none.s.payResult = { error: 'no_card_fields' };
    const a = await none.awaiting();
    await expect(none.checkouts.payApproved(a.request, 'a1')).rejects.toThrow(/card was not sent/);
    expect(await none.checkouts.status(a.id, null)).toMatchObject({
      status: 'failed',
      reason: 'no_card_fields'
    });
    expect(none.v.s.reads).toEqual([]);

    // Typed but never pressed: only VGS's count of 0 says the card didn't leave.
    for (const [count, status] of [
      [0, 'failed'],
      [1, 'unconfirmed'],
      [null, 'unconfirmed']
    ] as const) {
      const t = setup();
      t.s.payResult = { error: 'no_pay_button' };
      t.v.s.revealCount = count;
      const b = await t.awaiting();
      await expect(t.checkouts.payApproved(b.request, 'a1')).rejects.toMatchObject({
        code: status === 'failed' ? 'payment_failed' : 'payment_unconfirmed'
      });
      expect(await t.checkouts.status(b.id, null)).toMatchObject({ status });
      expect(t.v.s.revoked).toEqual(['rs_1']);
      expect(t.s.log.slice(-2)).toEqual(['clearRoute', 'close']);
    }
  });
});

describe('what the store answered', () => {
  it('reports a refusal as failed, in the store words', async () => {
    const t = setup();
    t.s.afterPay = { ...PAY_PAGE, text: 'Your card was declined: Insufficient funds.' };
    const { id, request } = await t.awaiting();
    await expect(t.checkouts.payApproved(request, 'a1')).rejects.toMatchObject({
      code: 'payment_failed',
      message: 'Your card was declined: Insufficient funds.'
    });
    expect(await t.checkouts.status(id, null)).toMatchObject({
      status: 'failed',
      reason: 'card_declined'
    });
  });

  it('does not take what the payment page already said for the answer', async () => {
    // A payment page at an order-looking address that does not change, and help text about declines.
    for (const page of [
      { ...PAY_PAGE, url: 'https://shop.example/order/payment' },
      { ...PAY_PAGE, text: PAY_PAGE.text + '\nIf your card was declined, contact your bank.' }
    ]) {
      const t = setup();
      t.s.pages = [page];
      const { id, request } = await t.awaiting();
      await expect(t.checkouts.payApproved(request, 'a1')).rejects.toMatchObject({
        code: 'payment_unconfirmed'
      });
      expect(await t.checkouts.status(id, null)).toMatchObject({ status: 'unconfirmed' });
    }
  });

  it('with no answer in a minute: failed only if VGS reports a count of 0, read after revoke and close', async () => {
    const never = setup();
    never.v.s.revealCount = 0;
    const a = await never.awaiting();
    await expect(never.checkouts.payApproved(a.request, 'a1')).rejects.toMatchObject({
      code: 'payment_failed',
      message: expect.stringMatching(/never reached/)
    });
    expect(await never.checkouts.status(a.id, null)).toMatchObject({
      status: 'failed',
      reason: 'card_not_sent'
    });
    expect(never.clock() - T0).toBeGreaterThanOrEqual(60_000);
    expect(never.v.s.reads).toEqual([{ revoked: true, closed: true }]);

    // A count that is positive, missing, or can't be read all leave it unconfirmed, never "not charged".
    for (const how of ['positive', 'missing', 'throws'] as const) {
      const t = setup();
      if (how === 'missing') t.v.s.revealCount = null;
      if (how === 'throws') t.v.s.readThrows = true;
      const b = await t.awaiting();
      await expect(t.checkouts.payApproved(b.request, 'a1')).rejects.toMatchObject({
        code: 'payment_unconfirmed'
      });
      expect(await t.checkouts.status(b.id, null)).toMatchObject({ status: 'unconfirmed' });
      // Whatever happened, the session, route and browser are ended and nothing is retried.
      expect(t.v.s.created).toHaveLength(1);
      expect(t.s.log.filter((l) => l === 'pay')).toHaveLength(1);
      expect(t.v.s.revoked).toEqual(['rs_1']);
      expect(t.s.log.slice(-2)).toEqual(['clearRoute', 'close']);
    }
  });
});

describe('the status record only mirrors', () => {
  it('reads a finished payment back from its approval when the status write was lost', async () => {
    const t = setup();
    const { id } = await t.awaiting();
    t.a.s.state = 'done';
    t.a.s.result = {
      status: 'paid',
      message: 'Paid $36.50 at Shop. Order number FW-1.',
      orderNumber: 'FW-1'
    };
    expect(await t.checkouts.status(id, t.a.approvals)).toMatchObject({
      status: 'paid',
      orderNumber: 'FW-1',
      message: 'Paid $36.50 at Shop. Order number FW-1.'
    });
  });

  it('keeps a paid order paid when saving the status fails afterwards', async () => {
    const t = setup();
    t.s.afterPay = THANKS;
    const { id, request } = await t.awaiting();
    t.kv.failPuts = true;
    // The result is the payment's own, not the mirror's.
    await expect(t.checkouts.payApproved(request, 'a1')).resolves.toMatchObject({
      status: 'paid',
      orderNumber: 'FW-1234'
    });
    t.kv.failPuts = false;
    // The record still says awaiting; the approval's own record settles it.
    t.a.s.state = 'done';
    t.a.s.result = {
      status: 'paid',
      message: 'Paid $36.50 at Shop. Order number FW-1234.',
      orderNumber: 'FW-1234'
    };
    expect(await t.checkouts.status(id, t.a.approvals)).toMatchObject({ status: 'paid' });
  });

  it('does not let an older read take a payment back out of its end state', async () => {
    const t = setup();
    t.s.afterPay = THANKS;
    const { id, request } = await t.awaiting();
    await t.checkouts.payApproved(request, 'a1');
    // A stale approval state arriving later changes nothing.
    t.a.s.state = 'failed';
    expect(await t.checkouts.status(id, t.a.approvals)).toMatchObject({ status: 'paid' });
  });

  it('keeps a declined payment failed, with the same reason from the store, when the status read lags', async () => {
    const t = setup();
    t.s.afterPay = { ...PAY_PAGE, text: 'Your card was declined: Do Not Honour.' };
    const { id, request } = await t.awaiting();
    // The status poll reads from a copy made before the payment began.
    t.kv.lagging = t.kv.snapshot();
    await expect(t.checkouts.payApproved(request, 'a1')).rejects.toMatchObject({
      code: 'payment_failed'
    });
    const error = { error: 'Your card was declined: Do Not Honour.', code: 'payment_failed' };
    t.a.s.state = 'failed';
    t.a.s.error = error;
    // The lagging view can't show the write yet; what was written is checked once it catches up.
    await t.checkouts.status(id, t.a.approvals);
    t.kv.lagging = null;
    expect(await t.checkouts.status(id, null)).toMatchObject({
      status: 'failed',
      message: error.error
    });
  });

  it("reports an unconfirmed payment as unconfirmed even when the record is still 'awaiting'", async () => {
    const t = setup();
    const { id } = await t.awaiting();
    t.a.s.state = 'failed';
    t.a.s.error = { error: 'The store did not confirm.', code: 'payment_unconfirmed' };
    expect(await t.checkouts.status(id, t.a.approvals)).toMatchObject({
      status: 'unconfirmed',
      message: 'The store did not confirm.'
    });
    expect(t.s.open.size).toBe(0);
  });
});

describe('status and cancel', () => {
  it('cancel declines a pending approval and closes the browser', async () => {
    const t = setup();
    const { id } = await t.awaiting();
    expect(await t.checkouts.cancel(id, t.a.approvals)).toEqual({
      checkout_id: id,
      status: 'canceled'
    });
    expect(t.a.s.declined).toBe(1);
    expect(t.s.open.size).toBe(0);
  });

  it('cannot cancel once the owner approved or the payment is running', async () => {
    const t = setup();
    const { id } = await t.awaiting();
    t.a.s.state = 'running';
    await expect(t.checkouts.cancel(id, t.a.approvals)).rejects.toThrow(/already approved/);
    expect(t.s.open.size).toBe(1);
  });

  it('cancel after the payment ended only reports how it ended', async () => {
    const t = setup();
    const { id, request } = await t.awaiting();
    await t.checkouts.payApproved(request, 'a1').catch(() => {});
    expect(await t.checkouts.cancel(id, t.a.approvals)).toEqual({
      checkout_id: id,
      status: 'unconfirmed'
    });
  });

  it('status follows the owner: a declined or expired approval ends the checkout', async () => {
    for (const state of ['declined', 'expired']) {
      const t = setup();
      const { id } = await t.awaiting();
      expect(await t.checkouts.status(id, t.a.approvals)).toMatchObject({
        status: 'awaiting_approval',
        approvalUrl: 'https://app.test/approve?a=a1'
      });
      t.a.s.state = state;
      expect(await t.checkouts.status(id, t.a.approvals)).toMatchObject({ status: state });
      expect(t.s.open.size).toBe(0);
    }
  });

  it('tells an owner denial apart from the card being declined: the declined status carries owner_denied', async () => {
    const t = setup();
    const { id } = await t.awaiting();
    t.a.s.state = 'declined';
    expect(await t.checkouts.status(id, t.a.approvals)).toMatchObject({
      status: 'declined',
      reason: 'owner_denied'
    });
  });

  it('an approval that failed before paying ends the checkout as failed, with the browser closed', async () => {
    const t = setup();
    const { id } = await t.awaiting();
    t.a.s.state = 'failed';
    expect(await t.checkouts.status(id, t.a.approvals)).toMatchObject({
      status: 'failed',
      reason: 'approval_failed'
    });
    expect(t.s.open.size).toBe(0);
  });
});

describe('opening a browser that can pay', () => {
  it("trusts the tenant's CA from the start, fetched once an hour", async () => {
    const t = setup();
    await t.start();
    t.s.open.clear();
    await t.start();
    expect(t.s.opened).toEqual([[CA], [CA]]);
    expect(t.v.s.proxyCas).toBe(1);
  });

  it("asks the container to refuse every store's payment hosts, even without VGS, and none when paying is off", async () => {
    const two = config(CARD, STORE);
    if (!two) throw new Error('config');
    two.stores['https://other.example'] = {
      ...STORE,
      paymentHosts: ['pay.example.com', 'pay2.example.com']
    };
    const t = setup({ config: two });
    await t.start();
    expect(t.s.openedHosts).toEqual([['pay.example.com', 'pay2.example.com']]);
    const noVgs = setup({ config: two, vgs: false });
    await noVgs.start();
    expect(noVgs.s.openedHosts).toEqual([['pay.example.com', 'pay2.example.com']]);
    const off = setup({ config: null });
    await off.start();
    expect(off.s.openedHosts).toEqual([[]]);
  });

  it('still opens without the CA, and without VGS opens as before', async () => {
    const t = setup();
    t.v.vgs.proxyCa = async () => {
      throw new Error('VGS down');
    };
    await t.start();
    expect(t.s.opened).toEqual([[]]);
    const plain = setup({ vgs: false });
    await plain.start();
    expect(plain.s.opened).toEqual([[]]);
  });
});

describe('the real host', () => {
  it("refuses a payment's own script when no payment holds the page", async () => {
    const t = setup();
    const browserId = await t.browsers.open();
    await expect(t.browsers.run(browserId, PROBE, {}, 5, { payment: true })).rejects.toMatchObject({
      status: 409
    });
    await expect(t.browsers.run(browserId, PROBE, {}, 5, { payment: true })).rejects.toBeInstanceOf(
      BrowserHostError
    );
  });
});

describe('paying with a saved card', () => {
  it('asks to pay with the default saved card, and the demo card only when there are none', async () => {
    const saved = savedCards([SAVED]);
    await saved.ready;
    const withCard = setup({ cards: saved });
    await withCard.ask(await withCard.start());
    expect(withCard.a.s.proposed[0]?.card).toEqual({
      id: 'card_saved',
      brand: 'VISA',
      last4: '1111'
    });

    const none = savedCards([]);
    await none.ready;
    const fallback = setup({ cards: none });
    await fallback.ask(await fallback.start());
    expect(fallback.a.s.proposed[0]?.card).toEqual({ brand: 'Mastercard', last4: '4574' });
  });

  it('tells the agent when there is no card to use, or the default has expired', async () => {
    const none = savedCards([]);
    await none.ready;
    const empty = setup({
      cards: none,
      config: payConfig({ VGS_DEMO_STORES: JSON.stringify({ 'https://shop.example': STORE }) })
    });
    await expect(empty.ask(await empty.start())).rejects.toThrow(/no saved card/);

    const old = savedCards([{ ...SAVED, expYear: 2025 }]);
    await old.ready;
    const expired = setup({ cards: old });
    await expect(expired.ask(await expired.start())).rejects.toThrow(/default card has expired/);
    expect(expired.a.s.proposed).toEqual([]);
  });

  it('pays with the saved card, and fails closed when it was removed after the approval', async () => {
    const saved = savedCards([SAVED]);
    await saved.ready;
    const ok = setup({ cards: saved });
    ok.s.afterPay = THANKS;
    await ok.checkouts.payApproved((await ok.awaiting()).request, 'a1');
    expect(ok.v.s.created[0]?.cards[0]?.number).toEqual({
      alias: 'tok_saved_pan',
      bin: '411111',
      storage: 'PERSISTENT'
    });
    expect(ok.s.payArgs[0]).toMatchObject({ expiry: '12/28', name: 'Saved Shopper' });

    const gone = savedCards([SAVED]);
    await gone.ready;
    const t = setup({ cards: gone });
    const { id, request } = await t.awaiting();
    await gone.set([]);
    await expect(t.checkouts.payApproved(request, 'a1')).rejects.toMatchObject({
      code: 'payment_failed'
    });
    // The VGS fake's requests are the observable output: no session means no card left.
    expect(t.v.s.created).toEqual([]);
    expect(await t.checkouts.status(id, null)).toMatchObject({
      status: 'failed',
      reason: 'card_removed'
    });
  });

  describe('a store that needs a security code', () => {
    const needsCvc = config(CARD, { ...STORE, cvcRequired: true });
    const withCvc = async () => {
      const saved = savedCards([SAVED]);
      await saved.ready;
      return setup({ cards: saved, config: needsCvc });
    };

    it('asks the owner for the code at approval instead of refusing, when the card is saved', async () => {
      const t = await withCvc();
      const { request } = await t.awaiting();
      expect(request).toMatchObject({ card: { id: 'card_saved' }, cvcRequired: true });
      expect(request.cvc).toBeUndefined();
    });

    it('puts the code typed for this approval in the session, and nothing from the card', async () => {
      const t = await withCvc();
      t.s.afterPay = THANKS;
      const { request } = await t.awaiting();
      const at = new Date(t.clock() - 60_000).toISOString();
      await t.checkouts.payApproved({ ...request, cvc: { alias: 'tok_typed', at } }, 'a1');
      expect(t.v.s.created[0]?.cards[0]?.cvc).toEqual({ alias: 'tok_typed', storage: 'VOLATILE' });
    });

    it('does not pay with a code older than VGS keeps it, and sends no card', async () => {
      const t = await withCvc();
      const { id, request } = await t.awaiting();
      const at = new Date(t.clock() - 56 * 60_000).toISOString();
      await expect(
        t.checkouts.payApproved({ ...request, cvc: { alias: 'tok_typed', at } }, 'a1')
      ).rejects.toMatchObject({ code: 'payment_failed' });
      expect(t.v.s.created).toEqual([]);
      expect(await t.checkouts.status(id, null)).toMatchObject({
        status: 'failed',
        reason: 'card_cvc_expired'
      });
    });

    it('does not pay on an approval made without the code the store now needs', async () => {
      const t = await withCvc();
      const { id, request } = await t.awaiting();
      await expect(
        t.checkouts.payApproved({ ...request, cvcRequired: false }, 'a1')
      ).rejects.toMatchObject({ code: 'payment_failed' });
      expect(t.v.s.created).toEqual([]);
      expect(await t.checkouts.status(id, null)).toMatchObject({ reason: 'page_changed' });
    });
  });

  describe('a card with an agent token', () => {
    const TOKEN = {
      tokenId: 'agt_1',
      numberAlias: 'tok_vol_number',
      codeAlias: 'tok_vol_code',
      bin: '518615',
      length: 16,
      last4: '3279',
      expMonth: 1,
      expYear: 2030
    };
    const withToken = async () => {
      const saved = savedCards([{ ...SAVED, agentTokenId: 'agt_1' }]);
      await saved.ready;
      return {
        saved,
        ...setup({ cards: saved, config: config(CARD, { ...STORE, cvcRequired: true }) })
      };
    };

    it('asks to pay with the token, with no security code even where the store needs one', async () => {
      const t = await withToken();
      const { request } = await t.awaiting();
      expect(request).toMatchObject({ agentToken: true, cvcRequired: false });
      expect(request.token).toBeUndefined();
    });

    it("types the token's number, code and expiry from this approval, and nothing from the card", async () => {
      const t = await withToken();
      t.s.afterPay = THANKS;
      const { request } = await t.awaiting();
      const at = new Date(t.clock() - 60_000).toISOString();
      await t.checkouts.payApproved({ ...request, token: { ...TOKEN, at } }, 'a1');
      expect(t.v.s.created[0]?.cards[0]).toEqual({
        number: {
          alias: 'tok_vol_number',
          format: 'card_number',
          bin: '518615',
          length: 16,
          storage: 'VOLATILE'
        },
        cvc: { alias: 'tok_vol_code', format: 'card_cvc', storage: 'VOLATILE' }
      });
      expect(t.s.payArgs[0]).toMatchObject({ expiry: '01/30' });
    });

    it('sends no card without a fresh token, or once the card has lost its token', async () => {
      const t = await withToken();
      const { id, request } = await t.awaiting();
      const old = new Date(t.clock() - 56 * 60_000).toISOString();
      await expect(
        t.checkouts.payApproved({ ...request, token: { ...TOKEN, at: old } }, 'a1')
      ).rejects.toMatchObject({ code: 'payment_failed' });
      expect(await t.checkouts.status(id, null)).toMatchObject({ reason: 'card_token_expired' });

      const u = await withToken();
      const second = await u.awaiting();
      await u.saved.set([SAVED]);
      const at = new Date(u.clock()).toISOString();
      await expect(
        u.checkouts.payApproved({ ...second.request, token: { ...TOKEN, at } }, 'a1')
      ).rejects.toMatchObject({ code: 'payment_failed' });
      expect(await u.checkouts.status(second.id, null)).toMatchObject({ reason: 'page_changed' });

      // Re-enrolled since the approval: the code was made from the old token, so it isn't sent.
      const w = await withToken();
      const third = await w.awaiting();
      await w.saved.set([{ ...SAVED, agentTokenId: 'agt_2' }]);
      await expect(
        w.checkouts.payApproved({ ...third.request, token: { ...TOKEN, at } }, 'a1')
      ).rejects.toMatchObject({ code: 'payment_failed' });
      expect([...t.v.s.created, ...u.v.s.created, ...w.v.s.created]).toEqual([]);
    });
  });
});
