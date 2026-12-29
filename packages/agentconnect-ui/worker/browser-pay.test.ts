import { describe, expect, it } from 'vitest';

import {
  caFingerprints,
  findOrderTotal,
  formatMoney,
  isPayButton,
  PAY,
  PROBE,
  storeOutcome
} from './browser-pay.ts';

// A public test CA made for this file; its SHA-256 fingerprint comes from openssl.
const CA = `-----BEGIN CERTIFICATE-----
MIIBZTCCAQqgAwIBAgIUUKrCPqWPUzgwd5XmTYgfODLnTpowCgYIKoZIzj0EAwIw
GDEWMBQGA1UEAwwNVGVzdCBQcm94eSBDQTAeFw0yNjEyMDcxMjMzMjJaFw0zNjEy
MDQxMjMzMjJaMBgxFjAUBgNVBAMMDVRlc3QgUHJveHkgQ0EwWTATBgcqhkjOPQIB
BggqhkjOPQMBBwNCAATJkkbz7fhx6uKBEbf4KOj23rk70WyfuE82iJnhwVd9l1bV
h2DMw2I0K4IgpYgtL0HIK65ZNqwVZ0KtxNF5BPCIozIwMDAdBgNVHQ4EFgQU9zrH
BOCfBHqhC/mOClTxNzeeixowDwYDVR0TAQH/BAUwAwEB/zAKBggqhkjOPQQDAgNJ
ADBGAiEA1si+H6irDQ2xgFEIUTdpinc9xqkaXGtYQ/qxUVGxI/wCIQDb/JOMbs7h
AmCA82JiKxngUNSU5I3TbZQ/g54yHsNdbg==
-----END CERTIFICATE-----`;

describe('the order total the page shows', () => {
  const total = (text: string, currency = 'USD', buttons: string[] = []) =>
    findOrderTotal({ text, buttons }, currency);

  it('reads the labelled total in the forms stores print it', () => {
    expect(total('Jacket $495.00\nShipping $5.00\nTotal $500.00')).toMatchObject({
      ok: true,
      minor: 50000
    });
    expect(total('Gesamt 1.234,50 EUR\nTotal 1.234,50 EUR', 'EUR')).toMatchObject({
      minor: 123450
    });
    expect(total('Amount due: €1 234,50', 'EUR')).toMatchObject({ minor: 123450 });
    expect(total('Total ¥3650', 'JPY')).toMatchObject({ minor: 3650 });
    // Label and value on separate lines, as block layouts print them.
    expect(total('Order total\n$36.50')).toMatchObject({ minor: 3650 });
    // Or only on the pay button.
    expect(total('Card number', 'USD', ['Pay $36.50'])).toMatchObject({ minor: 3650 });
  });

  it('is not fooled by other amounts on the page', () => {
    // The shipping line, a threshold and a subtotal are not the total.
    expect(
      total('Subtotal $30.00\nShipping $5.00\nFree shipping over $50.00\nTotal $36.50')
    ).toMatchObject({
      minor: 3650
    });
    expect(total('Shipping $5.00\nFree shipping on orders over $50.00')).toMatchObject({
      ok: false,
      reason: 'none'
    });
    expect(total('Total savings $5.00\nSubtotal $30.00')).toMatchObject({
      ok: false,
      reason: 'none'
    });
    // A longer number that merely ends in the same digits.
    expect(total('Total $136.50')).toMatchObject({ minor: 13650 });
  });

  it('needs the currency to match', () => {
    expect(total('Total €36.50')).toMatchObject({
      ok: false,
      reason: 'currency',
      found: ['€36.50']
    });
    expect(total('Total 36.50')).toMatchObject({ ok: false, reason: 'none' });
    // A bare dollar sign is US dollars only.
    expect(total('Total CA$36.50')).toMatchObject({ ok: false, reason: 'currency' });
    expect(total('Total CA$36.50', 'CAD')).toMatchObject({ ok: true, minor: 3650 });
    expect(total('Total 36.50 USD')).toMatchObject({ ok: true, minor: 3650 });
  });

  it('refuses a page with two different totals', () => {
    expect(total('Total $36.50\nOrder total $40.00')).toMatchObject({
      ok: false,
      reason: 'ambiguous',
      found: ['$36.50', '$40.00']
    });
    // The same total twice, or on the button too, is one total.
    expect(total('Total $36.50\nOrder total $36.50', 'USD', ['Pay $36.50'])).toMatchObject({
      ok: true,
      minor: 3650
    });
    expect(total('Total $36.50', 'USD', ['Pay $40.00'])).toMatchObject({
      ok: false,
      reason: 'ambiguous'
    });
    // A total in another currency as well, e.g. agent-typed text the page echoes:
    // whichever currency is asked for, the page's total can't be told.
    for (const currency of ['USD', 'EUR']) {
      expect(total('Total $36.50\nShip to: Total EUR 5.00', currency)).toMatchObject({
        ok: false,
        reason: 'ambiguous'
      });
    }
  });

  it('handles currencies with three decimals', () => {
    expect(total('Total KWD 365.000', 'KWD')).toMatchObject({ ok: true, minor: 365000 });
    expect(formatMoney(365000, 'KWD')).toMatch(/^KWD\s365\.000$/);
    expect(formatMoney(3650, 'USD')).toBe('$36.50');
    expect(formatMoney(3650, 'JPY')).toBe('¥3,650');
  });

  it("carries the page's own words around the total, capped and without control characters", () => {
    const shown = total('Order summary\nJacket x1 $36.50\nTotal $36.50');
    expect(shown).toMatchObject({ summary: 'Order summary | Jacket x1 $36.50 | Total $36.50' });
    const long = total('A'.repeat(900) + '\nTotal $36.50');
    expect(long.ok && long.summary.length).toBe(400);
  });
});

describe('the pay button', () => {
  it('is a pay button, not a wallet or buy-later button', () => {
    for (const yes of ['Pay $36.50', 'Pay now', 'Place order', 'Complete purchase']) {
      expect(isPayButton(yes), yes).toBe(true);
    }
    for (const no of [
      'PayPal',
      'Pay with PayPal',
      'Apple Pay',
      'Google Pay',
      'Pay later',
      'Shop Pay',
      'Continue'
    ]) {
      expect(isPayButton(no), no).toBe(false);
    }
  });
});

describe('the store answer', () => {
  const before = { url: 'https://s.test/pay', text: 'Card number\nPay $36.50' };

  it('reads a confirmation, with its order number, once the page has changed', () => {
    expect(
      storeOutcome(
        {
          url: 'https://s.test/order/FW-1234',
          text: 'Thank you for your order. Order number: FW-1234'
        },
        before
      )
    ).toEqual({ kind: 'confirmed', orderNumber: 'FW-1234' });
    expect(
      storeOutcome({ url: 'https://s.test/thank-you', text: 'Your order is confirmed' }, before)
    ).toEqual({ kind: 'confirmed', orderNumber: null });
    // New text on the same page counts too.
    expect(
      storeOutcome({ ...before, text: before.text + '\nThank you for your order.' }, before)
    ).toEqual({ kind: 'confirmed', orderNumber: null });
  });

  it('reads a refusal with the store own words, and nothing while the page is still waiting', () => {
    expect(
      storeOutcome(
        {
          url: before.url,
          text: 'Pay now\nYour card was declined: Insufficient funds.\nTry another'
        },
        before
      )
    ).toEqual({ kind: 'refused', message: 'Your card was declined: Insufficient funds.' });
    expect(storeOutcome(before, before)).toBeNull();
    expect(storeOutcome({ url: 'about:blank', text: '' }, before)).toBeNull();
  });

  it('ignores what the payment page already showed before pay was pressed', () => {
    // An address that looks like an order page, unchanged.
    const orderish = { url: 'https://s.test/order/payment', text: 'Card number' };
    expect(storeOutcome(orderish, orderish)).toBeNull();
    // Help text that mentions a declined card, unchanged.
    const help = { url: before.url, text: 'If your card was declined, contact your bank.\nPay' };
    expect(storeOutcome(help, help)).toBeNull();
    // Confirmation wording already on the page.
    const done = { url: before.url, text: 'Your order is confirmed. Pay again' };
    expect(storeOutcome(done, done)).toBeNull();
  });

  it('drops an order number the store made too long', () => {
    const page = {
      url: 'https://s.test/order/x',
      text: 'Thank you for your order. Order number: ' + 'A1'.repeat(40)
    };
    expect(storeOutcome(page, before)).toEqual({ kind: 'confirmed', orderNumber: null });
  });
});

describe('the scripts', () => {
  // Syntax only: the page behaviour is covered by the container's Docker tests.
  const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor as new (
    ...args: string[]
  ) => unknown;
  it.each([
    ['PROBE', PROBE],
    ['PAY', PAY]
  ])('%s is valid JavaScript', (_name, code) => {
    expect(() => new AsyncFunction('page', 'context', 'ARGS', code)).not.toThrow();
  });
});

describe('caFingerprints', () => {
  it('is the SHA-256 of each certificate, as the container reports its trusted CAs', async () => {
    expect(await caFingerprints(CA + '\n' + CA)).toEqual(
      Array(2).fill('1149d59a35f6b30cf81a8e96403efdf668e0549b40a3cda5a897ea97eca3ad78')
    );
    expect(await caFingerprints('not a certificate')).toEqual([]);
  });
});
