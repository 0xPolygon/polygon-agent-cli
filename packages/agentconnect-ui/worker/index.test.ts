import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { Env } from './index.ts';

import worker, {
  agentName,
  handleActionsApi,
  handleAgentsApi,
  handleCardsApi,
  handleConnectApi,
  limitRegistration,
  openaiChallenge,
  handleSessionApi
} from './index.ts';
import { issueSession, SESSION_COOKIE } from './owner-session.ts';
import { OwnerSignIn } from './owner-signin.ts';
import { isLocalAgent } from './redirects.ts';
import { SealedKv } from './store.ts';
import { SECRET, WALLET } from './test-helpers.ts';

// A tiny in-memory Workers KV.
function fakeKv() {
  const data = new Map<string, string>();
  const kv = {
    get: async (k: string) => data.get(k) ?? null,
    put: async (k: string, v: string) => void data.set(k, v)
  } as unknown as KVNamespace;
  return { data, kv };
}

const env = (over: Partial<Env> = {}): Env => ({
  ASSETS: {} as Fetcher,
  AGENT_CERT_SECRET: SECRET,
  CREDENTIALS_KEY: 'test-credentials-key',
  ...over
});

beforeEach(() => {
  vi.stubGlobal('fetch', async () => new Response('unexpected fetch', { status: 599 }));
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const req = (method: string, path: string, opts: { body?: unknown } = {}) =>
  new Request(`https://agentconnect.test${path}`, {
    method,
    headers: opts.body ? { 'Content-Type': 'application/json' } : {},
    body: opts.body ? JSON.stringify(opts.body) : undefined
  });

describe('signed in on the site (session cookie)', () => {
  const path = '/api/agents';
  const cookie = async () =>
    `${SESSION_COOKIE}=${await issueSession({ wallet: WALLET, email: 'owner@example.com' }, SECRET)}`;
  const agents = (method: string, c: string, origin?: string) =>
    handleAgentsApi(
      new Request(`https://agentconnect.test${path}${method === 'DELETE' ? '/g1' : ''}`, {
        method,
        headers: { Cookie: c, ...(origin ? { Origin: origin } : {}) }
      }),
      env({
        OAUTH_PROVIDER: {
          listUserGrants: async () => ({ items: [] }),
          revokeGrant: async () => {}
        } as unknown as Env['OAUTH_PROVIDER']
      }),
      `${path}${method === 'DELETE' ? '/g1' : ''}`
    );

  it('accepts the cookie for this site', async () => {
    expect((await agents('GET', await cookie())).status).toBe(200);
    expect((await agents('DELETE', await cookie(), 'https://agentconnect.test')).status).toBe(200);
  });

  it('refuses changes posted from another site', async () => {
    expect((await agents('DELETE', await cookie(), 'https://evil.test')).status).toBe(401);
  });

  it('refuses a tampered cookie', async () => {
    const c = (await cookie()).slice(0, -2) + 'xx';
    expect((await agents('GET', c)).status).toBe(401);
  });

  it('refuses an expired session', async () => {
    const old = await issueSession({ wallet: WALLET, email: null }, SECRET, 1_000);
    expect((await agents('GET', `${SESSION_COOKIE}=${old}`)).status).toBe(401);
  });

  it('signs the owner in to the wallet the sign-in found', async () => {
    vi.spyOn(OwnerSignIn.prototype, 'finishEmail').mockResolvedValue({
      wallet: WALLET,
      email: 'owner@example.com'
    });
    vi.spyOn(OwnerSignIn.prototype, 'forget').mockResolvedValue();
    const res = await handleSessionApi(
      req('POST', '/api/session/email/finish', { body: { c: 'c1', code: '123456' } }),
      env({ OAUTH_KV: fakeKv().kv }),
      '/api/session/email/finish'
    );
    expect(await res.json()).toEqual({ wallet: WALLET, email: 'owner@example.com' });
    expect(res.headers.get('Set-Cookie')).toMatch(new RegExp(`^${SESSION_COOKIE}=os1\\.`));
  });

  it('says to wait when codes were asked for too often', async () => {
    vi.spyOn(OwnerSignIn.prototype, 'startEmail').mockRejectedValue(
      new Error('Too many OTP requests, try again later')
    );
    const res = await handleSessionApi(
      req('POST', '/api/session/email/start', { body: { email: 'owner@example.com' } }),
      env({ OAUTH_KV: fakeKv().kv }),
      '/api/session/email/start'
    );
    expect(res.status).toBe(429);
    expect(await res.json()).toMatchObject({ message: expect.stringContaining('Wait a minute') });
  });

  it('GET /api/session names the wallet; DELETE clears the cookie', async () => {
    const e = env({ OAUTH_KV: fakeKv().kv });
    const c = await cookie();
    const who = await handleSessionApi(
      new Request('https://agentconnect.test/api/session', { headers: { Cookie: c } }),
      e,
      '/api/session'
    );
    expect(await who.json()).toEqual({ wallet: WALLET, email: 'owner@example.com' });

    const none = await handleSessionApi(
      new Request('https://agentconnect.test/api/session'),
      e,
      '/api/session'
    );
    expect(none.status).toBe(401);

    const out = await handleSessionApi(
      new Request('https://agentconnect.test/api/session', { method: 'DELETE' }),
      e,
      '/api/session'
    );
    expect(out.headers.get('Set-Cookie')).toMatch(
      new RegExp(`^${SESSION_COOKIE}=;.*HttpOnly.*Max-Age=0.*Secure`)
    );
  });
});

describe('without a certificate secret', () => {
  it('answers 503', async () => {
    const res = await handleSessionApi(
      req('GET', '/api/session'),
      env({ AGENT_CERT_SECRET: undefined, OAUTH_KV: fakeKv().kv }),
      '/api/session'
    );
    expect(res.status).toBe(503);
  });
});

describe('connecting an agent (consent)', () => {
  const ORIGIN = 'https://agentconnect.test';
  const authRequest = {
    responseType: 'code',
    clientId: 'cli_1',
    redirectUri: 'http://localhost:9999/callback',
    scope: ['wallet'],
    state: 'st_1',
    codeChallenge: 'x',
    codeChallengeMethod: 'S256'
  };
  const cookie = async () =>
    `${SESSION_COOKIE}=${await issueSession({ wallet: WALLET, email: 'owner@example.com' }, SECRET)}`;

  function setup() {
    const oauthKv = fakeKv();
    const completed: unknown[] = [];
    const revoked: [string, string][] = [];
    const grants = [
      {
        id: 'g1',
        clientId: 'cli_1',
        userId: WALLET,
        scope: ['wallet'],
        metadata: { clientName: 'Claude Code' },
        createdAt: 100
      },
      {
        id: 'g2',
        clientId: 'cli_2',
        userId: WALLET,
        scope: ['wallet'],
        metadata: {},
        createdAt: 200
      }
    ];
    const provider = {
      completeAuthorization: async (o: unknown) => {
        completed.push(o);
        return { redirectTo: 'http://localhost:9999/callback?code=abc&state=st_1' };
      },
      listUserGrants: async (userId: string) => ({
        items: grants.filter((g) => g.userId === userId)
      }),
      revokeGrant: async (id: string, userId: string) => {
        revoked.push([id, userId]);
      }
    };
    const e = env({
      OAUTH_KV: oauthKv.kv,
      OAUTH_PROVIDER: provider as unknown as Env['OAUTH_PROVIDER']
    });
    const signIn = new OwnerSignIn(new SealedKv(oauthKv.kv, 'test-credentials-key'), 'pk_test');
    return { e, signIn, completed, revoked };
  }
  const call = (
    e: Env,
    method: string,
    path: string,
    opts: { cookie?: string; body?: unknown } = {}
  ) =>
    handleConnectApi(
      new Request(`${ORIGIN}${path}`, {
        method,
        headers: {
          ...(opts.cookie ? { Cookie: opts.cookie } : {}),
          ...(opts.body ? { 'Content-Type': 'application/json', Origin: ORIGIN } : {})
        },
        body: opts.body ? JSON.stringify(opts.body) : undefined
      }),
      e,
      new URL(`${ORIGIN}${path}`).pathname
    );

  it('asks a signed-out owner to sign in', async () => {
    const { e, signIn } = setup();
    const c = await signIn.create({ authRequest: authRequest as never, clientName: 'Claude Code' });
    const res = await call(e, 'GET', `/api/connect?c=${c}`);
    expect(await res.json()).toEqual({
      clientName: 'Claude Code',
      signedIn: false,
      localAgent: true,
      redirectHost: null,
      asksEachTime: false
    });
  });

  it('refuses to allow before sign-in', async () => {
    const { e, signIn, completed } = setup();
    const c = await signIn.create({ authRequest: authRequest as never, clientName: 'Claude Code' });
    const res = await call(e, 'POST', '/api/connect/decide', { body: { c, allow: true } });
    expect(res.status).toBe(400);
    expect(completed).toHaveLength(0);
  });

  it('skips sign-in for an owner signed in on the site', async () => {
    const { e, signIn, completed } = setup();
    const c = await signIn.create({ authRequest: authRequest as never, clientName: 'Claude Code' });
    const res = await call(e, 'GET', `/api/connect?c=${c}`, { cookie: await cookie() });
    expect(await res.json()).toEqual({
      clientName: 'Claude Code',
      signedIn: true,
      email: 'owner@example.com',
      localAgent: true,
      redirectHost: null,
      asksEachTime: false
    });
    const allow = await call(e, 'POST', '/api/connect/decide', {
      cookie: await cookie(),
      body: { c, allow: true }
    });
    expect(await allow.json()).toEqual({
      redirectTo: 'http://localhost:9999/callback?code=abc&state=st_1'
    });
    expect(completed[0]).toMatchObject({
      userId: WALLET,
      props: { wallet: WALLET, profile: 'standard' },
      metadata: { profile: 'standard' }
    });
  });

  it("won't let anyone but the signed-in browser allow, even with the request's id", async () => {
    const { e, signIn, completed } = setup();
    const c = await signIn.create({ authRequest: authRequest as never, clientName: 'Claude Code' });
    // The owner opens the link; whoever started the request knows c.
    await call(e, 'GET', `/api/connect?c=${c}`, { cookie: await cookie() });
    const bare = await call(e, 'POST', '/api/connect/decide', { body: { c, allow: true } });
    expect(bare.status).toBe(401);
    const other = `${SESSION_COOKIE}=${await issueSession({ wallet: '0x' + '1'.repeat(40), email: null }, SECRET)}`;
    const theirs = await call(e, 'POST', '/api/connect/decide', {
      cookie: other,
      body: { c, allow: true }
    });
    expect(theirs.status).toBe(401);
    expect(completed).toHaveLength(0);
    // The owner can still decide.
    const mine = await call(e, 'POST', '/api/connect/decide', {
      cookie: await cookie(),
      body: { c, allow: true }
    });
    expect(mine.status).toBe(200);
    expect(completed).toHaveLength(1);
  });

  it('shows who signed in only to the browser that did', async () => {
    const { e, signIn } = setup();
    const c = await signIn.create({ authRequest: authRequest as never, clientName: 'Claude Code' });
    await signIn.markSignedIn(c, { wallet: WALLET, email: 'owner@example.com' });
    const bare = (await (await call(e, 'GET', `/api/connect?c=${c}`)).json()) as object;
    expect(bare).toMatchObject({ signedIn: false });
    expect(bare).not.toHaveProperty('email');
    const mine = await call(e, 'GET', `/api/connect?c=${c}`, { cookie: await cookie() });
    expect(await mine.json()).toMatchObject({ signedIn: true, email: 'owner@example.com' });
  });

  it('gives a client mapped to a profile that profile, for the life of the connection', async () => {
    const { e, signIn, completed } = setup();
    e.MCP_CLIENT_PROFILES = JSON.stringify({ cli_1: 'muse' });
    const c = await signIn.create({ authRequest: authRequest as never, clientName: 'Muse' });
    await call(e, 'GET', `/api/connect?c=${c}`, { cookie: await cookie() });
    await call(e, 'POST', '/api/connect/decide', {
      cookie: await cookie(),
      body: { c, allow: true }
    });
    expect(completed[0]).toMatchObject({ props: { profile: 'muse' } });
  });

  it("sends the agent back with access_denied on Don't allow", async () => {
    const { e, signIn, completed } = setup();
    const c = await signIn.create({ authRequest: authRequest as never, clientName: 'Claude Code' });
    await call(e, 'GET', `/api/connect?c=${c}`, { cookie: await cookie() });
    const res = await call(e, 'POST', '/api/connect/decide', {
      cookie: await cookie(),
      body: { c, allow: false }
    });
    const { redirectTo } = (await res.json()) as { redirectTo: string };
    const back = new URL(redirectTo);
    expect(back.origin + back.pathname).toBe('http://localhost:9999/callback');
    expect(back.searchParams.get('error')).toBe('access_denied');
    expect(back.searchParams.get('state')).toBe('st_1');
    expect(back.searchParams.get('iss')).toBe(ORIGIN);
    expect(completed).toHaveLength(0);
  });

  // A stand-in for the connections' Durable Objects: records what each was asked.
  const agentKeys = (answer: object = { ok: true, value: { revoked: true } }) => {
    const asked: { name: string; body: unknown }[] = [];
    const ns = {
      idFromName: (name: string) => name,
      get: (name: string) => ({
        fetch: async (_url: string, init: { body: string }) => {
          asked.push({ name, body: JSON.parse(init.body) });
          return Response.json(answer);
        }
      })
    } as unknown as DurableObjectNamespace;
    return { ns, asked };
  };

  it('has the owner sign in on the page to approve an allowance, even when signed in on the site', async () => {
    const { e, signIn } = setup();
    e.AGENT_KEYS = agentKeys().ns;
    const c = await signIn.create({ authRequest: authRequest as never, clientName: 'Claude Code' });
    const res = await call(e, 'GET', `/api/connect?c=${c}`, { cookie: await cookie() });
    expect(await res.json()).toEqual({
      clientName: 'Claude Code',
      signedIn: false,
      spending: true,
      localAgent: true,
      redirectHost: null,
      asksEachTime: false
    });
  });

  it("won't set up an allowance without the owner signed in on this page", async () => {
    const { e, signIn, completed } = setup();
    e.AGENT_KEYS = agentKeys().ns;
    const c = await signIn.create({ authRequest: authRequest as never, clientName: 'Claude Code' });
    // Signed in on the site only: no OMS session kept for the decision.
    await signIn.markSignedIn(c, { wallet: WALLET, email: 'owner@example.com' });
    const res = await call(e, 'POST', '/api/connect/decide', {
      cookie: await cookie(),
      body: { c, allow: true, allowanceUsd: 100, days: 30 }
    });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { message: string }).message).toMatch(/Sign in again/);
    expect(completed).toHaveLength(0);
  });

  it('asks ChatGPT connections for a spending limit too', async () => {
    const { e, signIn } = setup();
    e.AGENT_KEYS = agentKeys().ns;
    const chatgpt = {
      ...authRequest,
      redirectUri: 'https://chatgpt.com/connector_platform_oauth_redirect'
    };
    const c = await signIn.create({ authRequest: chatgpt as never, clientName: 'ChatGPT' });
    const res = await call(e, 'GET', `/api/connect?c=${c}`, { cookie: await cookie() });
    expect(await res.json()).toEqual({
      clientName: 'ChatGPT',
      signedIn: false,
      spending: true,
      localAgent: false,
      redirectHost: 'chatgpt.com',
      asksEachTime: true
    });
  });

  it('asks the owner for a spending limit for Muse, like any client that moves money', async () => {
    const { e, signIn } = setup();
    e.AGENT_KEYS = agentKeys().ns;
    e.MCP_CLIENT_PROFILES = JSON.stringify({ cli_1: 'muse' });
    const c = await signIn.create({ authRequest: authRequest as never, clientName: 'Muse' });
    const res = await call(e, 'GET', `/api/connect?c=${c}`, { cookie: await cookie() });
    expect(await res.json()).toHaveProperty('spending');
  });

  describe('disconnecting an app that has a key', () => {
    const disconnect = async (keys?: DurableObjectNamespace) => {
      const { e, revoked } = setup();
      e.AGENT_KEYS = keys;
      const provider = e.OAUTH_PROVIDER as unknown as {
        listUserGrants: (u: string) => Promise<{ items: { id: string; metadata: unknown }[] }>;
      };
      const list = provider.listUserGrants.bind(provider);
      provider.listUserGrants = async (u) => {
        const page = await list(u);
        return {
          items: page.items.map((g) => (g.id === 'g1' ? { ...g, metadata: { keyId: 'k1' } } : g))
        };
      };
      const res = await handleAgentsApi(
        new Request(`${ORIGIN}/api/agents/g1`, {
          method: 'DELETE',
          headers: { Cookie: await cookie(), Origin: ORIGIN }
        }),
        e,
        '/api/agents/g1'
      );
      return { status: res.status, revoked };
    };

    it('revokes the key and the grant', async () => {
      const keys = agentKeys();
      expect(await disconnect(keys.ns)).toEqual({ status: 200, revoked: [['g1', WALLET]] });
      expect(keys.asked).toEqual([{ name: 'k1', body: { op: 'revoke', wallet: WALLET } }]);
    });

    it('keeps the app listed when its key could not be revoked', async () => {
      const failed = { ok: false, error: { code: 'upstream_error', error: 'down' } };
      expect(await disconnect(agentKeys(failed).ns)).toEqual({ status: 500, revoked: [] });
      expect(await disconnect(undefined)).toEqual({ status: 500, revoked: [] });
      const refused = { ok: true, value: { revoked: false } };
      expect(await disconnect(agentKeys(refused).ns)).toEqual({ status: 500, revoked: [] });
    });

    it('finishes a disconnect whose key is already gone', async () => {
      const gone = { ok: false, error: { code: 'not_connected', error: 'gone' } };
      expect(await disconnect(agentKeys(gone).ns)).toMatchObject({ status: 200 });
    });
  });

  it('lists connected agents for the signed-in owner, newest first, and disconnects one', async () => {
    const { e, revoked } = setup();
    const c = await cookie();
    const list = await handleAgentsApi(
      new Request(`${ORIGIN}/api/agents`, { headers: { Cookie: c } }),
      e,
      '/api/agents'
    );
    expect(await list.json()).toEqual({
      agents: [
        { id: 'g2', name: 'An agent', connectedAt: 200 },
        { id: 'g1', name: 'Claude Code', connectedAt: 100 }
      ]
    });
    const del = await handleAgentsApi(
      new Request(`${ORIGIN}/api/agents/g1`, {
        method: 'DELETE',
        headers: { Cookie: c, Origin: ORIGIN }
      }),
      e,
      '/api/agents/g1'
    );
    expect(del.status).toBe(200);
    expect(revoked).toEqual([['g1', WALLET]]);
  });

  it('keeps the agent list from anyone not signed in, and from other sites', async () => {
    const { e, revoked } = setup();
    const signedOut = await handleAgentsApi(new Request(`${ORIGIN}/api/agents`), e, '/api/agents');
    expect(signedOut.status).toBe(401);
    const crossSite = await handleAgentsApi(
      new Request(`${ORIGIN}/api/agents/g1`, {
        method: 'DELETE',
        headers: { Cookie: await cookie(), Origin: 'https://evil.test' }
      }),
      e,
      '/api/agents/g1'
    );
    expect(crossSite.status).toBe(401);
    expect(revoked).toHaveLength(0);
  });
});

describe('openaiChallenge', () => {
  it('serves the portal token as plain text, and nothing until one is set', async () => {
    const res = openaiChallenge(env({ OPENAI_APPS_CHALLENGE: 'tok_123' }));
    expect(res.headers.get('Content-Type')).toBe('text/plain');
    expect(await res.text()).toBe('tok_123');
    expect(openaiChallenge(env()).status).toBe(404);
    expect(openaiChallenge(env({ OPENAI_APPS_CHALLENGE: '' })).status).toBe(404);
  });
});

describe('two sites on one worker', () => {
  // A KV close enough for the OAuth provider's client records.
  function oauthKv() {
    const data = new Map<string, string>();
    return {
      get: async (k: string, o?: unknown) => {
        const v = data.get(k) ?? null;
        const type = typeof o === 'string' ? o : (o as { type?: string } | undefined)?.type;
        return v !== null && type === 'json' ? JSON.parse(v) : v;
      },
      put: async (k: string, v: string) => void data.set(k, v),
      delete: async (k: string) => void data.delete(k),
      list: async () => ({ keys: [], list_complete: true, cursor: '' })
    } as unknown as KVNamespace;
  }

  it("checks each site's own /mcp as the resource, whichever site is served first", async () => {
    const e = env({ OAUTH_KV: oauthKv() });
    const ctx = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext;
    const run = (url: string, init?: RequestInit) => worker.fetch(new Request(url, init), e, ctx);
    // The other site serves a page first in this worker.
    await run('https://agentconnect.test/api/session');
    const reg = await run('https://agents.test/oauth/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_name: 'ChatGPT',
        redirect_uris: ['https://chatgpt.com/connector_platform_oauth_redirect'],
        token_endpoint_auth_method: 'none'
      })
    });
    const { client_id } = (await reg.json()) as { client_id: string };
    const q = new URLSearchParams({
      response_type: 'code',
      client_id,
      redirect_uri: 'https://chatgpt.com/connector_platform_oauth_redirect',
      scope: 'wallet',
      code_challenge: 'OIbNgrQwU-SMwjZFUyxdGdcjOAFm_3x6NhdvH0ZbkjY',
      code_challenge_method: 'S256',
      state: 's1',
      resource: 'https://agents.test/mcp'
    });
    const res = await run(`https://agents.test/authorize?${q}`);
    expect(res.status).toBe(302);
    expect(res.headers.get('Location')).toMatch(/^https:\/\/agents\.test\/connect\?c=/);
  });

  it('sends a bad resource back to the client as an error, not a crash', async () => {
    const e = env({ OAUTH_KV: oauthKv() });
    const ctx = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext;
    const run = (url: string, init?: RequestInit) => worker.fetch(new Request(url, init), e, ctx);
    const reg = await run('https://agents.test/oauth/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        redirect_uris: ['https://chatgpt.com/connector_platform_oauth_redirect'],
        token_endpoint_auth_method: 'none'
      })
    });
    const { client_id } = (await reg.json()) as { client_id: string };
    const res = await run(
      `https://agents.test/authorize?response_type=code&client_id=${client_id}&redirect_uri=https%3A%2F%2Fchatgpt.com%2Fconnector_platform_oauth_redirect&code_challenge=OIbNgrQwU-SMwjZFUyxdGdcjOAFm_3x6NhdvH0ZbkjY&code_challenge_method=S256&state=s1&resource=https%3A%2F%2Felsewhere.test%2Fmcp`
    );
    expect(res.status).toBe(302);
    const back = new URL(res.headers.get('Location')!);
    expect(back.searchParams.get('error')).toBe('invalid_target');
    expect(back.searchParams.get('iss')).toBe('https://agents.test');
    expect((await run('https://agents.test/authorize')).status).toBe(400);
  });
});

describe('/.well-known', () => {
  it("answers 404 for metadata we don't serve, not the SPA's page", async () => {
    const spa = { fetch: async () => new Response('<!doctype html>', { status: 200 }) };
    for (const path of [
      '/.well-known/openid-configuration',
      '/.well-known/oauth-authorization-server/mcp'
    ]) {
      const res = await worker.fetch(
        new Request(`https://agentconnect.test${path}`),
        env({ ASSETS: spa as unknown as Fetcher }),
        {} as ExecutionContext
      );
      expect(res.status).toBe(404);
    }
  });
});

describe('agentName', () => {
  it('drops the server label MCP clients add', () => {
    expect(agentName('Claude Code (polygon-wallet)')).toBe('Claude Code');
    expect(agentName('Muse')).toBe('Muse');
    expect(agentName('')).toBe('An agent');
    expect(agentName('(polygon-wallet)')).toBe('An agent');
  });
});

describe('MCP client registration', () => {
  const register = (ip: string, method = 'POST') =>
    new Request('https://agentconnect.test/oauth/register', {
      method,
      headers: { 'CF-Connecting-IP': ip }
    });
  // Like the Workers binding: a fixed number of calls per key.
  const limiter = (max: number) => {
    const seen = new Map<string, number>();
    return {
      limit: async ({ key }: { key: string }) => {
        seen.set(key, (seen.get(key) ?? 0) + 1);
        return { success: seen.get(key)! <= max };
      }
    };
  };

  it('caps registrations from one address', async () => {
    const e = env({ REGISTER_LIMITER: limiter(2) });
    expect(await limitRegistration(register('1.1.1.1'), e)).toBeNull();
    expect(await limitRegistration(register('1.1.1.1'), e)).toBeNull();
    const third = await limitRegistration(register('1.1.1.1'), e);
    expect(third?.status).toBe(429);
    expect(third?.headers.get('Retry-After')).toBe('60');
    expect(await limitRegistration(register('2.2.2.2'), e)).toBeNull();
  });

  it('leaves other routes alone', async () => {
    const e = env({ REGISTER_LIMITER: limiter(0) });
    expect(await limitRegistration(register('1.1.1.1', 'GET'), e)).toBeNull();
    const token = new Request('https://agentconnect.test/oauth/token', { method: 'POST' });
    expect(await limitRegistration(token, e)).toBeNull();
  });
});

describe('isLocalAgent', () => {
  it('is true for a callback on this machine or an app link', () => {
    expect(isLocalAgent('http://localhost:9999/callback')).toBe(true);
    expect(isLocalAgent('http://127.0.0.1:53682/cb')).toBe(true);
    expect(isLocalAgent('http://[::1]:8080/cb')).toBe(true);
    expect(isLocalAgent('cursor://anysphere.cursor-retrieval/oauth/callback')).toBe(true);
    expect(isLocalAgent('https://claude.ai/api/mcp/auth_callback')).toBe(false);
    expect(isLocalAgent('http://localhost.evil.com/cb')).toBe(false);
    expect(isLocalAgent('not a url')).toBe(false);
  });
});

describe('malformed request bodies', () => {
  const ORIGIN = 'https://agentconnect.test';
  const post = (path: string, body: string, cookie?: string) =>
    new Request(`${ORIGIN}${path}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: ORIGIN,
        ...(cookie ? { Cookie: cookie } : {})
      },
      body
    });
  const e = () =>
    env({ OAUTH_KV: fakeKv().kv, OAUTH_PROVIDER: {} as unknown as Env['OAUTH_PROVIDER'] });
  const refused = async (res: Response, message: string) => {
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'invalid_request', message });
  };

  it('connect: a missing field is named, as before', async () => {
    const path = '/api/connect/email/start';
    await refused(await handleConnectApi(post(path, '{}'), e(), path), 'email is required');
  });

  it('connect: a decision that is not a boolean is refused, not read as a denial', async () => {
    const path = '/api/connect/decide';
    await refused(
      await handleConnectApi(post(path, JSON.stringify({ allow: 'yes' })), e(), path),
      'allow must be a boolean'
    );
  });

  it('connect: an allowance that is not a number is named', async () => {
    const path = '/api/connect/decide';
    await refused(
      await handleConnectApi(
        post(path, JSON.stringify({ allow: true, allowanceUsd: '50' })),
        e(),
        path
      ),
      'allowanceUsd must be a number'
    );
  });

  it('connect: a null id is treated as missing, so the sign-in is reported expired', async () => {
    const path = '/api/connect/google/start';
    await refused(
      await handleConnectApi(post(path, JSON.stringify({ c: null })), e(), path),
      'This sign-in expired. Start again.'
    );
  });

  it('connect: a body that is not an object is a 400, not a crash', async () => {
    const path = '/api/connect/google/finish';
    await refused(
      await handleConnectApi(post(path, 'null'), e(), path),
      'Request body must be a JSON object'
    );
  });

  it('session: a missing code is named', async () => {
    const path = '/api/session/email/finish';
    await refused(
      await handleSessionApi(post(path, JSON.stringify({ c: 'x' })), e(), path),
      'code is required'
    );
  });

  it('session: an array body is refused', async () => {
    const path = '/api/session/email/start';
    await refused(
      await handleSessionApi(post(path, '[]'), e(), path),
      'Request body must be a JSON object'
    );
  });

  describe('approval page', () => {
    const KEY = 'a'.repeat(32);
    const ACTION = 'b'.repeat(24);
    const keys = {
      idFromName: (n: string) => n,
      get: () => ({ fetch: async () => Response.json({ ok: true, value: {} }) })
    } as unknown as DurableObjectNamespace;
    const withKeys = () => env({ OAUTH_KV: fakeKv().kv, AGENT_KEYS: keys });

    it('sign-in start: a missing email is named', async () => {
      const path = `/api/actions/${KEY}/${ACTION}/signin/email/start`;
      await refused(
        await handleActionsApi(post(path, '{}'), withKeys(), path),
        'email is required'
      );
    });

    it('answering: an approval that is not a boolean is refused', async () => {
      const path = `/api/actions/${KEY}/${ACTION}`;
      const cookie = `${SESSION_COOKIE}=${await issueSession({ wallet: WALLET, email: null }, SECRET)}`;
      const res = await handleActionsApi(
        post(path, JSON.stringify({ approve: 'yes' }), cookie),
        withKeys(),
        path
      );
      await refused(res, 'approve must be a boolean');
    });

    const asOwner = async () =>
      `${SESSION_COOKIE}=${await issueSession({ wallet: WALLET, email: null }, SECRET)}`;

    it('code token: needs the signed-in owner and POST', async () => {
      const path = `/api/actions/${KEY}/${ACTION}/cvc-token`;
      const anon = await handleActionsApi(post(path, '{}'), withKeys(), path);
      expect(anon.status).toBe(401);
      const get = await handleActionsApi(
        new Request(`https://agentconnect.test${path}`, { headers: { Cookie: await asOwner() } }),
        withKeys(),
        path
      );
      expect(get.status).toBe(405);
    });

    it("code token: another wallet's connection reads as not found", async () => {
      const path = `/api/actions/${KEY}/${ACTION}/cvc-token`;
      const other = {
        idFromName: (n: string) => n,
        get: () => ({
          fetch: async () =>
            Response.json({ ok: false, error: { error: 'x', code: 'not_connected' } })
        })
      } as unknown as DurableObjectNamespace;
      const res = await handleActionsApi(
        post(path, '{}', await asOwner()),
        env({ OAUTH_KV: fakeKv().kv, AGENT_KEYS: other }),
        path
      );
      expect(res.status).toBe(404);
    });

    it('reading a request that needs a code adds the vault its field saves to', async () => {
      const path = `/api/actions/${KEY}/${ACTION}`;
      const asks = {
        idFromName: (n: string) => n,
        get: () => ({
          fetch: async () =>
            Response.json({ ok: true, value: { status: 'pending', cvc: { cardId: 'card_1' } } })
        })
      } as unknown as DurableObjectNamespace;
      const res = await handleActionsApi(
        new Request(`https://agentconnect.test${path}`, { headers: { Cookie: await asOwner() } }),
        env({ OAUTH_KV: fakeKv().kv, AGENT_KEYS: asks, VGS_VAULT_ID: 'tnt1' }),
        path
      );
      expect(await res.json()).toMatchObject({
        cvc: { cardId: 'card_1', collect: { vaultId: 'tnt1', environment: 'sandbox' } }
      });
    });
  });
});

describe('saved cards API', () => {
  const ORIGIN = 'https://agentconnect.test';
  const cardsEnv = (over: Partial<Env> = {}) =>
    env({
      OAUTH_KV: fakeKv().kv,
      VGS_VAULT_ID: 'tnt',
      VGS_CLIENT_ID: 'backend',
      VGS_CLIENT_SECRET: 's',
      VGS_COLLECT_CLIENT_ID: 'collect',
      VGS_COLLECT_CLIENT_SECRET: 's',
      ...over
    });
  const call = async (
    method: string,
    path: string,
    opts: { cookie?: boolean; origin?: string; body?: unknown; env?: Env } = {}
  ) =>
    handleCardsApi(
      new Request(`${ORIGIN}${path}`, {
        method,
        headers: {
          ...(opts.cookie === false
            ? {}
            : {
                Cookie: `${SESSION_COOKIE}=${await issueSession({ wallet: WALLET, email: null }, SECRET)}`
              }),
          ...(opts.origin ? { Origin: opts.origin } : {})
        },
        body: opts.body === undefined ? undefined : JSON.stringify(opts.body)
      }),
      opts.env ?? cardsEnv(),
      path
    );

  it('is off, with the same answer for everyone, until the create-only account is set', async () => {
    const e = cardsEnv({ VGS_COLLECT_CLIENT_SECRET: undefined });
    expect(await (await call('GET', '/api/cards', { env: e })).json()).toMatchObject({
      error: 'cards_unavailable'
    });
    expect((await call('GET', '/api/cards', { env: e, cookie: false })).status).toBe(503);
  });

  it('answers only the signed-in owner, and only for changes from this site', async () => {
    expect((await call('GET', '/api/cards', { cookie: false })).status).toBe(401);
    const fromElsewhere = await call('POST', '/api/cards', {
      origin: 'https://evil.test',
      body: { cardId: 'card_1234' }
    });
    expect(fromElsewhere.status).toBe(401);
  });

  it('refuses a body that carries anything but the card id, before asking VGS', async () => {
    const fetchSpy = vi.fn(async () => new Response('unexpected', { status: 599 }));
    vi.stubGlobal('fetch', fetchSpy);
    const res = await call('POST', '/api/cards', {
      origin: ORIGIN,
      body: { cardId: 'card_1234', pan: '4111111111111111' }
    });
    expect(res.status).toBe(400);
    expect(JSON.stringify(await res.json())).not.toContain('4111');
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  describe('changing saved cards', () => {
    const AUTH = 'https://auth.verygoodsecurity.com/auth/realms/vgs/protocol/openid-connect/token';
    const vgs = (deletes: string[]) =>
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url === AUTH) return Response.json({ access_token: 'tok', expires_in: 1200 });
        const id = decodeURIComponent(url.split('/cards/')[1] ?? '');
        if (init?.method === 'DELETE') {
          deletes.push(id);
          return new Response(null, { status: 204 });
        }
        return Response.json({
          data: {
            id,
            attributes: {
              pan_alias: `tok_${id}`,
              bin: '411111',
              last4: '1111',
              exp_month: 12,
              exp_year: 2090,
              cardholder: { name: 'Test Shopper' }
            },
            meta: { owner_wallet: WALLET }
          }
        });
      });

    async function withTwoCards() {
      const deletes: string[] = [];
      vi.stubGlobal('fetch', vgs(deletes));
      const e = cardsEnv();
      for (const cardId of ['card_aaaa', 'card_bbbb']) {
        const res = await call('POST', '/api/cards', { env: e, origin: ORIGIN, body: { cardId } });
        expect(res.status).toBe(201);
      }
      return { e, deletes };
    }

    afterEach(() => vi.unstubAllGlobals());

    it('changes the default, and answers 404 for a card the owner does not have', async () => {
      const { e } = await withTwoCards();
      const res = await call('PATCH', '/api/cards/card_bbbb', {
        env: e,
        origin: ORIGIN,
        body: { default: true }
      });
      const body = (await res.json()) as { cards: { id: string; default: boolean }[] };
      expect(body.cards.map((c) => [c.id, c.default])).toEqual([
        ['card_aaaa', false],
        ['card_bbbb', true]
      ]);
      const missing = await call('PATCH', '/api/cards/card_zzzz', {
        env: e,
        origin: ORIGIN,
        body: { default: true }
      });
      expect(missing.status).toBe(404);
    });

    it('removes a card, deleting it at VGS, and refuses a removal from another site', async () => {
      const { e, deletes } = await withTwoCards();
      const elsewhere = await call('DELETE', '/api/cards/card_aaaa', {
        env: e,
        origin: 'https://evil.test'
      });
      expect(elsewhere.status).toBe(401);
      expect(deletes).toEqual([]);
      const res = await call('DELETE', '/api/cards/card_aaaa', { env: e, origin: ORIGIN });
      const body = (await res.json()) as { cards: { id: string; default: boolean }[] };
      expect(body.cards.map((c) => [c.id, c.default])).toEqual([['card_bbbb', true]]);
      expect(deletes).toEqual(['card_aaaa']);
    });

    it('answers 404, not 500, for a malformed escape in the card id', async () => {
      const { e } = await withTwoCards();
      const res = await call('DELETE', '/api/cards/%E0%A4%A', { env: e, origin: ORIGIN });
      expect(res.status).toBe(404);
    });

    it('hands the add-card form a token, and only to a signed-in owner from this site', async () => {
      vi.stubGlobal('fetch', vgs([]));
      expect(
        (await call('POST', '/api/cards/token', { cookie: false, origin: ORIGIN })).status
      ).toBe(401);
      const res = await call('POST', '/api/cards/token', { origin: ORIGIN });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ accessToken: 'tok', expiresIn: 1200 });
    });

    it('is off when the add-card account is the backend account', async () => {
      const e = cardsEnv({ VGS_COLLECT_CLIENT_ID: 'backend' });
      expect((await call('GET', '/api/cards', { env: e })).status).toBe(503);
    });
  });

  it('lists an owner with no cards, with what the add-card form needs', async () => {
    const res = await call('GET', '/api/cards');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      cards: [],
      collect: { vaultId: 'tnt', environment: 'sandbox' }
    });
  });
});
