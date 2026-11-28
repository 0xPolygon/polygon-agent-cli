// The browser's only way out: a forward proxy on loopback. Store pages go
// straight to the internet; once the worker sets a payment route, the
// session's allowed hosts go through the VGS reveal session's proxy instead,
// so the browser never changes proxy and keeps its tab, cookies and IP.
//
// It refuses private, loopback and link-local addresses, in any notation, so a page can't reach the
// container's control API or anything else inside it.

import type { Duplex } from 'node:stream';

import dns from 'node:dns/promises';
import http from 'node:http';
import net from 'node:net';
import tls from 'node:tls';

export interface PaymentRoute {
  // `<scheme>://<session id>:<secret>@<host>:<port>`, from the session's create response.
  proxyUrl: string;
  // PEM of the proxy's CA: the proxy's own certificate when its scheme is https.
  caBundle: string;
  // Exact hosts that go through VGS: the session's allowed hosts.
  hosts: string[];
}

interface Route {
  url: URL;
  ca: string;
  hosts: Set<string>;
  auth: string;
}

// IPv4 ranges the browser must never reach: this host, private networks,
// carrier-grade NAT, link-local (the cloud metadata service), benchmarking,
// multicast and reserved.
const PRIVATE_V4: [string, number][] = [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['224.0.0.0', 3]
];

const hex16 = (hi: number, lo: number) => ((hi << 8) | lo).toString(16);

// Matched numerically, so every notation of an address gets the same answer.
const blocked = new net.BlockList();
for (const [addr, prefix] of PRIVATE_V4) {
  // Also matches IPv4-mapped IPv6 (::ffff:7f00:1, ::ffff:127.0.0.1).
  blocked.addSubnet(addr, prefix, 'ipv4');
  // The same ranges embedded in NAT64 (64:ff9b::/96) and 6to4 (2002::/16).
  const [a, b, c, d] = addr.split('.').map(Number) as [number, number, number, number];
  blocked.addSubnet(`64:ff9b::${hex16(a, b)}:${hex16(c, d)}`, 96 + prefix, 'ipv6');
  blocked.addSubnet(`2002:${hex16(a, b)}:${hex16(c, d)}::`, 16 + prefix, 'ipv6');
}
blocked.addSubnet('::', 96, 'ipv6'); // unspecified, loopback, IPv4-compatible
blocked.addSubnet('fc00::', 7, 'ipv6'); // unique local
blocked.addSubnet('fe80::', 10, 'ipv6'); // link-local
blocked.addSubnet('fec0::', 10, 'ipv6'); // site-local
blocked.addSubnet('ff00::', 8, 'ipv6'); // multicast

/** Whether an address is one the browser must never reach. Anything unparsable is. */
export function isPrivateAddress(ip: string): boolean {
  // A zone id (fe80::1%eth0) only ever names a local link.
  if (ip.includes('%')) return true;
  const family = net.isIP(ip);
  if (family === 0) return true;
  return blocked.check(ip, family === 4 ? 'ipv4' : 'ipv6');
}

export type Lookup = (host: string) => Promise<string>;

const publicLookup: Lookup = async (host) => (await dns.lookup(host)).address;

/** host:port from a CONNECT target, or null. */
function target(authority: string): { host: string; port: number } | null {
  const m = /^\[?([^\]]+?)\]?:(\d{1,5})$/.exec(authority);
  if (!m) return null;
  const port = Number(m[2]);
  return port > 0 && port < 65536 ? { host: m[1]!.toLowerCase(), port } : null;
}

export class RouteProxy {
  #route: Route | null = null;
  readonly #server: http.Server;
  readonly #lookup: Lookup;
  readonly #allowPrivate: boolean;
  readonly #plainProxy: boolean;
  // Tunnels leave the HTTP server's books once upgraded: close them ourselves.
  readonly #tunnels = new Set<Duplex>();

  /**
   * `allowPrivate` and `plainProxy` are for tests only, where the fake store
   * and the fake VGS proxy run on loopback, the proxy without TLS.
   */
  constructor(opts: { lookup?: Lookup; allowPrivate?: boolean; plainProxy?: boolean } = {}) {
    this.#lookup = opts.lookup ?? publicLookup;
    this.#allowPrivate = opts.allowPrivate ?? false;
    this.#plainProxy = opts.plainProxy ?? false;
    this.#server = http.createServer((req, res) => void this.#plain(req, res));
    this.#server.on('connect', (req, socket, head) => void this.#connect(req, socket, head));
  }

  listen(port = 0): Promise<number> {
    return new Promise((resolve, reject) => {
      this.#server.once('error', reject);
      this.#server.listen(port, '127.0.0.1', () => {
        resolve((this.#server.address() as net.AddressInfo).port);
      });
    });
  }

  close(): Promise<void> {
    for (const t of this.#tunnels) t.destroy();
    this.#server.closeAllConnections();
    return new Promise((resolve) => this.#server.close(() => resolve()));
  }

  /** Sends the route's hosts through VGS from the next connection on; null sends them direct again. */
  setRoute(route: PaymentRoute | null): void {
    if (!route) {
      this.#route = null;
      return;
    }
    const url = new URL(route.proxyUrl);
    // The CONNECT carries the session's password: never in clear text.
    if (url.protocol !== 'https:' && !(this.#plainProxy && url.protocol === 'http:')) {
      throw new Error('The payment proxy must be https');
    }
    const user = decodeURIComponent(url.username);
    const pass = decodeURIComponent(url.password);
    this.#route = {
      url,
      ca: route.caBundle,
      hosts: new Set(route.hosts.map((h) => h.toLowerCase())),
      auth: `Basic ${Buffer.from(`${user}:${pass}`).toString('base64')}`
    };
  }

  /** Whether a host currently goes through VGS. */
  routes(host: string): boolean {
    return !!this.#route?.hosts.has(host.toLowerCase());
  }

  async #publicAddress(host: string): Promise<string | null> {
    const ip = net.isIP(host) ? host : await this.#lookup(host).catch(() => null);
    if (!ip) return null;
    return this.#allowPrivate || !isPrivateAddress(ip) ? ip : null;
  }

  /** A connection to the VGS proxy, tunnelled on to host:port. */
  #viaVgs(route: Route, host: string, port: number): Promise<Duplex> {
    return new Promise((resolve, reject) => {
      const proxyPort = Number(route.url.port || (route.url.protocol === 'https:' ? 443 : 80));
      const sock: Duplex =
        route.url.protocol === 'https:'
          ? tls.connect({
              host: route.url.hostname,
              port: proxyPort,
              ...(net.isIP(route.url.hostname) ? {} : { servername: route.url.hostname }),
              ca: route.ca
            })
          : net.connect(proxyPort, route.url.hostname);
      let buf = Buffer.alloc(0);
      const fail = (err: Error) => {
        sock.destroy();
        reject(err);
      };
      sock.once('error', fail);
      sock.on('data', function onData(chunk: Buffer) {
        buf = Buffer.concat([buf, chunk]);
        const end = buf.indexOf('\r\n\r\n');
        if (end < 0) {
          if (buf.length > 16_384) fail(new Error('Payment proxy answered too much'));
          return;
        }
        sock.off('data', onData);
        sock.off('error', fail);
        const status = /^HTTP\/1\.[01] (\d{3})/.exec(buf.subarray(0, end).toString('latin1'));
        if (status?.[1] !== '200') {
          fail(new Error(`Payment proxy refused the tunnel (${status?.[1] ?? 'no status'})`));
          return;
        }
        const rest = buf.subarray(end + 4);
        if (rest.length) sock.unshift(rest);
        resolve(sock);
      });
      const connectEvent = route.url.protocol === 'https:' ? 'secureConnect' : 'connect';
      sock.once(connectEvent, () => {
        sock.write(
          `CONNECT ${host}:${port} HTTP/1.1\r\nHost: ${host}:${port}\r\nProxy-Authorization: ${route.auth}\r\n\r\n`
        );
      });
    });
  }

  async #connect(req: http.IncomingMessage, client: Duplex, head: Buffer) {
    this.#tunnels.add(client);
    client.on('close', () => this.#tunnels.delete(client));
    client.on('error', () => client.destroy());
    const t = target(req.url ?? '');
    const refuse = (code: number) => client.end(`HTTP/1.1 ${code} Refused\r\n\r\n`);
    if (!t) return refuse(400);
    const route = this.#route;
    let upstream: Duplex;
    try {
      if (route?.hosts.has(t.host)) {
        upstream = await this.#viaVgs(route, t.host, t.port);
      } else {
        const ip = await this.#publicAddress(t.host);
        if (!ip) return refuse(403);
        upstream = await new Promise<Duplex>((resolve, reject) => {
          const s = net.connect(t.port, ip, () => resolve(s));
          s.once('error', reject);
        });
      }
    } catch {
      return refuse(502);
    }
    upstream.on('error', () => client.destroy());
    client.on('close', () => upstream.destroy());
    upstream.on('close', () => client.destroy());
    client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
    if (head.length) upstream.write(head);
    client.pipe(upstream).pipe(client);
  }

  // Plain http:// requests. A payment host over plain http is refused:
  // session aliases only ever travel over TLS.
  async #plain(req: http.IncomingMessage, res: http.ServerResponse) {
    let url: URL;
    try {
      url = new URL(req.url ?? '');
    } catch {
      res.writeHead(400).end();
      return;
    }
    if (url.protocol !== 'http:') {
      res.writeHead(400).end();
      return;
    }
    // URL keeps the brackets on IPv6 literals.
    const host = url.hostname.toLowerCase().replace(/^\[(.*)\]$/, '$1');
    const ip = this.routes(host) ? null : await this.#publicAddress(host);
    if (!ip) {
      res.writeHead(403).end();
      return;
    }
    const headers = { ...req.headers };
    delete headers['proxy-authorization'];
    delete headers['proxy-connection'];
    const opts = {
      host: ip,
      port: Number(url.port || 80),
      path: url.pathname + url.search,
      headers
    };
    const out = http.request({ ...opts, method: req.method }, (up) => {
      res.writeHead(up.statusCode ?? 502, up.headers);
      up.pipe(res);
    });
    out.on('error', () => {
      if (!res.headersSent) res.writeHead(502);
      res.end();
    });
    req.pipe(out);
  }
}
