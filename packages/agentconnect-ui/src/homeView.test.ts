import { describe, expect, it } from 'vitest';

import { homeView } from './homeView.ts';

const MINE = '0x5cFD2a8D1a2E3b4C5d6E7f8091A2b3C4d5E6E868';
const OTHER = '0x1111111111111111111111111111111111111111';
// Sessions hold the address in lower case.
const session = { wallet: MINE.toLowerCase() };
const tabWallet = null;

describe('homeView', () => {
  it('opens funding for the signed-in wallet', () => {
    expect(homeView({ linkWallet: MINE, view: 'fund', session, tabWallet })).toEqual({
      kind: 'dashboard',
      wallet: MINE,
      owned: true,
      canFund: true,
      fundOpen: true
    });
    expect(homeView({ linkWallet: null, view: 'fund', session, tabWallet })).toMatchObject({
      wallet: session.wallet,
      fundOpen: true
    });
  });

  it('never opens funding for another wallet', () => {
    expect(homeView({ linkWallet: OTHER, view: 'fund', session, tabWallet })).toEqual({
      kind: 'dashboard',
      wallet: OTHER,
      owned: false,
      canFund: false,
      fundOpen: false
    });
  });

  it('asks for a sign-in before funding', () => {
    expect(homeView({ linkWallet: MINE, view: 'fund', session: null, tabWallet })).toEqual({
      kind: 'signin'
    });
  });

  it('lets the tab that just signed in fund that wallet only', () => {
    const tab = { view: 'fund', session: null, tabWallet: MINE };
    expect(homeView({ linkWallet: MINE.toLowerCase(), ...tab })).toMatchObject({
      owned: false,
      canFund: true,
      fundOpen: true
    });
    expect(homeView({ linkWallet: OTHER, ...tab })).toEqual({ kind: 'signin' });
  });

  it('shows a linked wallet view-only when signed out', () => {
    expect(
      homeView({ linkWallet: MINE, view: 'dashboard', session: null, tabWallet })
    ).toMatchObject({
      kind: 'dashboard',
      owned: false,
      canFund: false,
      fundOpen: false
    });
  });

  it('ignores a wallet that is not an address', () => {
    expect(homeView({ linkWallet: 'nope', view: null, session: null, tabWallet })).toEqual({
      kind: 'signin'
    });
    expect(homeView({ linkWallet: 'nope', view: null, session, tabWallet })).toMatchObject({
      wallet: session.wallet,
      owned: true
    });
  });
});
