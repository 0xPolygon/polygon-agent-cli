// What each MCP client may do. A connection gets its profile when the owner
// allows it, from the OAuth client it came from, and keeps it for its life.
//
// `standard` is an app on the owner's own machine, or a hosted one we know:
// everything the agent wallet does, within the allowance the owner approves
// when connecting. ChatGPT (`openai`) gets the same tools, but its apps may not
// move money themselves: each spend, Polymarket included, waits for the owner to
// approve it on this site (money/actions.ts). So does each spend of a hosted app
// we don't know (`unknown`), since it can call itself anything.
// Muse spends within the allowance like a standard client. Apps are recognised
// by redirect URI (they register a new client per install), or mapped by client
// id in MCP_CLIENT_PROFILES.

import { logError } from './log.ts';
import { isLocalAgent, redirectHost } from './redirects.ts';

export type Profile = 'standard' | 'openai' | 'muse' | 'unknown';

export interface ProfilePolicy {
  // Tools the client sees and may call. An allowlist: a new tool reaches a
  // restricted client only when someone adds it here.
  tools: readonly string[];
  // Whether connecting asks the owner for an allowance to spend from.
  movesMoney: boolean;
  // Whether each spend waits for the owner's approval on the site.
  ownerApproves: boolean;
}

const READ = ['get_wallet'] as const;
const MONEY = [
  'get_allowance',
  'send',
  'swap_quote',
  'swap',
  'swap_status',
  'pay_service',
  'earn_vaults',
  'earn_deposit',
  'earn_withdraw',
  'polymarket_markets',
  'polymarket_account',
  'polymarket_deposit',
  'polymarket_buy',
  'polymarket_sell',
  'polymarket_cancel',
  'polymarket_redeem',
  'polymarket_withdraw',
  'get_action'
] as const;

// Browsing a store in our own checkout browser (browser-checkout.ts). Moves no
// money, so no allowance is needed; listed only where the worker has the browsers.
export const BROWSER_TOOLS = [
  'start_browser_checkout',
  'browser_look',
  'browser_click',
  'browser_type',
  'browser_select',
  'browser_press',
  'browser_scroll',
  'browser_open',
  'cancel_browser_checkout'
] as const;

// Paying at a store from a browser checkout: listed only with the browsers, a
// key (the owner's approval lives in it) and the card and VGS set up. Every
// payment waits for the owner, on every profile.
export const BROWSER_PAY_TOOLS = ['pay_browser_checkout', 'browser_checkout_status'] as const;

// The owner's saved payment cards (payment-cards.ts): the agent can see which
// card a purchase would use, and send the owner to add one. Never card details.
// Listed only where the worker has the cards set up.
export const CARD_TOOLS = ['list_payment_cards', 'add_payment_card'] as const;

// Only where the owner approves each spend: several approved at once.
const BUNDLE = ['propose_bundle'] as const;

export const PROFILES: Record<Profile, ProfilePolicy> = {
  standard: {
    tools: [...READ, ...MONEY, ...BROWSER_TOOLS, ...BROWSER_PAY_TOOLS, ...CARD_TOOLS],
    movesMoney: true,
    ownerApproves: false
  },
  openai: {
    tools: [...READ, ...MONEY, ...BROWSER_TOOLS, ...BROWSER_PAY_TOOLS, ...CARD_TOOLS, ...BUNDLE],
    movesMoney: true,
    ownerApproves: true
  },
  muse: { tools: [...READ, ...MONEY], movesMoney: true, ownerApproves: false },
  unknown: { tools: [...READ, ...MONEY, ...BUNDLE], movesMoney: true, ownerApproves: true }
};

const isProfile = (v: unknown): v is Profile => typeof v === 'string' && Object.hasOwn(PROFILES, v);

// Where ChatGPT sends its users back after connecting an app.
const OPENAI_REDIRECT_HOSTS = new Set(['chatgpt.com', 'chat.openai.com', 'platform.openai.com']);

// Hosted apps that spend within the allowance without asking each time.
const KNOWN_REDIRECT_HOSTS = new Set(['claude.ai', 'claude.com']);

function isKnownRedirect(uri: string): boolean {
  if (isLocalAgent(uri)) return true;
  return uri.startsWith('https://') && KNOWN_REDIRECT_HOSTS.has(redirectHost(uri) ?? '');
}

function isOpenAiRedirect(uri: string): boolean {
  try {
    const { protocol, hostname } = new URL(uri);
    return protocol === 'https:' && OPENAI_REDIRECT_HOSTS.has(hostname);
  } catch {
    return false;
  }
}

/**
 * The profile for an OAuth client: MCP_CLIENT_PROFILES first (JSON, client id
 * to profile), keyed by client id, never by the name a client registers with,
 * since anyone can register under any name. Then the redirect URIs: a client
 * that returns to ChatGPT gets ChatGPT's rules, and one that returns to a site
 * we don't know has each spend approved. Claiming a known site gains nothing:
 * the sign-in goes there, not to whoever claimed it.
 */
export function profileForClient(
  config: string | undefined,
  clientId: string,
  redirectUris: readonly string[]
): Profile {
  if (config) {
    try {
      const map = JSON.parse(config) as Record<string, unknown>;
      const profile = Object.hasOwn(map, clientId) ? map[clientId] : undefined;
      if (isProfile(profile)) return profile;
    } catch {
      logError('MCP_CLIENT_PROFILES is not valid JSON', { clientId });
    }
  }
  if (redirectUris.some(isOpenAiRedirect)) return 'openai';
  return redirectUris.every(isKnownRedirect) ? 'standard' : 'unknown';
}

/**
 * A connection's policy. Connections made before profiles existed are
 * standard; without a key they can't spend, and their money tools say to
 * connect again.
 */
export const policyOf = (profile: unknown): ProfilePolicy =>
  PROFILES[isProfile(profile) ? profile : 'standard'];
