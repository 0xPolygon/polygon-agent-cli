import type { Session } from './dashboard/signin.js';

const ADDRESS = /^0x[0-9a-fA-F]{40}$/;

export type HomeView =
  | { kind: 'signin' }
  // `owned`: the visitor is signed in to this wallet, so it may take their money.
  | { kind: 'dashboard'; wallet: string; owned: boolean; fundOpen: boolean };

/**
 * What the site shows for a link. Anyone can write a link that names a wallet,
 * so a named wallet is view-only until its owner signs in here.
 */
export function homeView(params: {
  linkWallet: string | null;
  view: string | null;
  session: Pick<Session, 'wallet'> | null;
}): HomeView {
  const { view, session } = params;
  const linked = params.linkWallet && ADDRESS.test(params.linkWallet) ? params.linkWallet : null;
  const wallet = linked ?? session?.wallet;
  const fund = view === 'fund';
  if (!wallet || (fund && !session)) return { kind: 'signin' };
  const owned = session?.wallet.toLowerCase() === wallet.toLowerCase();
  return { kind: 'dashboard', wallet, owned, fundOpen: fund && owned };
}
