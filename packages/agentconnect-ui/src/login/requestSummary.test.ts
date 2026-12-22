import { describe, expect, it } from 'vitest';

import { requestSummary } from './requestSummary.ts';

describe('requestSummary', () => {
  it('names the amount and period of an allowance', () => {
    expect(requestSummary({ purpose: 'connect', allowanceUsd: 1000, days: 30 })).toBe(
      'to spend up to $1,000.00 over 30 days'
    );
    expect(requestSummary({ purpose: 'renew', allowanceUsd: 10, days: 1 })).toContain('over a day');
  });

  it('assumes full access when the request does not say', () => {
    const full = requestSummary({ purpose: 'owner' });
    expect(full).toContain('full access');
    expect(requestSummary(undefined)).toBe(full);
  });
});
