import { getOAuthApi } from '@cloudflare/workers-oauth-provider';
import { env, exports } from 'cloudflare:workers';
import { beforeEach, describe, expect, it } from 'vitest';

import { issueSession, SESSION_COOKIE } from './owner-session.ts';
import { OwnerSignIn } from './owner-signin.ts';
import { SealedKv } from './store.ts';

const SITE = 'https://agentconnect.test';
const WALLET = `0x${'ab'.repeat(20)}`;
const KEY_ID = 'a'.repeat(32);
const TEST_PUBLISHABLE_KEY = 'pk_sdbx_testproject_testkey';

const control = (path: string, init?: RequestInit) =>
  fetch(`https://fake-control.test${path}`, init);

async function sessionCookie(wallet = WALLET) {
  const token = await issueSession({ wallet, email: null }, env.AGENT_CERT_SECRET);
  return `${SESSION_COOKIE}=${token}`;
}

async function keyOp(body: Record<string, unknown>) {
  const stub = env.AGENT_KEYS.get(env.AGENT_KEYS.idFromName(KEY_ID));
  const res = await stub.fetch('https://agent-key/', {
    method: 'POST',
    body: JSON.stringify(body)
  });
  return (await res.json()) as { ok: boolean; value?: Record<string, unknown> };
}

beforeEach(async () => {
  await control('/reset', { method: 'POST' });
});

describe('worker routes in the Workers runtime', { timeout: 30_000 }, () => {
  it('serves OAuth metadata without any outbound call', async () => {
    const res = await exports.default.fetch(`${SITE}/.well-known/oauth-authorization-server`);
    expect(res.status).equal(200);
    expect(await res.json()).property('authorization_endpoint', `${SITE}/authorize`);
    expect(await (await control('/log')).json()).deep.equal([]);
  });

  it("refuses unknown hosts in the test runtime's outbound handler", async () => {
    expect((await fetch('https://unlisted.test/')).status).equal(599);
    const log = (await (await control('/log')).json()) as { host: string; faked: boolean }[];
    expect(log.map((c) => [c.host, c.faked])).deep.equal([['unlisted.test', false]]);
  });

  it('lets only the signed-in owner, from this site, answer an approval', async () => {
    await keyOp({ op: 'register', wallet: WALLET, days: 1, appName: 'tests' });
    const proposed = await keyOp({
      op: 'propose',
      wallet: WALLET,
      appName: 'tests',
      request: { op: 'pay_service', url: 'https://service.x402.test/data', maxUsd: 1 }
    });
    const url = `${SITE}/api/actions/${KEY_ID}/${proposed.value?.actionId}`;
    const pending = async () =>
      (await keyOp({ op: 'action', wallet: WALLET, id: String(proposed.value?.actionId) })).value;
    const cookie = await sessionCookie();
    const decline = JSON.stringify({ approve: false });

    expect((await exports.default.fetch(url)).status).equal(401);
    expect((await exports.default.fetch(url, { method: 'POST', body: decline })).status).equal(401);
    expect(await pending()).property('status', 'pending');

    const view = await exports.default.fetch(url, { headers: { cookie } });
    expect(view.status).equal(200);
    expect(await view.json()).property('status', 'pending');

    const noOrigin = await exports.default.fetch(url, {
      method: 'POST',
      headers: { cookie },
      body: decline
    });
    expect(noOrigin.status).equal(401);
    expect(await pending()).property('status', 'pending');

    const otherSite = await exports.default.fetch(url, {
      method: 'POST',
      headers: { cookie, origin: 'https://elsewhere.test' },
      body: decline
    });
    expect(otherSite.status).equal(401);
    expect(await pending()).property('status', 'pending');

    const done = await exports.default.fetch(url, {
      method: 'POST',
      headers: { cookie, origin: SITE },
      body: decline
    });
    expect(done.status).equal(200);
    expect(await done.json()).property('status', 'declined');
  });

  it('ends the session on sign-out, so a copy of its cookie stops working', async () => {
    const signedOut = await issueSession(
      { wallet: WALLET, email: 'a@x.test' },
      env.AGENT_CERT_SECRET
    );
    const other = await issueSession({ wallet: WALLET, email: 'b@x.test' }, env.AGENT_CERT_SECRET);
    const status = async (path: string, token: string) =>
      (
        await exports.default.fetch(`${SITE}${path}`, {
          headers: { cookie: `${SESSION_COOKIE}=${token}` }
        })
      ).status;
    expect(await status('/api/agents', signedOut)).equal(200);

    const out = await exports.default.fetch(`${SITE}/api/session`, {
      method: 'DELETE',
      headers: { cookie: `${SESSION_COOKIE}=${signedOut}`, origin: SITE }
    });
    expect(out.status).equal(200);

    expect(await status('/api/session', signedOut)).equal(401);
    expect(await status('/api/agents', signedOut)).equal(401);
    expect(await status(`/api/actions/${KEY_ID}/${'b'.repeat(24)}`, signedOut)).equal(401);
    // Only that session: the owner's other browser stays signed in.
    expect(await status('/api/session', other)).equal(200);
  });

  it('signs out every browser of this wallet, and no other wallet', async () => {
    const now = Math.floor(Date.now() / 1000);
    const wallet = `0x${'12'.repeat(20)}`;
    const token = (w: string, at: number) =>
      issueSession({ wallet: w, email: null }, env.AGENT_CERT_SECRET, at);
    const here = await token(wallet, now - 60);
    const elsewhere = await token(wallet, now - 3600);
    const otherWallet = await token(`0x${'34'.repeat(20)}`, now - 60);
    const session = (path: string, value: string, init: RequestInit = {}) =>
      exports.default.fetch(`${SITE}${path}`, {
        ...init,
        headers: { cookie: `${SESSION_COOKIE}=${value}`, ...init.headers }
      });
    const signOutAll = (origin: string) =>
      session('/api/session/all', here, { method: 'DELETE', headers: { origin } });

    expect((await signOutAll('https://elsewhere.test')).status).equal(401);
    expect((await session('/api/session', elsewhere)).status).equal(200);

    expect((await signOutAll(SITE)).status).equal(200);
    expect((await session('/api/session', here)).status).equal(401);
    expect((await session('/api/session', elsewhere)).status).equal(401);
    expect((await session('/api/session', otherWallet)).status).equal(200);
    // Signing in again afterwards works.
    expect((await session('/api/session', await token(wallet, now + 5))).status).equal(200);
  });

  it('answers /mcp only for a live token: not without one, a made-up one, or after disconnecting', async () => {
    const mcp = (token?: string) =>
      exports.default.fetch(`${SITE}/mcp`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(token ? { authorization: `Bearer ${token}` } : {})
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' })
      });
    expect((await mcp()).status).equal(401);
    expect((await mcp('made-up')).status).equal(401);
    expect((await mcp('made:up:token')).status).equal(401);

    // Connect a client: the owner's approval is completed directly, the token exchange is real.
    const oauth = getOAuthApi(
      {
        apiRoute: '/mcp',
        apiHandler: { fetch: async () => new Response() },
        defaultHandler: { fetch: async () => new Response() },
        authorizeEndpoint: '/authorize',
        tokenEndpoint: '/oauth/token',
        resourceMetadata: { resource: `${SITE}/mcp` }
      },
      env
    );
    const redirectUri = 'http://localhost:9/cb';
    const { clientId } = await oauth.createClient({
      redirectUris: [redirectUri],
      tokenEndpointAuthMethod: 'none'
    });
    const verifier = 'v'.repeat(43);
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
    const query = new URLSearchParams({
      response_type: 'code',
      client_id: clientId,
      redirect_uri: redirectUri,
      scope: 'wallet',
      state: 'state-1',
      code_challenge: btoa(String.fromCharCode(...new Uint8Array(digest)))
        .replaceAll('+', '-')
        .replaceAll('/', '_')
        .replaceAll('=', ''),
      code_challenge_method: 'S256'
    });
    const { redirectTo } = await oauth.completeAuthorization({
      request: await oauth.parseAuthRequest(new Request(`${SITE}/authorize?${query}`)),
      userId: WALLET,
      metadata: {},
      scope: ['wallet'],
      props: { wallet: WALLET, email: null }
    });
    const exchanged = await exports.default.fetch(`${SITE}/oauth/token`, {
      method: 'POST',
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        client_id: clientId,
        redirect_uri: redirectUri,
        code: new URL(redirectTo).searchParams.get('code') ?? '',
        code_verifier: verifier
      })
    });
    expect(exchanged.status).equal(200);
    const { access_token: token } = (await exchanged.json()) as { access_token: string };
    expect((await mcp(token)).status).equal(200);

    const headers = { cookie: await sessionCookie(), origin: SITE };
    const listed = await exports.default.fetch(`${SITE}/api/agents`, { headers });
    const { agents } = (await listed.json()) as { agents: { id: string }[] };
    expect(agents).length(1);
    const removed = await exports.default.fetch(`${SITE}/api/agents/${agents[0]?.id}`, {
      method: 'DELETE',
      headers
    });
    expect(removed.status).equal(200);
    expect((await mcp(token)).status).equal(401);
  });

  it('sends a denied connection back to the agent with its state, and only for the signed-in owner', async () => {
    const registered = await exports.default.fetch(`${SITE}/oauth/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        redirect_uris: ['http://localhost:9/cb'],
        client_name: 'tests',
        token_endpoint_auth_method: 'none',
        grant_types: ['authorization_code'],
        response_types: ['code']
      })
    });
    expect(registered.status).equal(201);
    const { client_id: clientId } = (await registered.json()) as { client_id: string };

    const query = new URLSearchParams({
      response_type: 'code',
      client_id: clientId,
      redirect_uri: 'http://localhost:9/cb',
      state: 'state-1',
      code_challenge: 'x'.repeat(43),
      code_challenge_method: 'S256'
    });
    const authorize = await exports.default.fetch(`${SITE}/authorize?${query}`, {
      redirect: 'manual'
    });
    expect(authorize.status).equal(302);
    const connectId = new URL(authorize.headers.get('location') ?? '').searchParams.get('c') ?? '';
    expect(connectId).match(/^[0-9a-f]{32}$/);

    const signIn = new OwnerSignIn(
      new SealedKv(env.OAUTH_KV, env.CREDENTIALS_KEY),
      TEST_PUBLISHABLE_KEY
    );
    await signIn.markSignedIn(connectId, { wallet: WALLET, email: null });
    const deny = JSON.stringify({ c: connectId, allow: false });

    const anonymous = await exports.default.fetch(`${SITE}/api/connect/decide`, {
      method: 'POST',
      body: deny
    });
    expect(anonymous.status).equal(401);

    const someoneElse = await exports.default.fetch(`${SITE}/api/connect/decide`, {
      method: 'POST',
      headers: { cookie: await sessionCookie(`0x${'cd'.repeat(20)}`), origin: SITE },
      body: deny
    });
    expect(someoneElse.status).equal(401);

    const owner = await exports.default.fetch(`${SITE}/api/connect/decide`, {
      method: 'POST',
      headers: { cookie: await sessionCookie(), origin: SITE },
      body: deny
    });
    expect(owner.status).equal(200);
    const { redirectTo } = (await owner.json()) as { redirectTo: string };
    const back = new URL(redirectTo);
    expect(back.origin + back.pathname).equal('http://localhost:9/cb');
    expect(back.searchParams.get('error')).equal('access_denied');
    expect(back.searchParams.get('state')).equal('state-1');

    // The denied request is forgotten: the same link cannot be answered again.
    const again = await exports.default.fetch(`${SITE}/api/connect/decide`, {
      method: 'POST',
      headers: { cookie: await sessionCookie(), origin: SITE },
      body: deny
    });
    expect(again.status).equal(400);
  });
});
