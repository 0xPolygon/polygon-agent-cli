// Turn what an agent types (a conditionId, a market slug, or an event slug plus
// an outcome name) into the exact market side and CLOB asset id to trade.

import { matchEntry, matchSide } from '@polygonlabs/agent-shared';

import { CliError } from '../errors.ts';
import { PolymarketError } from './gamma.ts';
import { environment, loadSdk, mapSdkError } from './sdk.ts';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type SdkMarket = any;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type PublicClient = any;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type SdkEvent = any;

export type ResolvedOutcome = {
  market: SdkMarket;
  outcome: 'yes' | 'no';
  label: string;
  assetId: string;
  price: string | null;
};

let pub: PublicClient | undefined;
export async function publicClient(): Promise<PublicClient> {
  if (!pub) {
    const { root } = await loadSdk();
    pub = root.createPublicClient(environment(root));
  }
  return pub;
}

const isConditionId = (ref: string) => /^0x[0-9a-fA-F]{64}$/.test(ref);

// Only a 404 means "not a market slug"; other rejections are real errors.
function isNotFound(
  err: unknown,
  root: { RequestRejectedError: new (...a: never[]) => Error }
): boolean {
  return err instanceof root.RequestRejectedError && (err as { status?: number }).status === 404;
}

async function byConditionId(ref: string): Promise<SdkMarket | null> {
  const c = await publicClient();
  for (const closed of [undefined, true]) {
    const page = await c
      .listMarkets({ conditionIds: [ref], ...(closed ? { closed } : {}) })
      .firstPage()
      .catch((e: unknown) => {
        throw mapSdkError(e);
      });
    if (page.items.length) return page.items[0];
  }
  return null;
}

export type SlugLookup = { market?: SdkMarket; event?: SdkEvent };

export async function lookupSlug(ref: string): Promise<SlugLookup> {
  const c = await publicClient();
  const { root } = await loadSdk();
  try {
    return { market: await c.fetchMarket({ slug: ref }) };
  } catch (err) {
    if (!isNotFound(err, root)) throw mapSdkError(err);
  }
  try {
    return { event: await c.fetchEvent({ slug: ref }) };
  } catch (err) {
    if (isNotFound(err, root)) return {};
    throw mapSdkError(err);
  }
}

function side(market: SdkMarket, outcome: 'yes' | 'no'): ResolvedOutcome {
  const o = market.outcomes?.[outcome];
  const assetId = market.version === 'v2' ? o?.positionId : o?.tokenId;
  if (!assetId) {
    throw new PolymarketError(
      'outcome_not_found',
      `Market ${market.slug ?? market.id} has no tradable ${outcome} side.`
    );
  }
  return { market, outcome, label: o.label, assetId, price: o.price ?? null };
}

function pickSide(market: SdkMarket, name: string): ResolvedOutcome {
  const labels = { yes: market.outcomes?.yes?.label, no: market.outcomes?.no?.label };
  const key = matchSide(labels, name);
  if (key) return side(market, key);
  throw new CliError({
    code: 'outcome_not_found',
    message: `'${name}' isn't an outcome of this market.`,
    details: { choices: [labels.yes, labels.no].filter(Boolean) }
  });
}

function pickFromEvent(event: SdkEvent, name: string): ResolvedOutcome {
  const titled = event.markets.filter((x: SdkMarket) => x.groupItemTitle);
  const found = matchEntry(
    titled.map((x: SdkMarket) => String(x.groupItemTitle)),
    name
  );
  if (found.index !== null) return pickSide(titled[found.index], found.side);
  const { reason, choices } = found;
  throw new CliError(
    reason === 'ambiguous'
      ? {
          code: 'ambiguous_market',
          message: `'${name}' doesn't name one outcome in ${event.slug}. Use a full name from the choices.`,
          details: { choices }
        }
      : {
          code: 'outcome_not_found',
          message: `'${name}' isn't an outcome of ${event.slug}.`,
          details: { choices }
        }
  );
}

export async function resolveOutcome(ref: string, outcome: string): Promise<ResolvedOutcome> {
  if (isConditionId(ref)) {
    const market = await byConditionId(ref);
    if (!market)
      throw new PolymarketError('outcome_not_found', `No market with condition id ${ref}.`);
    return pickSide(market, outcome);
  }
  const found = await lookupSlug(ref);
  if (found.market) return pickSide(found.market, outcome);
  if (found.event) return pickFromEvent(found.event, outcome);
  throw new PolymarketError('outcome_not_found', `No market or event with slug '${ref}'.`);
}

export function summarizeMarket(m: SdkMarket): Record<string, unknown> {
  const out = (k: 'yes' | 'no') => {
    const o = m.outcomes?.[k] ?? {};
    return {
      label: o.label,
      price: o.price ?? null,
      assetId: m.version === 'v2' ? o.positionId : o.tokenId
    };
  };
  return {
    id: m.id,
    slug: m.slug,
    conditionId: m.conditionId,
    question: m.question,
    title: m.groupItemTitle ?? undefined,
    version: m.version,
    negRisk: !!m.state?.negRisk,
    acceptingOrders: !!m.state?.acceptingOrders,
    closed: !!m.state?.closed,
    endDate: m.state?.endDate ?? null,
    outcomes: { yes: out('yes'), no: out('no') },
    bestBid: m.prices?.bestBid ?? null,
    bestAsk: m.prices?.bestAsk ?? null,
    spread: m.prices?.spread ?? null,
    volume24hr: m.metrics?.volume24hr ?? null
  };
}
