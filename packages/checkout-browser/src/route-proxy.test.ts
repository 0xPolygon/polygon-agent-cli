import fs from 'node:fs';
import https from 'node:https';
import net from 'node:net';
import tls from 'node:tls';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { isPrivateAddress, RouteError, RouteProxy } from './route-proxy.ts';
import { fakeVgsProxy, listen, PAY_HOST, paymentServer, testCa } from './test-fixtures.ts';

/** Opens a CONNECT tunnel through the proxy; the proxy's status line and the socket. */
function tunnel(
  proxyPort: number,
  authority: string
): Promise<{ status: number; sock: net.Socket }> {
  return new Promise((resolve, reject) => {
    const sock = net.connect(proxyPort, '127.0.0.1', () => {
      sock.write(`CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\n\r\n`);
    });
    sock.once('error', reject);
    sock.once('data', (chunk: Buffer) => {
      resolve({ status: Number(/HTTP\/1\.1 (\d{3})/.exec(chunk.toString())?.[1]), sock });
    });
  });
}

/** POSTs over a tunnel as the browser would, trusting `ca` for the payment host. */
function postThrough(sock: net.Socket, ca: string, body: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const req = https.request(
      {
        host: PAY_HOST,
        method: 'POST',
        path: '/pay',
        createConnection: () => tls.connect({ socket: sock, servername: PAY_HOST, ca })
      },
      (res) => {
        let out = '';
        res.on('data', (c: Buffer) => (out += c));
        res.on('end', () => resolve(out));
      }
    );
    req.on('error', reject);
    req.end(body);
  });
}

const ca = testCa();
const pay = paymentServer(ca);
let payPort = 0;
const vgsHttp = () => fakeVgsProxy({ user: 'RS1', pass: 'p@ss:word', payPort });

beforeAll(async () => {
  payPort = await listen(pay.server);
});
afterAll(() => {
  pay.server.close();
  fs.rmSync(ca.dir, { recursive: true, force: true });
});

describe('RouteProxy', () => {
  it('tunnels store hosts directly', async () => {
    const proxy = new RouteProxy({ allowPrivate: true });
    const port = await proxy.listen();
    const { status, sock } = await tunnel(port, `127.0.0.1:${payPort}`);
    expect(status).toBe(200);
    const page = await postThrough(sock, ca.ca, 'hello');
    expect(page).toContain('paid hello');
    await proxy.close();
  });

  it('refuses loopback and private addresses, including names that resolve to them', async () => {
    const proxy = new RouteProxy({ lookup: async () => '10.1.2.3' });
    const port = await proxy.listen();
    for (const target of [
      '127.0.0.1:8080',
      '[::1]:8080',
      'internal.example.com:443',
      // Chromium writes IPv4-mapped literals in hex: loopback and the metadata service.
      '[::ffff:7f00:1]:8080',
      '[::ffff:a9fe:a9fe]:80',
      '[fe90::1]:80',
      '[64:ff9b::a9fe:a9fe]:80'
    ]) {
      const { status, sock } = await tunnel(port, target);
      expect(status).toBe(403);
      sock.destroy();
    }
    await proxy.close();
  });

  it("sends the session's hosts through the VGS proxy with the session's login", async () => {
    const vgs = vgsHttp();
    const vgsPort = await listen(vgs.server);
    const proxy = new RouteProxy({
      allowPrivate: true,
      plainProxy: true,
      lookup: async () => '203.0.113.9'
    });
    const port = await proxy.listen();
    proxy.setRoute({
      proxyUrl: `http://RS1:${encodeURIComponent('p@ss:word')}@127.0.0.1:${vgsPort}`,
      caBundle: ca.ca,
      hosts: ['PAY.example.com']
    });
    expect(proxy.routes(PAY_HOST)).toBe(true);
    const { status, sock } = await tunnel(port, `${PAY_HOST}:443`);
    expect(status).toBe(200);
    expect(await postThrough(sock, ca.ca, 'card=4111110000000013')).toContain('paid card=');
    expect(vgs.seen).toEqual([
      {
        target: `${PAY_HOST}:443`,
        auth: `Basic ${Buffer.from('RS1:p@ss:word').toString('base64')}`
      }
    ]);
    await proxy.close();
    vgs.server.close();
  });

  it('reaches a VGS proxy served over TLS, trusting only the session CA', async () => {
    const vgs = fakeVgsProxy({ user: 'RS1', pass: 'x', payPort, tlsCert: ca });
    const vgsPort = await listen(vgs.server);
    const proxy = new RouteProxy({ allowPrivate: true });
    const port = await proxy.listen();
    proxy.setRoute({
      proxyUrl: `https://RS1:x@127.0.0.1:${vgsPort}`,
      caBundle: ca.ca,
      hosts: [PAY_HOST]
    });
    expect((await tunnel(port, `${PAY_HOST}:443`)).status).toBe(200);

    // A proxy certificate the session CA didn't sign: no tunnel.
    const other = testCa();
    proxy.setRoute({
      proxyUrl: `https://RS1:x@127.0.0.1:${vgsPort}`,
      caBundle: other.ca,
      hosts: [PAY_HOST]
    });
    expect((await tunnel(port, `${PAY_HOST}:443`)).status).toBe(502);
    fs.rmSync(other.dir, { recursive: true, force: true });
    await proxy.close();
    vgs.server.close();
  });

  it('trusts a proxy certificate that chains to a public root, not only the session CA', async () => {
    // The roots option stands in for the public roots, which a test can't add a CA to.
    const pub = testCa();
    const vgs = fakeVgsProxy({ user: 'RS1', pass: 'x', payPort, tlsCert: pub });
    const vgsPort = await listen(vgs.server);
    const proxy = new RouteProxy({ allowPrivate: true, roots: [pub.ca] });
    const port = await proxy.listen();
    proxy.setRoute({
      proxyUrl: `https://RS1:x@127.0.0.1:${vgsPort}`,
      caBundle: ca.ca,
      hosts: [PAY_HOST]
    });
    expect((await tunnel(port, `${PAY_HOST}:443`)).status).toBe(200);
    fs.rmSync(pub.dir, { recursive: true, force: true });
    await proxy.close();
    vgs.server.close();
  });

  it('cuts open direct tunnels to a host once it is routed', async () => {
    const proxy = new RouteProxy({
      allowPrivate: true,
      plainProxy: true,
      lookup: async () => '127.0.0.1'
    });
    const port = await proxy.listen();
    const routed = await tunnel(port, `${PAY_HOST}:${payPort}`);
    const other = await tunnel(port, `other.example.com:${payPort}`);
    expect([routed.status, other.status]).toEqual([200, 200]);
    const closed = new Promise((resolve) => routed.sock.once('close', resolve));
    proxy.setRoute({ proxyUrl: 'http://RS1:x@127.0.0.1:1', caBundle: ca.ca, hosts: [PAY_HOST] });
    await closed;
    expect(other.sock.destroyed).toBe(false);
    other.sock.destroy();
    await proxy.close();
  });

  it('answers 502 when VGS refuses the tunnel, and goes direct again once the route is cleared', async () => {
    const vgs = vgsHttp();
    const vgsPort = await listen(vgs.server);
    const proxy = new RouteProxy({
      allowPrivate: true,
      plainProxy: true,
      lookup: async () => '127.0.0.1'
    });
    const port = await proxy.listen();
    proxy.setRoute({
      proxyUrl: `http://RS1:wrong@127.0.0.1:${vgsPort}`,
      caBundle: ca.ca,
      hosts: [PAY_HOST]
    });
    const refused = await tunnel(port, `${PAY_HOST}:443`);
    expect(refused.status).toBe(502);
    refused.sock.destroy();

    proxy.setRoute(null);
    expect(proxy.routes(PAY_HOST)).toBe(false);
    const direct = await tunnel(port, `${PAY_HOST}:${payPort}`);
    expect(direct.status).toBe(200);
    direct.sock.destroy();
    expect(vgs.seen).toHaveLength(1);
    await proxy.close();
    vgs.server.close();
  });

  it('refuses a payment host until it is routed, and again after the route is cleared', async () => {
    const vgs = vgsHttp();
    const vgsPort = await listen(vgs.server);
    const proxy = new RouteProxy({
      allowPrivate: true,
      plainProxy: true,
      lookup: async () => '127.0.0.1'
    });
    const port = await proxy.listen();
    proxy.setPaymentHosts([PAY_HOST.toUpperCase()]);
    const before = await tunnel(port, `${PAY_HOST}:${payPort}`);
    expect(before.status).toBe(403);
    before.sock.destroy();
    // Other hosts are untouched.
    const other = await tunnel(port, `other.example.com:${payPort}`);
    expect(other.status).toBe(200);
    other.sock.destroy();

    proxy.setRoute({
      proxyUrl: `http://RS1:${encodeURIComponent('p@ss:word')}@127.0.0.1:${vgsPort}`,
      caBundle: ca.ca,
      hosts: [PAY_HOST]
    });
    const routed = await tunnel(port, `${PAY_HOST}:443`);
    expect(routed.status).toBe(200);
    routed.sock.destroy();
    expect(vgs.seen).toHaveLength(1);

    proxy.setRoute(null);
    const after = await tunnel(port, `${PAY_HOST}:${payPort}`);
    expect(after.status).toBe(403);
    after.sock.destroy();
    expect(vgs.seen).toHaveLength(1);
    await proxy.close();
    vgs.server.close();
  });

  it('cuts open direct tunnels to a host once it is blocked', async () => {
    const proxy = new RouteProxy({ allowPrivate: true, lookup: async () => '127.0.0.1' });
    const port = await proxy.listen();
    const open = await tunnel(port, `${PAY_HOST}:${payPort}`);
    const other = await tunnel(port, `other.example.com:${payPort}`);
    expect([open.status, other.status]).toEqual([200, 200]);
    const closed = new Promise((resolve) => open.sock.once('close', resolve));
    proxy.setPaymentHosts([PAY_HOST]);
    await closed;
    expect(other.sock.destroyed).toBe(false);
    other.sock.destroy();
    await proxy.close();
  });

  it('refuses plain http to a blocked payment host before any route', async () => {
    const proxy = new RouteProxy({ allowPrivate: true, lookup: async () => '127.0.0.1' });
    const port = await proxy.listen();
    proxy.setPaymentHosts([PAY_HOST]);
    const status = await new Promise<number>((resolve) => {
      const s = net.connect(port, '127.0.0.1', () =>
        s.write(`GET http://${PAY_HOST}/ HTTP/1.1\r\nHost: ${PAY_HOST}\r\n\r\n`)
      );
      s.once('data', (c: Buffer) => {
        resolve(Number(/HTTP\/1\.1 (\d{3})/.exec(c.toString())?.[1]));
        s.destroy();
      });
    });
    expect(status).toBe(403);
    await proxy.close();
  });

  it('rejects payment hosts that are not host names', () => {
    const proxy = new RouteProxy();
    expect(() => proxy.setPaymentHosts(['pay.example.com/path'])).toThrow(RouteError);
    expect(() =>
      proxy.setPaymentHosts(Array.from({ length: 101 }, (_, i) => `h${i}.example`))
    ).toThrow(RouteError);
  });

  it('refuses plain http to a payment host', async () => {
    const proxy = new RouteProxy({ allowPrivate: true, plainProxy: true });
    const port = await proxy.listen();
    proxy.setRoute({ proxyUrl: 'http://RS1:x@127.0.0.1:1', caBundle: ca.ca, hosts: [PAY_HOST] });
    const status = await new Promise<number>((resolve) => {
      const s = net.connect(port, '127.0.0.1', () =>
        s.write(`GET http://${PAY_HOST}/ HTTP/1.1\r\nHost: ${PAY_HOST}\r\n\r\n`)
      );
      s.once('data', (c: Buffer) => {
        resolve(Number(/HTTP\/1\.1 (\d{3})/.exec(c.toString())?.[1]));
        s.destroy();
      });
    });
    expect(status).toBe(403);
    await proxy.close();
  });
});

describe('RouteProxy checkRoute', () => {
  const good = {
    proxyUrl: 'https://RS1:s3cret@vgs.example:8443',
    caBundle: ca.ca,
    hosts: [PAY_HOST]
  };

  it('accepts a complete route', () => {
    expect(() => new RouteProxy().checkRoute(good)).not.toThrow();
  });

  it.each([
    ['not a URL', { proxyUrl: 'nope' }],
    ['no login', { proxyUrl: 'https://vgs.example:8443' }],
    ['no hosts', { hosts: [] }],
    ['too many hosts', { hosts: Array.from({ length: 21 }, (_, i) => `h${i}.example.com`) }],
    ['a host that is not a name', { hosts: ['pay.example.com/path'] }],
    ['no certificate', { caBundle: 'nothing' }],
    [
      'an unparsable certificate',
      { caBundle: '-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----' }
    ]
  ])('refuses %s without echoing the login', (_name, change) => {
    const attempt = () => new RouteProxy().checkRoute({ ...good, ...change });
    expect(attempt).toThrow(RouteError);
    expect(attempt).not.toThrow('s3cret');
  });
});

describe('RouteProxy setRoute', () => {
  it('refuses a payment proxy without TLS: the CONNECT carries the session password', () => {
    expect(() =>
      new RouteProxy().setRoute({
        proxyUrl: 'http://RS1:x@vgs.example:80',
        caBundle: '',
        hosts: []
      })
    ).toThrow('The payment proxy must be https');
  });
});

describe('RouteProxy plain http', () => {
  it('checks IPv6 literals by address, not as host names', async () => {
    const proxy = new RouteProxy({ lookup: async () => '203.0.113.9' });
    const port = await proxy.listen();
    const status = await new Promise<number>((resolve) => {
      const s = net.connect(port, '127.0.0.1', () =>
        s.write('GET http://[::ffff:7f00:1]:8080/ HTTP/1.1\r\nHost: x\r\n\r\n')
      );
      s.once('data', (c: Buffer) => {
        resolve(Number(/HTTP\/1\.1 (\d{3})/.exec(c.toString())?.[1]));
        s.destroy();
      });
    });
    expect(status).toBe(403);
    await proxy.close();
  });
});

describe('isPrivateAddress', () => {
  it.each([
    ['127.0.0.1', true],
    ['10.0.0.8', true],
    ['172.20.1.1', true],
    ['192.168.1.1', true],
    ['169.254.169.254', true],
    ['100.64.0.1', true],
    ['::1', true],
    ['fd00::1', true],
    ['::ffff:127.0.0.1', true],
    ['::ffff:7f00:1', true],
    ['::ffff:a9fe:a9fe', true],
    ['::ffff:0a00:0001', true],
    ['0:0:0:0:0:ffff:7f00:1', true],
    ['::', true],
    ['::127.0.0.1', true],
    ['fe80::1', true],
    ['fe90::1', true],
    ['febf::1', true],
    ['fec0::1', true],
    ['fc00::1', true],
    ['ff02::1', true],
    ['64:ff9b::a9fe:a9fe', true],
    ['2002:7f00:1::1', true],
    ['fe80::1%eth0', true],
    ['not-an-ip', true],
    ['198.18.0.1', true],
    ['::ffff:808:808', false],
    ['64:ff9b::808:808', false],
    ['2002:808:808::1', false],
    ['8.8.8.8', false],
    ['172.32.0.1', false],
    ['2606:4700::1111', false]
  ])('%s → %s', (ip, expected) => {
    expect(isPrivateAddress(ip)).toBe(expected);
  });
});
