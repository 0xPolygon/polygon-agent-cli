import { describe, expect, it } from 'vitest';

import type { ContainerBrowsers } from './checkout-browser-host.ts';

import { ACT, BrowserCheckoutError, BrowserCheckouts, SNAPSHOT } from './browser-checkout.ts';
import { BrowserClosedError } from './checkout-browser-host.ts';
import { SealedKv } from './store.ts';

const WALLET = '0x00000000000000000000000000000000000000AA';

const PAGE = {
  url: 'https://shop.example/p/1',
  title: 'Coffee',
  text: 'Coffee beans',
  elements: ['e1 button "Add to cart"']
};

function fakeKv() {
  const data = new Map<string, string>();
  return {
    get: async (k: string) => data.get(k) ?? null,
    put: async (k: string, v: string) => void data.set(k, v),
    keys: () => [...data.keys()]
  };
}

/** Our checkout browsers as the service uses them: open ones answer, closed ones are gone. */
function fakeBrowsers() {
  const open = new Set<string>();
  const calls: { browser: string; code: string; args: unknown }[] = [];
  let n = 0;
  const browsers = {
    open: async () => {
      const id = `cb_${++n}`;
      open.add(id);
      return id;
    },
    run: async (id: string, code: string, args: unknown) => {
      if (!open.has(id)) throw new BrowserClosedError();
      calls.push({ browser: id, code, args });
      return code === SNAPSHOT
        ? { success: true, result: PAGE }
        : { success: true, result: { opened: false } };
    },
    close: async (id: string) => void open.delete(id)
  };
  return { browsers: browsers as unknown as ContainerBrowsers, open, calls };
}

function setup() {
  const kv = fakeKv();
  const f = fakeBrowsers();
  const make = (wallet = WALLET) =>
    new BrowserCheckouts(
      new SealedKv(kv as unknown as KVNamespace, 'test-credentials-key'),
      f.browsers,
      wallet
    );
  return { kv, ...f, checkouts: make(), make };
}

const START = { productUrl: 'https://shop.example/p/1', description: 'Coffee beans' };

describe('browser checkouts', () => {
  it('opens the product page in a new container and answers with the page', async () => {
    const { checkouts, open, calls } = setup();
    const res = await checkouts.start(START);
    expect(res).toMatchObject({ page: PAGE });
    expect(res.checkout_id).toMatch(/^bco_/);
    expect([...open]).toEqual(['cb_1']);
    expect(calls[0]).toEqual({
      browser: 'cb_1',
      code: ACT,
      args: { action: 'open', url: 'https://shop.example/p/1' }
    });
  });

  it('passes what the agent sends as data, and checks refs, keys and links', async () => {
    const { checkouts, calls } = setup();
    const { checkout_id: id } = await checkouts.start(START);
    await checkouts.act(id, { action: 'type', ref: 'e5', text: '"); evil(); ("' });
    expect(calls.at(-2)).toMatchObject({
      code: ACT,
      args: { action: 'type', ref: 'e5', text: '"); evil(); ("', submit: false }
    });
    expect(calls.at(-1)).toMatchObject({ code: SNAPSHOT });
    await expect(checkouts.act(id, { action: 'click', ref: 'button' })).rejects.toThrow(/ref/);
    await expect(checkouts.act(id, { action: 'press', key: 'Control+w' })).rejects.toThrow(/key/);
    await expect(checkouts.act(id, { action: 'open', url: 'javascript:alert(1)' })).rejects.toThrow(
      /http/
    );
    await expect(
      checkouts.act(id, { action: 'open', url: 'javascript:alert(1)' })
    ).rejects.toBeInstanceOf(BrowserCheckoutError);
  });

  it('closes the container on cancel, and then refuses actions', async () => {
    const { checkouts, open } = setup();
    const { checkout_id: id } = await checkouts.start(START);
    expect(await checkouts.cancel(id)).toEqual({ checkout_id: id, status: 'canceled' });
    expect(open.size).toBe(0);
    await expect(checkouts.look(id)).rejects.toThrow(/canceled/);
  });

  it('fails the checkout once its container has closed', async () => {
    const { checkouts, open } = setup();
    const { checkout_id: id } = await checkouts.start(START);
    open.clear();
    await expect(checkouts.look(id)).rejects.toThrow(/has closed/);
    await expect(checkouts.look(id)).rejects.toThrow(/failed/);
  });

  it('keeps one checkout open at a time', async () => {
    const { checkouts, open } = setup();
    const first = await checkouts.start(START);
    await checkouts.start({ ...START, productUrl: 'https://shop.example/p/2' });
    expect([...open]).toEqual(['cb_2']);
    await expect(checkouts.look(first.checkout_id)).rejects.toThrow(/canceled/);
  });

  it("keeps a wallet's checkouts to that wallet, sealed in KV", async () => {
    const { checkouts, make, kv } = setup();
    const { checkout_id: id } = await checkouts.start(START);
    expect(kv.keys()).toEqual([`browser-checkouts:${WALLET.toLowerCase()}`]);
    await expect(make('0x00000000000000000000000000000000000000bb').look(id)).rejects.toThrow(
      /No such browser checkout/
    );
  });

  it('refuses a missing description or a link that is not http(s)', async () => {
    const { checkouts, open } = setup();
    await expect(checkouts.start({ ...START, description: ' ' })).rejects.toThrow(/description/);
    await expect(checkouts.start({ ...START, productUrl: 'file:///etc/passwd' })).rejects.toThrow(
      /http/
    );
    expect(open.size).toBe(0);
  });
});
