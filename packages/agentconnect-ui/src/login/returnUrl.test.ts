import { describe, expect, it } from 'vitest';

import { getSessionId, isOwnGoogleReturn, isRelayReturn } from './returnUrl.ts';

describe('getSessionId', () => {
  it('reads the session from the query string', () => {
    expect(getSessionId('?s=abc', '')).toBe('abc');
  });

  it('falls back to the fragment when there is no query', () => {
    expect(getSessionId('', '#abc')).toBe('abc');
  });

  it('prefers the query over the fragment when both are present', () => {
    expect(getSessionId('?s=abc', '#xyz')).toBe('abc');
  });

  it('returns an empty string when neither is present', () => {
    expect(getSessionId('', '')).toBe('');
  });
});

describe('isRelayReturn', () => {
  it('is false for a fragment-only announce link (no query at all)', () => {
    expect(isRelayReturn('#abc')).toBe(false);
  });

  it('is true for a bare oauth callback param, no `s` needed', () => {
    expect(isRelayReturn('?code=xyz')).toBe(true);
  });

  it('is true when `s` and an oauth callback param are both present', () => {
    expect(isRelayReturn('?s=abc&code=xyz')).toBe(true);
  });

  it('is true for a bare `state` param', () => {
    expect(isRelayReturn('?state=1')).toBe(true);
  });

  it('is true when the relay reports an oauth error', () => {
    expect(isRelayReturn('?error=access_denied')).toBe(true);
  });

  it('is false for `s` alongside a non-oauth query param', () => {
    expect(isRelayReturn('?s=abc&utm_source=x')).toBe(false);
  });

  it('is false for a non-oauth query param with no `s`', () => {
    expect(isRelayReturn('?utm_source=x')).toBe(false);
  });

  it('is false for an empty query string', () => {
    expect(isRelayReturn('')).toBe(false);
  });
});

describe('isOwnGoogleReturn', () => {
  it('needs this tab to have gone to Google for the same session, and a sign-in back', () => {
    const real = { search: '?code=a&state=b', session: 's1', sentToGoogle: 's1' };
    expect(isOwnGoogleReturn(real)).toBe(true);
    // A link written to look like a return.
    expect(isOwnGoogleReturn({ ...real, sentToGoogle: null })).toBe(false);
    expect(isOwnGoogleReturn({ ...real, sentToGoogle: 's2' })).toBe(false);
    expect(isOwnGoogleReturn({ ...real, search: '?error=denied&state=b' })).toBe(false);
  });
});
