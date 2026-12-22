// The wallet this tab signed in to through the CLI's login link. The login page
// has just shown its owner in, so the dashboard it leads to can take their money
// without a second sign-in. It proves nothing to the server: managing agents
// still needs the site's own session.
const KEY = 'oms_login_wallet';

export function rememberSignedInWallet(wallet: string): void {
  try {
    sessionStorage.setItem(KEY, wallet);
  } catch {
    // Private mode: the dashboard asks for a sign-in instead.
  }
}

/** Whoever signs in or out on the site next replaces it. */
export function forgetSignedInWallet(): void {
  try {
    sessionStorage.removeItem(KEY);
  } catch {
    // Nothing was kept.
  }
}

export function signedInWallet(): string | null {
  try {
    return sessionStorage.getItem(KEY);
  } catch {
    return null;
  }
}
