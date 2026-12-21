import { describe, expect, it } from 'vitest';

import type { MachineState } from './machine.ts';

import { LOGIN_LINE, initialState, isGoogleSignInUrl, reduce } from './machine.ts';

describe('login machine', () => {
  it('google: method -> google-wait -> success', () => {
    let s: MachineState = initialState;
    s = reduce(s, { type: 'choose-google' });
    expect(s).toEqual({ kind: 'google-wait' });
    s = reduce(s, {
      type: 'status',
      status: { status: 'done', walletAddress: '0x5cFD2a8D1a2E3b4C5d6E7f8091A2b3C4d5E6E868' }
    });
    expect(s).toEqual({
      kind: 'success',
      walletAddress: '0x5cFD2a8D1a2E3b4C5d6E7f8091A2b3C4d5E6E868'
    });
  });

  it('email: full path with an otp retry', () => {
    let s: MachineState = initialState;
    s = reduce(s, { type: 'choose-email' });
    expect(s).toEqual({ kind: 'email-entry' });
    s = reduce(s, { type: 'submit-email', email: 'a@b.co' });
    expect(s).toEqual({ kind: 'email-wait', email: 'a@b.co' });
    s = reduce(s, { type: 'status', status: { status: 'otp-sent' } });
    expect(s).toEqual({ kind: 'otp-entry', email: 'a@b.co' });
    s = reduce(s, { type: 'submit-otp', code: '111111' });
    expect(s).toEqual({ kind: 'otp-wait', email: 'a@b.co' });
    s = reduce(s, { type: 'status', status: { status: 'otp-invalid', attemptsLeft: 2 } });
    expect(s).toEqual({ kind: 'otp-entry', email: 'a@b.co', attemptsLeft: 2, invalid: true });
    s = reduce(s, { type: 'submit-otp', code: '222222' });
    s = reduce(s, {
      type: 'status',
      status: { status: 'done', walletAddress: '0x5cFD2a8D1a2E3b4C5d6E7f8091A2b3C4d5E6E868' }
    });
    expect(s).toEqual({
      kind: 'success',
      walletAddress: '0x5cFD2a8D1a2E3b4C5d6E7f8091A2b3C4d5E6E868'
    });
  });

  it('expired and error statuses are terminal from any state', () => {
    expect(reduce(initialState, { type: 'status', status: { status: 'expired' } })).toEqual({
      kind: 'expired'
    });
    expect(
      reduce(
        { kind: 'otp-wait', email: 'a@b.co' },
        { type: 'status', status: { status: 'error', message: 'boom' } }
      )
    ).toEqual({ kind: 'failed', message: 'boom' });
  });

  it('reconciles a refreshed page from the polled status', () => {
    // After a refresh the page is back at `method`; the poll snaps it forward.
    expect(reduce(initialState, { type: 'status', status: { status: 'otp-sent' } })).toEqual({
      kind: 'otp-entry',
      email: ''
    });
    expect(
      reduce(initialState, {
        type: 'status',
        status: { status: 'done', walletAddress: '0x5cFD2a8D1a2E3b4C5d6E7f8091A2b3C4d5E6E868' }
      })
    ).toEqual({ kind: 'success', walletAddress: '0x5cFD2a8D1a2E3b4C5d6E7f8091A2b3C4d5E6E868' });
    // A refresh can also land after an invalid code was already reported;
    // the poll snaps straight to the otp form with the invalid flag set.
    expect(reduce(initialState, { type: 'status', status: { status: 'otp-invalid' } })).toEqual({
      kind: 'otp-entry',
      email: '',
      invalid: true
    });
  });

  it('back returns from email entry to method choice', () => {
    expect(reduce({ kind: 'email-entry' }, { type: 'back' })).toEqual({ kind: 'method' });
  });

  it('awaiting-method and stale statuses do not regress the ui', () => {
    expect(
      reduce({ kind: 'email-entry' }, { type: 'status', status: { status: 'awaiting-method' } })
    ).toEqual({ kind: 'email-entry' });
    // From google-wait the component auto-redirects as a side effect; state is unchanged.
    expect(
      reduce(
        { kind: 'google-wait' },
        {
          type: 'status',
          status: { status: 'auth-url', url: 'https://accounts.google.com/o/oauth2/v2/auth' }
        }
      )
    ).toEqual({ kind: 'google-wait' });
  });

  it('auth-url from method moves to auth-pending with the url', () => {
    expect(
      reduce(initialState, {
        type: 'status',
        status: { status: 'auth-url', url: 'https://accounts.google.com/o/oauth2/v2/auth' }
      })
    ).toEqual({ kind: 'auth-pending', url: 'https://accounts.google.com/o/oauth2/v2/auth' });
  });

  it('auth-pending only exits via a terminal status', () => {
    const authPending: MachineState = {
      kind: 'auth-pending',
      url: 'https://accounts.google.com/o/oauth2/v2/auth'
    };
    expect(
      reduce(authPending, {
        type: 'status',
        status: { status: 'done', walletAddress: '0x5cFD2a8D1a2E3b4C5d6E7f8091A2b3C4d5E6E868' }
      })
    ).toEqual({ kind: 'success', walletAddress: '0x5cFD2a8D1a2E3b4C5d6E7f8091A2b3C4d5E6E868' });
    expect(reduce(authPending, { type: 'status', status: { status: 'otp-sent' } })).toEqual(
      authPending
    );
  });

  it('relay-return on initial load moves straight to auth-pending, no url', () => {
    expect(reduce(initialState, { type: 'relay-return' })).toEqual({ kind: 'auth-pending' });
  });

  it('relay-return is a no-op once past the method chooser', () => {
    expect(reduce({ kind: 'google-wait' }, { type: 'relay-return' })).toEqual({
      kind: 'google-wait'
    });
    expect(reduce({ kind: 'email-entry' }, { type: 'relay-return' })).toEqual({
      kind: 'email-entry'
    });
  });

  it('the finishing state reached via relay-return only exits via a terminal status', () => {
    const finishing: MachineState = reduce(initialState, { type: 'relay-return' });
    expect(
      reduce(finishing, {
        type: 'status',
        status: { status: 'done', walletAddress: '0x5cFD2a8D1a2E3b4C5d6E7f8091A2b3C4d5E6E868' }
      })
    ).toEqual({ kind: 'success', walletAddress: '0x5cFD2a8D1a2E3b4C5d6E7f8091A2b3C4d5E6E868' });
    expect(reduce(finishing, { type: 'status', status: { status: 'otp-sent' } })).toEqual(
      finishing
    );
  });

  it('terminal states absorb any later status or event', () => {
    const success: MachineState = {
      kind: 'success',
      walletAddress: '0x5cFD2a8D1a2E3b4C5d6E7f8091A2b3C4d5E6E868'
    };
    expect(reduce(success, { type: 'status', status: { status: 'otp-sent' } })).toEqual(success);
    expect(
      reduce(
        { kind: 'failed', message: 'boom' },
        {
          type: 'status',
          status: { status: 'done', walletAddress: '0x5cFD2a8D1a2E3b4C5d6E7f8091A2b3C4d5E6E868' }
        }
      )
    ).toEqual({ kind: 'failed', message: 'boom' });
    expect(reduce({ kind: 'expired' }, { type: 'choose-google' })).toEqual({ kind: 'expired' });
  });

  it('user events from illegal states are no-ops', () => {
    expect(reduce({ kind: 'email-entry' }, { type: 'submit-otp', code: '123456' })).toEqual({
      kind: 'email-entry'
    });
    expect(reduce({ kind: 'otp-entry', email: 'a@b.co' }, { type: 'choose-google' })).toEqual({
      kind: 'otp-entry',
      email: 'a@b.co'
    });
    expect(reduce(initialState, { type: 'submit-email', email: 'a@b.co' })).toEqual({
      kind: 'method'
    });
  });
});

describe('LOGIN_LINE', () => {
  it('is the plain login line', () => {
    expect(LOGIN_LINE).toBe('Login to your agent');
  });
});

// Statuses come from a relay session anyone can create and write to, so the
// page must not follow or render a value the real CLI would never publish.
describe('login machine: untrusted relay values', () => {
  const bad = { status: 'auth-url', url: "javascript:document.title='x'" } as const;

  it('fails instead of offering a non-Google auth-url as a link', () => {
    expect(reduce(initialState, { type: 'status', status: bad })).toMatchObject({ kind: 'failed' });
  });

  it('fails instead of redirecting to a non-Google auth-url', () => {
    expect(reduce({ kind: 'google-wait' }, { type: 'status', status: bad })).toMatchObject({
      kind: 'failed'
    });
  });

  it('fails on done without a wallet address', () => {
    expect(
      reduce(initialState, {
        type: 'status',
        status: { status: 'done', walletAddress: 'Send funds to 0xattacker' }
      })
    ).toMatchObject({ kind: 'failed' });
  });

  it('accepts Google sign-in as the auth-url', () => {
    expect(
      reduce(initialState, {
        type: 'status',
        status: {
          status: 'auth-url',
          url: 'https://accounts.google.com/o/oauth2/v2/auth?client_id=c&redirect_uri=r'
        }
      })
    ).toEqual({
      kind: 'auth-pending',
      url: 'https://accounts.google.com/o/oauth2/v2/auth?client_id=c&redirect_uri=r'
    });
  });
});

describe('isGoogleSignInUrl', () => {
  it('is true only for https on accounts.google.com', () => {
    expect(
      isGoogleSignInUrl('https://accounts.google.com/o/oauth2/v2/auth?client_id=c&redirect_uri=r')
    ).toBe(true);
    for (const url of [
      'javascript:alert(1)',
      'http://accounts.google.com/',
      'https://accounts.google.com.example.com/',
      'https://accounts.google.com@example.com/',
      'nonsense'
    ]) {
      expect(isGoogleSignInUrl(url)).toBe(false);
    }
  });
});
