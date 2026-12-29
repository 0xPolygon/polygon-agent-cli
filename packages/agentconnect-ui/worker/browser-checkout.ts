// Shopping in our own hosted browser, for agents that have none (Grok,
// ChatGPT): the agent clicks through the store with our browser tools, one
// Chromium container per checkout (checkout-browser-host.ts), and the owner
// approves paying with a card the agent never sees: the browser types VGS
// session aliases and VGS puts the real card in on the way to the store.
//
// The scripts below are fixed: what the agent sends (refs, text, keys, URLs)
// reaches them as JSON data, never as code.

import { z } from 'zod/v4';

import type { DemoCard, PayConfig } from './browser-pay-config.ts';
import type { BrowserPay, PageTotal } from './browser-pay.ts';
import type { Env } from './index.ts';
import type { PaymentCards } from './payment-cards.ts';
import type { RevealSession, Vgs } from './vgs.ts';

import { aliasFresh, cvcFresh, payConfig } from './browser-pay-config.ts';
import {
  caFingerprints,
  findOrderTotal,
  formatMoney,
  PAY,
  PayResult,
  PROBE,
  ProbeResult,
  showsCardFields,
  storeOutcome
} from './browser-pay.ts';
import {
  BrowserClosedError,
  BrowserHostError,
  ContainerBrowsers
} from './checkout-browser-host.ts';
import { logError } from './log.ts';
import { MoneyError } from './money/errors.ts';
import { agentTokenPays, cardExpired, paymentCards } from './payment-cards.ts';
import { SealedKv } from './store.ts';
import { vgs as vgsClient } from './vgs.ts';

export interface BrowserCheckout {
  id: string;
  browserId: string;
  productUrl: string;
  description: string;
  status:
    | 'browsing'
    | 'awaiting_approval'
    | 'paying'
    | 'paid'
    | 'failed'
    | 'unconfirmed'
    | 'canceled'
    | 'declined'
    | 'expired';
  reason?: string;
  // Set once the agent asks to pay: the owner's approval and what it is for.
  approval?: { id: string; title: string; expiresAt: string };
  origin?: string;
  totalMinor?: number;
  currency?: string;
  storeName?: string;
  card?: { brand: string; last4: string };
  // What the store answered.
  orderNumber?: string;
  message?: string;
  createdAt: string;
  updatedAt: string;
}

/** A refusal the agent can act on: its message is returned as the tool's error. */
export class BrowserCheckoutError extends Error {}

const MAX_KEPT = 20;
// How far along a checkout is: a status never moves back, and an end state never changes.
const END = 3;
const RANK: Record<BrowserCheckout['status'], number> = {
  browsing: 0,
  awaiting_approval: 1,
  paying: 2,
  paid: END,
  failed: END,
  unconfirmed: END,
  canceled: END,
  declined: END,
  expired: END
};
// How long browser_checkout_status waits for the owner and the payment.
const STATUS_WAIT_MS = 25_000;
const PAY_SCRIPT_SEC = 90;
// A browsing script still running when a payment holds the page: how long its probe waits for it.
const BUSY_WAIT_MS = 10_000;
const BUSY_POLL_MS = 500;
// After pressing pay: how long the store gets to answer, and how often we look.
const OUTCOME_MS = 60_000;
const OUTCOME_POLL_MS = 2_000;
// A session that ends sooner than this can't cover typing the card and the store's answer.
const MIN_SESSION_MS = 150_000;
// The tenant's proxy CA is the same for every session: kept for an hour.
const CA_TTL_MS = 60 * 60_000;
let tenantCa: { pem: string; until: number } | null = null;

export function resetTenantCa(): void {
  tenantCa = null;
}
const KEYS = new Set([
  'Enter',
  'Tab',
  'Escape',
  'ArrowDown',
  'ArrowUp',
  'ArrowLeft',
  'ArrowRight',
  'PageDown',
  'PageUp',
  'Space'
]);

// The page as the agent sees it: where it is, its text, and what it can act
// on, each with a ref (e12) for the next action. Main frame only: card fields
// live in the processor's frames, which the agent never sees or types into.
export const SNAPSHOT = `
const P = context.pages().at(-1) ?? page;
await P.bringToFront().catch(() => {});
await P.waitForLoadState('domcontentloaded', { timeout: 8000 }).catch(() => {});
await P.waitForTimeout(ARGS.settleMs ?? 1200);
const seen = await P.evaluate((maxText) => {
  const visible = (el) => {
    const r = el.getBoundingClientRect();
    const s = getComputedStyle(el);
    return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none';
  };
  const clean = (t) => (t || '').replace(/\\s+/g, ' ').trim();
  document.querySelectorAll('[data-oma-ref]').forEach((e) => e.removeAttribute('data-oma-ref'));
  const items = [];
  let n = 0;
  const sel = 'a[href],button,input,select,textarea,summary,[role=button],[role=link],[role=radio],[role=checkbox],[role=option],[role=combobox],[role=tab],[role=menuitem]';
  for (const el of document.querySelectorAll(sel)) {
    if (n >= 200) break;
    const type = (el.getAttribute('type') || '').toLowerCase();
    if (type === 'hidden' || !visible(el) || el.closest('[aria-hidden="true"]')) continue;
    const ref = 'e' + ++n;
    el.setAttribute('data-oma-ref', ref);
    const tag = el.tagName.toLowerCase();
    const label = clean(
      el.getAttribute('aria-label') ||
        (el.labels && el.labels[0] && el.labels[0].innerText) ||
        el.getAttribute('placeholder') ||
        el.innerText ||
        (type === 'submit' || type === 'button' ? el.value : '') ||
        el.getAttribute('title') ||
        el.getAttribute('name')
    ).slice(0, 80);
    let line = ref + ' ' + (el.getAttribute('role') || tag) + (type ? '[' + type + ']' : '') + ' "' + label + '"';
    if ((tag === 'input' && type !== 'checkbox' && type !== 'radio' && type !== 'password') || tag === 'textarea')
      line += ' value="' + clean(el.value).slice(0, 60) + '"';
    if (type === 'checkbox' || type === 'radio' || el.getAttribute('aria-checked') === 'true')
      line += el.checked || el.getAttribute('aria-checked') === 'true' ? ' (checked)' : ' (unchecked)';
    if (tag === 'select')
      line += ' selected="' + clean(el.selectedOptions[0] && el.selectedOptions[0].text) + '" options=' +
        JSON.stringify([...el.options].slice(0, 40).map((o) => clean(o.text)));
    if (el.disabled) line += ' (disabled)';
    if (tag === 'a') line += ' -> ' + (el.getAttribute('href') || '').slice(0, 100);
    items.push(line);
  }
  return { text: clean(document.body ? document.body.innerText : '').slice(0, maxText), elements: items };
}, ARGS.maxText ?? 5000);
return { url: P.url(), title: await P.title(), text: seen.text, elements: seen.elements };
`;

export const ACT = `
const P = context.pages().at(-1) ?? page;
const el = () => P.locator('[data-oma-ref="' + ARGS.ref + '"]').first();
const pagesBefore = context.pages().length;
if (ARGS.action === 'open') {
  await P.goto(ARGS.url, { waitUntil: 'commit', timeout: 30000 });
  await P.waitForLoadState('domcontentloaded', { timeout: 15000 }).catch(() => {});
}
// Styled radios and checkboxes often sit under their label: click through if covered.
if (ARGS.action === 'click') {
  await el().click({ timeout: 8000 }).catch(() => el().click({ force: true, timeout: 5000 }));
}
if (ARGS.action === 'type') {
  await el().fill(ARGS.text, { timeout: 10000 });
  if (ARGS.submit) await el().press('Enter');
}
if (ARGS.action === 'select') {
  await el().selectOption({ label: ARGS.option }, { timeout: 10000 })
    .catch(() => el().selectOption(ARGS.option, { timeout: 10000 }));
}
if (ARGS.action === 'press') await P.keyboard.press(ARGS.key);
if (ARGS.action === 'scroll') await P.mouse.wheel(0, ARGS.down ? 700 : -700);
return { opened: context.pages().length > pagesBefore };
`;

const Page = z.object({
  url: z.string(),
  title: z.string(),
  text: z.string(),
  elements: z.array(z.string())
});
export type Page = z.infer<typeof Page>;

function parseUrl(v: unknown): string {
  let u: URL;
  try {
    u = new URL(typeof v === 'string' ? v.trim() : '');
  } catch {
    throw new BrowserCheckoutError('A full https:// link to the product page is required.');
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') {
    throw new BrowserCheckoutError('Only http(s) links can be opened.');
  }
  return u.toString();
}

/** The owner's approvals, as the checkout needs them (the connection's key keeps them). */
export interface PayApprovals {
  propose(request: BrowserPay): Promise<{ actionId: string; title: string; expiresAt: string }>;
  /** The approval's state, waiting up to waitMs for it to be answered and the payment to finish. */
  view(
    actionId: string,
    waitMs: number
  ): Promise<{ status: string; result?: unknown; error?: { error: string; code?: string } }>;
  /** Declines a pending approval: the state it ends in (already answered ones are left as they are). */
  decline(actionId: string): Promise<string>;
  url(actionId: string): string;
}

/** What paying needs; without both, the checkout can only browse. */
export interface PayDeps {
  vgs?: Pick<
    Vgs,
    'createRevealSession' | 'getRevealSession' | 'revokeRevealSession' | 'proxyCa'
  > | null;
  config?: PayConfig | null;
  // The owner's saved cards; the demo card is the fallback when they have none.
  cards?: Pick<PaymentCards, 'defaultCard' | 'get'> | null;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

type Outcome =
  | { status: 'paid'; orderNumber: string | null }
  | { status: 'failed'; reason: string; message: string }
  | { status: 'unconfirmed'; message: string };

// The card may have been sent and the store hasn't answered, or the aliases
// were typed and pay wasn't pressed: only VGS's count, read once the session
// is gone, says whether the card left.
interface Undetermined {
  status: 'undetermined';
  kind: 'no_answer' | 'not_pressed';
}

const PaidResult = z.object({ message: z.string(), orderNumber: z.string().optional() });

const UNCONFIRMED =
  "Pay was pressed and the card was sent, but the store didn't confirm. Check the store's email before trying again. We won't retry.";

// What the agent is told when the page's total can't be pinned down.
function totalProblem(shown: Extract<PageTotal, { ok: false }>, currency: string): string {
  const found = shown.found.join(', ');
  if (shown.reason === 'currency') {
    return `The page shows its total in another currency (${found}), not ${currency}. Pass the currency the page uses.`;
  }
  if (shown.reason === 'ambiguous') {
    return `The page shows more than one total (${found}), so we can't tell which would be charged. Continue to the payment step where one total is shown.`;
  }
  return "Couldn't find the order total on this page (an amount labelled Total, or on the Pay button). Continue to the payment step where it is shown.";
}

const originOf = (url: string): string | null => {
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
};

const sameSet = (a: string[], b: string[]) =>
  a.length === b.length && a.every((x) => b.includes(x));

export class BrowserCheckouts {
  // A wallet's checkouts are one sealed record, newest last.
  private readonly name: string;
  private readonly vgs: NonNullable<PayDeps['vgs']> | null;
  private readonly config: PayConfig | null;
  private readonly cards: PayDeps['cards'];
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(
    private readonly kv: SealedKv,
    private readonly browsers: ContainerBrowsers,
    wallet: string,
    deps: PayDeps = {}
  ) {
    this.name = `browser-checkouts:${wallet.toLowerCase()}`;
    this.vgs = deps.vgs ?? null;
    this.config = deps.config ?? null;
    this.cards = deps.cards ?? null;
    this.now = deps.now ?? Date.now;
    this.sleep = deps.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  }

  /** Whether the card, the stores and VGS are all set up. */
  get canPay(): boolean {
    return this.vgs !== null && this.config !== null;
  }

  private async list(): Promise<BrowserCheckout[]> {
    return (await this.kv.get<BrowserCheckout[]>(this.name)) ?? [];
  }

  private async find(id: string): Promise<BrowserCheckout> {
    const c = (await this.list()).find((x) => x.id === id);
    if (!c) throw new BrowserCheckoutError('No such browser checkout for this wallet.');
    return c;
  }

  // The list is the agent's mirror of where a checkout stands, never the lock:
  // a stale read must not take a checkout backwards, or out of an end state.
  private async set(id: string, change: Partial<BrowserCheckout>): Promise<void> {
    const now = new Date(this.now()).toISOString();
    const list = (await this.list()).map((x) => {
      if (x.id !== id) return x;
      const to = change.status;
      if (to && to !== x.status && (RANK[x.status] === END || RANK[to] < RANK[x.status])) return x;
      return { ...x, ...change, updatedAt: now };
    });
    await this.kv.put(this.name, list);
  }

  // For what happens after the card may have left: the action record and the
  // host object hold the truth, so a lost write here must not change the outcome.
  private async mirror(id: string, change: Partial<BrowserCheckout>): Promise<void> {
    await this.set(id, change).catch((err) => {
      logError('Saving a checkout status failed; the approval holds the outcome', {
        err,
        checkout: id
      });
    });
  }

  // Calls into the browser, saying what the agent can act on when it is closed or held.
  private async guard<T>(c: BrowserCheckout, call: () => Promise<T>): Promise<T> {
    try {
      return await call();
    } catch (err) {
      if (err instanceof BrowserClosedError) {
        if (c.status === 'browsing' || c.status === 'awaiting_approval')
          await this.set(c.id, { status: 'failed', reason: 'browser_closed' });
        throw new BrowserCheckoutError(
          'The browser for this checkout has closed (it times out after 15 idle minutes). Start a new checkout.'
        );
      }
      if (
        err instanceof BrowserHostError &&
        err.status === 409 &&
        /held for a payment/.test(err.message)
      ) {
        throw new BrowserCheckoutError(
          "Waiting for the owner's approval or paying: the page can't change now. Call browser_checkout_status."
        );
      }
      throw err;
    }
  }

  // A script of the payment's own, which the page being held lets through. One
  // browsing script may still be running when the hold is taken: wait it out.
  private async runHeld(browserId: string, code: string, args: unknown, timeoutSec?: number) {
    const until = this.now() + BUSY_WAIT_MS;
    for (;;) {
      try {
        return await this.browsers.run(browserId, code, args, timeoutSec, { payment: true });
      } catch (err) {
        const busy =
          err instanceof BrowserHostError &&
          err.status === 409 &&
          /still running/.test(err.message);
        if (!busy || this.now() >= until) throw err;
        await this.sleep(BUSY_POLL_MS);
      }
    }
  }

  private async run(
    c: BrowserCheckout,
    code: string,
    args: unknown,
    opts: { payment?: boolean } = {}
  ): Promise<unknown> {
    const res = await this.guard(c, () =>
      opts.payment
        ? this.runHeld(c.browserId, code, args)
        : this.browsers.run(c.browserId, code, args)
    );
    if (!res.success) {
      throw new BrowserCheckoutError(
        `The browser couldn't do that: ${(res.error ?? '').slice(0, 300)}`
      );
    }
    return res.result;
  }

  // The payment's own look at the page, with the page held.
  private async probe(c: BrowserCheckout, args: Record<string, unknown>) {
    return ProbeResult.parse(await this.run(c, PROBE, args, { payment: true }));
  }

  private async snapshot(c: BrowserCheckout, settleMs?: number): Promise<Page> {
    return Page.parse(await this.run(c, SNAPSHOT, settleMs !== undefined ? { settleMs } : {}));
  }

  // Every store's payment hosts: the container refuses them until a payment
  // routes them through VGS. The browser isn't bound to a store when it opens.
  private paymentHosts(): string[] {
    const stores = Object.values(this.config?.stores ?? {});
    return [...new Set(stores.flatMap((s) => s.paymentHosts))];
  }

  // The tenant's CA, trusted by the browser before its first page loads: a
  // restart to trust it later would reload the page and lose what was typed.
  // Without it paying fails closed (ca_changed), so browsing still opens.
  private async tenantCas(): Promise<string[]> {
    if (!this.vgs) return [];
    const now = this.now();
    if (!tenantCa || tenantCa.until <= now) {
      try {
        tenantCa = { pem: (await this.vgs.proxyCa()).caBundle, until: now + CA_TTL_MS };
      } catch (err) {
        logError("Fetching the VGS proxy CA failed; this browser can't pay", { err });
        return [];
      }
    }
    return [tenantCa.pem];
  }

  /** Opens the product page in a new browser. One checkout open at a time. */
  async start(input: { productUrl: unknown; description: unknown }) {
    const productUrl = parseUrl(input.productUrl);
    const description = typeof input.description === 'string' ? input.description.trim() : '';
    if (!description || description.length > 300) {
      throw new BrowserCheckoutError(
        'description is required: what the owner wants, in a sentence.'
      );
    }
    for (const open of (await this.list()).filter((x) => x.status === 'browsing')) {
      await this.cancel(open.id);
    }
    const now = new Date(this.now()).toISOString();
    const c: BrowserCheckout = {
      id: `bco_${crypto.randomUUID()}`,
      browserId: await this.browsers.open(await this.tenantCas(), {
        paymentHosts: this.paymentHosts()
      }),
      productUrl,
      description,
      status: 'browsing',
      createdAt: now,
      updatedAt: now
    };
    await this.kv.put(this.name, [...(await this.list()), c].slice(-MAX_KEPT));
    try {
      await this.run(c, ACT, { action: 'open', url: productUrl });
      return { checkout_id: c.id, page: await this.snapshot(c) };
    } catch (err) {
      // Nothing was handed back, so the agent can't cancel it: don't leave the container running.
      await this.cancel(c.id).catch(() => {});
      throw err;
    }
  }

  /** The page as it stands. Not while a payment holds it: a look in flight would block the payment's own. */
  async look(id: string) {
    return this.snapshot(await this.browsing(id), 300);
  }

  /** One browsing action, then the page as it stands. */
  async act(id: string, args: Record<string, unknown>) {
    const c = await this.browsing(id);
    const action = args.action;
    const ref = typeof args.ref === 'string' ? args.ref : '';
    const needsRef = action === 'click' || action === 'type' || action === 'select';
    if (needsRef && !/^e\d{1,4}$/.test(ref)) {
      throw new BrowserCheckoutError(
        'ref is required: an element ref from the last page, like e12.'
      );
    }
    const data: Record<string, unknown> = { action, ref };
    if (action === 'open') data.url = parseUrl(args.url);
    else if (action === 'type') {
      if (typeof args.text !== 'string' || args.text.length > 500) {
        throw new BrowserCheckoutError('text is required (at most 500 characters).');
      }
      data.text = args.text;
      data.submit = args.submit === true;
    } else if (action === 'select') {
      if (typeof args.option !== 'string' || !args.option) {
        throw new BrowserCheckoutError('option is required: the visible text of the option.');
      }
      data.option = args.option;
    } else if (action === 'press') {
      if (typeof args.key !== 'string' || !KEYS.has(args.key)) {
        throw new BrowserCheckoutError(`key must be one of ${[...KEYS].join(', ')}.`);
      }
      data.key = args.key;
    } else if (action === 'scroll') data.down = args.direction !== 'up';
    else if (action !== 'click') throw new BrowserCheckoutError('Unknown browser action.');
    await this.run(c, ACT, data);
    return this.snapshot(c);
  }

  private async browsing(id: string) {
    const c = await this.find(id);
    if (c.status === 'awaiting_approval') {
      throw new BrowserCheckoutError(
        "Waiting for the owner's approval: the page is held still. Call browser_checkout_status."
      );
    }
    if (c.status === 'paying') {
      throw new BrowserCheckoutError(
        'A payment is in progress. Call browser_checkout_status; never retry it.'
      );
    }
    if (c.status !== 'browsing') {
      throw new BrowserCheckoutError(`This checkout is ${c.status}, and its browser is closed.`);
    }
    return c;
  }

  private async closeBrowser(c: BrowserCheckout, opts: { payment?: boolean } = {}) {
    await this.browsers.close(c.browserId, opts).catch((err) => {
      if (err instanceof BrowserHostError && err.status === 409) {
        throw new BrowserCheckoutError(
          'A payment is in progress. Call browser_checkout_status; never retry it.'
        );
      }
      logError('Closing a checkout browser failed', { err });
    });
  }

  /**
   * At the payment step: holds the page still, checks what it shows, then asks
   * the owner to approve paying it. Nothing is charged until they do. Asking
   * again while the approval is out answers with the same one.
   */
  async pay(
    input: { checkoutId: string; totalCents: unknown; currency: unknown },
    approvals: PayApprovals
  ) {
    const config = this.config;
    if (!config || !this.vgs) {
      throw new BrowserCheckoutError("Paying isn't set up for this browser.");
    }
    const total = input.totalCents;
    if (typeof total !== 'number' || !Number.isSafeInteger(total) || total <= 0) {
      throw new BrowserCheckoutError(
        "total_cents is required: the exact total the page shows, in the currency's smallest unit (cents)."
      );
    }
    if (typeof input.currency !== 'string' || !/^[A-Za-z]{3}$/.test(input.currency)) {
      throw new BrowserCheckoutError('currency is required: three letters, like USD.');
    }
    const currency = input.currency.toUpperCase();
    const c = await this.settle(await this.find(input.checkoutId), approvals, 0);
    if (c.status === 'awaiting_approval' && c.approval) return this.pending(c, approvals);
    if (c.status === 'paying') {
      throw new BrowserCheckoutError('A payment is in progress. Call browser_checkout_status.');
    }
    if (c.status !== 'browsing') {
      throw new BrowserCheckoutError(`This checkout is ${c.status}, and its browser is closed.`);
    }
    // The browser's own object is the serialisation point: from here no browsing
    // script runs, so the page can't change between the checks, the approval and the payment.
    // The owner's default saved card; the demo card only for an owner with none.
    const saved = (await this.cards?.defaultCard()) ?? null;
    const card = saved ?? config.card;
    if (!card) {
      throw new BrowserCheckoutError(
        'The owner has no saved card. Call add_payment_card and give the owner the link, then try again once they have added one.'
      );
    }
    if (saved && cardExpired(saved, this.now())) {
      throw new BrowserCheckoutError(
        "The owner's default card has expired. Ask them to add or choose another card on their dashboard."
      );
    }
    let holdId: string;
    try {
      holdId = await this.guard(c, () => this.browsers.hold(c.browserId));
    } catch (err) {
      if (err instanceof BrowserHostError && err.status === 409) {
        throw new BrowserCheckoutError(
          'An approval or a payment is already under way for this checkout. Call browser_checkout_status.'
        );
      }
      throw err;
    }
    let proposed: string | null = null;
    try {
      const page = await this.probe(c, { closeOthers: true });
      if ('error' in page) {
        throw new BrowserCheckoutError(
          'The page changed while checking it. Look at it and try again.'
        );
      }
      const origin = originOf(page.url);
      const store = origin ? config.stores[origin] : undefined;
      if (!origin || !store) {
        throw new BrowserCheckoutError("Paying at this store isn't set up in this demo.");
      }
      if (!showsCardFields(page, store.paymentHosts)) {
        throw new BrowserCheckoutError(
          'No card fields on this page: fill contact and shipping and continue to the payment step first.'
        );
      }
      const shown = findOrderTotal(page, currency);
      if (!shown.ok) throw new BrowserCheckoutError(totalProblem(shown, currency));
      if (shown.minor !== total) {
        throw new BrowserCheckoutError(
          `The page's total is ${formatMoney(shown.minor, currency)}, not ${formatMoney(total, currency)}. Pass the exact total it shows, with shipping and tax.`
        );
      }
      // A saved card gets a fresh code from the owner at approval; the fallback card has no id to update.
      if (store.cvcRequired && !saved && !cvcFresh(card, this.now())) {
        throw new BrowserCheckoutError(
          "The card's security code has expired (VGS keeps it for an hour). The operator must refresh it before paying here."
        );
      }
      const cardShown = { brand: card.brand, last4: card.last4 };
      // A card with an agent token pays with the token and a one-time code made at approval: no CVC.
      const agentToken = Boolean(saved?.agentTokenId) && agentTokenPays(currency);
      const action = await approvals.propose({
        checkoutId: c.id,
        browserId: c.browserId,
        origin,
        url: page.url,
        totalMinor: total,
        currency,
        description: c.description,
        summary: shown.summary,
        storeName: store.name,
        paymentHosts: store.paymentHosts,
        card: { ...(saved ? { id: saved.id } : {}), ...cardShown },
        cvcRequired: store.cvcRequired && !agentToken,
        ...(agentToken ? { agentToken } : {})
      });
      proposed = action.actionId;
      // Only this approval may claim the held page.
      await this.guard(c, () => this.browsers.bindApproval(c.browserId, holdId, action.actionId));
      const approval = { id: action.actionId, title: action.title, expiresAt: action.expiresAt };
      await this.set(c.id, {
        status: 'awaiting_approval',
        approval,
        origin,
        totalMinor: total,
        currency,
        storeName: store.name,
        card: cardShown
      });
      return this.pending({ ...c, approval }, approvals);
    } catch (err) {
      // Nothing is going to be paid: give the page back, and don't leave an approval that could.
      await this.browsers.release(c.browserId, holdId).catch(() => {});
      if (proposed) await approvals.decline(proposed).catch(() => {});
      throw err;
    }
  }

  private pending(c: BrowserCheckout, approvals: PayApprovals) {
    const approval = c.approval;
    if (!approval) throw new BrowserCheckoutError('No approval is waiting for this checkout.');
    return {
      status: 'pending_approval',
      checkout_id: c.id,
      actionId: approval.id,
      title: approval.title,
      approvalUrl: approvals.url(approval.id),
      expiresAt: approval.expiresAt,
      next: "Nothing has been charged yet. End your reply to the owner with approvalUrl on its own line, then wait. When they say they've answered it, call browser_checkout_status, and again while it says awaiting_approval or paying."
    };
  }

  // Brings a checkout that is waiting on its approval up to date from the
  // approval's own record: declined and expired ones close their browser, a
  // finished payment is read back, and one whose run was lost can't be re-run.
  private async settle(
    c: BrowserCheckout,
    approvals: PayApprovals,
    waitMs: number
  ): Promise<BrowserCheckout> {
    if ((c.status !== 'awaiting_approval' && c.status !== 'paying') || !c.approval) return c;
    const seen = await approvals.view(c.approval.id, waitMs);
    if (seen.status === 'declined' || seen.status === 'expired') {
      await this.closeBrowser(c);
      await this.set(c.id, {
        status: seen.status,
        ...(seen.status === 'declined' ? { reason: 'owner_denied' } : {})
      });
    } else if (seen.status === 'done') {
      // The payment finished but its status write was lost.
      const paid = PaidResult.safeParse(seen.result);
      await this.set(c.id, {
        status: 'paid',
        message: paid.success ? paid.data.message : 'Paid.',
        ...(paid.success && paid.data.orderNumber ? { orderNumber: paid.data.orderNumber } : {})
      });
    } else if (seen.status === 'failed') {
      // The payment's own outcomes are in the action record, so a lagging read
      // of the status can't change them. Only a failure with neither code (a lost
      // run, or a throw before the claim) is guessed from the status.
      const unconfirmed = seen.error?.code === 'payment_unconfirmed';
      const refused = seen.error?.code === 'payment_failed';
      const began = unconfirmed || (!refused && c.status === 'paying');
      // The payment is over by its own record, so its claim no longer guards the browser.
      await this.closeBrowser(c, { payment: true });
      await this.set(c.id, {
        status: began ? 'unconfirmed' : 'failed',
        reason: unconfirmed ? 'no_confirmation' : refused ? 'payment_failed' : 'approval_failed',
        message: unconfirmed
          ? (seen.error?.error ?? UNCONFIRMED)
          : refused && seen.error?.error
            ? seen.error.error
            : began
              ? "The payment began but its result was lost. Check the store's email before trying again."
              : 'The approved payment could not start. Nothing was charged.'
      });
    }
    return this.find(c.id);
  }

  /** Where a checkout stands; waits up to 25 s for the owner's answer and the payment. */
  async status(id: string, approvals: PayApprovals | null) {
    let c = await this.find(id);
    if (approvals) c = await this.settle(c, approvals, STATUS_WAIT_MS);
    const paid = c.status === 'paid' && c.totalMinor !== undefined && c.currency;
    return {
      checkout_id: c.id,
      status: c.status,
      ...(c.storeName ? { merchant: c.storeName } : {}),
      ...(c.totalMinor !== undefined && c.currency
        ? { total: formatMoney(c.totalMinor, c.currency) }
        : {}),
      ...(c.card ? { card: `${c.card.brand} ••••${c.card.last4}` } : {}),
      ...(c.status === 'awaiting_approval' && c.approval && approvals
        ? { approvalUrl: approvals.url(c.approval.id) }
        : {}),
      ...(c.orderNumber ? { orderNumber: c.orderNumber } : {}),
      ...(c.message ? { message: c.message } : {}),
      ...(paid || c.status === 'browsing' ? {} : c.reason ? { reason: c.reason } : {})
    };
  }

  async cancel(id: string, approvals?: PayApprovals | null) {
    const c = await this.find(id);
    if (c.status === 'paying') {
      throw new BrowserCheckoutError(
        "A payment is in progress and can't be canceled. Call browser_checkout_status."
      );
    }
    if (c.status === 'awaiting_approval') {
      if (!approvals || !c.approval) {
        throw new BrowserCheckoutError("Can't cancel while an approval is waiting.");
      }
      const state = await approvals.decline(c.approval.id);
      if (state !== 'declined' && state !== 'expired') {
        throw new BrowserCheckoutError(
          'The owner already approved this payment and it is starting. Call browser_checkout_status; never retry it.'
        );
      }
      await this.closeBrowser(c);
      await this.set(id, { status: 'canceled' });
      return { checkout_id: id, status: 'canceled' };
    }
    if (c.status === 'browsing') {
      await this.closeBrowser(c);
      await this.set(id, { status: 'canceled' });
    }
    return { checkout_id: id, status: c.status === 'browsing' ? 'canceled' : c.status };
  }

  /**
   * Pays an approved checkout, once. Runs in the connection's key object after
   * the owner approves, with the approval's own id. The first thing it does is
   * claim the payment in the browser's own object, which only that approval's
   * hold allows: from then on every failure is final (paid, failed or
   * unconfirmed), never a retry. The session, the route and the browser are
   * always ended afterwards. The KV record only mirrors: the outcome is
   * returned (or thrown) whatever happens to it.
   */
  async payApproved(req: BrowserPay, actionId: string) {
    const { vgs, config } = this;
    if (!vgs || !config) {
      throw new MoneyError({ code: 'not_set_up', message: "Paying isn't set up here." });
    }
    const c = await this.find(req.checkoutId);
    const open = c.status === 'browsing' || c.status === 'awaiting_approval';
    if (c.browserId !== req.browserId || !open || (c.approval && c.approval.id !== actionId)) {
      throw new MoneyError({
        code: 'invalid_input',
        message: `This payment can't run: its checkout is ${c.status}. Nothing was charged.`
      });
    }
    let claimed: boolean;
    try {
      claimed = await this.browsers.claim(c.browserId, actionId);
    } catch (err) {
      if (!(err instanceof BrowserClosedError)) throw err;
      await this.mirror(c.id, { status: 'failed', reason: 'browser_closed' });
      throw new MoneyError({
        code: 'upstream_error',
        message: 'The browser closed before paying. Nothing was charged.'
      });
    }
    if (!claimed) {
      throw new MoneyError({
        code: 'invalid_input',
        message:
          'This payment was already started, or its approval no longer holds the page. Nothing was charged.'
      });
    }
    await this.mirror(c.id, { status: 'paying' });

    const held: { session: RevealSession | null } = { session: null };
    let outcome: Outcome | Undetermined;
    try {
      outcome = await this.attempt({ c, req, vgs, config, held });
    } catch (err) {
      logError('Browser payment failed', { err, checkout: c.id });
      outcome = {
        status: 'failed',
        reason: 'error',
        message: "The payment couldn't be completed. The card was not sent; nothing was charged."
      };
    } finally {
      await this.cleanup(vgs, c.browserId, held.session);
    }
    // Only now, with the session revoked and the browser closed, can VGS's count settle it.
    const final: Outcome =
      outcome.status === 'undetermined'
        ? await this.undetermined(outcome.kind, vgs, held.session)
        : outcome;

    const money = formatMoney(req.totalMinor, req.currency);
    if (final.status === 'paid') {
      const message = `Paid ${money} at ${req.storeName}.${final.orderNumber ? ` Order number ${final.orderNumber}.` : ''}`;
      await this.mirror(c.id, {
        status: 'paid',
        message,
        ...(final.orderNumber ? { orderNumber: final.orderNumber } : {})
      });
      return {
        status: 'paid',
        message,
        ...(final.orderNumber ? { orderNumber: final.orderNumber } : {})
      };
    }
    const reason = final.status === 'failed' ? final.reason : 'no_confirmation';
    await this.mirror(c.id, { status: final.status, reason, message: final.message });
    throw new MoneyError({
      code: final.status === 'failed' ? 'payment_failed' : 'payment_unconfirmed',
      message: final.message
    });
  }

  // What VGS says about the card after the session is gone: nothing was
  // charged only if it reports a reveal count of exactly 0.
  private async undetermined(
    kind: Undetermined['kind'],
    vgs: NonNullable<PayDeps['vgs']>,
    session: RevealSession | null
  ): Promise<Outcome> {
    let count: number | null = null;
    if (session) {
      try {
        count = (await vgs.getRevealSession(session.id))?.revealCount ?? null;
      } catch (err) {
        logError("Reading the card session's reveal count failed", { err, session: session.id });
      }
    }
    if (count === 0) {
      return kind === 'no_answer'
        ? {
            status: 'failed',
            reason: 'card_not_sent',
            message: 'The card never reached the payment processor. Nothing was charged.'
          }
        : {
            status: 'failed',
            reason: 'no_pay_button',
            message: "Couldn't find the pay button. The card was not sent; nothing was charged."
          };
    }
    return {
      status: 'unconfirmed',
      message:
        kind === 'no_answer'
          ? UNCONFIRMED
          : "The card was typed into the payment form but pay couldn't be pressed, and we can't confirm the card wasn't sent. Check the store's email before trying again. We won't retry."
    };
  }

  // Everything between the claim and the store's answer. A throw means the
  // card was never sent; once the aliases are typed every path returns an outcome.
  private async attempt(p: {
    c: BrowserCheckout;
    req: BrowserPay;
    vgs: NonNullable<PayDeps['vgs']>;
    config: PayConfig;
    held: { session: RevealSession | null };
  }): Promise<Outcome | Undetermined> {
    const { c, req, vgs, config, held } = p;
    const store = config.stores[req.origin];
    const unsent = (reason: string, message: string): Outcome => ({
      status: 'failed',
      reason,
      message: `${message} The card was not sent; nothing was charged.`
    });

    // A saved card is read again now: removed or changed since the approval means no payment.
    const card: (DemoCard & { agentTokenId?: string }) | null | undefined = req.card.id
      ? await this.cards?.get(req.card.id)
      : config.card;
    if (req.card.id && !card) {
      return unsent('card_removed', 'The card was removed after the purchase was approved.');
    }

    // The page, the store and the card must still be what the owner approved:
    // the same address, the same total in the same currency, and the same order above it.
    const page = await this.probe(c, { url: req.url });
    if ('error' in page) {
      return unsent('page_changed', 'The payment page is no longer open at the approved address.');
    }
    const shown = findOrderTotal(page, req.currency);
    if (
      !store ||
      page.url !== req.url ||
      originOf(page.url) !== req.origin ||
      !sameSet(store.paymentHosts, req.paymentHosts) ||
      !card ||
      card.last4 !== req.card.last4 ||
      !showsCardFields(page, store.paymentHosts) ||
      !shown.ok ||
      shown.minor !== req.totalMinor ||
      shown.summary !== req.summary ||
      (req.cvcRequired ?? false) !== (store.cvcRequired && !req.agentToken) ||
      (req.agentToken === true &&
        (!card.agentTokenId ||
          (req.token !== undefined && req.token.tokenId !== card.agentTokenId)))
    ) {
      return unsent('page_changed', 'The payment page changed after it was approved.');
    }
    const before = { url: page.url, text: page.text };
    // The token's number and one-time code, made when the owner approved; they last an hour.
    const token = req.agentToken ? req.token : undefined;
    if (req.agentToken && !(token && aliasFresh(token.at, this.now()))) {
      return unsent('card_token_expired', "The card's one-time code has expired.");
    }
    // The code typed for this approval first; the one saved with the card only while it still lasts.
    const cvc =
      req.cvc && aliasFresh(req.cvc.at, this.now())
        ? req.cvc.alias
        : cvcFresh(card, this.now())
          ? card.cvcAlias
          : undefined;
    if (store.cvcRequired && !token && !cvc) {
      return unsent('card_cvc_expired', "The card's security code has expired.");
    }

    const session = await vgs.createRevealSession({
      cards: [
        token
          ? {
              number: {
                alias: token.numberAlias,
                format: 'card_number' as const,
                bin: token.bin,
                length: token.length,
                storage: 'VOLATILE' as const
              },
              cvc: {
                alias: token.codeAlias,
                format: 'card_cvc' as const,
                storage: 'VOLATILE' as const
              }
            }
          : {
              number: { alias: card.panAlias, bin: card.bin, storage: 'PERSISTENT' as const },
              ...(cvc ? { cvc: { alias: cvc, storage: 'VOLATILE' as const } } : {})
            }
      ],
      allowedHosts: store.paymentHosts,
      context: { checkout_id: req.checkoutId, merchant: req.storeName }
    });
    held.session = session;
    const first = session.cards[0];
    if (
      !first ||
      session.state !== 'active' ||
      !(Date.parse(session.expiresAt) - this.now() >= MIN_SESSION_MS)
    ) {
      return unsent('session_too_short', "The card session didn't last long enough to pay.");
    }

    // The browser must already trust the session's CA: a restart would reload the page.
    let trusted: string[];
    try {
      trusted = (
        await this.browsers.setRoute(c.browserId, {
          proxyUrl: session.proxy.url,
          caBundle: session.proxy.caBundle,
          hosts: store.paymentHosts
        })
      ).trustedCas;
    } catch (err) {
      if (err instanceof BrowserHostError && err.status === 409) {
        return unsent('ca_changed', "The card session's certificate isn't trusted by the browser.");
      }
      throw err;
    }
    const needed = await caFingerprints(session.proxy.caBundle);
    if (needed.length === 0 || !needed.every((f) => trusted.includes(f))) {
      return unsent('ca_changed', "The card session's certificate isn't trusted by the browser.");
    }

    // A token has its own expiry, which the store must be given instead of the card's.
    const expiry = token ?? card;
    const month = String(expiry.expMonth).padStart(2, '0');
    try {
      const res = await this.browsers.run(
        c.browserId,
        PAY,
        {
          url: req.url,
          paymentHosts: store.paymentHosts,
          number: first.number,
          expiry: `${month}/${String(expiry.expYear).slice(-2)}`,
          name: card.holder,
          ...(first.cvc ? { cvc: first.cvc } : {})
        },
        PAY_SCRIPT_SEC,
        { payment: true }
      );
      const result = res.success ? PayResult.safeParse(res.result) : null;
      if (result?.success && 'error' in result.data) {
        const error = result.data.error;
        if (error === 'no_card_fields') {
          return unsent(error, "Couldn't type the card into this checkout's payment form.");
        }
        if (error === 'page_changed') {
          return unsent(error, 'The payment page changed after it was approved.');
        }
        // The aliases were typed, so VGS's count decides what to say.
        return { status: 'undetermined', kind: 'not_pressed' };
      }
    } catch (err) {
      // Pay may or may not have been pressed: what VGS revealed decides below.
      logError('The pay script did not finish', { err, checkout: c.id });
    }

    const answer = await this.waitForOutcome(c.browserId, before);
    if (answer?.kind === 'confirmed') return { status: 'paid', orderNumber: answer.orderNumber };
    if (answer?.kind === 'refused') {
      return { status: 'failed', reason: 'card_declined', message: answer.message };
    }
    return { status: 'undetermined', kind: 'no_answer' };
  }

  // Only a change after pay counts, so the page as it was before is the baseline.
  private async waitForOutcome(browserId: string, before: { url: string; text: string }) {
    const until = this.now() + OUTCOME_MS;
    do {
      try {
        const res = await this.browsers.run(browserId, PROBE, { first: true }, 20, {
          payment: true
        });
        const probe = res.success ? ProbeResult.safeParse(res.result) : null;
        const answer =
          probe?.success && !('error' in probe.data) ? storeOutcome(probe.data, before) : null;
        if (answer) return answer;
      } catch (err) {
        if (err instanceof BrowserClosedError) return null;
        // The page may be mid-navigation, or the pay script still finishing: look again.
      }
      await this.sleep(OUTCOME_POLL_MS);
    } while (this.now() < until);
    return null;
  }

  // Each step on its own: a failed revoke must not keep the browser open.
  private async cleanup(
    vgs: NonNullable<PayDeps['vgs']>,
    browserId: string,
    session: RevealSession | null
  ) {
    if (session) {
      await vgs.revokeRevealSession(session.id).catch((err) => {
        logError('Revoking a reveal session failed', { err, session: session.id });
      });
    }
    await this.browsers.clearRoute(browserId).catch((err) => {
      logError('Clearing the payment route failed', { err });
    });
    await this.browsers.close(browserId, { payment: true }).catch((err) => {
      logError('Closing a checkout browser failed', { err });
    });
  }
}

/** What browser checkouts read from the worker's bindings. */
export type BrowserEnv = Pick<
  Env,
  | 'CHECKOUT_BROWSER'
  | 'OAUTH_KV'
  | 'CREDENTIALS_KEY'
  | 'VGS_VAULT_ID'
  | 'VGS_CLIENT_ID'
  | 'VGS_CLIENT_SECRET'
  | 'VGS_COLLECT_CLIENT_ID'
  | 'VGS_COLLECT_CLIENT_SECRET'
  | 'VGS_DEMO_CARD'
  | 'VGS_DEMO_STORES'
>;

/** A wallet's browser checkouts, or null where our browsers or the KV that keeps them aren't set up. */
export function browserCheckouts(env: BrowserEnv, wallet: string): BrowserCheckouts | null {
  const { CHECKOUT_BROWSER, OAUTH_KV, CREDENTIALS_KEY } = env;
  if (!CHECKOUT_BROWSER || !OAUTH_KV || !CREDENTIALS_KEY) return null;
  return new BrowserCheckouts(
    new SealedKv(OAUTH_KV, CREDENTIALS_KEY),
    new ContainerBrowsers(CHECKOUT_BROWSER),
    wallet,
    { vgs: vgsClient(env), config: payConfig(env), cards: paymentCards(env, wallet) }
  );
}
