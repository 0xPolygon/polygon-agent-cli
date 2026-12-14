import { afterEach, describe, expect, it } from 'vitest';

import type { CardRegistry, StoredCard } from './payment-cards.ts';
import type { VgsCard } from './vgs.ts';

import { brandFromBin, CardError, PaymentCards, registryKey } from './payment-cards.ts';
import { SealedKv } from './store.ts';
import { resetVgsTokenCache, Vgs } from './vgs.ts';

const WALLET = '0x00000000000000000000000000000000000000AA';
const AUTH = 'https://auth.verygoodsecurity.com/auth/realms/vgs/protocol/openid-connect/token';
const NOW = Date.parse('2026-12-10T10:00:00.000Z');
const DEMO_ALIAS = 'tok_demo_pan';

const OTHER = '0x00000000000000000000000000000000000000bb';
const mine = { meta: { owner_wallet: WALLET } };

// `meta` in `over` goes where VGS puts it: beside the attributes.
const vgsCard = (
  id: string,
  { meta, ...over }: Partial<VgsCard['attributes']> & Pick<VgsCard, 'meta'> = {}
): VgsCard => ({
  id,
  ...(meta ? { meta } : {}),
  attributes: {
    pan_alias: `tok_pan_${id}`,
    bin: '411111',
    last4: '1111',
    exp_month: 12,
    exp_year: 2027,
    card_brand: 'visa',
    cardholder: { name: 'Test Shopper' },
    ...over
  }
});

/** VGS as the cards use it: the vault's cards by id, recording every request. */
function world(cards: VgsCard[]) {
  const vault = new Map(cards.map((c) => [c.id, c]));
  const s = { requests: [] as string[], deleteStatus: 204 };
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    if (url === AUTH) return Response.json({ access_token: 'tok', expires_in: 1200 });
    const id = decodeURIComponent(url.split('/cards/')[1] ?? '');
    s.requests.push(`${method} ${id}`);
    if (method === 'DELETE') {
      return s.deleteStatus === 204
        ? new Response(null, { status: 204 })
        : Response.json({}, { status: s.deleteStatus });
    }
    const card = vault.get(id);
    return card ? Response.json({ data: card }) : Response.json({}, { status: 404 });
  }) as typeof fetch;
  const client = (clientId: string) =>
    new Vgs({ clientId, clientSecret: 's', vaultId: 'tnt', fetchImpl });
  return { s, vault, client };
}

function setup(cards: VgsCard[] = []) {
  const w = world(cards);
  const data = new Map<string, string>();
  const kv = new SealedKv(
    {
      get: async (k: string) => data.get(k) ?? null,
      put: async (k: string, v: string) => void data.set(k, v)
    } as unknown as KVNamespace,
    'test-credentials-key'
  );
  const wallet = (address: string) =>
    new PaymentCards(kv, address, {
      vgs: w.client('backend'),
      collect: w.client('collect'),
      demoPanAlias: DEMO_ALIAS,
      now: () => NOW
    });
  return { ...w, kv, cards: wallet(WALLET), wallet };
}

afterEach(() => resetVgsTokenCache());

describe('adding a card', () => {
  it('stores what VGS says about the card, not anything the browser sent', async () => {
    const t = setup([vgsCard('card_1', { cvc_alias: 'tok_cvc' })]);
    const { card, created } = await t.cards.add('card_1');
    expect(created).toBe(true);
    expect(card).toEqual({
      id: 'card_1',
      brand: 'VISA',
      last4: '1111',
      expMonth: 12,
      expYear: 2027,
      default: true,
      expired: false
    });
    const saved = await t.kv.get<CardRegistry>(registryKey(WALLET));
    expect(saved?.cards[0]).toEqual({
      id: 'card_1',
      panAlias: 'tok_pan_card_1',
      bin: '411111',
      last4: '1111',
      brand: 'VISA',
      expMonth: 12,
      expYear: 2027,
      holder: 'Test Shopper',
      cvcAlias: 'tok_cvc',
      cvcAliasAt: new Date(NOW).toISOString(),
      owned: false,
      createdAt: new Date(NOW).toISOString()
    } satisfies StoredCard);
    expect(t.s.requests).toEqual(['GET card_1']);
  });

  it('works out the brand from the BIN and the year from two digits when VGS omits them', async () => {
    const t = setup([vgsCard('card_1', { bin: '543782', card_brand: undefined, exp_year: '27' })]);
    const { card } = await t.cards.add('card_1');
    expect(card).toMatchObject({ brand: 'MASTERCARD', expYear: 2027 });
    expect(brandFromBin('222269')).toBe('MASTERCARD');
    expect(brandFromBin('378282')).toBe('AMEX');
    expect(brandFromBin('601100')).toBe('DISCOVER');
    expect(brandFromBin('999999')).toBe('CARD');
  });

  it('refuses a card tagged for another wallet, and bad or incomplete ones', async () => {
    const t = setup([
      vgsCard('other', { meta: { owner_wallet: '0x00000000000000000000000000000000000000bb' } }),
      vgsCard('mine', { meta: { owner_wallet: WALLET.toLowerCase() } }),
      vgsCard('nameless', { cardholder: {} })
    ]);
    await expect(t.cards.add('other')).rejects.toMatchObject({
      status: 409,
      code: 'card_not_yours'
    });
    await expect(t.cards.add('mine')).resolves.toMatchObject({ created: true });
    await expect(t.cards.add('nameless')).rejects.toMatchObject({
      status: 422,
      code: 'card_incomplete'
    });
    await expect(t.cards.add('missing')).rejects.toMatchObject({
      status: 404,
      code: 'card_not_found'
    });
    await expect(t.cards.add('no way!')).rejects.toMatchObject({ code: 'invalid_card_id' });
    // Only the cards that passed the id check reached VGS.
    expect(t.s.requests).toEqual(['GET other', 'GET mine', 'GET nameless', 'GET missing']);
  });

  it('keeps one default: the first card, then whichever the owner picks', async () => {
    const t = setup([vgsCard('card_a'), vgsCard('card_b', { last4: '4242' })]);
    await t.cards.add('card_a');
    await t.cards.add('card_b');
    expect((await t.cards.list()).map((c) => [c.id, c.default])).toEqual([
      ['card_a', true],
      ['card_b', false]
    ]);
    const after = await t.cards.setDefault('card_b');
    expect(after.map((c) => c.default)).toEqual([false, true]);
    await expect(t.cards.setDefault('nope')).rejects.toBeInstanceOf(CardError);
    // Saving the same card again changes nothing and doesn't ask VGS again.
    t.s.requests.length = 0;
    expect((await t.cards.add('card_a')).created).toBe(false);
    expect(t.s.requests).toEqual([]);
  });

  it('keeps one card when the same number is saved twice, and deletes the duplicate at VGS when owned', async () => {
    const t = setup([
      vgsCard('first', { pan_alias: 'tok_same', ...mine }),
      vgsCard('second', { pan_alias: 'tok_same', ...mine }),
      vgsCard('third', { pan_alias: 'tok_same' })
    ]);
    expect((await t.cards.add('first')).created).toBe(true);
    const again = await t.cards.add('second');
    expect(again).toMatchObject({ created: false, card: { id: 'first' } });
    expect(t.s.requests).toContain('DELETE second');
    // A duplicate this wallet does not own at VGS is left alone.
    expect((await t.cards.add('third')).created).toBe(false);
    expect(t.s.requests).not.toContain('DELETE third');
    expect((await t.cards.list()).map((c) => c.id)).toEqual(['first']);
  });

  it('shows the owner nothing they could not already see on the card', async () => {
    const t = setup([vgsCard('card_a', { cvc_alias: 'tok_cvc' })]);
    await t.cards.add('card_a');
    const json = JSON.stringify(await t.cards.list());
    expect(json).not.toContain('tok_pan_card_a');
    expect(json).not.toContain('tok_cvc');
    expect(json).not.toContain('411111');
  });
});

describe('removing a card', () => {
  it('promotes the oldest remaining card when the default goes, and deletes it at VGS', async () => {
    const t = setup([vgsCard('card_a', mine), vgsCard('card_b', mine), vgsCard('card_c', mine)]);
    for (const id of ['card_a', 'card_b', 'card_c']) await t.cards.add(id);
    await t.cards.setDefault('card_c');
    const left = await t.cards.remove('card_c');
    expect(left.map((c) => [c.id, c.default])).toEqual([
      ['card_a', true],
      ['card_b', false]
    ]);
    expect(t.s.requests).toContain('DELETE card_c');
    expect((await t.cards.remove('card_b')).map((c) => c.id)).toEqual(['card_a']);
    await t.cards.remove('card_a');
    expect(await t.cards.defaultCard()).toBeNull();
  });

  it('never deletes the fallback card at VGS, which the vault can hand back as a saved one', async () => {
    const t = setup([vgsCard('demo', { pan_alias: DEMO_ALIAS, ...mine })]);
    await t.cards.add('demo');
    await t.cards.remove('demo');
    expect(t.s.requests.some((r) => r.startsWith('DELETE'))).toBe(false);
    expect(await t.cards.list()).toEqual([]);
  });

  it('lets an owner remove a card they do not own at VGS from their list only', async () => {
    const t = setup([vgsCard('shared')]);
    await t.cards.add('shared');
    expect(await t.cards.remove('shared')).toEqual([]);
    expect(t.s.requests.some((r) => r.startsWith('DELETE'))).toBe(false);
    // A record saved before ownership was tracked counts as not owned.
    const legacy = setup([vgsCard('old_card', mine)]);
    await legacy.cards.add('old_card');
    const key = registryKey(WALLET);
    const reg = await legacy.kv.get<CardRegistry>(key);
    if (!reg) throw new Error('no registry');
    await legacy.kv.put(key, {
      ...reg,
      cards: reg.cards.map(({ owned: _owned, ...c }) => c)
    });
    await legacy.cards.remove('old_card');
    expect(legacy.s.requests.some((r) => r.startsWith('DELETE'))).toBe(false);
  });

  it('does not let a second owner add a card tagged for the first, or delete one they share', async () => {
    const t = setup([vgsCard('a_card', mine), vgsCard('shared')]);
    const b = t.wallet(OTHER);
    await expect(b.add('a_card')).rejects.toMatchObject({ status: 409, code: 'card_not_yours' });
    expect(await b.list()).toEqual([]);
    await t.cards.add('a_card');
    // Both owners hold the untagged card; B removing it must not delete it for A.
    await t.cards.add('shared');
    await b.add('shared');
    await b.remove('shared');
    expect(t.s.requests.some((r) => r === 'DELETE shared')).toBe(false);
    expect((await t.cards.list()).map((c) => c.id)).toEqual(['a_card', 'shared']);
    // The tagged card's owner does delete it at VGS.
    await t.cards.remove('a_card');
    expect(t.s.requests).toContain('DELETE a_card');
  });

  it('keeps the card when VGS cannot delete it, so the owner can try again', async () => {
    const t = setup([vgsCard('card_a', mine)]);
    await t.cards.add('card_a');
    t.s.deleteStatus = 503;
    await expect(t.cards.remove('card_a')).rejects.toMatchObject({
      status: 502,
      code: 'vgs_unavailable'
    });
    expect((await t.cards.list()).map((c) => c.id)).toEqual(['card_a']);
    t.s.deleteStatus = 404;
    expect(await t.cards.remove('card_a')).toEqual([]);
  });
});
