import { describe, expect, it } from 'vitest';

import type { RemoteAccessClient } from '@polygonlabs/oms-wallet';

import type { KeyRecord, KeyResponse, KeyStorage } from './agent-key.ts';

import { AgentKey } from './agent-key.ts';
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

  it('refuses a bundle of 1 or 6 steps and saves nothing for the owner', async () => {
    const { storage, ask } = setup();
    await ask({ op: 'register', wallet: WALLET, days: 30, appName: 'Claude' });
    const step = { op: 'pay_service', url: 'https://service.x402.test/data', maxUsd: 1 };
    const bundle = (count: number) =>
      ask({
        op: 'propose_bundle',
        wallet: WALLET,
        appName: 'Claude',
        steps: Array.from({ length: count }, () => step)
      });
    const before = storage.data.size;
    for (const count of [1, 6]) {
      expect(await bundle(count)).toMatchObject({ ok: false, error: { code: 'invalid_input' } });
    }
    expect(storage.data.size).toBe(before);
    // The same step is fine at both ends of the range, so only the count was refused.
    for (const count of [2, 5]) {
      expect(await bundle(count)).toMatchObject({ ok: true, value: { status: 'pending' } });
    }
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
