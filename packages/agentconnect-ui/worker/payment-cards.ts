// The owner's saved cards. The number goes from their browser straight to VGS
// (Collect); this worker only learns the card's id, then asks VGS about it and
// keeps what VGS answers: aliases and display fields, never a number or CVC.
// The list is one sealed KV record per wallet.

import type { Env } from './index.ts';
import type { VgsCard } from './vgs.ts';

import { demoCard } from './browser-pay-config.ts';
import { logError, logWarn } from './log.ts';
import { SealedKv } from './store.ts';
import { Vgs, VgsError } from './vgs.ts';

export const MAX_CARDS = 10;

export type PaymentCardsEnv = Pick<
  Env,
  | 'OAUTH_KV'
  | 'CREDENTIALS_KEY'
  | 'VGS_VAULT_ID'
  | 'VGS_CLIENT_ID'
  | 'VGS_CLIENT_SECRET'
  | 'VGS_COLLECT_CLIENT_ID'
  | 'VGS_COLLECT_CLIENT_SECRET'
  | 'VGS_CVC_CLIENT_ID'
  | 'VGS_CVC_CLIENT_SECRET'
  | 'VGS_DEMO_CARD'
>;

export interface StoredCard {
  // The VGS card id, which is ours too.
  id: string;
  panAlias: string;
  bin: string;
  last4: string;
  brand: string;
  expMonth: number;
  expYear: number;
  holder: string;
  cvcAlias?: string;
  // When we verified the card: the CVC alias lasts an hour from then.
  cvcAliasAt?: string;
  // Whether this wallet owns the card at VGS (its owner tag is this wallet). Only then may Remove delete it there.
  // Records without the field count as not owned.
  owned?: boolean;
  // VGS update times (updated_at) that have paid an approval, kept an hour: one code entry pays once.
  claimedCvcUpdates?: string[];
  // The card's Mastercard agent token at VGS: payments then use the token and a one-time code, not the number and CVC.
  agentTokenId?: string;
  createdAt: string;
}

export interface CardRegistry {
  // Oldest first.
  cards: StoredCard[];
  defaultId: string | null;
}

/** What the dashboard and the agent may see: never aliases or the BIN. */
export interface CardView {
  id: string;
  brand: string;
  last4: string;
  expMonth: number;
  expYear: number;
  default: boolean;
  expired: boolean;
}

/** status is the HTTP status the route answers with. */
export class CardError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string
  ) {
    super(message);
  }
}

/** What one approved agent-token purchase types: aliases (for an hour) and display fields only. */
export interface AgentTokenPayment {
  // The token this was made from: paying checks the card still has it.
  tokenId: string;
  numberAlias: string;
  codeAlias: string;
  bin: string;
  length: number;
  last4: string;
  expMonth: number;
  expYear: number;
  at: string;
}

// The network wants the amount's currency as an ISO 4217 number. Only these (all with cents) pay by
// token; other currencies pay with the card's number and CVC.
const CURRENCY_NUMERIC: Record<string, string> = { USD: '840', EUR: '978', GBP: '826' };

export const agentTokenPays = (currency: string) => currency.toUpperCase() in CURRENCY_NUMERIC;

export const registryKey = (wallet: string) => `payment-cards:${wallet.toLowerCase()}`;

const CARD_ID = /^[A-Za-z0-9_-]{4,64}$/;
const BIN = /^\d{6,8}$/;
const LAST4 = /^\d{4}$/;

/** VISA, MASTERCARD, AMEX, DISCOVER, else CARD. */
export function brandFromBin(bin: string): string {
  const n2 = Number(bin.slice(0, 2));
  const n3 = Number(bin.slice(0, 3));
  const n4 = Number(bin.slice(0, 4));
  const n6 = Number(bin.slice(0, 6));
  if (bin.startsWith('4')) return 'VISA';
  if ((n2 >= 51 && n2 <= 55) || (n4 >= 2221 && n4 <= 2720)) return 'MASTERCARD';
  if (n2 === 34 || n2 === 37) return 'AMEX';
  if (n4 === 6011 || n2 === 65 || (n3 >= 644 && n3 <= 649) || (n6 >= 622126 && n6 <= 622925)) {
    return 'DISCOVER';
  }
  return 'CARD';
}

/** Whether the card's last month has ended. */
export function cardExpired(card: { expMonth: number; expYear: number }, now: number): boolean {
  return Date.UTC(card.expYear, card.expMonth, 1) <= now;
}

const toView = (card: StoredCard, defaultId: string | null, now: number): CardView => ({
  id: card.id,
  brand: card.brand,
  last4: card.last4,
  expMonth: card.expMonth,
  expYear: card.expYear,
  default: card.id === defaultId,
  expired: cardExpired(card, now)
});

// VGS may send two-digit years.
function toYear(v: unknown): number | null {
  const n = typeof v === 'string' && /^\d{1,4}$/.test(v) ? Number(v) : v;
  if (typeof n !== 'number' || !Number.isInteger(n)) return null;
  const year = n < 100 ? n + 2000 : n;
  return year >= 2000 && year <= 2100 ? year : null;
}

function toMonth(v: unknown): number | null {
  const n = typeof v === 'string' && /^\d{1,2}$/.test(v) ? Number(v) : v;
  return typeof n === 'number' && Number.isInteger(n) && n >= 1 && n <= 12 ? n : null;
}

// Only what VGS returned goes in: nothing from the request but the id.
function fromVgs(
  card: VgsCard,
  createdAt: string
): Omit<StoredCard, 'cvcAlias' | 'cvcAliasAt'> | null {
  const a = card.attributes ?? {};
  const expMonth = toMonth(a.exp_month);
  const expYear = toYear(a.exp_year);
  const holder = a.cardholder?.name?.trim();
  if (
    !a.pan_alias ||
    !a.bin ||
    !BIN.test(a.bin) ||
    !a.last4 ||
    !LAST4.test(a.last4) ||
    expMonth === null ||
    expYear === null ||
    !holder
  ) {
    return null;
  }
  const brand =
    (a.card_brand ?? a.enriched_attributes?.card_properties?.card_brand)?.trim().toUpperCase() ||
    brandFromBin(a.bin);
  return {
    id: card.id,
    panAlias: a.pan_alias,
    bin: a.bin,
    last4: a.last4,
    brand: brand.slice(0, 30),
    expMonth,
    expYear,
    holder: holder.slice(0, 100),
    createdAt
  };
}

// Codes only: a VGS answer or error can carry aliases.
async function viaVgs<T>(call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (err) {
    logError('VGS card call failed', {
      status: err instanceof VgsError ? err.status : undefined,
      code: err instanceof VgsError ? err.code : 'network'
    });
    throw new CardError(502, 'vgs_unavailable', 'The card service is unavailable. Try again.');
  }
}

export class PaymentCards {
  private readonly name: string;
  private readonly now: () => number;

  constructor(
    private readonly kv: SealedKv,
    private readonly wallet: string,
    private readonly deps: {
      vgs: Vgs;
      collect: Vgs;
      // Null where CVC-at-approval is off.
      cvc?: Vgs | null;
      demoPanAlias?: string;
      now?: () => number;
    }
  ) {
    this.name = registryKey(wallet);
    this.now = deps.now ?? Date.now;
  }

  private async read(): Promise<CardRegistry> {
    return (await this.kv.get<CardRegistry>(this.name)) ?? { cards: [], defaultId: null };
  }

  private views(reg: CardRegistry): CardView[] {
    const now = this.now();
    return reg.cards.map((c) => toView(c, reg.defaultId, now));
  }

  async list(): Promise<CardView[]> {
    return this.views(await this.read());
  }

  async get(id: string): Promise<StoredCard | null> {
    return (await this.read()).cards.find((c) => c.id === id) ?? null;
  }

  async defaultCard(): Promise<StoredCard | null> {
    const { cards, defaultId } = await this.read();
    return cards.find((c) => c.id === defaultId) ?? null;
  }

  /**
   * Verifies the card with VGS, then stores what VGS says about it. A
   * Mastercard the owner just saved is also enrolled for an agent token, which
   * needs the card's full details while VGS still holds them and the owner's
   * email; without either it pays with its number and CVC as before.
   */
  async add(
    cardId: string,
    opts: { email?: string | null } = {}
  ): Promise<{ card: CardView; created: boolean }> {
    if (!CARD_ID.test(cardId)) {
      throw new CardError(400, 'invalid_card_id', 'That is not a card id.');
    }
    const reg = await this.read();
    const known = reg.cards.find((c) => c.id === cardId);
    if (known) return { card: toView(known, reg.defaultId, this.now()), created: false };

    const vgsCard = await viaVgs(() => this.deps.vgs.getCard(cardId));
    if (!vgsCard) throw new CardError(404, 'card_not_found', 'No such card.');
    // The form tags the card with the owner's wallet; a card tagged for another wallet is not theirs to add.
    const owner = vgsCard.meta?.owner_wallet;
    if (owner !== undefined && owner.toLowerCase() !== this.wallet.toLowerCase()) {
      throw new CardError(409, 'card_not_yours', 'That card belongs to another wallet.');
    }
    // An untagged card may be shared with another wallet (the vault hands back an existing card for a repeat number).
    const owned = owner !== undefined;
    const now = this.now();
    const base = fromVgs(vgsCard, new Date(now).toISOString());
    if (!base) {
      throw new CardError(422, 'card_incomplete', 'The card is missing details we need.');
    }
    // This vault has no duplicate-card check: saving a number twice makes a second card with the same PAN alias.
    const twin = reg.cards.find((c) => c.panAlias === base.panAlias);
    if (twin) {
      // Not the fallback card, which the vault can hand back for a repeat number.
      if (owned && base.panAlias !== this.deps.demoPanAlias) {
        await this.deps.vgs.deleteCard(cardId).catch((err) =>
          logError('Deleting a duplicate VGS card failed', {
            status: err instanceof VgsError ? err.status : undefined,
            code: err instanceof VgsError ? err.code : 'network'
          })
        );
      }
      return { card: toView(twin, reg.defaultId, now), created: false };
    }
    if (reg.cards.length >= MAX_CARDS) {
      throw new CardError(409, 'too_many_cards', `At most ${MAX_CARDS} cards. Remove one first.`);
    }
    if (owned && !opts.email && base.brand === 'MASTERCARD') {
      logWarn('Saved a Mastercard without an agent token: the sign-in has no email');
    }
    const agentTokenId =
      owned && opts.email && base.brand === 'MASTERCARD' && base.panAlias !== this.deps.demoPanAlias
        ? await this.enrol({ cardId, email: opts.email })
        : null;
    const stored: StoredCard = {
      ...base,
      owned,
      ...(agentTokenId ? { agentTokenId } : {}),
      ...(vgsCard.attributes.cvc_alias
        ? { cvcAlias: vgsCard.attributes.cvc_alias, cvcAliasAt: new Date(now).toISOString() }
        : {})
    };
    const next: CardRegistry = {
      cards: [...reg.cards, stored],
      defaultId: reg.defaultId ?? stored.id
    };
    await this.kv.put(this.name, next);
    return { card: toView(stored, next.defaultId, now), created: true };
  }

  async setDefault(id: string): Promise<CardView[]> {
    const reg = await this.read();
    if (!reg.cards.some((c) => c.id === id)) {
      throw new CardError(404, 'card_not_found', 'No such card.');
    }
    const next = { ...reg, defaultId: id };
    await this.kv.put(this.name, next);
    return this.views(next);
  }

  /** Deletes the card at VGS (only if this wallet owns it and it is not the fallback card), then from the list. */
  async remove(id: string): Promise<CardView[]> {
    const reg = await this.read();
    const card = reg.cards.find((c) => c.id === id);
    if (!card) throw new CardError(404, 'card_not_found', 'No such card.');
    // The vault's duplicate check can hand the fallback card back as a saved one: deleting it would break the fallback.
    if (card.owned === true && card.panAlias !== this.deps.demoPanAlias) {
      const tokenId = card.agentTokenId;
      // Best effort: a token left behind can't pay without its card, and must not block removing it.
      if (tokenId) await this.dropToken({ cardId: id, tokenId });
      await viaVgs(() => this.deps.vgs.deleteCard(id));
    }
    const cards = reg.cards.filter((c) => c.id !== id);
    const next: CardRegistry = {
      cards,
      defaultId: reg.defaultId === id ? (cards[0]?.id ?? null) : reg.defaultId
    };
    await this.kv.put(this.name, next);
    return this.views(next);
  }

  // Best effort: a card that can't be enrolled still saves, and pays with its number and CVC.
  private async enrol(params: { cardId: string; email: string }): Promise<string | null> {
    try {
      const { id, ready } = await this.deps.vgs.enrolAgentToken(params);
      // One that needs the cardholder (OTP) is no use to an agent: delete it now, while we hold its id.
      if (id && !ready) await this.dropToken({ cardId: params.cardId, tokenId: id });
      return ready ? id : null;
    } catch (err) {
      logError('Enrolling a card for an agent token failed', {
        status: err instanceof VgsError ? err.status : undefined,
        code: err instanceof VgsError ? err.code : 'network'
      });
      return null;
    }
  }

  private async dropToken(params: { cardId: string; tokenId: string }): Promise<void> {
    await this.deps.vgs.deleteAgentToken(params).catch((err) =>
      logError('Deleting an agent token failed', {
        status: err instanceof VgsError ? err.status : undefined,
        code: err instanceof VgsError ? err.code : 'network'
      })
    );
  }

  /**
   * Turns the card's agent token into what one approved purchase types: the
   * token's number and a one-time code, vaulted for an hour as aliases. Only
   * the aliases leave this method; `at` stamps when they were made.
   */
  async agentCredential(params: {
    cardId: string;
    totalMinor: number;
    currency: string;
    merchantName: string;
    merchantUrl: string;
  }): Promise<AgentTokenPayment> {
    const { cardId, totalMinor, currency, merchantName, merchantUrl } = params;
    const stored = await this.get(cardId);
    const tokenId = stored?.agentTokenId;
    if (!stored || !tokenId) throw new CardError(404, 'card_not_found', 'No such card.');
    const numeric = CURRENCY_NUMERIC[currency.toUpperCase()];
    if (!numeric) {
      throw new CardError(
        422,
        'currency_unsupported',
        "This card's agent token can't pay in this currency."
      );
    }
    const credential = await viaVgs(() =>
      this.deps.vgs.agentCredential({
        cardId,
        tokenId,
        amount: { value: totalMinor / 100, currencyNumeric: numeric },
        merchantName,
        merchantUrl
      })
    );
    const [numberAlias, codeAlias] = await viaVgs(() =>
      this.deps.vgs.volatileAliases([credential.number, credential.code])
    );
    return {
      tokenId,
      numberAlias,
      codeAlias,
      bin: credential.number.slice(0, 6),
      length: credential.number.length,
      last4: credential.number.slice(-4),
      expMonth: credential.expMonth,
      expYear: credential.expYear,
      at: new Date(this.now()).toISOString()
    };
  }

  /** A short-lived token, for the browser's add-card form only. */
  async collectToken(): Promise<{ accessToken: string; expiresIn: number }> {
    return viaVgs(() => this.deps.collect.mintToken());
  }

  /** A short-lived token that can only update cards, for the approval page's security code field. */
  async cvcToken(cardId: string): Promise<{ accessToken: string; expiresIn: number }> {
    const { cvc } = this.deps;
    if (!cvc) throw new CardError(503, 'cards_unavailable', 'Security codes are not set up here.');
    if (!(await this.get(cardId))) throw new CardError(404, 'card_not_found', 'No such card.');
    return viaVgs(() => cvc.mintToken());
  }

  /** When the card last changed at VGS as an approval is asked (null if VGS doesn't say): the owner's code must be newer. */
  async cvcBaseline(cardId: string): Promise<string | null> {
    if (!(await this.get(cardId))) throw new CardError(404, 'card_not_found', 'No such card.');
    const card = await viaVgs(() => this.deps.vgs.getCard(cardId));
    if (!card) throw new CardError(404, 'card_not_found', 'No such card.');
    return card.attributes.updated_at ?? null;
  }

  /**
   * Claims, for one approval, the code the owner just set on the card, read
   * from VGS and never from the browser. VGS derives a CVC alias from the code
   * alone (typing the same code gives the same alias), so the alias can't show
   * a code was entered; VGS's update time can. It must be newer than at asking
   * (`baseline`, VGS's clock; `since` when VGS gave none) and not have paid
   * another approval. An expiry-only update also moves it, but only the holder
   * of a code-field token can make one. Stamped with VGS's update time.
   */
  async freshCvc(params: {
    cardId: string;
    baseline: string | null;
    since: string;
  }): Promise<{ alias: string; at: string }> {
    const { cardId, baseline, since } = params;
    const stored = await this.get(cardId);
    if (!stored) throw new CardError(404, 'card_not_found', 'No such card.');
    const card = await viaVgs(() => this.deps.vgs.getCard(cardId));
    const alias = card?.attributes.cvc_alias;
    const at = card?.attributes.updated_at ?? '';
    const updated = Date.parse(at);
    const asked = Date.parse(baseline ?? since);
    if (
      !alias ||
      !(updated > asked) ||
      stored.claimedCvcUpdates?.some((u) => Date.parse(u) === updated)
    ) {
      throw new CardError(
        409,
        'cvc_not_saved',
        "We couldn't confirm the security code. Try again."
      );
    }
    await this.claimCvc({ cardId, at });
    return { alias, at: new Date(updated).toISOString() };
  }

  // Card records live in KV, which another region can read stale for a few seconds: two
  // connections approving at the same instant could both claim one update (owner-only).
  private async claimCvc(params: { cardId: string; at: string }) {
    const { cardId, at } = params;
    const reg = await this.read();
    const hourAgo = this.now() - 60 * 60_000;
    const cards = reg.cards.map((c) =>
      c.id === cardId
        ? {
            ...c,
            claimedCvcUpdates: [
              ...(c.claimedCvcUpdates ?? []).filter((u) => Date.parse(u) > hourAgo),
              at
            ]
          }
        : c
    );
    await this.kv.put(this.name, { ...reg, cards });
  }
}

// Everything saving cards needs, narrowed once; null where any of it is unset.
function setUp(env: PaymentCardsEnv) {
  const {
    OAUTH_KV,
    CREDENTIALS_KEY,
    VGS_VAULT_ID,
    VGS_CLIENT_ID,
    VGS_CLIENT_SECRET,
    VGS_COLLECT_CLIENT_ID,
    VGS_COLLECT_CLIENT_SECRET,
    VGS_CVC_CLIENT_ID,
    VGS_CVC_CLIENT_SECRET
  } = env;
  if (VGS_COLLECT_CLIENT_ID && VGS_COLLECT_CLIENT_ID === VGS_CLIENT_ID) {
    logError('Saving cards is off: the add-card account must differ from the backend VGS account');
    return null;
  }
  // A security-code account with wider rights than cards:update would hand the browser more than it needs.
  const cvc =
    VGS_CVC_CLIENT_ID &&
    VGS_CVC_CLIENT_SECRET &&
    VGS_CVC_CLIENT_ID !== VGS_CLIENT_ID &&
    VGS_CVC_CLIENT_ID !== VGS_COLLECT_CLIENT_ID
      ? { clientId: VGS_CVC_CLIENT_ID, clientSecret: VGS_CVC_CLIENT_SECRET }
      : null;
  if (VGS_CVC_CLIENT_ID && !cvc) {
    logError(
      'Security codes at approval are off: the account must be its own, with its secret set'
    );
  }
  if (
    !OAUTH_KV ||
    !CREDENTIALS_KEY ||
    !VGS_VAULT_ID ||
    !VGS_CLIENT_ID ||
    !VGS_CLIENT_SECRET ||
    !VGS_COLLECT_CLIENT_ID ||
    !VGS_COLLECT_CLIENT_SECRET
  ) {
    return null;
  }
  return {
    OAUTH_KV,
    CREDENTIALS_KEY,
    VGS_VAULT_ID,
    VGS_CLIENT_ID,
    VGS_CLIENT_SECRET,
    VGS_COLLECT_CLIENT_ID,
    VGS_COLLECT_CLIENT_SECRET,
    cvc
  };
}

/** Whether saving cards is set up at all (see the Env notes in index.ts). */
export const cardsConfigured = (env: PaymentCardsEnv): boolean => setUp(env) !== null;

/** The owner's cards, or null where cards aren't set up. */
export function paymentCards(env: PaymentCardsEnv, wallet: string): PaymentCards | null {
  const c = setUp(env);
  if (!c) return null;
  return new PaymentCards(new SealedKv(c.OAUTH_KV, c.CREDENTIALS_KEY), wallet, {
    vgs: new Vgs({
      vaultId: c.VGS_VAULT_ID,
      clientId: c.VGS_CLIENT_ID,
      clientSecret: c.VGS_CLIENT_SECRET
    }),
    collect: new Vgs({
      vaultId: c.VGS_VAULT_ID,
      clientId: c.VGS_COLLECT_CLIENT_ID,
      clientSecret: c.VGS_COLLECT_CLIENT_SECRET
    }),
    cvc: c.cvc ? new Vgs({ vaultId: c.VGS_VAULT_ID, ...c.cvc }) : null,
    demoPanAlias: demoCard(env.VGS_DEMO_CARD)?.panAlias
  });
}
