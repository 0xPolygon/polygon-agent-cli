// What paying in our checkout browser is allowed to use, set per deployment
// (staging only for now): the fallback demo card and the stores cards may be
// used at. Both are plain JSON secrets, parsed once here; neither is ever read from
// a page or taken from the agent.

import { z } from 'zod/v4';

import { logError } from './log.ts';
import { checkAllowedHosts } from './vgs.ts';

// VGS keeps a CVC alias for an hour; stop a few minutes short so a session
// created now still has it when the card is revealed.
export const CVC_MAX_AGE_MS = 55 * 60_000;

const Hosts = z.array(z.string()).transform((hosts, ctx) => {
  try {
    return checkAllowedHosts(hosts);
  } catch (err) {
    ctx.addIssue({ code: 'custom', message: err instanceof Error ? err.message : 'bad hosts' });
    return z.NEVER;
  }
});

// Aliases only: the real number and CVC never reach this worker. Expiry and
// holder are not secret to VGS, so they are kept as they are typed.
const Card = z
  .object({
    panAlias: z.string().min(1),
    bin: z.string().regex(/^\d{6,8}$/),
    last4: z.string().regex(/^\d{4}$/),
    brand: z.string().min(1).max(30),
    expMonth: z.number().int().min(1).max(12),
    expYear: z.number().int().min(2000).max(2100),
    holder: z.string().min(1).max(100),
    cvcAlias: z.string().min(1).optional(),
    // When the CVC alias was vaulted (ISO time): it stops working an hour later.
    cvcAliasAt: z.iso.datetime().optional()
  })
  .refine((c) => (c.cvcAlias === undefined) === (c.cvcAliasAt === undefined), {
    message: 'cvcAlias and cvcAliasAt go together'
  });
export type DemoCard = z.infer<typeof Card>;

// Keyed by the store's origin. The payment hosts are fixed here, never
// discovered from the page: a page must not choose where the card goes.
const Store = z.object({
  name: z.string().min(1).max(80),
  paymentHosts: Hosts,
  cvcRequired: z.boolean().default(false)
});
const Stores = z.record(
  z.string().refine((k) => {
    try {
      return new URL(k).origin === k && k.startsWith('https://');
    } catch {
      return false;
    }
  }, 'store keys are https origins'),
  Store
);
export type StoreConfig = z.infer<typeof Store>;

export interface PayConfig {
  // The fallback for an owner with no saved cards; null when none is set up.
  card: DemoCard | null;
  stores: Record<string, StoreConfig>;
}

function parse<T>(name: string, raw: string, schema: z.ZodType<T>): T | null {
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    logError(`${name} is not valid JSON`);
    return null;
  }
  const parsed = schema.safeParse(json);
  if (!parsed.success) {
    // Paths only: messages can echo the values.
    logError(`${name} is invalid`, { fields: parsed.error.issues.map((i) => i.path.join('.')) });
    return null;
  }
  return parsed.data;
}

/** The fallback card, or null where it isn't set or doesn't parse. */
export function demoCard(raw: string | undefined): DemoCard | null {
  return raw ? parse('VGS_DEMO_CARD', raw, Card) : null;
}

/**
 * The stores, and the fallback card if any. Null where the stores aren't set
 * or don't parse (paying is then off); a bad card only drops the fallback,
 * since owners' saved cards don't depend on it.
 */
export function payConfig(env: { VGS_DEMO_CARD?: string; VGS_DEMO_STORES?: string }) {
  if (!env.VGS_DEMO_STORES) return null;
  const stores = parse('VGS_DEMO_STORES', env.VGS_DEMO_STORES, Stores);
  return stores ? ({ card: demoCard(env.VGS_DEMO_CARD), stores } satisfies PayConfig) : null;
}

/** Whether a CVC alias vaulted at `at` (ISO time) is still good for a session created at `now`. */
export const aliasFresh = (at: string, now: number): boolean =>
  now - Date.parse(at) < CVC_MAX_AGE_MS;

/** Whether the card's CVC alias is still good for a session created at `now`. */
export function cvcFresh(card: DemoCard, now: number): boolean {
  return (
    card.cvcAlias !== undefined && card.cvcAliasAt !== undefined && aliasFresh(card.cvcAliasAt, now)
  );
}
