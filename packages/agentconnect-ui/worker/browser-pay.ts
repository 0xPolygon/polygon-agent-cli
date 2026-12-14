// Paying in our checkout browser: the fixed scripts that type the card and read
// the store's answer, the checks on what the page shows, and how the answer is
// read. The scripts are fixed text: nothing from the agent or the page reaches
// them as code, and the session's aliases arrive as data in ARGS.

import { z } from 'zod/v4';

import type { AgentTokenPayment } from './payment-cards.ts';

// Currencies without minor units, and those with three.
const ZERO_DECIMAL = new Set(['jpy', 'krw', 'vnd', 'clp', 'isk', 'ugx', 'xaf', 'xof', 'pyg']);
const THREE_DECIMAL = new Set(['kwd', 'bhd', 'jod', 'omr', 'tnd', 'lyd']);

/** Decimal places of a currency's smallest unit. */
export function minorDigits(currency: string): 0 | 2 | 3 {
  const c = currency.toLowerCase();
  return ZERO_DECIMAL.has(c) ? 0 : THREE_DECIMAL.has(c) ? 3 : 2;
}

/** What an approved payment is bound to, saved with the approval and checked again before paying. */
export interface BrowserPay {
  checkoutId: string;
  browserId: string;
  // The payment page's origin, and its exact address: the page must still be there at pay time.
  origin: string;
  url: string;
  totalMinor: number;
  currency: string;
  // The agent's words, not the store's.
  description: string;
  // The page's own order-summary text near its total (capped).
  summary: string;
  storeName: string;
  paymentHosts: string[];
  // id is the owner's saved card; absent for the fallback demo card.
  card: { id?: string; brand: string; last4: string };
  // Whether the store needs a security code, as the page was checked: the owner types one on the approval page.
  cvcRequired?: boolean;
  // The code the owner typed for this approval. Set only by the worker when it is approved, kept
  // in this approval's record alone and never shown to the agent or the page.
  cvc?: { alias: string; at: string };
  // The card pays with its Mastercard agent token instead of its number and CVC.
  agentToken?: boolean;
  // The token's number and one-time code for this approval, as aliases. Set only by the worker when
  // it is approved, like `cvc`.
  token?: AgentTokenPayment;
}

// Which tab a script works on. Before the payment: the last one, as the agent
// sees it. Once held for a payment: the tab at the approved address only, and
// every other tab is closed, so no page left open can navigate it or take the
// card. After pressing pay: the first (the only one left).
const PICK = `
const pages = context.pages();
let P;
if (ARGS.url) {
  P = pages.find((p) => p.url() === ARGS.url);
  if (!P) return { error: 'page_changed' };
} else {
  P = (ARGS.first ? pages[0] : pages.at(-1)) ?? page;
}
if (ARGS.url || ARGS.closeOthers) {
  for (const p of pages) if (p !== P) await p.close().catch(() => {});
}
`;

// Pay buttons: the real one, not a wallet or buy-later button that also says pay.
export const PAY_BUTTON =
  /\b(?:pay(?:\s+now)?|place\s+order|complete\s+(?:order|purchase)|buy\s+now|submit\s+order|confirm\s+order)\b/i;
const WALLET_BUTTON =
  /pay\s*pal|apple\s*pay|google\s*pay|g\s*pay|shop\s*pay|amazon\s*pay|pay\s*later|pay\s*in\s*\d|klarna|afterpay|affirm|venmo/i;

export const isPayButton = (text: string): boolean =>
  PAY_BUTTON.test(text) && !WALLET_BUTTON.test(text);

const PAY_BUTTON_ARGS = `
const PAYRE = new RegExp(${JSON.stringify(PAY_BUTTON.source)}, 'i');
const WALLETRE = new RegExp(${JSON.stringify(WALLET_BUTTON.source)}, 'i');
`;

// The page's text, buttons and whether it shows card fields: in the main frame
// by autocomplete, or in a frame (reported by host: the caller decides which
// hosts count).
export const PROBE = `
${PICK}
const CARD = ['input[autocomplete="cc-number"]', 'input#number', 'input[name="cardnumber"]', 'input[name="number"]', 'input[name="cardNumber"]'];
const cardFields = (await P.locator('input[autocomplete="cc-number"]').count().catch(() => 0)) > 0;
const frameHosts = [];
for (const f of P.frames()) {
  if (f === P.mainFrame()) continue;
  let host;
  try { host = new URL(f.url()).hostname; } catch { continue; }
  for (const s of CARD) {
    if (await f.locator(s).count().catch(() => 0)) { frameHosts.push(host); break; }
  }
}
const seen = await P.evaluate(() => {
  const clean = (t) => (t || '').replace(/\\s+/g, ' ').trim().slice(0, 80);
  const buttons = [...document.querySelectorAll('button,input[type=submit],input[type=button],[role=button]')]
    .filter((el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; })
    .map((el) => clean(el.innerText || el.value))
    .filter(Boolean)
    .slice(0, 30);
  return { text: (document.body ? document.body.innerText : '').slice(0, 20000), buttons };
});
return { url: P.url(), text: seen.text, buttons: seen.buttons, cardFields, frameHosts };
`;

const ProbePage = z.object({
  url: z.string(),
  text: z.string(),
  cardFields: z.boolean(),
  frameHosts: z.array(z.string()).default([]),
  buttons: z.array(z.string()).default([])
});
export type ProbePage = z.infer<typeof ProbePage>;

// 'page_changed': the approved page is no longer open.
export const ProbeResult = z.union([ProbePage, z.object({ error: z.literal('page_changed') })]);

/** Whether the page has card fields we may type into: its own, or a frame on one of these hosts. */
export const showsCardFields = (page: ProbePage, paymentHosts: string[]): boolean =>
  page.cardFields || page.frameHosts.some((h) => paymentHosts.includes(h));

// Types the session's aliases for the number (and the CVC, when there is one),
// the expiry and the name as they are, then presses pay once. Only on the page
// at the approved address; only in its main frame (by autocomplete) or in
// frames on the store's payment hosts.
export const PAY = `
${PICK}
${PAY_BUTTON_ARGS}
const SETS = {
  number: ['input[autocomplete="cc-number"]', 'input#number', 'input[name="cardnumber"]', 'input[name="number"]', 'input[name="cardNumber"]'],
  expiry: ['input[autocomplete="cc-exp"]', 'input#expiry', 'input[name="exp-date"]', 'input[name="expiry"]', 'input[name="cardExpiry"]'],
  cvc: ['input[autocomplete="cc-csc"]', 'input#verification_value', 'input[name="cvc"]', 'input[name="securityCode"]', 'input[name="cardCvc"]'],
  name: ['input[autocomplete="cc-name"]', 'input#name', 'input[name="ccname"]', 'input[name="cardholderName"]']
};
const frameAllowed = (f) => {
  if (f === P.mainFrame()) return true;
  try {
    const u = new URL(f.url());
    return u.protocol === 'https:' && ARGS.paymentHosts.includes(u.hostname);
  } catch {
    return false;
  }
};
// The field a person types in. Card frames also hold hidden copies for
// autofill (Shopify's number frame has an aria-hidden expiry), so skip those.
const find = async (kind) => {
  for (const f of P.frames()) {
    if (!frameAllowed(f)) continue;
    const main = f === P.mainFrame();
    for (const s of SETS[kind]) {
      if (main && !s.includes('autocomplete')) continue;
      const all = f.locator(s + ':not([aria-hidden="true"]):not([tabindex="-1"]):not([type="hidden"])');
      const count = await all.count().catch(() => 0);
      for (let i = 0; i < count; i++) {
        const loc = all.nth(i);
        if (!(await loc.isVisible().catch(() => false))) continue;
        const box = await loc.boundingBox().catch(() => null);
        if (box && box.width > 4 && box.height > 4) return loc;
      }
    }
  }
  return null;
};
const type = async (loc, value) => {
  await loc.click({ timeout: 5000 }).catch(() => loc.focus());
  await loc.press('ControlOrMeta+a').catch(() => {});
  await loc.press('Backspace').catch(() => {});
  await loc.pressSequentially(value, { delay: 60 });
};
const number = await find('number');
const expiry = await find('expiry');
const cvc = ARGS.cvc ? await find('cvc') : null;
if (!number || !expiry || (ARGS.cvc && !cvc)) return { error: 'no_card_fields' };
if (P.url() !== ARGS.url) return { error: 'page_changed' };
await type(number, ARGS.number);
await type(expiry, ARGS.expiry);
if (cvc) await type(cvc, ARGS.cvc);
const name = await find('name');
if (name && !(await name.inputValue().catch(() => '')) && ARGS.name) await type(name, ARGS.name);
await P.waitForTimeout(800);
let button = null;
for (const s of ['#checkout-pay-button', 'button[type="submit"]', 'button', 'input[type="submit"]']) {
  const loc = s === '#checkout-pay-button' ? P.locator(s) : P.locator(s).filter({ hasText: PAYRE, hasNotText: WALLETRE });
  const count = await loc.count();
  for (let i = 0; i < count; i++) {
    if (await loc.nth(i).isVisible().catch(() => false)) { button = loc.nth(i); break; }
  }
  if (button) break;
}
if (!button) return { error: 'no_pay_button' };
// The aliases are typed: a page that moved since would receive them.
if (P.url() !== ARGS.url) return { error: 'page_moved' };
await button.click({ timeout: 10000 });
return { pressed: true };
`;

// no_card_fields and page_changed: nothing was typed. no_pay_button and
// page_moved: the aliases were typed but pay wasn't pressed.
export const PayResult = z.union([
  z.object({ pressed: z.literal(true) }),
  z.object({ error: z.enum(['no_card_fields', 'page_changed', 'no_pay_button', 'page_moved']) })
]);

// Currencies a price is printed with: a symbol, or a three-letter code. A bare
// '$' is US dollars only; other dollars need their own mark or code.
const SYMBOLS: Record<string, string> = {
  $: 'USD',
  US$: 'USD',
  '€': 'EUR',
  '£': 'GBP',
  '¥': 'JPY',
  CA$: 'CAD',
  C$: 'CAD',
  AU$: 'AUD',
  A$: 'AUD'
};
const NUM = String.raw`\d{1,3}(?:[ \u00a0\u202f'.,]\d{3})+(?:[.,]\d{1,3})?|\d+(?:[.,]\d{1,3})?`;
const CUR = String.raw`US\$|CA\$|AU\$|C\$|A\$|[$€£¥]|\b[A-Z]{3}\b`;
const AMOUNT = new RegExp(String.raw`(?:(${CUR})\s*)?(${NUM})(?:\s*(${CUR}))?`, 'g');

/** An amount as printed ("1.234,50", "36.50", "1 234") in a currency's smallest unit; null if it isn't one. */
export function parseMinor(printed: string, currency: string): number | null {
  const digits = minorDigits(currency);
  const clean = printed.replace(/[ '\u00a0\u202f]/g, '');
  const last = /^(.*)([.,])(\d+)$/.exec(clean);
  let whole = clean;
  let frac = '';
  // The last separator is the decimal point only if it fits the currency's
  // decimals and isn't also used to group thousands.
  if (last && (last[3] ?? '').length <= digits && clean.split(last[2] ?? '').length === 2) {
    whole = last[1] ?? '';
    frac = last[3] ?? '';
  }
  const units = Number(whole.replace(/[.,]/g, ''));
  const minor = units * 10 ** digits + Number(frac.padEnd(digits, '0') || 0);
  return Number.isSafeInteger(minor) ? minor : null;
}

interface Priced {
  minor: number;
  currency: string;
}

// The amounts with a currency mark in some text; a bare number isn't a price.
function pricesIn(text: string): Priced[] {
  const out: Priced[] = [];
  for (const m of text.matchAll(AMOUNT)) {
    const mark = m[1] ?? m[3];
    if (!mark) continue;
    const currency = SYMBOLS[mark] ?? (/^[A-Z]{3}$/.test(mark) ? mark : null);
    const minor = currency ? parseMinor(m[2] ?? '', currency) : null;
    if (currency && minor !== null) out.push({ minor, currency });
  }
  return out;
}

// A line that names the total of the order: not a subtotal, and not a total of something else.
const TOTAL_LABEL =
  /(?<![a-z])(?:(?:grand|order)\s+)?total(?:\s+(?:due|amount|price|payable|to\s+pay))?\b|amount\s+(?:due|to\s+pay|payable)|balance\s+due/i;
const NOT_THE_TOTAL =
  /^\s*:?\s*(?:savings|discount|tax|shipping|items?|before|weight|quantity|qty)/i;
// A line that is only an amount: the value half of a label/value layout.
const ONLY_AN_AMOUNT = /^[^\d]{0,4}[\d.,' ]+[^\d]{0,4}$/;

export type PageTotal =
  | { ok: true; minor: number; currency: string; summary: string }
  | { ok: false; reason: 'none' | 'currency' | 'ambiguous'; found: string[] };

/**
 * The order total the page shows, in the given currency: the amount on a line
 * labelled total (or on the page's pay button), never just any number. Where
 * the page shows no such amount, or more than one different one, it is refused:
 * what the owner approves must be what the page asks for.
 */
export function findOrderTotal(
  page: { text: string; buttons?: string[] },
  currency: string
): PageTotal {
  const want = currency.toUpperCase();
  const lines = page.text
    .replace(/[\u00a0\u202f]/g, ' ')
    .split(/\n+/)
    .map((l) => l.trim())
    .filter(Boolean);
  const labelled: (Priced & { line: number })[] = [];
  for (const [i, line] of lines.entries()) {
    const label = TOTAL_LABEL.exec(line);
    if (!label) continue;
    const rest = line.slice(label.index + label[0].length);
    if (NOT_THE_TOTAL.test(rest)) continue;
    const next = lines[i + 1] ?? '';
    const own = pricesIn(rest);
    const found = own.length > 0 ? own : ONLY_AN_AMOUNT.test(next) ? pricesIn(next) : [];
    for (const p of found) labelled.push({ ...p, line: i });
  }
  const fromButtons = (page.buttons ?? []).filter(isPayButton).flatMap(pricesIn);
  const all: Priced[] = [...labelled, ...fromButtons];
  const matching = all.filter((p) => p.currency === want);
  if (matching.length === 0) {
    return {
      ok: false,
      reason: all.length > 0 ? 'currency' : 'none',
      found: [...new Set(all.map((p) => formatMoney(p.minor, p.currency)))]
    };
  }
  // A total in another currency as well may be one the agent typed into a field
  // the page echoes (a name, an address), so which one is charged can't be told.
  if (matching.length !== all.length) {
    return {
      ok: false,
      reason: 'ambiguous',
      found: [...new Set(all.map((p) => formatMoney(p.minor, p.currency)))]
    };
  }
  const distinct = [...new Set(matching.map((p) => p.minor))];
  const first = distinct[0];
  if (first === undefined || distinct.length > 1) {
    return { ok: false, reason: 'ambiguous', found: distinct.map((m) => formatMoney(m, want)) };
  }
  // What the page prints above its total: the order the owner is paying for.
  const at = labelled.find((p) => p.currency === want)?.line;
  const summary =
    at === undefined
      ? ''
      : lines
          .slice(Math.max(0, at - 8), at + 1)
          .join(' | ')
          .replace(/\p{Cc}/gu, '')
          .slice(0, 400);
  return { ok: true, minor: first, currency: want, summary };
}

export function formatMoney(minor: number, currency: string): string {
  const digits = minorDigits(currency);
  const value = minor / 10 ** digits;
  try {
    return new Intl.NumberFormat('en', {
      style: 'currency',
      currency: currency.toUpperCase()
    }).format(value);
  } catch {
    return `${value.toFixed(digits)} ${currency.toUpperCase()}`;
  }
}

// What a store shows once it has answered the payment: a thank-you or order
// page, or a refusal in place on the checkout page.
const CONFIRMED_URL = /\/(thank[-_]?you|orders?\/|order[-_]?(confirmation|received|complete))/i;
const CONFIRMED_TEXT =
  /thank you for your (order|purchase)|your order (is|has been) (confirmed|placed|received)|order confirmed/i;
const REFUSED_TEXT =
  /[^.\n]*(payment (couldn['\u2019]t|could not|wasn['\u2019]t|was not) be (verified|processed|completed)|card (was|has been) declined|(payment|transaction) (was )?declined|payment (failed|was unsuccessful))[^.\n]*\.?/i;
// The store chooses this text: short ones only.
const ORDER_NUMBER =
  /\b(?:order|confirmation)\s*(?:number|no\.?|#)\s*:?\s*#?\s*([A-Z0-9][A-Z0-9-]{3,31})(?![A-Z0-9-])/i;

/**
 * The store's answer to the payment, read against the page as it was just
 * before pay: only a change counts (a new address, or text that wasn't there),
 * never what the payment page already said.
 */
export function storeOutcome(
  page: { url: string; text: string },
  before: { url: string; text: string }
): { kind: 'confirmed'; orderNumber: string | null } | { kind: 'refused'; message: string } | null {
  let pathname = '';
  try {
    pathname = new URL(page.url).pathname;
  } catch {
    // no address yet: the text decides
  }
  const newText = (re: RegExp) => re.test(page.text) && !re.test(before.text);
  if ((page.url !== before.url && CONFIRMED_URL.test(pathname)) || newText(CONFIRMED_TEXT)) {
    return { kind: 'confirmed', orderNumber: ORDER_NUMBER.exec(page.text)?.[1] ?? null };
  }
  const refused = REFUSED_TEXT.exec(page.text)?.[0].trim();
  if (refused && !before.text.includes(refused)) {
    return { kind: 'refused', message: refused.slice(0, 200) };
  }
  return null;
}

/**
 * SHA-256 fingerprints (lowercase hex of the DER) of the certificates in a PEM
 * bundle: the form the container reports the CAs its browser trusts in.
 */
export async function caFingerprints(pem: string): Promise<string[]> {
  const out: string[] = [];
  for (const m of pem.matchAll(/-----BEGIN CERTIFICATE-----([\s\S]*?)-----END CERTIFICATE-----/g)) {
    const der = Uint8Array.from(atob((m[1] ?? '').replace(/\s+/g, '')), (c) => c.charCodeAt(0));
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', der));
    out.push(Array.from(digest, (b) => b.toString(16).padStart(2, '0')).join(''));
  }
  return out;
}
