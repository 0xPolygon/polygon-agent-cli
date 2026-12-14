import { afterEach, describe, expect, it, vi } from 'vitest';

import type { RemoteAccessClient } from '@polygonlabs/oms-wallet';

import type { VgsCard } from '../vgs.ts';
import type { KeyRecord, KeyResponse, KeyStorage } from './agent-key.ts';

import { CardError, PaymentCards } from '../payment-cards.ts';
import { SealedKv } from '../store.ts';
import { resetVgsTokenCache, Vgs } from '../vgs.ts';
import { AgentKey } from './agent-key.ts';
import { MoneyError } from './errors.ts';
import { buildPlan, planToJson } from './plan.ts';
import { httpError, PRICES, START, WALLET } from './test-fakes.ts';

const OWNER = WALLET.toLowerCase();

function memoryStorage(): KeyStorage & { data: Map<string, unknown> } {
  const data = new Map<string, unknown>();
  return {
    data,
    get: async <T>(k: string) => data.get(k) as T | undefined,
    put: async (k, v) => void data.set(k, structuredClone(v)),
    list: async <T>({ prefix }: { prefix: string }) =>
      new Map([...data].filter(([k]) => k.startsWith(prefix))) as Map<string, T>,
    deleteAll: async () => data.clear()
  };
}

function setup(client: Partial<RemoteAccessClient> = {}) {
  const storage = memoryStorage();
  const key = new AgentKey(
    { storage },
    { CREDENTIALS_KEY: 'test-secret-test-secret-test-secret', OMS_PUBLISHABLE_KEY: 'pk_test' }
  );
  const calls: string[] = [];
  key.now = () => START;
  key.clientFor = () =>
    ({
      registerCredential: async () => {
        calls.push('register');
        return { credentialId: 'cred-1' };
      },
      revokeCredential: async () => void calls.push('revoke'),
      listSessions: async () => [],
      ...client
    }) as unknown as RemoteAccessClient;
  const ask = async (req: unknown) =>
    (await (
      await key.fetch(
        new Request('https://agent-key/', { method: 'POST', body: JSON.stringify(req) })
      )
    ).json()) as KeyResponse;
  return { storage, key, ask, calls };
}

describe('AgentKey', () => {
  it('registers a sealed key for the wallet, once', async () => {
    const { storage, ask, calls } = setup();
    const res = await ask({ op: 'register', wallet: WALLET, days: 30, appName: 'Claude' });
    expect(res).toMatchObject({ ok: true, value: { wallet: OWNER, credentialId: 'cred-1' } });
    const record = (res as { value: KeyRecord }).value;
    // 30 days and a day's margin.
    expect(Date.parse(record.expiresAt) - START.getTime()).toBe(31 * 86_400_000);
    // The private key is never stored in the clear.
    const sealed = storage.data.get('key') as string;
    expect(sealed).toMatch(/^v1\./);
    expect(calls).toEqual(['register']);

    expect(
      await ask({ op: 'register', wallet: WALLET, days: 30, appName: 'Claude' })
    ).toMatchObject({
      ok: false,
      error: { code: 'invalid_input' }
    });
  });

  it('refuses requests for any other wallet', async () => {
    const { ask } = setup();
    await ask({ op: 'register', wallet: WALLET, days: 30, appName: 'Claude' });
    expect(
      await ask({ op: 'status', wallet: '0x00000000000000000000000000000000000000ee' })
    ).toMatchObject({ ok: false, error: { code: 'not_connected' } });
  });

  it('keeps only sessions that match the plan', async () => {
    const plan = buildPlan({
      allowanceUsd: 100,
      days: 30,
      heldChainIds: [],
      prices: PRICES,
      now: START
    });
    const polygon = plan.chains[0];
    const { storage, ask } = setup({
      listSessions: async () => [
        {
          sessionId: 's-137',
          walletId: 'w-1',
          signerAddress: WALLET,
          chainId: 137,
          expiresAt: plan.expiresAt,
          grants: polygon.grants.map((g) => ({
            kind: 'erc20Transfer' as const,
            token: g.token,
            limit: g.limit,
            cumulative: true
          }))
        },
        // Base came back with a different limit.
        {
          sessionId: 's-8453',
          walletId: 'w-1',
          signerAddress: WALLET,
          chainId: 8453,
          expiresAt: plan.expiresAt,
          grants: plan.chains[1].grants.map((g) => ({
            kind: 'erc20Transfer' as const,
            token: g.token,
            limit: g.limit * 2n,
            cumulative: true
          }))
        }
      ],
      prepareTransaction: async () =>
        ({ txnId: 't', status: 'quoted', feeOptions: [], sponsored: true, expiresAt: '' }) as never
    });
    await ask({ op: 'register', wallet: WALLET, days: 30, appName: 'Claude' });
    const res = await ask({
      op: 'approve',
      wallet: WALLET,
      plan: planToJson(plan),
      approved: [
        { chainId: 137, sessionId: 's-137', walletId: 'w-1' },
        { chainId: 8453, sessionId: 's-8453', walletId: 'w-1' }
      ]
    });
    expect(res).toMatchObject({
      ok: true,
      value: {
        kept: [{ chainId: 137 }],
        dropped: [{ chainId: 8453 }]
      }
    });
    const approved = storage.data.get('approved') as { plan: { chains: { chainId: number }[] } };
    expect(approved.plan.chains.map((c) => c.chainId)).toEqual([137]);
  });

  it('forgets everything once the key is revoked, and counts a refused key as revoked', async () => {
    const first = setup();
    await first.ask({ op: 'register', wallet: WALLET, days: 30, appName: 'Claude' });
    expect(await first.ask({ op: 'revoke', wallet: WALLET })).toEqual({
      ok: true,
      value: { revoked: true }
    });
    expect(first.storage.data.size).toBe(0);

    const second = setup({
      revokeCredential: async () => {
        throw httpError(401);
      }
    });
    await second.ask({ op: 'register', wallet: WALLET, days: 30, appName: 'Claude' });
    expect(await second.ask({ op: 'revoke', wallet: WALLET })).toMatchObject({
      value: { revoked: true }
    });
  });

  it('revokes the key at once while another request runs, and clears it afterwards', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const { storage, key, ask, calls } = setup({
      listSessions: async () => {
        await gate;
        return [];
      }
    });
    await ask({ op: 'register', wallet: WALLET, days: 30, appName: 'Claude' });
    const plan = planToJson(
      buildPlan({ allowanceUsd: 100, days: 30, heldChainIds: [], prices: PRICES, now: START })
    );
    const running = ask({ op: 'approve', wallet: WALLET, plan, approved: [] });
    const waiting = ask({
      op: 'owner_seen',
      wallet: WALLET,
      region: { country: 'CA', region: null }
    });
    await new Promise((r) => setTimeout(r, 10));
    expect(await ask({ op: 'revoke', wallet: WALLET })).toEqual({
      ok: true,
      value: { revoked: true }
    });
    expect(calls).toEqual(['register', 'revoke']);
    release();
    await running;
    // Queued before the revoke, but not run yet: refused.
    expect(await waiting).toMatchObject({ ok: false, error: { code: 'not_connected' } });
    await key.idle();
    expect(storage.data.size).toBe(0);
  });

  it('refuses to spend once a revoke was asked for, even if the wallet service refused it', async () => {
    const { ask } = setup({
      revokeCredential: async () => {
        throw httpError(500);
      }
    });
    await ask({ op: 'register', wallet: WALLET, days: 30, appName: 'Claude' });
    expect(await ask({ op: 'revoke', wallet: WALLET })).toMatchObject({
      value: { revoked: false }
    });
    expect(await ask({ op: 'status', wallet: WALLET })).toMatchObject({
      ok: false,
      error: { code: 'not_connected' }
    });
  });

  it('refuses Polymarket trades once the allowance has ended', async () => {
    const { storage, ask } = setup();
    await ask({ op: 'register', wallet: WALLET, days: 30, appName: 'Claude' });
    const plan = planToJson(
      buildPlan({ allowanceUsd: 100, days: 30, heldChainIds: [], prices: PRICES, now: START })
    );
    await storage.put('approved', {
      plan: { ...plan, expiresAt: START.toISOString() },
      approvedAt: START.toISOString()
    });
    const trade = { op: 'pm_sell', market: 'm', outcome: 'Yes', shares: 'all' };
    const expired = { ok: false, error: { code: 'session_expired' } };
    expect(await ask({ ...trade, wallet: WALLET })).toMatchObject(expired);
    expect(
      await ask({ op: 'propose', wallet: WALLET, appName: 'Claude', request: trade })
    ).toMatchObject(expired);
  });

  it('tells the owner the lowest price a sale may take', async () => {
    const { storage, ask } = setup();
    await ask({ op: 'register', wallet: WALLET, days: 30, appName: 'Claude' });
    const plan = planToJson(
      buildPlan({ allowanceUsd: 100, days: 30, heldChainIds: [], prices: PRICES, now: START })
    );
    await storage.put('approved', { plan, approvedAt: START.toISOString() });
    const priceShown = async (price: object) => {
      const request = { op: 'pm_sell', market: 'm', outcome: 'Yes', shares: 'all', ...price };
      const res = await ask({ op: 'propose', wallet: WALLET, appName: 'Claude', request });
      return JSON.stringify(res);
    };
    expect(await priceShown({ limitPrice: 0.6 })).toContain('0.6 a share');
    expect(await priceShown({ minPrice: 0.4 })).toContain('0.4 a share');
    expect(await priceShown({})).toContain('No minimum');
  });

  it('runs one request at a time', async () => {
    const order: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const { ask } = setup({
      registerCredential: async () => {
        order.push('register start');
        await gate;
        order.push('register end');
        return { credentialId: 'cred-1' };
      }
    });
    const registering = ask({ op: 'register', wallet: WALLET, days: 30, appName: 'Claude' });
    const status = ask({ op: 'status', wallet: WALLET }).then((r) => {
      order.push('status');
      return r;
    });
    await new Promise((r) => setTimeout(r, 10));
    release();
    await Promise.all([registering, status]);
    expect(order).toEqual(['register start', 'register end', 'status']);
  });

  describe("the wallet's object", () => {
    const store = () => setup();
    const raw = async (s: ReturnType<typeof store>, req: object) =>
      (await (
        await new AgentKey(
          { storage: s.storage },
          { CREDENTIALS_KEY: 'test-secret-test-secret-test-secret' }
        ).fetch(new Request('https://agent-key/', { method: 'POST', body: JSON.stringify(req) }))
      ).json()) as KeyResponse;

    it('keeps the first value put_new stores', async () => {
      const s = store();
      expect(await raw(s, { op: 'wstore_put_new', name: 'pm-key', value: 'a' })).toEqual({
        ok: true,
        value: 'a'
      });
      expect(await raw(s, { op: 'wstore_put_new', name: 'pm-key', value: 'b' })).toEqual({
        ok: true,
        value: 'a'
      });
      expect(await raw(s, { op: 'wstore_get', name: 'pm-key' })).toEqual({ ok: true, value: 'a' });
    });

    it('leases to one holder at a time until it lapses or is released', async () => {
      const s = store();
      // This object keeps the real clock.
      const later = Date.now() + 60_000;
      const lease = (holder: string, until = later) =>
        raw(s, { op: 'wstore_lease', holder, until });
      expect(await lease('one')).toEqual({ ok: true, value: true });
      expect(await lease('two')).toEqual({ ok: true, value: false });
      await raw(s, { op: 'wstore_release', holder: 'one' });
      expect(await lease('two')).toEqual({ ok: true, value: true });
    });

    it("isn't answered by a connection's object", async () => {
      const s = store();
      await s.ask({ op: 'register', wallet: WALLET, days: 30, appName: 'Claude' });
      expect(await raw(s, { op: 'wstore_get', name: 'pm-key' })).toMatchObject({ ok: false });
    });
  });
});

describe('AgentKey request validation', () => {
  const refused = (res: KeyResponse) => {
    expect(res).toMatchObject({ ok: false, error: { code: 'invalid_input' } });
  };

  it('refuses an unknown op', async () => {
    refused(await setup().ask({ op: 'mint', wallet: WALLET }));
  });

  it('refuses a request missing a required field', async () => {
    refused(await setup().ask({ op: 'register', wallet: WALLET, appName: 'Claude' }));
  });

  it('refuses a wallet-store write without a value', async () => {
    refused(await setup().ask({ op: 'wstore_put', name: 'account' }));
  });

  it('refuses a proposal whose request is not a spend', async () => {
    refused(
      await setup().ask({
        op: 'propose',
        wallet: WALLET,
        appName: 'Claude',
        request: { op: 'revoke' }
      })
    );
  });

  it('refuses a body that is not an object', async () => {
    refused(await setup().ask(null));
  });
});

describe('AgentKey card payments in a browser checkout', () => {
  const PAY = {
    op: 'browser_pay',
    checkoutId: 'bco_1',
    browserId: 'cb_1',
    origin: 'https://shop.example',
    url: 'https://shop.example/pay',
    totalMinor: 3650,
    currency: 'USD',
    description: 'A jacket',
    summary: 'Jacket x1 $36.50 | Total $36.50',
    storeName: 'Shop',
    paymentHosts: ['pay.example.com'],
    card: { brand: 'Mastercard', last4: '4574' }
  };

  async function proposed(payer: (req: unknown, actionId: string) => Promise<unknown>) {
    const t = setup();
    t.key.browserPayer = () => ({ payApproved: payer });
    await t.ask({ op: 'register', wallet: WALLET, days: 30, appName: 'Claude' });
    const res = (await t.ask({
      op: 'propose',
      wallet: WALLET,
      appName: 'Claude',
      request: PAY
    })) as {
      value: {
        actionId: string;
        title: string;
        details: { label: string; value: string }[];
        expiresAt: string;
      };
    };
    return { ...t, action: res.value };
  }

  it('asks the owner to approve what will be paid, for ten minutes', async () => {
    const { action } = await proposed(async () => ({}));
    expect(action.title).toBe('Pay $36.50 at Shop');
    expect(action.details).toEqual(
      expect.arrayContaining([
        { label: 'Store', value: 'https://shop.example' },
        { label: 'As shown by the store', value: 'Jacket x1 $36.50 | Total $36.50' },
        { label: 'The agent says it is for', value: 'A jacket' },
        { label: 'Card', value: 'Mastercard ••••4574' },
        { label: 'Card details go only to', value: 'pay.example.com' }
      ])
    );
    expect(Date.parse(action.expiresAt) - START.getTime()).toBe(10 * 60_000);
  });

  it('runs the payment once, only after approval', async () => {
    const seen: unknown[] = [];
    const ids: string[] = [];
    const t = await proposed(async (req, id) => {
      seen.push(req);
      ids.push(id);
      return { status: 'paid' };
    });
    await t.key.idle();
    expect(seen).toEqual([]);
    await t.ask({ op: 'decide', wallet: WALLET, id: t.action.actionId, approve: true });
    await t.key.idle();
    // The request it ran is the one the owner approved, without the op or wallet.
    const { op: _op, ...approved } = PAY;
    expect(seen).toEqual([approved]);
    // And it is told which approval it runs for: the page is held for that one only.
    expect(ids).toEqual([t.action.actionId]);
    expect(await t.ask({ op: 'action', wallet: WALLET, id: t.action.actionId })).toMatchObject({
      value: { status: 'done', result: { status: 'paid' } }
    });
    expect(
      await t.ask({ op: 'decide', wallet: WALLET, id: t.action.actionId, approve: true })
    ).toMatchObject({ ok: false, error: { code: 'invalid_input' } });
    await t.key.idle();
    expect(seen).toHaveLength(1);
  });

  it('keeps a failed payment failed, with its code, and does not run it again', async () => {
    let runs = 0;
    const t = await proposed(async () => {
      runs++;
      throw new MoneyError({ code: 'payment_unconfirmed', message: 'The store did not confirm.' });
    });
    await t.ask({ op: 'decide', wallet: WALLET, id: t.action.actionId, approve: true });
    await t.key.idle();
    expect(await t.ask({ op: 'action', wallet: WALLET, id: t.action.actionId })).toMatchObject({
      value: { status: 'failed', error: { code: 'payment_unconfirmed' } }
    });
    expect(runs).toBe(1);
  });

  it('cannot be asked for directly, only proposed', async () => {
    expect(await setup().ask({ ...PAY, wallet: WALLET })).toMatchObject({
      ok: false,
      error: { code: 'invalid_input' }
    });
  });
});

describe('AgentKey card payments that need a security code', () => {
  const PAY_CVC = {
    op: 'browser_pay',
    checkoutId: 'bco_1',
    browserId: 'cb_1',
    origin: 'https://shop.example',
    url: 'https://shop.example/pay',
    totalMinor: 3650,
    currency: 'USD',
    description: 'A jacket',
    summary: 'Total $36.50',
    storeName: 'Shop',
    paymentHosts: ['pay.example.com'],
    card: { id: 'card_1', brand: 'Mastercard', last4: '4574' },
    cvcRequired: true
  };

  async function proposed(freshCvc?: () => Promise<{ alias: string; at: string }>) {
    const t = setup();
    const seen: unknown[] = [];
    t.key.browserPayer = () => ({
      payApproved: async (req) => {
        seen.push(req);
        return { status: 'paid' };
      }
    });
    const asked: { cardId: string; baseline: string | null; since: string }[] = [];
    t.key.cardsFor = () => ({
      cvcToken: async () => ({ accessToken: 'jwt', expiresIn: 1200 }),
      cvcBaseline: async () => 'tok_base',
      freshCvc: async (p) => {
        asked.push(p);
        if (!freshCvc) throw new Error('not reached');
        return freshCvc();
      },
      agentCredential: async () => {
        throw new Error('not reached');
      }
    });
    await t.ask({ op: 'register', wallet: WALLET, days: 30, appName: 'Claude' });
    const res = (await t.ask({
      op: 'propose',
      wallet: WALLET,
      appName: 'Claude',
      request: PAY_CVC
    })) as { value: { actionId: string } };
    return { ...t, id: res.value.actionId, seen, asked };
  }

  it('does not approve without the code, and leaves the request pending', async () => {
    const t = await proposed();
    expect(await t.ask({ op: 'decide', wallet: WALLET, id: t.id, approve: true })).toMatchObject({
      ok: false,
      error: { code: 'invalid_input' }
    });
    expect(await t.ask({ op: 'action', wallet: WALLET, id: t.id })).toMatchObject({
      value: { status: 'pending' }
    });
    await t.key.idle();
    expect(t.seen).toEqual([]);
  });

  it('pays with the alias it read back from VGS, never one the browser sent', async () => {
    const t = await proposed(async () => ({ alias: 'tok_read_back', at: START.toISOString() }));
    await t.ask({
      op: 'decide',
      wallet: WALLET,
      id: t.id,
      approve: true,
      cvcEntered: true,
      cvc: { alias: 'tok_from_browser', at: START.toISOString() }
    });
    await t.key.idle();
    expect(t.seen).toMatchObject([{ cvc: { alias: 'tok_read_back' } }]);
    expect(t.asked).toEqual([
      { cardId: 'card_1', baseline: 'tok_base', since: START.toISOString() }
    ]);
  });

  it('stays pending when VGS cannot confirm a code was set', async () => {
    const t = await proposed(async () => {
      throw new CardError(409, 'cvc_not_saved', "We couldn't confirm the security code.");
    });
    expect(
      await t.ask({ op: 'decide', wallet: WALLET, id: t.id, approve: true, cvcEntered: true })
    ).toMatchObject({ ok: false, error: { code: 'invalid_input' } });
    expect(await t.ask({ op: 'action', wallet: WALLET, id: t.id })).toMatchObject({
      value: { status: 'pending' }
    });
  });

  it('shows the page the card and the vault to use, never the alias, and declines without a code', async () => {
    const t = await proposed(async () => ({ alias: 'tok_secret_alias', at: START.toISOString() }));
    const pending = await t.ask({ op: 'action', wallet: WALLET, id: t.id });
    expect(pending).toMatchObject({ value: { cvc: { cardId: 'card_1' } } });
    await t.ask({ op: 'decide', wallet: WALLET, id: t.id, approve: true, cvcEntered: true });
    const after = await t.ask({ op: 'action', wallet: WALLET, id: t.id });
    expect(JSON.stringify([pending, after])).not.toContain('tok_secret_alias');
    const other = await proposed();
    expect(
      await other.ask({ op: 'decide', wallet: WALLET, id: other.id, approve: false })
    ).toMatchObject({ ok: true, value: { status: 'declined' } });
  });

  it('gives a code-field token only for a pending request that needs one', async () => {
    const t = await proposed();
    expect(await t.ask({ op: 'cvc_token', wallet: WALLET, id: t.id })).toMatchObject({
      ok: true,
      value: { accessToken: 'jwt' }
    });
    await t.ask({ op: 'decide', wallet: WALLET, id: t.id, approve: false });
    expect(await t.ask({ op: 'cvc_token', wallet: WALLET, id: t.id })).toMatchObject({
      ok: false,
      error: { code: 'invalid_input' }
    });
    // Another wallet's connection is not this one.
    expect(
      await t.ask({
        op: 'cvc_token',
        wallet: '0x00000000000000000000000000000000000000ee',
        id: t.id
      })
    ).toMatchObject({ ok: false, error: { code: 'not_connected' } });
  });
});

describe('AgentKey card payments with an agent token', () => {
  const TOKEN = {
    tokenId: 'agt_1',
    numberAlias: 'tok_dpan',
    codeAlias: 'tok_code',
    bin: '518615',
    length: 16,
    last4: '3279',
    expMonth: 1,
    expYear: 2030,
    at: START.toISOString()
  };
  const PAY_TOKEN = {
    op: 'browser_pay',
    checkoutId: 'bco_1',
    browserId: 'cb_1',
    origin: 'https://shop.example',
    url: 'https://shop.example/pay',
    totalMinor: 3650,
    currency: 'USD',
    description: 'A jacket',
    summary: 'Total $36.50',
    storeName: 'Shop',
    paymentHosts: ['pay.example.com'],
    card: { id: 'card_1', brand: 'MASTERCARD', last4: '4582' },
    cvcRequired: false,
    agentToken: true,
    // A proposal can't bring its own token: only approving makes one.
    token: { ...TOKEN, numberAlias: 'tok_from_proposal' }
  };

  async function proposed(credential: () => Promise<typeof TOKEN>) {
    const t = setup();
    const seen: unknown[] = [];
    t.key.browserPayer = () => ({
      payApproved: async (req) => {
        seen.push(req);
        return { status: 'paid' };
      }
    });
    const asked: unknown[] = [];
    t.key.cardsFor = () => ({
      cvcToken: async () => ({ accessToken: 'jwt', expiresIn: 1200 }),
      cvcBaseline: async () => 'tok_base',
      freshCvc: async () => {
        throw new Error('not reached');
      },
      agentCredential: async (p) => {
        asked.push(p);
        return credential();
      }
    });
    await t.ask({ op: 'register', wallet: WALLET, days: 30, appName: 'Claude' });
    const res = (await t.ask({
      op: 'propose',
      wallet: WALLET,
      appName: 'Claude',
      request: PAY_TOKEN
    })) as { value: { actionId: string } };
    return { ...t, id: res.value.actionId, seen, asked };
  }

  it('makes the one-time code on approval and pays with it, with no security code', async () => {
    const t = await proposed(async () => TOKEN);
    expect(await t.ask({ op: 'decide', wallet: WALLET, id: t.id, approve: true })).toMatchObject({
      ok: true
    });
    await t.key.idle();
    expect(t.seen).toMatchObject([{ token: { numberAlias: 'tok_dpan' } }]);
    expect(t.asked).toEqual([
      {
        cardId: 'card_1',
        totalMinor: 3650,
        currency: 'USD',
        merchantName: 'Shop',
        merchantUrl: 'https://shop.example'
      }
    ]);
  });

  it('stays pending when the code cannot be made, and makes none when declined', async () => {
    const t = await proposed(async () => {
      throw new CardError(502, 'vgs_unavailable', 'The card service is unavailable. Try again.');
    });
    expect(await t.ask({ op: 'decide', wallet: WALLET, id: t.id, approve: true })).toMatchObject({
      ok: false,
      error: { code: 'upstream_unavailable' }
    });
    expect(await t.ask({ op: 'action', wallet: WALLET, id: t.id })).toMatchObject({
      value: { status: 'pending' }
    });
    await t.ask({ op: 'decide', wallet: WALLET, id: t.id, approve: false });
    await t.key.idle();
    expect(t.seen).toEqual([]);
    expect(t.asked).toHaveLength(1);
  });
});

describe('AgentKey agent-token payments through the real cards and VGS client', () => {
  const AUTH = 'https://auth.verygoodsecurity.com/auth/realms/vgs/protocol/openid-connect/token';
  const DPAN = '5186151234563279';
  const DTVV = '731';
  const PAY = {
    op: 'browser_pay',
    checkoutId: 'bco_1',
    browserId: 'cb_1',
    origin: 'https://shop.example',
    url: 'https://shop.example/pay',
    totalMinor: 3650,
    currency: 'USD',
    description: 'A jacket',
    summary: 'Total $36.50',
    storeName: 'Shop',
    paymentHosts: ['pay.example.com'],
    card: { id: 'card_1', brand: 'MASTERCARD', last4: '4582' },
    cvcRequired: false,
    agentToken: true
  };

  // VGS over HTTP: the card, its enrolment, a credential, and the vault's aliases (or an error echoing what was sent).
  async function connected() {
    const s = { aliasesFail: false };
    const card: VgsCard = {
      id: 'card_1',
      attributes: {
        pan_alias: 'tok_pan',
        bin: '222269',
        last4: '4582',
        exp_month: 7,
        exp_year: 2027,
        card_brand: 'MASTERCARD',
        cardholder: { name: 'Test Buyer' }
      },
      meta: { owner_wallet: WALLET }
    };
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === AUTH) return Response.json({ access_token: 'tok', expires_in: 1200 });
      if (url.endsWith('/aliases')) {
        return s.aliasesFail
          ? Response.json(
              { error: `bad value ${DPAN} ${DTVV}`, detail: init?.body },
              { status: 400 }
            )
          : Response.json({
              data: [{ aliases: [{ alias: 'tok_n' }] }, { aliases: [{ alias: 'tok_c' }] }]
            });
      }
      if (url.endsWith('/cryptograms')) {
        return Response.json({
          data: {
            attributes: {
              status: 'COMPLETED',
              network_token: DPAN,
              exp_month: 1,
              exp_year: 2030,
              cryptogram: { value: DTVV }
            }
          }
        });
      }
      if (url.endsWith('/agentic-tokens')) {
        return Response.json({
          data: {
            id: 'agt_1',
            attributes: { enrollment: { status: 'ACTIVE' }, cardholder_verification: 'none' }
          }
        });
      }
      if (url.endsWith('/cards/card_1')) return Response.json({ data: card });
      return Response.json({}, { status: 404 });
    }) as typeof fetch;
    const data = new Map<string, string>();
    const kv = new SealedKv(
      {
        get: async (k: string) => data.get(k) ?? null,
        put: async (k: string, v: string) => void data.set(k, v)
      } as unknown as KVNamespace,
      'test-credentials-key'
    );
    const vgs = (clientId: string) =>
      new Vgs({ clientId, clientSecret: 's', vaultId: 'tnt', fetchImpl });
    const cards = new PaymentCards(kv, WALLET, {
      vgs: vgs('backend'),
      collect: vgs('collect'),
      now: () => START.getTime()
    });
    await cards.add('card_1', { email: 'owner@example.com' });
    const t = setup();
    const seen: unknown[] = [];
    t.key.browserPayer = () => ({
      payApproved: async (req) => {
        seen.push(req);
        return { status: 'paid' };
      }
    });
    t.key.cardsFor = () => cards;
    await t.ask({ op: 'register', wallet: WALLET, days: 30, appName: 'Claude' });
    const id = (
      (await t.ask({ op: 'propose', wallet: WALLET, appName: 'Claude', request: PAY })) as {
        value: { actionId: string };
      }
    ).value.actionId;
    return { ...t, s, seen, id };
  }

  // Everything that leaves the approval: replies, stored state and log lines.
  const leaks = (text: string) => text.includes(DPAN) || text.includes(`"${DTVV}"`);

  afterEach(() => {
    resetVgsTokenCache();
    vi.restoreAllMocks();
  });

  it('pays with aliases only, and keeps the token number and code out of replies and storage', async () => {
    const logs = [vi.spyOn(console, 'error'), vi.spyOn(console, 'warn'), vi.spyOn(console, 'log')];
    const t = await connected();
    const decided = await t.ask({ op: 'decide', wallet: WALLET, id: t.id, approve: true });
    await t.key.idle();
    expect(t.seen).toMatchObject([
      { token: { numberAlias: 'tok_n', codeAlias: 'tok_c', last4: '3279' } }
    ]);
    const view = await t.ask({ op: 'action', wallet: WALLET, id: t.id });
    const out = JSON.stringify([decided, view, [...t.storage.data], logs.map((l) => l.mock.calls)]);
    expect(leaks(out)).toBe(false);
  });

  it('stays pending and logs no card data when vaulting the credential fails', async () => {
    const logs = [vi.spyOn(console, 'error'), vi.spyOn(console, 'warn'), vi.spyOn(console, 'log')];
    const t = await connected();
    t.s.aliasesFail = true;
    const decided = await t.ask({ op: 'decide', wallet: WALLET, id: t.id, approve: true });
    expect(decided).toMatchObject({ ok: false, error: { code: 'upstream_unavailable' } });
    const view = await t.ask({ op: 'action', wallet: WALLET, id: t.id });
    expect(view).toMatchObject({ value: { status: 'pending' } });
    const out = JSON.stringify([decided, view, [...t.storage.data], logs.map((l) => l.mock.calls)]);
    expect(leaks(out)).toBe(false);
    expect(t.seen).toEqual([]);
  });
});

describe('AgentKey security codes against the real saved cards', () => {
  const AUTH = 'https://auth.verygoodsecurity.com/auth/realms/vgs/protocol/openid-connect/token';
  const PAY_CVC = {
    op: 'browser_pay',
    checkoutId: 'bco_1',
    browserId: 'cb_1',
    origin: 'https://shop.example',
    url: 'https://shop.example/pay',
    totalMinor: 3650,
    currency: 'USD',
    description: 'A jacket',
    summary: 'Total $36.50',
    storeName: 'Shop',
    paymentHosts: ['pay.example.com'],
    card: { id: 'card_1', brand: 'Mastercard', last4: '4574' },
    cvcRequired: true
  };

  // VGS holding one card, whose attributes a test changes as an update at VGS would.
  async function connected() {
    const card: VgsCard = {
      id: 'card_1',
      attributes: {
        pan_alias: 'tok_pan',
        cvc_alias: 'tok_saved',
        bin: '222269',
        last4: '4574',
        exp_month: 12,
        exp_year: 2027,
        card_brand: 'MASTERCARD',
        cardholder: { name: 'Test Buyer' },
        updated_at: START.toISOString()
      },
      meta: { owner_wallet: WALLET }
    };
    const fetchImpl = (async (input: RequestInfo | URL) =>
      String(input) === AUTH
        ? Response.json({ access_token: 'tok', expires_in: 1200 })
        : String(input).endsWith('/cards/card_1')
          ? Response.json({ data: card })
          : Response.json({}, { status: 404 })) as typeof fetch;
    const data = new Map<string, string>();
    const kv = new SealedKv(
      {
        get: async (k: string) => data.get(k) ?? null,
        put: async (k: string, v: string) => void data.set(k, v)
      } as unknown as KVNamespace,
      'test-credentials-key'
    );
    const vgs = (clientId: string) =>
      new Vgs({ clientId, clientSecret: 's', vaultId: 'tnt', fetchImpl });
    const cards = new PaymentCards(kv, WALLET, {
      vgs: vgs('backend'),
      collect: vgs('collect'),
      cvc: vgs('cvc'),
      now: () => START.getTime()
    });
    await cards.add('card_1');
    const t = setup();
    const seen: unknown[] = [];
    t.key.browserPayer = () => ({
      payApproved: async (req) => {
        seen.push(req);
        return { status: 'paid' };
      }
    });
    t.key.cardsFor = () => cards;
    await t.ask({ op: 'register', wallet: WALLET, days: 30, appName: 'Claude' });
    const propose = async () =>
      (
        (await t.ask({ op: 'propose', wallet: WALLET, appName: 'Claude', request: PAY_CVC })) as {
          value: { actionId: string };
        }
      ).value.actionId;
    // An entry on the approval page: VGS keeps the alias for the same code and moves the update time.
    let entries = 0;
    const typeCode = (alias: string) => {
      entries += 1;
      card.attributes = {
        ...card.attributes,
        cvc_alias: alias,
        updated_at: new Date(START.getTime() + entries * 1000).toISOString()
      };
    };
    const approve = (id: string) =>
      t.ask({ op: 'decide', wallet: WALLET, id, approve: true, cvcEntered: true });
    return { ...t, seen, propose, typeCode, approve };
  }

  afterEach(() => resetVgsTokenCache());

  it('refuses an approval that says a code was entered when none was set at VGS', async () => {
    const t = await connected();
    const id = await t.propose();
    expect(await t.approve(id)).toMatchObject({ ok: false, error: { code: 'invalid_input' } });
    expect(await t.ask({ op: 'action', wallet: WALLET, id })).toMatchObject({
      value: { status: 'pending' }
    });
  });

  it('pays two open approvals on one card only with a code typed for each', async () => {
    const t = await connected();
    const a = await t.propose();
    const b = await t.propose();
    // The owner's real code is the same both times, so VGS gives the same alias.
    t.typeCode('tok_100');
    expect(await t.approve(a)).toMatchObject({ ok: true });
    expect(await t.approve(b)).toMatchObject({ ok: false, error: { code: 'invalid_input' } });
    t.typeCode('tok_100');
    expect(await t.approve(b)).toMatchObject({ ok: true });
    await t.key.idle();
    expect(t.seen).toMatchObject([{ cvc: { alias: 'tok_100' } }, { cvc: { alias: 'tok_100' } }]);
  });

  it('runs once when the same approval is sent twice', async () => {
    const t = await connected();
    const id = await t.propose();
    t.typeCode('tok_typed');
    const [first, second] = await Promise.all([t.approve(id), t.approve(id)]);
    expect([first.ok, second.ok].filter(Boolean)).toHaveLength(1);
    await t.key.idle();
    expect(t.seen).toHaveLength(1);
  });
});
