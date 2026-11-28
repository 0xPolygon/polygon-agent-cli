// The browser's only way out: a forward proxy on loopback. Store pages go
// straight to the internet; once the worker sets a payment route, the
// session's allowed hosts go through the VGS reveal session's proxy instead,
// so the browser never changes proxy and keeps its tab, cookies and IP.
//
// It refuses private and loopback addresses, so a page can't reach the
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

/** Whether an address is one the browser must never reach. */
export function isPrivateAddress(ip: string): boolean {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split('.').map(Number) as [number, number];
    return (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      a >= 224
    );
  }
  const v6 = ip.toLowerCase();
  if (v6.startsWith('::ffff:')) return isPrivateAddress(v6.slice(7));
  return (
    v6 === '::' ||
    v6 === '::1' ||
    v6.startsWith('fc') ||
    v6.startsWith('fd') ||
    v6.startsWith('fe80') ||
    v6.startsWith('ff')
  );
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
  // Tunnels leave the HTTP server's books once upgraded: close them ourselves.
  readonly #tunnels = new Set<Duplex>();

  /** `allowPrivate` is for tests only, where the fake store runs on loopback. */
  constructor(opts: { lookup?: Lookup; allowPrivate?: boolean } = {}) {
    this.#lookup = opts.lookup ?? publicLookup;
    this.#allowPrivate = opts.allowPrivate ?? false;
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
    if (url.protocol !== 'https:' && url.protocol !== 'http:') {
      throw new Error('The payment proxy must be http or https');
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
    const host = url.hostname.toLowerCase();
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
