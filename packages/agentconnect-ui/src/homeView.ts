import type { Session } from './dashboard/signin.js';

const ADDRESS = /^0x[0-9a-fA-F]{40}$/;

export type HomeView =
  | { kind: 'signin' }
  // `owned`: the visitor's site sign-in is for this wallet. `canFund`: it may
  // take their money, because of that or because this tab just signed in to it.
  | { kind: 'dashboard'; wallet: string; owned: boolean; canFund: boolean; fundOpen: boolean };

/**
 * What the site shows for a link. Anyone can write a link that names a wallet,
 * so a named wallet is view-only until its owner signs in.
 */
export function homeView(params: {
  linkWallet: string | null;
  view: string | null;
  session: Pick<Session, 'wallet'> | null;
  tabWallet: string | null;
}): HomeView {
  const { view, session, tabWallet } = params;
  const linked = params.linkWallet && ADDRESS.test(params.linkWallet) ? params.linkWallet : null;
  const wallet = linked ?? session?.wallet;
  const fund = view === 'fund';
  if (!wallet) return { kind: 'signin' };
  const owned = session?.wallet.toLowerCase() === wallet.toLowerCase();
  const canFund = owned || tabWallet?.toLowerCase() === wallet.toLowerCase();
  if (fund && !session && !canFund) return { kind: 'signin' };
  return { kind: 'dashboard', wallet, owned, canFund, fundOpen: fund && canFund };
}
