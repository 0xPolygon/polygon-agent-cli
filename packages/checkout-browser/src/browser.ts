// One headless Chromium per container, always behind the route proxy. The
// worker drives it with its fixed Playwright scripts (the same ones it ran on
// Kernel), and points the proxy at a VGS reveal session when it's time to pay.
//
// Chromium trusts a CA only through its NSS database, read at launch. The
// tenant's proxy CA goes in before the browser starts; if a session brings a
// CA we don't trust yet, the browser restarts on the same profile with its
// cookies, in the same container, so the cart and the egress address stay.

import type { BrowserContext, Page } from 'playwright-core';

import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';

import { chromium } from 'playwright-core';

import type { PaymentRoute, RouteProxy } from './route-proxy.ts';

const run = promisify(execFile);

/** A CA bundle Chromium can't trust: the caller's mistake, not ours. */
export class CaBundleError extends Error {}

export interface RunResult {
  success: boolean;
  result?: unknown;
  error?: string;
}

/** Each certificate in a PEM bundle. */
export function pemCertificates(bundle: string): string[] {
  return bundle.match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g) ?? [];
}

const fingerprint = (pem: string) =>
  createHash('sha256').update(pem.replace(/\s+/g, '')).digest('hex').slice(0, 16);

const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor as new (
  ...args: string[]
) => (page: Page, context: BrowserContext, args: unknown) => Promise<unknown>;

export interface BrowserOptions {
  // HOME for Chromium: its NSS database and profile live under it.
  home: string;
  proxy: RouteProxy;
  proxyPort: number;
  executablePath?: string;
}

export class CheckoutBrowser {
  readonly #o: BrowserOptions;
  readonly #trusted = new Set<string>();
  #ctx: BrowserContext | null = null;

  constructor(o: BrowserOptions) {
    this.#o = o;
  }

  get open(): boolean {
    return this.#ctx !== null;
  }

  get #nssdb() {
    return `sql:${path.join(this.#o.home, '.pki', 'nssdb')}`;
  }

  get #profile() {
    return path.join(this.#o.home, 'profile');
  }

  /** Adds a bundle's certificates to Chromium's trust store; whether any was new. */
  async #trust(bundle: string): Promise<boolean> {
    const certs = pemCertificates(bundle);
    if (certs.length === 0) throw new CaBundleError('No certificate in the CA bundle');
    let added = false;
    await fs.mkdir(path.join(this.#o.home, '.pki', 'nssdb'), { recursive: true });
    await run('certutil', ['-d', this.#nssdb, '-N', '--empty-password']).catch(() => {
      // Already created.
    });
    for (const pem of certs) {
      const id = fingerprint(pem);
      if (this.#trusted.has(id)) continue;
      const file = path.join(this.#o.home, `ca-${id}.pem`);
      try {
        await fs.writeFile(file, pem);
        await run('certutil', [
          '-d',
          this.#nssdb,
          '-A',
          '-t',
          'C,,',
          '-n',
          `vgs-${id}`,
          '-i',
          file
        ]);
      } catch {
        throw new CaBundleError('A certificate in the CA bundle could not be read');
      } finally {
        await fs.rm(file, { force: true });
      }
      this.#trusted.add(id);
      added = true;
    }
    return added;
  }

  async #launch(): Promise<BrowserContext> {
    const ctx = await chromium.launchPersistentContext(this.#profile, {
      headless: true,
      executablePath: this.#o.executablePath,
      env: { ...process.env, HOME: this.#o.home },
      // Loopback too: Chromium otherwise skips the proxy for it.
      proxy: { server: `http://127.0.0.1:${this.#o.proxyPort}`, bypass: '<-loopback>' },
      viewport: { width: 1280, height: 900 },
      locale: 'en-US'
    });
    if (ctx.pages().length === 0) await ctx.newPage();
    return ctx;
  }

  /** Starts the browser, trusting these CA bundles (the tenant's proxy CA). */
  async start(caBundles: string[] = []): Promise<void> {
    if (this.#ctx) throw new Error('The browser is already open');
    for (const b of caBundles) await this.#trust(b);
    this.#ctx = await this.#launch();
  }

  /** Runs one of the worker's scripts with `page`, `context` and `ARGS` in scope. */
  async run(code: string, args: unknown, timeoutSec = 60): Promise<RunResult> {
    const ctx = this.#ctx;
    if (!ctx) return { success: false, error: 'The browser is not open' };
    let timer: NodeJS.Timeout | undefined;
    try {
      const fn = new AsyncFunction('page', 'context', 'ARGS', code);
      const page = ctx.pages()[0] ?? (await ctx.newPage());
      const result = await Promise.race([
        fn(page, ctx, args ?? {}),
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new Error(`Timed out after ${timeoutSec}s`)),
            timeoutSec * 1000
          );
        })
      ]);
      return { success: true, result };
    } catch (err) {
      return { success: false, error: err instanceof Error ? err.message : String(err) };
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Sends the session's hosts through VGS. Restarts the browser on the same
   * profile only when the session's CA is new to it.
   */
  async route(route: PaymentRoute): Promise<{ restarted: boolean }> {
    if (!this.#ctx) throw new Error('The browser is not open');
    const restarted = await this.#trust(route.caBundle);
    if (restarted) await this.#restart();
    this.#o.proxy.setRoute(route);
    return { restarted };
  }

  unroute(): void {
    this.#o.proxy.setRoute(null);
  }

  async #restart() {
    const ctx = this.#ctx!;
    const cookies = await ctx.cookies();
    const url = ctx.pages().at(-1)?.url();
    await ctx.close();
    this.#ctx = null;
    const next = await this.#launch();
    // Session cookies (most carts) don't survive a restart on their own.
    await next.addCookies(cookies);
    if (url && /^https?:/.test(url)) {
      await next
        .pages()[0]!
        .goto(url, { waitUntil: 'domcontentloaded', timeout: 30_000 })
        .catch(() => {});
    }
    this.#ctx = next;
  }

  /** Closes the browser and forgets everything it saw, and every CA it trusted. */
  async close(): Promise<void> {
    this.unroute();
    const ctx = this.#ctx;
    this.#ctx = null;
    await ctx?.close().catch(() => {});
    await fs.rm(this.#profile, { recursive: true, force: true });
    await fs.rm(path.join(this.#o.home, '.pki', 'nssdb'), { recursive: true, force: true });
    this.#trusted.clear();
  }
}
