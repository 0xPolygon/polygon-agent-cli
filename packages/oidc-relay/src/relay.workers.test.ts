import { runDurableObjectAlarm, runInDurableObject } from 'cloudflare:test';
import { env, exports } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';

import relay from './relay.ts';

const base = 'https://relay.test';

// Session ids are unique per test: the Durable Object namespace is shared across a file.
let counter = 0;
const newSession = (): string => `workers-test-session-${String(++counter).padStart(4, '0')}`;

const post = (path: string, body: unknown): Promise<Response> =>
  exports.default.fetch(`${base}${path}`, { method: 'POST', body: JSON.stringify(body) });
const register = (session: string, context?: unknown): Promise<Response> =>
  post('/api/login/register', { session, context });
const getStatus = (session: string): Promise<Response> =>
  exports.default.fetch(`${base}/api/login/status?session=${session}`);
const nextAction = (session: string): Promise<Response> =>
  exports.default.fetch(`${base}/api/login/next-action?session=${session}`);

describe('relay in the Workers runtime', { timeout: 10_000 }, () => {
  it('serves /health and answers preflight, both with CORS', async () => {
    const health = await exports.default.fetch(`${base}/health`);
    expect(health.status).equal(200);
    expect(health.headers.get('access-control-allow-origin')).equal('*');
    expect(await health.json()).deep.equal({ ok: true, service: 'oidc-relay' });

    const preflight = await exports.default.fetch(`${base}/api/login/action`, {
      method: 'OPTIONS'
    });
    expect(preflight.status).equal(204);
    expect(preflight.headers.get('access-control-allow-origin')).equal('*');
    expect(preflight.headers.get('access-control-allow-headers')).equal('Content-Type');
  });

  it('returns 404 for an unknown path', async () => {
    const res = await exports.default.fetch(`${base}/nope`);
    expect(res.status).equal(404);
    expect(await res.text()).equal('not found');
  });

  it('answers a body that is not an object with the same 400 as other bad input', async () => {
    for (const body of [null, [], 'text', 7]) {
      const register = await post('/api/login/register', body);
      expect(register.status).equal(400);
      expect(await register.json()).deep.equal({ error: 'invalid session' });
      for (const path of ['/api/login/action', '/api/login/status']) {
        const res = await post(path, body);
        expect(res.status).equal(400);
        expect(await res.json()).deep.equal({ error: 'invalid request' });
      }
    }
  });

  it('refuses an action or status whose fields are the wrong type', async () => {
    const session = newSession();
    await register(session);
    const badAction = await post('/api/login/action', {
      session,
      action: { type: 'otp', code: 1234 }
    });
    expect(badAction.status).equal(400);
    expect(await badAction.json()).deep.equal({ error: 'invalid request' });
    const badStatus = await post('/api/login/status', { session, status: { status: 'done' } });
    expect(badStatus.status).equal(400);
    expect(await badStatus.json()).deep.equal({ error: 'invalid request' });
    expect((await post('/api/login/register', { session: 12345678901234567 })).status).equal(400);
  });

  it('rejects bad input at the HTTP edge with CORS on the error', async () => {
    const session = newSession();
    const badJson = await exports.default.fetch(`${base}/api/login/register`, {
      method: 'POST',
      body: '{'
    });
    expect(badJson.status).equal(400);
    expect(badJson.headers.get('access-control-allow-origin')).equal('*');
    expect(await badJson.json()).deep.equal({ error: 'invalid json' });

    expect((await register('short')).status).equal(400);
    expect((await nextAction('bad id!')).status).equal(400);
    const badStatusId = await getStatus('bad id!');
    expect(badStatusId.status).equal(400);
    expect(await badStatusId.json()).property('status', 'error');

    expect((await post('/api/login/action', { session, action: { type: 'nope' } })).status).equal(
      400
    );
    const foreignCallback = {
      type: 'oidc-callback',
      callbackUrl: 'https://other.example/login#x'
    };
    expect((await post('/api/login/action', { session, action: foreignCallback })).status).equal(
      400
    );
    expect(
      (await post('/api/login/status', { session, status: { status: 'bogus' } })).status
    ).equal(400);
  });

  it('keeps sessions apart and drops an invalid context instead of failing', async () => {
    const a = newSession();
    const b = newSession();
    expect((await register(a, { purpose: 'allowance', allowanceUsd: 5 })).status).equal(204);
    expect((await register(b, { purpose: 'nonsense' })).status).equal(204);

    expect(await (await getStatus(a)).json()).deep.equal({
      status: 'awaiting-method',
      context: { purpose: 'allowance', allowanceUsd: 5 }
    });
    expect(await (await getStatus(b)).json()).deep.equal({ status: 'awaiting-method' });

    const c = newSession();
    expect(await (await getStatus(c)).json()).deep.equal({ status: 'expired' });
    expect(
      (await post('/api/login/action', { session: c, action: { type: 'google' } })).status
    ).equal(410);

    await post('/api/login/action', { session: a, action: { type: 'google' } });
    expect(await (await nextAction(b)).json()).deep.equal({ state: 'pending' });

    // Registering again with an invalid context drops the one stored before.
    expect((await register(a, { purpose: 'nonsense' })).status).equal(204);
    expect(await (await getStatus(a)).json()).deep.equal({ status: 'awaiting-method' });
  });

  it('hands an action over once, then refuses actions after the login finishes', async () => {
    const session = newSession();
    const before = await post('/api/login/action', { session, action: { type: 'cancel' } });
    expect(before.status).equal(410);
    expect(await before.json()).deep.equal({ error: 'expired' });

    await register(session);
    const submitted = await post('/api/login/action', {
      session,
      action: { type: 'otp', code: '123456' }
    });
    expect(submitted.status).equal(204);

    expect(await (await nextAction(session)).json()).deep.equal({
      state: 'action',
      action: { type: 'otp', code: '123456' }
    });
    expect(await (await nextAction(session)).json()).deep.equal({ state: 'pending' });

    const done = await post('/api/login/status', {
      session,
      status: { status: 'done', walletAddress: '0x0000000000000000000000000000000000000001' }
    });
    expect(done.status).equal(204);
    expect(await (await getStatus(session)).json()).deep.equal({
      status: 'done',
      walletAddress: '0x0000000000000000000000000000000000000001'
    });

    const after = await post('/api/login/action', { session, action: { type: 'google' } });
    expect(after.status).equal(410);
    expect(await after.json()).deep.equal({ error: 'finished' });
  });

  it('refuses registrations over the limit for one address, without creating a session', async () => {
    const limitedEnv = {
      ...env,
      REGISTER_LIMITER: {
        limit: async ({ key }: { key: string }) => ({ success: key !== '1.1.1.1' })
      }
    };
    const registerFrom = (ip: string, session: string) =>
      relay.fetch(
        new Request(`${base}/api/login/register`, {
          method: 'POST',
          headers: { 'CF-Connecting-IP': ip },
          body: JSON.stringify({ session })
        }),
        limitedEnv
      );

    const refused = newSession();
    const res = await registerFrom('1.1.1.1', refused);
    expect(res.status).equal(429);
    expect(res.headers.get('retry-after')).equal('60');
    expect(res.headers.get('access-control-allow-origin')).equal('*');
    expect(await (await getStatus(refused)).json()).deep.equal({ status: 'expired' });

    const allowed = newSession();
    expect((await registerFrom('2.2.2.2', allowed)).status).equal(204);
    expect(await (await getStatus(allowed)).json()).deep.equal({ status: 'awaiting-method' });
  });

  it('clears the session when its expiry alarm fires', async () => {
    const session = newSession();
    await register(session);
    await post('/api/login/action', { session, action: { type: 'google' } });
    const stub = env.LOGIN_SESSION.get(env.LOGIN_SESSION.idFromName(session));

    const alarmAt = await runInDurableObject(stub, (_instance, state) => state.storage.getAlarm());
    expect(alarmAt).a('number');
    expect(Number(alarmAt) - Date.now()).within(590_000, 600_000);

    expect(await runDurableObjectAlarm(stub)).equal(true);
    expect(await (await getStatus(session)).json()).deep.equal({ status: 'expired' });
    const keys = await runInDurableObject(stub, (_instance, state) => state.storage.list());
    expect(keys.size).equal(0);
    expect(await runDurableObjectAlarm(stub)).equal(false);
  });

  it('refuses an auth-url the login page must not navigate to, and keeps the last status', async () => {
    const session = newSession();
    await register(session);
    const res = await post('/api/login/status', {
      session,
      status: { status: 'auth-url', url: "javascript:document.title='x'" }
    });
    expect(res.status).equal(400);
    expect(await (await getStatus(session)).json()).deep.equal({ status: 'awaiting-method' });
  });
});
