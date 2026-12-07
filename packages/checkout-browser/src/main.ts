// Container entry: the route proxy on loopback, the control API on PORT.

import os from 'node:os';

import { CheckoutBrowser } from './browser.ts';
import { RouteProxy } from './route-proxy.ts';
import { controlServer } from './server.ts';

const token = process.env.CONTROL_TOKEN;
if (!token || token.length < 32) {
  console.error('[checkout-browser] CONTROL_TOKEN (32+ characters) is required');
  process.exit(1);
}

const proxy = new RouteProxy();
const proxyPort = await proxy.listen();
const browser = new CheckoutBrowser({
  home: process.env.BROWSER_HOME ?? os.homedir(),
  proxy,
  proxyPort
});
const port = Number(process.env.PORT ?? 8080);
controlServer(browser, token).listen(port, '0.0.0.0', () => {
  console.log(`[checkout-browser] listening on ${port}`);
});

for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.on(signal, () => {
    void browser.close().finally(() => process.exit(0));
  });
}
