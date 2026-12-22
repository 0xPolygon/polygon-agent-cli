import type { LoginContext } from './machine.js';

import { usd } from '../utils/format.js';

/**
 * What the request says it's for. It comes from whoever made the link, so the
 * page repeats it as their claim. Without one, assume the most it could be.
 */
export function requestSummary(context: LoginContext | undefined): string {
  const { purpose, allowanceUsd, days } = context ?? {};
  switch (purpose) {
    case 'connect':
    case 'allowance':
    case 'renew': {
      if (allowanceUsd === undefined) return 'to spend from your wallet';
      const period = days ? ` over ${days === 1 ? 'a day' : `${days} days`}` : '';
      return `to spend up to ${usd(allowanceUsd)}${period}`;
    }
    case 'withdraw':
      return 'to withdraw money from your wallet';
    case 'access':
      return 'to see or change which agents can use your wallet';
    default:
      return 'for full access to your wallet, with no spending limit';
  }
}

// The confirmed session, kept across the trip to Google, which reloads the page.
const CONFIRMED_KEY = 'oms_login_confirmed';

export function isConfirmed(session: string): boolean {
  try {
    return session !== '' && sessionStorage.getItem(CONFIRMED_KEY) === session;
  } catch {
    return false;
  }
}

export function rememberConfirmed(session: string): void {
  try {
    sessionStorage.setItem(CONFIRMED_KEY, session);
  } catch {
    // Private mode: this load still continues.
  }
}
