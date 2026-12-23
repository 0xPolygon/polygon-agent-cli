import { SUPPORTED } from './tokens.ts';

// A symbol from a token's own contract is chosen by whoever deployed it, and
// anyone can send the wallet one: it reaches the assistant, so it must not be
// able to carry instructions. A plain short symbol
// is kept; anything else is replaced by the token's address.
const PLAIN_SYMBOL = /^[A-Za-z0-9.$_-]{1,12}$/;

export function unverifiedSymbol(params: { symbol?: string; address: string }): string {
  return params.symbol && PLAIN_SYMBOL.test(params.symbol)
    ? params.symbol
    : `token ${params.address.slice(0, 6)}…${params.address.slice(-4)}`;
}

// How to name a token a balance lists: a reviewed token by its table symbol
// (and its contract's name), any other by a plain symbol only, marked
// unverified.
export function tokenLabel(params: {
  chainId: number;
  address: string;
  symbol?: string;
  name?: string;
}): { symbol: string; name?: string; unverified?: true } {
  const address = params.address.toLowerCase();
  const known = SUPPORTED[params.chainId]?.find((token) => token.address.toLowerCase() === address);
  if (known) return { symbol: known.symbol, ...(params.name ? { name: params.name } : {}) };
  return { symbol: unverifiedSymbol(params), unverified: true };
}
