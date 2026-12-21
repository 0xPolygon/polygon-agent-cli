import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

// Cloudflare serves the SPA from static assets, which the Worker never sees, so
// public/_headers is the only place its CSP can be set. script-src 'self'
// without 'unsafe-inline' is what stops a javascript: URL running on this origin.
function cspFor(path: string): string | undefined {
  const text = readFileSync(new URL('../public/_headers', import.meta.url), 'utf8');
  let current: string | undefined;
  for (const line of text.split('\n')) {
    if (!line.trim() || line.trim().startsWith('#')) continue;
    if (!/^\s/.test(line)) {
      current = line.trim();
      continue;
    }
    const m = /^\s+Content-Security-Policy:\s*(.+)$/i.exec(line);
    if (m && current === path) return m[1];
  }
  return undefined;
}

describe('site CSP', () => {
  it('applies to every path and allows only same-origin scripts', () => {
    const csp = cspFor('/*') ?? '';
    const directives = new Map(
      csp.split(';').map((d) => {
        const [name = '', ...values] = d.trim().split(/\s+/);
        return [name, values] as const;
      })
    );
    expect(directives.get('script-src')).toEqual(["'self'"]);
    expect(directives.get('object-src')).toEqual(["'none'"]);
    expect(directives.get('base-uri')).toEqual(["'self'"]);
    expect(directives.get('frame-ancestors')).toEqual(["'none'"]);
  });
});
