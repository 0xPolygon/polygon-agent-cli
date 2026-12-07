// Browsing a store in our own hosted browser, for agents that have none (Grok,
// ChatGPT): the agent clicks through the store with our browser tools, one
// Chromium container per checkout (checkout-browser-host.ts). Paying is not
// wired up yet; a checkout can only browse, be canceled, or fail.
//
// The scripts below are fixed: what the agent sends (refs, text, keys, URLs)
// reaches them as JSON data, never as code.

import { z } from 'zod/v4';

import type { Env } from './index.ts';

import { BrowserClosedError, ContainerBrowsers } from './checkout-browser-host.ts';
import { logError } from './log.ts';
import { SealedKv } from './store.ts';

export interface BrowserCheckout {
  id: string;
  browserId: string;
  productUrl: string;
  description: string;
  status: 'browsing' | 'canceled' | 'failed';
  reason?: string;
  createdAt: string;
  updatedAt: string;
}

/** A refusal the agent can act on: its message is returned as the tool's error. */
export class BrowserCheckoutError extends Error {}

const MAX_KEPT = 20;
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

export class BrowserCheckouts {
  // A wallet's checkouts are one sealed record, newest last.
  private readonly name: string;

  constructor(
    private readonly kv: SealedKv,
    private readonly browsers: ContainerBrowsers,
    wallet: string
  ) {
    this.name = `browser-checkouts:${wallet.toLowerCase()}`;
  }

  private async list(): Promise<BrowserCheckout[]> {
    return (await this.kv.get<BrowserCheckout[]>(this.name)) ?? [];
  }

  private async find(id: string): Promise<BrowserCheckout> {
    const c = (await this.list()).find((x) => x.id === id);
    if (!c) throw new BrowserCheckoutError('No such browser checkout for this wallet.');
    return c;
  }

  private async set(id: string, change: Partial<BrowserCheckout>): Promise<void> {
    const now = new Date().toISOString();
    const list = (await this.list()).map((x) =>
      x.id === id ? { ...x, ...change, updatedAt: now } : x
    );
    await this.kv.put(this.name, list);
  }

  private async run(c: BrowserCheckout, code: string, args: unknown): Promise<unknown> {
    let res;
    try {
      res = await this.browsers.run(c.browserId, code, args);
    } catch (err) {
      if (err instanceof BrowserClosedError) {
        if (c.status === 'browsing')
          await this.set(c.id, { status: 'failed', reason: 'browser_closed' });
        throw new BrowserCheckoutError(
          'The browser for this checkout has closed (it times out after 15 idle minutes). Start a new checkout.'
        );
      }
      throw err;
    }
    if (!res.success) {
      throw new BrowserCheckoutError(
        `The browser couldn't do that: ${(res.error ?? '').slice(0, 300)}`
      );
    }
    return res.result;
  }

  private async snapshot(c: BrowserCheckout, settleMs?: number): Promise<Page> {
    return Page.parse(await this.run(c, SNAPSHOT, settleMs !== undefined ? { settleMs } : {}));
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
    const now = new Date().toISOString();
    const c: BrowserCheckout = {
      id: `bco_${crypto.randomUUID()}`,
      browserId: await this.browsers.open(),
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

  /** The page as it stands. */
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
    if (c.status !== 'browsing') {
      throw new BrowserCheckoutError(`This checkout is ${c.status}, and its browser is closed.`);
    }
    return c;
  }

  async cancel(id: string) {
    const c = await this.find(id);
    if (c.status === 'browsing') {
      await this.browsers.close(c.browserId).catch((err) => {
        logError('Closing a checkout browser failed', { err });
      });
      await this.set(id, { status: 'canceled' });
    }
    return { checkout_id: id, status: c.status === 'browsing' ? 'canceled' : c.status };
  }
}

/** A wallet's browser checkouts, or null where our browsers or the KV that keeps them aren't set up. */
export function browserCheckouts(env: Env, wallet: string): BrowserCheckouts | null {
  const { CHECKOUT_BROWSER, OAUTH_KV, CREDENTIALS_KEY } = env;
  if (!CHECKOUT_BROWSER || !OAUTH_KV || !CREDENTIALS_KEY) return null;
  return new BrowserCheckouts(
    new SealedKv(OAUTH_KV, CREDENTIALS_KEY),
    new ContainerBrowsers(CHECKOUT_BROWSER),
    wallet
  );
}
