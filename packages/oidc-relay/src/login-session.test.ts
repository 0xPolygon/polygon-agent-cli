import { describe, expect, it } from 'vitest';

import type { SessionStore } from './login-session.ts';

import { LoginSessionCore, parseLoginStatus } from './login-session.ts';

function memoryStore(): SessionStore {
  const map = new Map<string, unknown>();
  return {
    get: async <T>(key: string) => map.get(key) as T | undefined,
    put: async (entries) => {
      for (const [k, v] of Object.entries(entries)) map.set(k, v);
    },
    delete: async (key) => map.delete(key),
    deleteAll: async () => map.clear()
  };
}

describe('LoginSessionCore', () => {
  it('reports expired before register', async () => {
    const core = new LoginSessionCore(memoryStore());
    expect(await core.getStatus()).toEqual({ status: 'expired' });
    expect(await core.nextAction()).toEqual({ state: 'expired' });
    expect(await core.submitAction({ type: 'google' })).toEqual({ ok: false, error: 'expired' });
  });

  it('register arms the session with awaiting-method', async () => {
    const core = new LoginSessionCore(memoryStore());
    await core.register();
    expect(await core.getStatus()).toEqual({ status: 'awaiting-method' });
    expect(await core.nextAction()).toEqual({ state: 'pending' });
  });

  it('actions are one-time reads', async () => {
    const core = new LoginSessionCore(memoryStore());
    await core.register();
    await core.submitAction({ type: 'email', email: 'a@b.co' });
    expect(await core.nextAction()).toEqual({
      state: 'action',
      action: { type: 'email', email: 'a@b.co' }
    });
    expect(await core.nextAction()).toEqual({ state: 'pending' });
  });

  it('a newer action replaces an unconsumed one (latest wins)', async () => {
    const core = new LoginSessionCore(memoryStore());
    await core.register();
    await core.submitAction({ type: 'google' });
    await core.submitAction({ type: 'cancel' });
    expect(await core.nextAction()).toEqual({ state: 'action', action: { type: 'cancel' } });
  });

  it('status round-trips and is repeat-readable', async () => {
    const core = new LoginSessionCore(memoryStore());
    await core.register();
    await core.setStatus({ status: 'otp-sent' });
    expect(await core.getStatus()).toEqual({ status: 'otp-sent' });
    expect(await core.getStatus()).toEqual({ status: 'otp-sent' });
  });

  it('rejects actions after a terminal status', async () => {
    const core = new LoginSessionCore(memoryStore());
    await core.register();
    await core.setStatus({
      status: 'done',
      walletAddress: '0x5cFD2a8D1a2E3b4C5d6E7f8091A2b3C4d5E6E868'
    });
    expect(await core.submitAction({ type: 'otp', code: '123456' })).toEqual({
      ok: false,
      error: 'finished'
    });
    expect(await core.getStatus()).toEqual({
      status: 'done',
      walletAddress: '0x5cFD2a8D1a2E3b4C5d6E7f8091A2b3C4d5E6E868'
    });
  });

  it('deleteAll expires everything (alarm behavior)', async () => {
    const store = memoryStore();
    const core = new LoginSessionCore(store);
    await core.register();
    await store.deleteAll();
    expect(await core.getStatus()).toEqual({ status: 'expired' });
  });

  it('setStatus before register does not write and leaves getStatus expired', async () => {
    const core = new LoginSessionCore(memoryStore());
    expect(await core.setStatus({ status: 'otp-sent' })).toEqual({ ok: false });
    expect(await core.getStatus()).toEqual({ status: 'expired' });
  });

  it('setStatus after register writes and reports ok', async () => {
    const core = new LoginSessionCore(memoryStore());
    await core.register();
    expect(await core.setStatus({ status: 'otp-sent' })).toEqual({ ok: true });
    expect(await core.getStatus()).toEqual({ status: 'otp-sent' });
  });
});

describe('parseLoginStatus', () => {
  it('parses and normalizes every valid status shape', () => {
    expect(parseLoginStatus({ status: 'awaiting-method' })).toEqual({
      status: 'awaiting-method'
    });
    expect(parseLoginStatus({ status: 'auth-url', url: 'https://accounts.google.com' })).toEqual({
      status: 'auth-url',
      url: 'https://accounts.google.com'
    });
    expect(parseLoginStatus({ status: 'otp-sent' })).toEqual({ status: 'otp-sent' });
    expect(parseLoginStatus({ status: 'otp-invalid' })).toEqual({
      status: 'otp-invalid'
    });
    expect(parseLoginStatus({ status: 'otp-invalid', attemptsLeft: 2 })).toEqual({
      status: 'otp-invalid',
      attemptsLeft: 2
    });
    expect(
      parseLoginStatus({
        status: 'done',
        walletAddress: '0x5cFD2a8D1a2E3b4C5d6E7f8091A2b3C4d5E6E868'
      })
    ).toEqual({
      status: 'done',
      walletAddress: '0x5cFD2a8D1a2E3b4C5d6E7f8091A2b3C4d5E6E868'
    });
    expect(parseLoginStatus({ status: 'error', message: 'boom' })).toEqual({
      status: 'error',
      message: 'boom'
    });
  });

  it('rejects auth-url missing its url', () => {
    expect(parseLoginStatus({ status: 'auth-url' })).toEqual(null);
  });

  it('rejects a non-string message', () => {
    expect(parseLoginStatus({ status: 'error', message: 123 })).toEqual(null);
  });

  it('rejects an unknown status string', () => {
    expect(parseLoginStatus({ status: 'bogus' })).toEqual(null);
  });

  it('rejects non-object input', () => {
    expect(parseLoginStatus(null)).toEqual(null);
    expect(parseLoginStatus('done')).toEqual(null);
    expect(parseLoginStatus(42)).toEqual(null);
    expect(parseLoginStatus(undefined)).toEqual(null);
  });

  it('strips extra properties not part of the status shape', () => {
    expect(parseLoginStatus({ status: 'otp-sent', junk: 'x' })).toEqual({
      status: 'otp-sent'
    });
    expect(
      parseLoginStatus({ status: 'auth-url', url: 'https://accounts.google.com', junk: 'x' })
    ).toEqual({
      status: 'auth-url',
      url: 'https://accounts.google.com'
    });
    expect(
      parseLoginStatus({
        status: 'done',
        walletAddress: '0x5cFD2a8D1a2E3b4C5d6E7f8091A2b3C4d5E6E868',
        junk: 'x'
      })
    ).toEqual({
      status: 'done',
      walletAddress: '0x5cFD2a8D1a2E3b4C5d6E7f8091A2b3C4d5E6E868'
    });
  });
});

describe('login context', () => {
  it('stores a valid context at register and returns it with the status', async () => {
    const core = new LoginSessionCore(memoryStore());
    await core.register({ purpose: 'connect', allowanceUsd: 1000, days: 30, polymarket: true });
    expect(await core.getStatus()).toEqual({
      status: 'awaiting-method',
      context: { purpose: 'connect', allowanceUsd: 1000, days: 30, polymarket: true }
    });
    await core.setStatus({ status: 'otp-sent' });
    expect(await core.getStatus()).toMatchObject({
      status: 'otp-sent',
      context: { purpose: 'connect' }
    });
  });

  it('register without a context works and returns none', async () => {
    const core = new LoginSessionCore(memoryStore());
    await core.register();
    expect(await core.getStatus()).toEqual({ status: 'awaiting-method' });
  });

  it('an invalid context is dropped silently', async () => {
    const core = new LoginSessionCore(memoryStore());
    await core.register({ purpose: 'steal-funds', days: 3 });
    expect(await core.getStatus()).toEqual({ status: 'awaiting-method' });
    await core.register('nonsense');
    expect(await core.getStatus()).toEqual({ status: 'awaiting-method' });
  });

  it('drops invalid optional fields but keeps a valid purpose', async () => {
    const core = new LoginSessionCore(memoryStore());
    await core.register({ purpose: 'renew', days: -2, allowanceUsd: 'lots', extra: 1 });
    expect(await core.getStatus()).toEqual({
      status: 'awaiting-method',
      context: { purpose: 'renew' }
    });
  });

  it('done drops a funding link that is not https', () => {
    const w = '0x5cFD2a8D1a2E3b4C5d6E7f8091A2b3C4d5E6E868';
    for (const url of ['http://agentconnect.polygon.technology/?view=fund', 'javascript:1']) {
      expect(parseLoginStatus({ status: 'done', walletAddress: w, funding: { url } })).toEqual({
        status: 'done',
        walletAddress: w
      });
    }
  });
});

// The login page sends the browser to auth-url and shows done's wallet and
// funding link, and anyone can publish a status for a session they registered.
describe('status values the login page acts on', () => {
  const google = 'https://accounts.google.com/o/oauth2/v2/auth?client_id=c&redirect_uri=r';
  const wallet = '0x5cFD2a8D1a2E3b4C5d6E7f8091A2b3C4d5E6E868';

  it('accepts auth-url only as an https URL on Google sign-in', () => {
    expect(parseLoginStatus({ status: 'auth-url', url: google })).toEqual({
      status: 'auth-url',
      url: google
    });
    for (const url of [
      "javascript:document.title='x'",
      'data:text/html,hi',
      'http://accounts.google.com/o/oauth2/v2/auth',
      'https://example.com/o/oauth2/v2/auth',
      'https://accounts.google.com.example.com/',
      'https://accounts.google.com@example.com/',
      'not a url'
    ]) {
      expect(parseLoginStatus({ status: 'auth-url', url })).toEqual(null);
    }
  });

  it('accepts done only with a wallet address', () => {
    expect(parseLoginStatus({ status: 'done', walletAddress: wallet })).toEqual({
      status: 'done',
      walletAddress: wallet
    });
    for (const walletAddress of ['0xabc', 'vitalik.eth', `${wallet}00`, '<b>0x</b>']) {
      expect(parseLoginStatus({ status: 'done', walletAddress })).toEqual(null);
    }
  });

  it('keeps a funding link only on an agentconnect host', () => {
    const ours = `https://agentconnect.polygon.technology/?wallet=${wallet}&chain=137&view=fund`;
    const local = `http://localhost:5173/?wallet=${wallet}`;
    for (const url of [ours, local]) {
      expect(parseLoginStatus({ status: 'done', walletAddress: wallet, funding: { url } })).toEqual(
        { status: 'done', walletAddress: wallet, funding: { url } }
      );
    }
    for (const url of ['https://example.com/fund', 'http://agentconnect.polygon.technology/']) {
      expect(parseLoginStatus({ status: 'done', walletAddress: wallet, funding: { url } })).toEqual(
        { status: 'done', walletAddress: wallet }
      );
    }
  });
});
