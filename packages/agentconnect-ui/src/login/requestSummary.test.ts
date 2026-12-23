import { describe, expect, it } from 'vitest';

import { requestSummary } from './requestSummary.ts';

describe('requestSummary', () => {
  it('names the amount and period of an allowance', () => {
    expect(requestSummary({ purpose: 'connect', allowanceUsd: 1000, days: 30 })).toBe(
      'It asks to spend up to $1,000.00 over 30 days.'
    );
    expect(requestSummary({ purpose: 'renew', allowanceUsd: 10, days: 1 })).toContain('over a day');
  });

  it('warns of full access when the request does not say', () => {
    expect(requestSummary({ purpose: 'owner' })).toContain('asks for full access');
    expect(requestSummary(undefined)).toContain('may give full access');
  });
});
