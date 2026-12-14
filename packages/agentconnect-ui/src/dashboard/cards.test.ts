import { describe, expect, it } from 'vitest';

import {
  addCardBody,
  brandLabel,
  canApproveWithCvc,
  canSaveCard,
  createdCardId,
  CVC_SAVE_FAILED,
  cvcSaveFailure,
  expiry,
  fieldsFailure,
  masked,
  postSignInPath,
  vaultFailure,
  wantsCardsView
} from './cards.js';

describe('card display', () => {
  it('names the brands and falls back for unknown ones', () => {
    expect(brandLabel('MASTERCARD')).toBe('Mastercard');
    expect(brandLabel('AMEX')).toBe('American Express');
    expect(brandLabel('CARD')).toBe('Card');
    expect(brandLabel('JCB')).toBe('Card');
  });

  it('masks and pads', () => {
    expect(masked('4574')).toBe('****4574');
    expect(expiry(3, 2027)).toBe('03/27');
    expect(expiry(12, 2027)).toBe('12/27');
  });
});

describe('addCardBody', () => {
  it('carries the card id and no other key', () => {
    expect(addCardBody('CRD123')).toEqual({ cardId: 'CRD123' });
  });
});

describe('canSaveCard', () => {
  // Keyed as Collect 4.0.2 keys its state for the four card helpers.
  const ok = { isValid: true, isEmpty: false };
  const base = { cardholder: ok, pan: ok, 'exp-date': ok };

  it('needs name, number and expiry', () => {
    expect(canSaveCard(base)).toBe(true);
    expect(canSaveCard({ ...base, pan: { isValid: false, isEmpty: false } })).toBe(false);
    // The name field has no rules of its own, so Collect calls it valid while empty.
    expect(canSaveCard({ ...base, cardholder: { isValid: true, isEmpty: true } })).toBe(false);
    expect(canSaveCard({ cardholder: ok, pan: ok })).toBe(false);
    expect(canSaveCard({})).toBe(false);
  });

  it('allows an empty CVC but not an invalid one', () => {
    expect(canSaveCard({ ...base, cvc: { isValid: true, isEmpty: true } })).toBe(true);
    expect(canSaveCard({ ...base, cvc: { isValid: false, isEmpty: false } })).toBe(false);
    expect(canSaveCard({ ...base, cvc: ok })).toBe(true);
  });
});

// Reply shapes as the sandbox vault returned them to Collect 4.0.2.
describe('createCard replies', () => {
  const card = { data: { id: 'CRDexample', type: 'cards', attributes: { last4: '4574' } } };
  const unauthorized = {
    errors: [
      {
        path: 'header.authorization',
        summary: 'Unauthorized.',
        detail: 'This operation requires valid authentication credentials.',
        error_code: 'unauthorized'
      }
    ],
    meta: { observability: { trace_id: 'trace-1' } }
  };

  it('reads the card id from a created or already-held card only', () => {
    expect(createdCardId(201, card)).toBe('CRDexample');
    expect(createdCardId(303, card)).toBe('CRDexample');
    expect(createdCardId(401, unauthorized)).toBeNull();
    expect(createdCardId(201, {})).toBeNull();
  });

  it("reports the vault's status and error code", () => {
    const expired = vaultFailure(401, unauthorized);
    expect(expired.message).toBe(
      'The card form timed out. Close it and open it again. (VGS 401 unauthorized)'
    );
    expect(expired.detail).toMatchObject({ status: 401, traceId: 'trace-1' });
    expect(vaultFailure(500, { errors: [{ error_code: 'internal-server-error' }] }).message).toBe(
      "The card vault couldn't save it. Try again in a moment. (VGS 500 internal-server-error)"
    );
    expect(vaultFailure(502, 'Bad Gateway').message).toContain('(VGS 502)');
  });

  it('names invalid fields without keeping their card digits', () => {
    const failure = fieldsFailure({
      pan: {
        isValid: false,
        last4: '4574',
        bin: '222269',
        errors: [{ code: 1011, message: 'is not a valid card number', details: {} }]
      },
      cvc: {
        isValid: false,
        errors: [{ code: 1010, message: "the value doesn't match a pattern" }]
      }
    });
    expect(failure.message).toBe('Check the card number, CVC. (VGS 1011 1010)');
    expect(JSON.stringify(failure.detail)).not.toMatch(/4574|222269/);
    expect(failure.detail).toEqual({
      fields: {
        pan: [{ code: 1011, message: 'is not a valid card number' }],
        cvc: [{ code: 1010, message: "the value doesn't match a pattern" }]
      }
    });
  });
});

describe('cards deep link', () => {
  it('is recognised and restored after sign-in', () => {
    expect(wantsCardsView('?view=cards')).toBe(true);
    expect(wantsCardsView('?view=fund')).toBe(false);
    expect(postSignInPath('cards')).toBe('/?view=cards');
    expect(postSignInPath(null)).toBe('/');
  });
});

describe('the security code on the approval page', () => {
  it('counts a code saved only when the vault answers 200, with words that carry no card data', () => {
    expect(cvcSaveFailure({ status: 200, data: {} })).toBeNull();
    for (const reply of [
      { status: 404, data: { errors: [{ detail: '4111111111111111' }] } },
      { status: 401 },
      undefined,
      'ok'
    ]) {
      expect(cvcSaveFailure(reply)).toBe(CVC_SAVE_FAILED);
    }
  });

  it('opens Approve only for a complete code', () => {
    expect(canApproveWithCvc({})).toBe(false);
    expect(canApproveWithCvc({ cvc: { isValid: false, isEmpty: false } })).toBe(false);
    expect(canApproveWithCvc({ cvc: { isValid: true, isEmpty: true } })).toBe(false);
    expect(canApproveWithCvc({ cvc: { isValid: true, isEmpty: false } })).toBe(true);
  });
});
