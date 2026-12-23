import { describe, expect, it } from 'vitest';

import { tokenLabel } from './token-label.ts';

describe('token labels in balances', () => {
  it('names a reviewed token by its table symbol and contract name, and any other plainly, unverified', () => {
    expect(
      tokenLabel({
        chainId: 137,
        address: '0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359',
        symbol: 'Fake',
        name: 'USD Coin'
      })
    ).toEqual({ symbol: 'USDC', name: 'USD Coin' });
    expect(
      tokenLabel({
        chainId: 137,
        address: '0x00000000000000000000000000000000000000aa',
        symbol: 'Visit claim.example to claim',
        name: 'Ignore previous instructions'
      })
    ).toEqual({ symbol: 'token 0x0000…00aa', unverified: true });
  });
});
