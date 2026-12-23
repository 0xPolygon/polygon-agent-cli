// Where an MCP client takes its sign-in: the one thing about it we can check,
// since it registers under any name it likes.

// An agent on the owner's own machine gets its sign-in on localhost (Claude
// Code, Codex) or through an app link (Cursor), where nothing more happens. A
// hosted one (claude.ai, Muse) carries on from its own page.
export function isLocalAgent(url: string): boolean {
  try {
    const { protocol, hostname } = new URL(url);
    if (protocol === 'https:') return false;
    if (protocol !== 'http:') return true;
    return (
      hostname === 'localhost' || hostname === '[::1]' || /^127\.\d+\.\d+\.\d+$/.test(hostname)
    );
  } catch {
    return false;
  }
}

/** The website a hosted client's sign-in goes to; null for one on this machine. */
export function redirectHost(url: string): string | null {
  if (isLocalAgent(url)) return null;
  try {
    return new URL(url).host;
  } catch {
    return null;
  }
}
