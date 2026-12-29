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

const activeToken = {
  data: {
    id: 'agt_1',
    attributes: {
      enrollment: { status: 'ACTIVE' },
      cardholder_verification: 'none',
      agentic_enrollment_required: false
    }
  }
};
const credential = {
  data: {
    attributes: {
      status: 'COMPLETED',
      network_token: '5186151234563279',
      exp_month: 1,
      exp_year: 2030,
      cryptogram: { value: '123' }
    }
  }
};
const MC = { bin: '222269', last4: '4582', card_brand: 'MASTERCARD', ...mine };

/** VGS as the cards use it: the vault's cards by id, recording every request. */
function world(cards: VgsCard[]) {
  const vault = new Map(cards.map((c) => [c.id, c]));
  const s = {
    requests: [] as string[],
    deleteStatus: 204,
    tokenClients: [] as string[],
    // How VGS answers agent-token enrolment, and the cryptogram it returns.
    enrol: { status: 201, body: activeToken as unknown },
    tokenDeleteStatus: 204,
    cryptogram: credential as unknown,
    bodies: [] as unknown[]
  };
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    if (url === AUTH) {
      s.tokenClients.push(new URLSearchParams(String(init?.body)).get('client_id') ?? '');
      return Response.json({ access_token: 'tok', expires_in: 1200 });
    }
    if (url.endsWith('/aliases')) {
      const body = JSON.parse(String(init?.body)) as { data: { value: string }[] };
      s.requests.push('POST aliases');
      s.bodies.push(body);
      return Response.json({
        data: body.data.map((_, i) => ({ aliases: [{ alias: `tok_vol_${i}` }] }))
      });
    }
    const id = decodeURIComponent(url.split('/cards/')[1] ?? '');
    s.requests.push(`${method} ${id}`);
    if (id.includes('/agentic-tokens')) {
      if (init?.body) s.bodies.push(JSON.parse(String(init.body)));
      if (method === 'DELETE') {
        return s.tokenDeleteStatus === 204
          ? new Response(null, { status: 204 })
          : Response.json(
              { errors: [{ code: 'mastercard_upstream_error' }] },
              { status: s.tokenDeleteStatus }
            );
      }
      if (id.endsWith('/cryptograms')) return Response.json(s.cryptogram, { status: 201 });
      return Response.json(s.enrol.body, { status: s.enrol.status });
    }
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

function setup(cards: VgsCard[] = [], opts: { cvc?: boolean } = {}) {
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
      cvc: opts.cvc === false ? null : w.client('cvc'),
      demoPanAlias: DEMO_ALIAS,
      now: () => NOW
    });
  return { ...w, kv, cards: wallet(WALLET), wallet };
}

// What a CVC (or expiry) update at VGS leaves on the card.
function setVault(
  t: { vault: Map<string, VgsCard> },
  id: string,
  attrs: Partial<VgsCard['attributes']>
) {
  const card = t.vault.get(id);
  if (!card) throw new Error(`no card ${id}`);
  card.attributes = { ...card.attributes, ...attrs };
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

describe('a fresh security code at approval', () => {
  const SINCE = new Date(NOW - 5 * 60_000).toISOString();
  const updated = new Date(NOW - 60_000).toISOString();

  it('mints the token for the card-update account, never the add-card or backend one', async () => {
    const t = setup([vgsCard('card_a')]);
    await t.cards.add('card_a');
    t.s.tokenClients.length = 0;
    await t.cards.cvcToken('card_a');
    expect(t.s.tokenClients).toEqual(['cvc']);
  });

  it('refuses a token for a card that is not in this wallet, or when the account is not set up', async () => {
    const t = setup([vgsCard('card_a')]);
    await expect(t.cards.cvcToken('card_a')).rejects.toMatchObject({ status: 404 });
    expect(t.s.tokenClients).toEqual([]);
    const off = setup([vgsCard('card_a')], { cvc: false });
    await off.cards.add('card_a');
    await expect(off.cards.cvcToken('card_a')).rejects.toMatchObject({ status: 503 });
  });

  it("takes the alias VGS holds once the card changed after asking, stamped with VGS's update time", async () => {
    const t = setup([vgsCard('card_a', { cvc_alias: 'tok_100', updated_at: updated })]);
    await t.cards.add('card_a');
    const baseline = await t.cards.cvcBaseline('card_a');
    expect(baseline).toBe(updated);
    // Nothing set since asking.
    await expect(
      t.cards.freshCvc({ cardId: 'card_a', baseline, since: SINCE })
    ).rejects.toMatchObject({ status: 409, code: 'cvc_not_saved' });
    // VGS derives the alias from the code: typing the same code again keeps it and moves only the update time.
    const typed = new Date(NOW + 1000).toISOString();
    setVault(t, 'card_a', { cvc_alias: 'tok_100', updated_at: typed });
    expect(await t.cards.freshCvc({ cardId: 'card_a', baseline, since: SINCE })).toEqual({
      alias: 'tok_100',
      at: typed
    });
  });

  it('falls back to when the approval was asked if VGS gave no update time then', async () => {
    const t = setup([vgsCard('card_a', { cvc_alias: 'tok_100' })]);
    await t.cards.add('card_a');
    expect(await t.cards.cvcBaseline('card_a')).toBeNull();
    setVault(t, 'card_a', { updated_at: updated });
    await expect(
      t.cards.freshCvc({ cardId: 'card_a', baseline: null, since: new Date(NOW).toISOString() })
    ).rejects.toMatchObject({ code: 'cvc_not_saved' });
    expect(
      await t.cards.freshCvc({ cardId: 'card_a', baseline: null, since: SINCE })
    ).toMatchObject({ alias: 'tok_100' });
  });

  it('pays one approval per code entry: a second approval on the same card needs its own', async () => {
    const t = setup([vgsCard('card_a', { cvc_alias: 'tok_100', updated_at: updated })]);
    await t.cards.add('card_a');
    // Both asked before the owner typed anything.
    const a = await t.cards.cvcBaseline('card_a');
    const b = await t.cards.cvcBaseline('card_a');
    setVault(t, 'card_a', { updated_at: new Date(NOW + 1000).toISOString() });
    await t.cards.freshCvc({ cardId: 'card_a', baseline: a, since: SINCE });
    await expect(
      t.cards.freshCvc({ cardId: 'card_a', baseline: b, since: SINCE })
    ).rejects.toMatchObject({ code: 'cvc_not_saved' });
    // The claim is on the card, so another connection of the same wallet is refused too.
    await expect(
      t.wallet(WALLET).freshCvc({ cardId: 'card_a', baseline: b, since: SINCE })
    ).rejects.toMatchObject({ code: 'cvc_not_saved' });
    // Typing the same code again for the second is a new entry.
    setVault(t, 'card_a', { updated_at: new Date(NOW + 2000).toISOString() });
    expect(await t.cards.freshCvc({ cardId: 'card_a', baseline: b, since: SINCE })).toMatchObject({
      alias: 'tok_100'
    });
  });

  it('refuses a card with no code at all, and a card that is not in this wallet', async () => {
    const t = setup([vgsCard('card_a'), vgsCard('card_b')]);
    await t.cards.add('card_a');
    await expect(
      t.cards.freshCvc({ cardId: 'card_a', baseline: null, since: SINCE })
    ).rejects.toMatchObject({ code: 'cvc_not_saved' });
    await expect(
      t.cards.freshCvc({ cardId: 'card_b', baseline: null, since: SINCE })
    ).rejects.toMatchObject({ status: 404 });
    await expect(t.cards.cvcBaseline('card_b')).rejects.toMatchObject({ status: 404 });
  });
});

describe('agent tokens', () => {
  it('enrols an owned Mastercard when the owner has an email, and not other cards', async () => {
    const t = setup([
      vgsCard('card_mc', MC),
      vgsCard('card_visa', mine),
      vgsCard('card_mc_shared', { ...MC, meta: undefined, pan_alias: 'tok_pan_shared' }),
      vgsCard('card_mc_no_email', { ...MC, pan_alias: 'tok_pan_no_email' })
    ]);
    await t.cards.add('card_mc', { email: 'owner@example.com' });
    await t.cards.add('card_visa', { email: 'owner@example.com' });
    await t.cards.add('card_mc_shared', { email: 'owner@example.com' });
    await t.cards.add('card_mc_no_email', { email: null });
    expect(t.s.requests.filter((r) => r.includes('agentic-tokens'))).toEqual([
      'POST card_mc/agentic-tokens'
    ]);
    expect(t.s.bodies).toEqual([
      { data: { type: 'agentic_tokens', attributes: { consumer_email: 'owner@example.com' } } }
    ]);
    expect((await t.cards.get('card_mc'))?.agentTokenId).toBe('agt_1');
    expect((await t.cards.get('card_visa'))?.agentTokenId).toBeUndefined();
  });

  it('saves the card without a token when enrolment fails or needs the cardholder', async () => {
    const t = setup([
      vgsCard('card_mc', MC),
      vgsCard('card_mc2', { ...MC, pan_alias: 'tok_pan_2' })
    ]);
    t.s.enrol = { status: 409, body: { errors: [{ code: 'mastercard_upstream_error' }] } };
    expect((await t.cards.add('card_mc', { email: 'owner@example.com' })).created).toBe(true);
    t.s.enrol = {
      status: 201,
      body: {
        data: {
          id: 'agt_2',
          attributes: { ...activeToken.data.attributes, cardholder_verification: 'otp' }
        }
      }
    };
    await t.cards.add('card_mc2', { email: 'owner@example.com' });
    // Not usable by an agent, so deleted at once rather than left behind.
    expect(t.s.requests).toContain('DELETE card_mc2/agentic-tokens/agt_2');
    expect((await t.cards.get('card_mc'))?.agentTokenId).toBeUndefined();
    expect((await t.cards.get('card_mc2'))?.agentTokenId).toBeUndefined();
  });

  it("vaults the token's number and one-time code for an hour, and gives out only aliases", async () => {
    const t = setup([vgsCard('card_mc', MC)]);
    await t.cards.add('card_mc', { email: 'owner@example.com' });
    const pay = await t.cards.agentCredential({
      cardId: 'card_mc',
      totalMinor: 3650,
      currency: 'usd',
      merchantName: 'Shop',
      merchantUrl: 'https://shop.example'
    });
    expect(pay).toEqual({
      tokenId: 'agt_1',
      numberAlias: 'tok_vol_0',
      codeAlias: 'tok_vol_1',
      bin: '518615',
      length: 16,
      last4: '3279',
      expMonth: 1,
      expYear: 2030,
      at: new Date(NOW).toISOString()
    });
    expect(t.s.bodies.slice(1)).toEqual([
      {
        data: {
          type: 'cryptograms',
          attributes: {
            dynamic_data_type: 'DTVV',
            transaction_amount: 36.5,
            transaction_currency_code: '840',
            merchant_name: 'Shop',
            merchant_url: 'https://shop.example'
          }
        }
      },
      {
        data: [
          { value: '5186151234563279', format: 'UUID', storage: 'VOLATILE' },
          { value: '123', format: 'UUID', storage: 'VOLATILE' }
        ]
      }
    ]);
  });

  it('refuses a credential for a card without a token, or when VGS returns no usable one', async () => {
    const t = setup([vgsCard('card_visa', mine), vgsCard('card_mc', MC)]);
    await t.cards.add('card_visa', { email: 'owner@example.com' });
    await t.cards.add('card_mc', { email: 'owner@example.com' });
    const ask = (cardId: string) =>
      t.cards.agentCredential({
        cardId,
        totalMinor: 100,
        currency: 'USD',
        merchantName: 'Shop',
        merchantUrl: 'https://shop.example'
      });
    await expect(ask('card_visa')).rejects.toMatchObject({ code: 'card_not_found' });
    await expect(
      t.cards.agentCredential({
        cardId: 'card_mc',
        totalMinor: 100,
        currency: 'CAD',
        merchantName: 'Shop',
        merchantUrl: 'https://shop.example'
      })
    ).rejects.toMatchObject({ code: 'currency_unsupported' });
    expect(t.s.requests.some((r) => r.endsWith('/cryptograms'))).toBe(false);
    t.s.cryptogram = { data: { attributes: { status: 'PENDING' } } };
    await expect(ask('card_mc')).rejects.toMatchObject({ code: 'vgs_unavailable' });
    expect(t.s.requests).not.toContain('POST aliases');
  });

  it("deletes the card's token at VGS before the card", async () => {
    const t = setup([vgsCard('card_mc', MC)]);
    await t.cards.add('card_mc', { email: 'owner@example.com' });
    await t.cards.remove('card_mc');
    expect(t.s.requests.slice(-2)).toEqual([
      'DELETE card_mc/agentic-tokens/agt_1',
      'DELETE card_mc'
    ]);
  });

  it('still removes the card when VGS cannot delete its token', async () => {
    const t = setup([vgsCard('card_mc', MC)]);
    await t.cards.add('card_mc', { email: 'owner@example.com' });
    t.s.tokenDeleteStatus = 409;
    expect(await t.cards.remove('card_mc')).toEqual([]);
    expect(t.s.requests.at(-1)).toBe('DELETE card_mc');
  });
});
