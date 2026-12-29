import { afterEach, describe, expect, it } from 'vitest';

import {
  checkAllowedHosts,
  loggable,
  proxyParts,
  resetVgsTokenCache,
  Vgs,
  VgsError
} from './vgs.ts';

const AUTH = 'https://auth.verygoodsecurity.com/auth/realms/vgs/protocol/openid-connect/token';
const PROXY_URL = 'https://RS123:s3cret@tnt.sandbox.agent-gateway.example:8443';

const CREATED = {
  data: {
    type: 'reveal-sessions',
    id: 'RS123',
    attributes: {
      state: 'active',
      expires_at: '2026-11-28T12:05:00Z',
      cards: [{ label: 'checkout', number: { value: '4111110000000013' }, cvc: { value: '731' } }],
      proxy: { url: PROXY_URL, ca_bundle: '-----BEGIN CERTIFICATE-----', pac_url: 'https://pac' }
    }
  }
};

interface Call {
  url: string;
  method: string;
  headers: Record<string, string>;
  body?: string;
}

/** VGS as the client uses it: answers in order, recording each request. */
function fakeVgs(answers: { status: number; body?: unknown }[]) {
  const calls: Call[] = [];
  let tokens = 0;
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const call = {
      url,
      method: init?.method ?? 'GET',
      headers: (init?.headers ?? {}) as Record<string, string>,
      body: init?.body as string | undefined
    };
    calls.push(call);
    if (url === AUTH) {
      tokens++;
      return Response.json({ access_token: `tok${tokens}`, expires_in: 1200 });
    }
    const next = answers.shift() ?? { status: 500 };
    return next.status === 204
      ? new Response(null, { status: 204 })
      : Response.json(next.body ?? {}, { status: next.status });
  }) as typeof fetch;
  const vgs = new Vgs({ clientId: 'sa-1', clientSecret: 'secret', vaultId: 'tntABC', fetchImpl });
  return { vgs, calls, api: () => calls.filter((c) => c.url !== AUTH) };
}

const CARD = {
  label: 'checkout',
  number: { alias: 'tok_sandbox_pan', bin: '411111', length: 16 },
  cvc: { alias: 'f47ac10b-58cc-4372-a567-0e02b2c3d479', storage: 'VOLATILE' as const }
};

afterEach(() => resetVgsTokenCache());

describe('createRevealSession', () => {
  it('sends the cards and hosts to the tenant and returns the session aliases and proxy', async () => {
    const { vgs, calls, api } = fakeVgs([{ status: 201, body: CREATED }]);
    const s = await vgs.createRevealSession({
      cards: [CARD],
      allowedHosts: ['API.stripe.com', 'api.stripe.com'],
      context: { checkout_id: 'bco_1' }
    });

    expect(calls[0]!.body).toContain('grant_type=client_credentials');
    const [req] = api();
    expect(req!.url).toBe('https://sandbox.vgsapi.com/reveal-sessions');
    expect(req!.method).toBe('POST');
    expect(req!.headers).toMatchObject({
      Authorization: 'Bearer tok1',
      'VGS-Tenant': 'tntABC',
      'Content-Type': 'application/vnd.api+json'
    });
    expect(JSON.parse(req!.body!)).toEqual({
      data: {
        type: 'reveal-sessions',
        attributes: {
          allowed_hosts: ['api.stripe.com'],
          cards: [CARD],
          context: { checkout_id: 'bco_1' }
        }
      }
    });
    expect(s).toEqual({
      id: 'RS123',
      state: 'active',
      expiresAt: '2026-11-28T12:05:00Z',
      cards: [{ label: 'checkout', number: '4111110000000013', cvc: '731' }],
      proxy: { url: PROXY_URL, caBundle: '-----BEGIN CERTIFICATE-----', pacUrl: 'https://pac' }
    });
  });

  it('refuses hosts the API would refuse before calling it', async () => {
    const { vgs, api } = fakeVgs([]);
    for (const host of ['*.stripe.com', 'api.stripe.com:443', '10.0.0.1', 'localhost']) {
      await expect(
        vgs.createRevealSession({ cards: [CARD], allowedHosts: [host] })
      ).rejects.toMatchObject({
        code: 'invalid_host'
      });
    }
    const many = Array.from({ length: 21 }, (_, i) => `h${i}.example.com`);
    await expect(
      vgs.createRevealSession({ cards: [CARD], allowedHosts: many })
    ).rejects.toMatchObject({
      code: 'too_many_hosts'
    });
    expect(api()).toHaveLength(0);
  });

  it('needs a label on each card when there are several', async () => {
    const { vgs } = fakeVgs([]);
    const { label: _, ...unlabelled } = CARD;
    await expect(
      vgs.createRevealSession({ cards: [CARD, unlabelled], allowedHosts: ['api.stripe.com'] })
    ).rejects.toMatchObject({ code: 'invalid_card_label' });
  });

  it("reports VGS's error code without echoing the details", async () => {
    const { vgs } = fakeVgs([
      {
        status: 400,
        body: {
          errors: [
            {
              status: 400,
              code: 'never_host',
              title: 'Host not allowed',
              detail: 'tok_sandbox_pan'
            }
          ]
        }
      }
    ]);
    const err = await vgs
      .createRevealSession({ cards: [CARD], allowedHosts: ['api.stripe.com'] })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(VgsError);
    expect(err).toMatchObject({ status: 400, code: 'never_host' });
    expect((err as Error).message).not.toContain('tok_sandbox_pan');
    expect((err as Error).message).not.toContain('Host not allowed');
  });

  it('keeps only a code-shaped error code, since an odd one can echo card data', async () => {
    const { vgs } = fakeVgs([
      { status: 400, body: { error: 'invalid value 5186151234563279' } },
      { status: 409, body: { errors: [{ code: 'mastercard_upstream_error' }] } }
    ]);
    await expect(vgs.volatileAliases(['5186151234563279'])).rejects.toMatchObject({
      code: 'vgs_error'
    });
    await expect(vgs.volatileAliases(['5186151234563279'])).rejects.toMatchObject({
      code: 'mastercard_upstream_error'
    });
  });

  it('ends a session it cannot use: no proxy, a missing card, or a card without its number', async () => {
    const proxy = CREATED.data.attributes.proxy;
    for (const attributes of [
      { cards: [] },
      { cards: [], proxy },
      { cards: [{ label: 'checkout' }], proxy }
    ]) {
      const { vgs, api } = fakeVgs([
        { status: 201, body: { data: { id: 'RS1', attributes } } },
        { status: 204 }
      ]);
      await expect(
        vgs.createRevealSession({ cards: [CARD], allowedHosts: ['api.stripe.com'] })
      ).rejects.toMatchObject({ code: 'unexpected_response' });
      expect(api().map((c) => c.method + ' ' + c.url)).toEqual([
        'POST https://sandbox.vgsapi.com/reveal-sessions',
        'DELETE https://sandbox.vgsapi.com/reveal-sessions/RS1'
      ]);
    }
  });

  it('accepts a session without a PAC link', async () => {
    const { pac_url: _, ...proxy } = CREATED.data.attributes.proxy;
    const body = { data: { ...CREATED.data, attributes: { ...CREATED.data.attributes, proxy } } };
    const { vgs } = fakeVgs([{ status: 201, body }]);
    const s = await vgs.createRevealSession({ cards: [CARD], allowedHosts: ['api.stripe.com'] });
    expect(s.proxy).toEqual({ url: PROXY_URL, caBundle: '-----BEGIN CERTIFICATE-----' });
  });

  it('checks the other limits before calling VGS', async () => {
    const { vgs, api } = fakeVgs([]);
    const create = (over: object) =>
      vgs.createRevealSession({ cards: [CARD], allowedHosts: ['api.stripe.com'], ...over });
    await expect(create({ allowedHosts: [] })).rejects.toMatchObject({ code: 'missing_hosts' });
    await expect(create({ cards: [] })).rejects.toMatchObject({ code: 'missing_aliases' });
    await expect(create({ cards: [{ ...CARD, label: 'Checkout' }] })).rejects.toMatchObject({
      code: 'invalid_card_label'
    });
    const cards = Array.from({ length: 7 }, (_, i) => ({
      label: `c${i}`,
      number: CARD.number,
      cvc: CARD.cvc,
      expiry: { alias: 'exp' }
    }));
    await expect(create({ cards })).rejects.toMatchObject({ code: 'too_many_aliases' });
    await expect(create({ context: { CheckoutId: 'x' } })).rejects.toMatchObject({
      code: 'invalid_context'
    });
    await expect(create({ context: { note: 'x'.repeat(513) } })).rejects.toMatchObject({
      code: 'invalid_context'
    });
    expect(api()).toHaveLength(0);
  });
});

describe('access tokens', () => {
  it('reuses a token, and signs in again once after a 401', async () => {
    const { vgs, calls } = fakeVgs([
      { status: 201, body: CREATED },
      { status: 401 },
      { status: 201, body: CREATED }
    ]);
    await vgs.createRevealSession({ cards: [CARD], allowedHosts: ['api.stripe.com'] });
    await vgs.createRevealSession({ cards: [CARD], allowedHosts: ['api.stripe.com'] });
    expect(calls.map((c) => (c.url === AUTH ? 'auth' : c.headers.Authorization))).toEqual([
      'auth',
      'Bearer tok1',
      'Bearer tok1',
      'auth',
      'Bearer tok2'
    ]);
  });

  it('fails clearly when the service account is refused', async () => {
    const fetchImpl = (async () =>
      Response.json({ error: 'unauthorized_client' }, { status: 401 })) as typeof fetch;
    const vgs = new Vgs({ clientId: 'bad', clientSecret: 'x', vaultId: 't', fetchImpl });
    await expect(vgs.proxyCa()).rejects.toMatchObject({ status: 401, code: 'unauthorized_client' });
  });
});

describe('reading and revoking', () => {
  it('reads a session without secrets, and null when VGS has none', async () => {
    const { vgs, api } = fakeVgs([
      {
        status: 200,
        body: {
          data: {
            id: 'RS123',
            attributes: {
              state: 'revoked',
              expires_at: '2026-11-28T12:05:00Z',
              allowed_hosts: ['api.stripe.com'],
              reveal_count: 1,
              refusal_count: 0
            }
          }
        }
      },
      { status: 404, body: { errors: [{ status: 404, title: 'Not found' }] } }
    ]);
    expect(await vgs.getRevealSession('RS123')).toEqual({
      id: 'RS123',
      state: 'revoked',
      expiresAt: '2026-11-28T12:05:00Z',
      allowedHosts: ['api.stripe.com'],
      revealCount: 1,
      refusalCount: 0
    });
    expect(await vgs.getRevealSession('RSgone')).toBeNull();
    expect(api()[0]!.url).toBe('https://sandbox.vgsapi.com/reveal-sessions/RS123');
  });

  it("reads a reveal count VGS didn't give, or gave oddly, as unknown rather than 0", async () => {
    const { vgs } = fakeVgs([
      { status: 200, body: { data: { attributes: { state: 'revoked' } } } },
      { status: 200, body: { data: { attributes: { reveal_count: '1' } } } },
      { status: 200, body: { data: { attributes: { reveal_count: 0 } } } }
    ]);
    expect((await vgs.getRevealSession('a'))?.revealCount).toBeNull();
    expect((await vgs.getRevealSession('b'))?.revealCount).toBeNull();
    expect((await vgs.getRevealSession('c'))?.revealCount).toBe(0);
  });

  it('gives every call a time limit, so a hung VGS cannot hold a payment', async () => {
    const signals: (AbortSignal | null | undefined)[] = [];
    const vgs = new Vgs({
      clientId: 'sa-timeout',
      clientSecret: 's',
      vaultId: 'tntABC',
      fetchImpl: (async (input: RequestInfo | URL, init?: RequestInit) => {
        signals.push(init?.signal);
        return String(input) === AUTH
          ? Response.json({ access_token: 't', expires_in: 1200 })
          : Response.json({ data: { attributes: {} } });
      }) as typeof fetch
    });
    await vgs.getRevealSession('RS1');
    expect(signals).toHaveLength(2);
    expect(signals.every((s) => s instanceof AbortSignal)).toBe(true);
  });

  it('revokes, and a session VGS no longer has counts as revoked', async () => {
    const { vgs, api } = fakeVgs([{ status: 204 }, { status: 404 }]);
    await vgs.revokeRevealSession('RS123');
    await vgs.revokeRevealSession('RS123');
    expect(api().map((c) => `${c.method} ${c.url}`)).toEqual([
      'DELETE https://sandbox.vgsapi.com/reveal-sessions/RS123',
      'DELETE https://sandbox.vgsapi.com/reveal-sessions/RS123'
    ]);
  });

  it('says so when the tenant has revocation switched off', async () => {
    const { vgs } = fakeVgs([
      { status: 409, body: { errors: [{ status: 409, code: 'revocation_list_disabled' }] } }
    ]);
    await expect(vgs.revokeRevealSession('RS123')).rejects.toMatchObject({
      code: 'revocation_list_disabled'
    });
  });

  it("reads the tenant's proxy CA", async () => {
    const { vgs, api } = fakeVgs([
      {
        status: 200,
        body: {
          data: {
            type: 'reveal-session-proxy-ca',
            attributes: { host: 'proxy.example', scheme: 'https', port: 8443, ca_bundle: 'PEM' }
          }
        }
      }
    ]);
    expect(await vgs.proxyCa()).toEqual({
      host: 'proxy.example',
      scheme: 'https',
      port: 8443,
      caBundle: 'PEM'
    });
    expect(api()[0]!.url).toBe('https://sandbox.vgsapi.com/reveal-sessions/proxy-ca');
  });

  it('fails when VGS returns no CA bundle', async () => {
    const { vgs } = fakeVgs([{ status: 200, body: { data: { attributes: { host: 'h' } } } }]);
    await expect(vgs.proxyCa()).rejects.toMatchObject({ code: 'unexpected_response' });
  });

  it('uses the live API when asked', async () => {
    const calls: string[] = [];
    const fetchImpl = (async (input: RequestInfo | URL) => {
      calls.push(String(input));
      return String(input) === AUTH
        ? Response.json({ access_token: 't' })
        : new Response(null, { status: 204 });
    }) as typeof fetch;
    await new Vgs({
      clientId: 'c',
      clientSecret: 's',
      vaultId: 'v',
      environment: 'live',
      fetchImpl
    }).revokeRevealSession('RS1');
    expect(calls[1]).toBe('https://vgsapi.com/reveal-sessions/RS1');
  });
});

describe('helpers', () => {
  it("splits a session's proxy URL into what a browser host needs", () => {
    expect(proxyParts(PROXY_URL)).toEqual({
      scheme: 'https',
      host: 'tnt.sandbox.agent-gateway.example',
      port: 8443,
      username: 'RS123',
      password: 's3cret'
    });
  });

  it('logs a session without its secrets', async () => {
    const { vgs } = fakeVgs([{ status: 201, body: CREATED }]);
    const s = await vgs.createRevealSession({ cards: [CARD], allowedHosts: ['api.stripe.com'] });
    const line = JSON.stringify(loggable(s));
    expect(line).not.toContain('s3cret');
    expect(line).not.toContain('4111110000000013');
    expect(line).toContain('RS123');
  });

  it('normalises allowed hosts', () => {
    expect(checkAllowedHosts([' Checkout.Example.com ', 'checkout.example.com'])).toEqual([
      'checkout.example.com'
    ]);
  });
});

describe('cards', () => {
  it('mints a new token every time, apart from the cache our own calls use', async () => {
    const f = fakeVgs([]);
    const first = await f.vgs.mintToken();
    const second = await f.vgs.mintToken();
    expect([first.accessToken, second.accessToken]).toEqual(['tok1', 'tok2']);
    expect(f.calls.filter((c) => c.url === AUTH)).toHaveLength(2);
  });

  it('reads a card by id, and a card VGS does not know is null', async () => {
    const f = fakeVgs([
      { status: 200, body: { data: { id: 'CRD1', attributes: { last4: '4574' } } } },
      { status: 404, body: { errors: [{ code: 'not_found' }] } }
    ]);
    expect(await f.vgs.getCard('CRD1')).toMatchObject({ id: 'CRD1' });
    expect(await f.vgs.getCard('nope')).toBeNull();
    expect(f.api().map((c) => `${c.method} ${c.url}`)).toEqual([
      'GET https://sandbox.vgsapi.com/cards/CRD1',
      'GET https://sandbox.vgsapi.com/cards/nope'
    ]);
  });

  it('deletes a card, and counts one that is already gone as deleted', async () => {
    const f = fakeVgs([{ status: 204 }, { status: 404 }, { status: 500 }]);
    await f.vgs.deleteCard('CRD1');
    await f.vgs.deleteCard('CRD1');
    await expect(f.vgs.deleteCard('CRD1')).rejects.toMatchObject({ status: 500 });
  });
});
