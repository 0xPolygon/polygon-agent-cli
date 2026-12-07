// Fakes for the tests: a CA with a certificate for the payment host, a
// store and payment server on loopback, and a stand-in for the VGS proxy.

import type { AddressInfo } from 'node:net';

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

export const PAY_HOST = 'pay.example.com';

/** A throwaway CA and a certificate it signed for PAY_HOST (and the proxy's own name). */
export function testCa(): { dir: string; ca: string; cert: string; key: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'checkout-browser-ca-'));
  const f = (n: string) => path.join(dir, n);
  const ssl = (...args: string[]) => execFileSync('openssl', args, { stdio: 'pipe' });
  ssl(
    'req',
    '-x509',
    '-newkey',
    'ec',
    '-pkeyopt',
    'ec_paramgen_curve:prime256v1',
    '-nodes',
    '-days',
    '2',
    '-subj',
    '/CN=Test VGS CA',
    '-keyout',
    f('ca.key'),
    '-out',
    f('ca.pem'),
    '-addext',
    'basicConstraints=critical,CA:TRUE',
    '-addext',
    'keyUsage=critical,keyCertSign,cRLSign'
  );
  ssl(
    'req',
    '-newkey',
    'ec',
    '-pkeyopt',
    'ec_paramgen_curve:prime256v1',
    '-nodes',
    '-subj',
    `/CN=${PAY_HOST}`,
    '-keyout',
    f('leaf.key'),
    '-out',
    f('leaf.csr')
  );
  fs.writeFileSync(
    f('ext'),
    `subjectAltName=DNS:${PAY_HOST},DNS:localhost,IP:127.0.0.1\nextendedKeyUsage=serverAuth\n`
  );
  ssl(
    'x509',
    '-req',
    '-in',
    f('leaf.csr'),
    '-CA',
    f('ca.pem'),
    '-CAkey',
    f('ca.key'),
    '-CAcreateserial',
    '-days',
    '2',
    '-extfile',
    f('ext'),
    '-out',
    f('leaf.pem')
  );
  const read = (n: string) => fs.readFileSync(f(n), 'utf8');
  return { dir, ca: read('ca.pem'), cert: read('leaf.pem'), key: read('leaf.key') };
}

export function listen(server: net.Server): Promise<number> {
  return new Promise((resolve) =>
    server.listen(0, '127.0.0.1', () => resolve((server.address() as AddressInfo).port))
  );
}

/** The payment host: echoes what was posted to it. */
export function paymentServer(tlsCert: { cert: string; key: string }) {
  const received: string[] = [];
  const server = https.createServer(tlsCert, (req, res) => {
    let b = '';
    req.on('data', (c: Buffer) => (b += c));
    req.on('end', () => {
      if (req.method === 'POST') received.push(b);
      res.writeHead(200, { 'content-type': 'text/html' }).end(`<p id="paid">paid ${b}</p>`);
    });
  });
  return { server, received };
}

/** The store: a page that sets a session cookie, and one that shows it. */
export function storeServer() {
  return http.createServer((req, res) => {
    if (req.url === '/cart') {
      res
        .writeHead(200, { 'set-cookie': 'cart=42; Path=/', 'content-type': 'text/html' })
        .end('<p>cart</p>');
      return;
    }
    res
      .writeHead(200, { 'content-type': 'text/html' })
      .end(`<p id="cookie">${req.headers.cookie ?? ''}</p>`);
  });
}

/**
 * Stands in for the VGS session proxy: checks the session's login, then
 * tunnels CONNECTs for PAY_HOST to the local payment server. With `tlsCert`
 * it serves the proxy itself over TLS, as VGS does.
 */
export function fakeVgsProxy(opts: {
  user: string;
  pass: string;
  payPort: number;
  tlsCert?: { cert: string; key: string };
}) {
  const seen: { target: string; auth: string | undefined }[] = [];
  const server = opts.tlsCert ? https.createServer(opts.tlsCert) : http.createServer();
  const want = `Basic ${Buffer.from(`${opts.user}:${opts.pass}`).toString('base64')}`;
  server.on('connect', (req: http.IncomingMessage, sock: net.Socket) => {
    seen.push({ target: req.url ?? '', auth: req.headers['proxy-authorization'] });
    if (req.headers['proxy-authorization'] !== want) {
      sock.end('HTTP/1.1 407 Proxy Authentication Required\r\n\r\n');
      return;
    }
    if (req.url !== `${PAY_HOST}:443`) {
      sock.end('HTTP/1.1 403 Forbidden\r\n\r\n');
      return;
    }
    const up = net.connect(opts.payPort, '127.0.0.1', () => {
      sock.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      sock.pipe(up).pipe(sock);
    });
    up.on('error', () => sock.destroy());
    sock.on('error', () => up.destroy());
  });
  return { server, seen };
}
