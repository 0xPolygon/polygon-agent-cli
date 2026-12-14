// Pure helpers for the Connected cards tab. Kept free of React so the rules that
// protect card data are testable.

import { z } from 'zod/v4';

const BRANDS: Record<string, string> = {
  VISA: 'Visa',
  MASTERCARD: 'Mastercard',
  AMEX: 'American Express',
  DISCOVER: 'Discover'
};

export const brandLabel = (brand: string): string => BRANDS[brand.toUpperCase()] ?? 'Card';

export const masked = (last4: string): string => `****${last4}`;

export const expiry = (month: number, year: number): string =>
  `${String(month).padStart(2, '0')}/${String(year % 100).padStart(2, '0')}`;

/** What the worker is sent after VGS has the card: the id and nothing else. */
export const addCardBody = (cardId: string): { cardId: string } => ({ cardId });

// `/?view=cards` is the link agents hand to the owner.
export const CARDS_VIEW = 'cards';
const CARDS_PATH = `/?view=${CARDS_VIEW}`;

export const wantsCardsView = (search: string): boolean =>
  new URLSearchParams(search).get('view') === CARDS_VIEW;

// The deep link has to outlive sign-in, which can leave the page (Google) and
// come back to /login, so it waits in sessionStorage.
export const CARDS_RETURN_KEY = 'agentconnect_cards_return';

export const postSignInPath = (remembered: string | null): string =>
  remembered === CARDS_VIEW ? CARDS_PATH : '/';

interface FieldState {
  isValid?: boolean;
  isEmpty?: boolean;
}

/** Collect's per-field state, keyed by field name. */
export type FieldStates = Record<string, FieldState | undefined>;

// The names Collect's card helpers give their fields, and what the owner calls them.
const FIELD_WORDS: Record<string, string> = {
  cardholder: 'name',
  pan: 'card number',
  'exp-date': 'expiry',
  cvc: 'CVC'
};

/** Name, number and expiry are required; the CVC may be left empty but not half-typed. */
export function canSaveCard(states: FieldStates): boolean {
  const required = ['cardholder', 'pan', 'exp-date'].every((name) => {
    const s = states[name];
    return !!s && s.isValid === true && s.isEmpty !== true;
  });
  const cvc = states.cvc;
  return required && (!cvc || cvc.isEmpty === true || cvc.isValid === true);
}

const CreatedCard = z.looseObject({ data: z.looseObject({ id: z.string().min(1) }) });

/** The card id in the vault's reply to createCard, or null when the reply is not a card. */
export function createdCardId(status: number, body: unknown): string | null {
  // 303 is the vault's duplicate check answering with the card it already holds.
  if (status !== 200 && status !== 201 && status !== 303) return null;
  const card = CreatedCard.safeParse(body);
  return card.success ? card.data.data.id : null;
}

/** A failed save: words for the owner, and what VGS said for the console. Neither holds card data. */
export interface SaveFailure {
  message: string;
  detail: Record<string, unknown>;
}

const VaultErrors = z.looseObject({
  errors: z
    .array(
      z.looseObject({
        error_code: z.string().optional(),
        summary: z.string().optional(),
        detail: z.string().optional()
      })
    )
    .optional(),
  meta: z
    .looseObject({
      observability: z.looseObject({ trace_id: z.string().optional() }).optional()
    })
    .optional()
});

/** The vault answered createCard with something other than a card. */
export function vaultFailure(status: number, body: unknown): SaveFailure {
  const reply = VaultErrors.safeParse(body);
  const errors = (reply.success ? reply.data.errors : undefined) ?? [];
  const codes = errors.flatMap((e) => e.error_code ?? []);
  // 401 and 403 are about the form's short-lived token, not the card.
  const words =
    status === 401 || status === 403
      ? 'The card form timed out. Close it and open it again.'
      : "The card vault couldn't save it. Try again in a moment.";
  return {
    message: `${words} (${['VGS', status, ...codes].join(' ')})`,
    detail: {
      status,
      errors: errors.map(({ error_code, summary, detail }) => ({ error_code, summary, detail })),
      traceId: reply.success ? reply.data.meta?.observability?.trace_id : undefined
    }
  };
}

const InvalidFields = z.record(
  z.string(),
  z.looseObject({
    errors: z.array(z.looseObject({ code: z.number(), message: z.string().optional() })).optional()
  })
);

/** Collect refused to send the card because some fields are invalid. */
export function fieldsFailure(fields: unknown): SaveFailure {
  const parsed = InvalidFields.safeParse(fields);
  // Only the error list is kept: the rest of a field's state includes card digits.
  const invalid = Object.entries(parsed.success ? parsed.data : {}).map(
    ([name, state]) =>
      [name, (state.errors ?? []).map(({ code, message }) => ({ code, message }))] as const
  );
  const words = invalid.map(([name]) => FIELD_WORDS[name] ?? name).join(', ') || 'card details';
  const codes = [...new Set(invalid.flatMap(([, errors]) => errors.map((e) => e.code)))];
  return {
    message: `Check the ${words}. (${['VGS', ...codes].join(' ')})`,
    detail: { fields: Object.fromEntries(invalid) }
  };
}

const UpdateReply = z.looseObject({ status: z.number() });

export const CVC_SAVE_FAILED =
  "We couldn't save the security code. Nothing was charged. Try again.";

/** Null when Collect's updateCard reply says the code was saved; else words for the owner (no card data). */
export function cvcSaveFailure(reply: unknown): string | null {
  const parsed = UpdateReply.safeParse(reply);
  return parsed.success && parsed.data.status === 200 ? null : CVC_SAVE_FAILED;
}

/** The approval page's code field must hold a complete code before Approve opens. */
export function canApproveWithCvc(states: FieldStates): boolean {
  const cvc = states.cvc;
  return !!cvc && cvc.isValid === true && cvc.isEmpty !== true;
}
