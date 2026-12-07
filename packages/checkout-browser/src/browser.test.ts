// Runs a real headless Chromium. Skipped where Playwright's Chromium or
// certutil isn't installed (the container image has both).

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

import { chromium } from 'playwright-core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { CheckoutBrowser, pemCertificates } from './browser.ts';
import { RouteProxy } from './route-proxy.ts';
import {
  fakeVgsProxy,
  listen,
  PAY_HOST,
  paymentServer,
  storeServer,
  testCa
} from './test-fixtures.ts';

const available =
  !spawnSync('certutil', ['-H']).error &&
  (await chromium.launch().then(
    (b) => b.close().then(() => true),
    () => false
  ));

describe.skipIf(!available)('CheckoutBrowser', { timeout: 60_000 }, () => {
  const ca = testCa();
  const pay = paymentServer(ca);
  const store = storeServer();
  let payPort = 0;
  let storePort = 0;
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'checkout-browser-home-'));

  beforeAll(async () => {
    payPort = await listen(pay.server);
    storePort = await listen(store);
  });
  afterAll(() => {
    pay.server.close();
    store.close();
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(ca.dir, { recursive: true, force: true });
  });

  it('browses directly, then pays through the session with the cart intact', async () => {
    const vgs = fakeVgsProxy({ user: 'RS1', pass: 's3cret', payPort });
    const vgsPort = await listen(vgs.server);
    const proxy = new RouteProxy({ allowPrivate: true, plainProxy: true });
    const browser = new CheckoutBrowser({ home, proxy, proxyPort: await proxy.listen() });
    await browser.start();

    // Shopping: the store sets a session cookie, straight through the proxy.
    const cart = await browser.run(
      `await page.goto(ARGS.url); return await page.textContent('p');`,
      { url: `http://127.0.0.1:${storePort}/cart` }
    );
    expect(cart).toEqual({ success: true, result: 'cart' });

    // The payment host isn't reachable before the route is set.
    const before = await browser.run(`await page.goto(ARGS.url); return 'loaded';`, {
      url: `https://${PAY_HOST}/`
    });
    expect(before.success).toBe(false);

    // Paying: the session's CA is new, so the browser restarts, keeping the cart.
    const routed = await browser.route({
      proxyUrl: `http://RS1:s3cret@127.0.0.1:${vgsPort}`,
      caBundle: ca.ca,
      hosts: [PAY_HOST]
    });
    expect(routed).toEqual({ restarted: true });
    const kept = await browser.run(
      `await page.goto(ARGS.url); return await page.textContent('#cookie');`,
      { url: `http://127.0.0.1:${storePort}/show` }
    );
    expect(kept).toEqual({ success: true, result: 'cart=42' });

    const paid = await browser.run(
      `await page.goto(ARGS.url);
       return await page.evaluate(async () => (await fetch('/pay', { method: 'POST', body: 'card=4111110000000013' })).text());`,
      { url: `https://${PAY_HOST}/` }
    );
    expect(paid.success).toBe(true);
    expect(pay.received).toContain('card=4111110000000013');
    expect(vgs.seen.every((s) => s.target === `${PAY_HOST}:443`)).toBe(true);

    // A second session with the same CA: no restart.
    expect(
      await browser.route({
        proxyUrl: `http://RS1:s3cret@127.0.0.1:${vgsPort}`,
        caBundle: ca.ca,
        hosts: [PAY_HOST]
      })
    ).toEqual({ restarted: false });

    await browser.close();
    expect(fs.existsSync(path.join(home, 'profile'))).toBe(false);
    await proxy.close();
    vgs.server.close();
  });

  it('keeps pages away from loopback, where the control API listens', async () => {
    const proxy = new RouteProxy();
    const browser = new CheckoutBrowser({
      home: fs.mkdtempSync(path.join(os.tmpdir(), 'checkout-browser-home-')),
      proxy,
      proxyPort: await proxy.listen()
    });
    await browser.start();
    const res = await browser.run(`return (await page.goto(ARGS.url)).status();`, {
      url: `http://127.0.0.1:${storePort}/show`
    });
    expect(res).toEqual({ success: true, result: 403 });

    // Chromium tunnels IPv4-mapped literals in hex form: [::ffff:7f00:1].
    let reached = 0;
    const probe = net.createServer((s) => {
      reached++;
      s.destroy();
    });
    const probePort = await listen(probe);
    const mapped = await browser.run(
      `return await page.goto(ARGS.url).then(() => 'loaded', () => 'refused');`,
      { url: `https://[::ffff:7f00:1]:${probePort}/` }
    );
    expect(mapped).toEqual({ success: true, result: 'refused' });
    expect(reached).toBe(0);
    probe.close();
    await browser.close();
    await proxy.close();
  });

  it('reports script errors and timeouts without throwing', async () => {
    const proxy = new RouteProxy();
    const browser = new CheckoutBrowser({
      home: fs.mkdtempSync(path.join(os.tmpdir(), 'checkout-browser-home-')),
      proxy,
      proxyPort: await proxy.listen()
    });
    expect(await browser.run('return 1', {})).toEqual({
      success: false,
      error: 'The browser is not open'
    });
    await browser.start();
    expect(await browser.run(`throw new Error('nope')`, {})).toEqual({
      success: false,
      error: 'nope'
    });
    expect(await browser.run(`await new Promise(() => {})`, {}, 1)).toEqual({
      success: false,
      error: 'Timed out after 1s'
    });
    await browser.close();
    await proxy.close();
  });
});

describe('pemCertificates', () => {
  it('splits a bundle', () => {
    const one = '-----BEGIN CERTIFICATE-----\nAAA\n-----END CERTIFICATE-----';
    expect(pemCertificates(`${one}\n${one.replace('AAA', 'BBB')}\n`)).toHaveLength(2);
    expect(pemCertificates('nothing')).toEqual([]);
  });
});
