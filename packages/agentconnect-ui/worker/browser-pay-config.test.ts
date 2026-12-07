import { describe, expect, it } from 'vitest';

import { CVC_MAX_AGE_MS, cvcFresh, payConfig } from './browser-pay-config.ts';

const CARD = {
  panAlias: 'tok_pan',
  bin: '222269',
  last4: '4574',
  brand: 'mastercard',
  expMonth: 12,
  expYear: 2027,
  holder: 'Test Shopper'
};
const STORES = {
  'https://shop.example': { name: 'Shop', paymentHosts: ['Pay.Example.com'] }
};
const env = (card: unknown, stores: unknown) => ({
  VGS_DEMO_CARD: JSON.stringify(card),
  VGS_DEMO_STORES: JSON.stringify(stores)
});

describe('card and store config', () => {
  it('parses both, normalising the payment hosts and defaulting the CVC off', () => {
    expect(payConfig(env(CARD, STORES))).toEqual({
      card: CARD,
      stores: {
        'https://shop.example': {
          name: 'Shop',
          paymentHosts: ['pay.example.com'],
          cvcRequired: false
        }
      }
    });
  });

  it('turns paying off for anything it cannot trust', () => {
    expect(payConfig({})).toBeNull();
    expect(payConfig({ VGS_DEMO_CARD: '{', VGS_DEMO_STORES: '{}' })).toBeNull();
    // A CVC alias needs the time it was vaulted.
    expect(payConfig(env({ ...CARD, cvcAlias: 'tok_cvc' }, STORES))).toBeNull();
    // Hosts must be exact names, store keys exact https origins.
    expect(
      payConfig(env(CARD, { 'https://shop.example': { name: 'S', paymentHosts: ['*.pay.com'] } }))
    ).toBeNull();
    expect(
      payConfig(
        env(CARD, { 'https://shop.example/cart': { name: 'S', paymentHosts: ['pay.com'] } })
      )
    ).toBeNull();
    expect(
      payConfig(env(CARD, { 'http://shop.example': { name: 'S', paymentHosts: ['pay.com'] } }))
    ).toBeNull();
  });
});

describe('cvcFresh', () => {
  const at = '2026-12-07T10:00:00.000Z';
  const card = { ...CARD, cvcAlias: 'tok_cvc', cvcAliasAt: at };
  const t0 = Date.parse(at);

  it('uses the CVC only while it is under 55 minutes old', () => {
    expect(cvcFresh(card, t0 + CVC_MAX_AGE_MS - 60_000)).toBe(true);
    expect(cvcFresh(card, t0 + CVC_MAX_AGE_MS + 60_000)).toBe(false);
    expect(cvcFresh(CARD, t0)).toBe(false);
  });
});
