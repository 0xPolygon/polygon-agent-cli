// VGS Agent Web Gateway: a reveal session per checkout turns a card's vault
// aliases into session aliases that only work through that session's proxy,
// and only for the hosts we name. The browser types session aliases; VGS puts
// the real card in on the way to the store. Plain JSON:API REST with a
// service account's access token.
//
// The create response is the only one carrying the proxy password and the
// session aliases: keep them server-side, never in tool results or logs.
// Saved cards (payment-cards.ts) use the same client with a second, create-only
// service account whose tokens go to the owner's browser.

import type { Env } from './index.ts';

const API = { sandbox: 'https://sandbox.vgsapi.com', live: 'https://vgsapi.com' } as const;
// The Vault API, where loose values become aliases: one host per tenant.
const VAULT_API = {
  sandbox: (vault: string) => `https://${vault}.sandbox.vault-api.verygoodvault.com`,
  live: (vault: string) => `https://${vault}.live.vault-api.verygoodvault.com`
} as const;
const AUTH_URL = 'https://auth.verygoodsecurity.com/auth/realms/vgs/protocol/openid-connect/token';
const JSON_API = 'application/vnd.api+json';
// A hung call must not hold up a payment (it runs inside a Durable Object alarm).
const CALL_TIMEOUT_MS = 15_000;

// Limits of the API (version 2026-11-12).
export const MAX_ALLOWED_HOSTS = 20;
export const MAX_SESSION_PARTS = 20;

export interface VgsConfig {
  clientId: string;
  clientSecret: string;
  vaultId: string;
  environment?: keyof typeof API;
  fetchImpl?: typeof fetch;
}

export class VgsError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string
  ) {
    super(message);
  }
}

export interface AliasRef {
  alias: string;
  // Card number: needed unless the alias is itself a 13-19 digit number.
  bin?: string;
  length?: number;
  // CVC aliases are VOLATILE (an hour at most); card numbers are PERSISTENT.
  storage?: 'PERSISTENT' | 'VOLATILE';
  // Only for loose aliases (not a vaulted card's own), such as an agent token's number and code.
  format?: 'card_number' | 'card_cvc';
}

export interface RevealCard {
  // Needed when the session has more than one card.
  label?: string;
  number: AliasRef;
  cvc?: AliasRef;
  expiry?: AliasRef;
  holder?: AliasRef;
}

export interface CreateRevealSession {
  cards: RevealCard[];
  // Exact host names the session's aliases may reach: no wildcard, port or IP.
  allowedHosts: string[];
  // Ours, for matching the session back to a checkout (e.g. checkout_id).
  context?: Record<string, string>;
}

export type RevealSessionState = 'active' | 'revoked' | 'expired';

/** What creating a session returns, once. Secret: see the note at the top. */
export interface RevealSession {
  id: string;
  state: RevealSessionState;
  expiresAt: string;
  cards: { label?: string; number: string; cvc?: string; expiry?: string; holder?: string }[];
  // No PAC link if the tenant doesn't serve one: we route by allowed host ourselves.
  proxy: { url: string; caBundle: string; pacUrl?: string };
}

/** A later read of a session: never any secrets. */
export interface RevealSessionStatus {
  id: string;
  state: RevealSessionState;
  expiresAt: string;
  allowedHosts: string[];
  // How often VGS put the real card in; null when VGS didn't say (unknown is not zero).
  revealCount: number | null;
  refusalCount: number;
}

export interface ProxyParts {
  scheme: string;
  host: string;
  port: number;
  username: string;
  password: string;
}

/** The parts of a session's `proxy.url` (`<scheme>://<session id>:<secret>@<host>:<port>`). */
export function proxyParts(url: string): ProxyParts {
  const u = new URL(url);
  const scheme = u.protocol.replace(/:$/, '');
  return {
    scheme,
    host: u.hostname,
    port: Number(u.port || (scheme === 'https' ? 443 : 80)),
    username: decodeURIComponent(u.username),
    password: decodeURIComponent(u.password)
  };
}

/** A session as it may be logged: no proxy password, no session aliases. */
export function loggable(s: RevealSession): { id: string; state: string; expiresAt: string } {
  return { id: s.id, state: s.state, expiresAt: s.expiresAt };
}

// Public host names only (at least one dot): payment hosts never are single labels.
const HOST = /^(?=.{1,253}$)(?!-)[a-z0-9-]{1,63}(?<!-)(\.(?!-)[a-z0-9-]{1,63}(?<!-))+$/;
const IPV4 = /^\d{1,3}(\.\d{1,3}){3}$/;

const LABEL = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const CONTEXT_KEY = /^[a-z][a-z0-9_]{0,63}$/;

/** Context as the API takes it: at most 32 keys, 512 characters a value, 4096 in all. */
export function checkContext(context: Record<string, string>): Record<string, string> {
  const entries = Object.entries(context);
  if (
    entries.length > 32 ||
    entries.some(([k, v]) => !CONTEXT_KEY.test(k) || v.length > 512) ||
    JSON.stringify(context).length > 4096
  ) {
    throw new VgsError(400, 'invalid_context', 'Context keys or values outside the API limits');
  }
  return context;
}

/** Hosts as the API takes them, or a VgsError naming the first one it would refuse. */
export function checkAllowedHosts(hosts: string[]): string[] {
  const out = [...new Set(hosts.map((h) => h.trim().toLowerCase()))];
  // Host pinning is the session's boundary: never leave it to the tenant's default.
  if (out.length === 0) throw new VgsError(400, 'missing_hosts', 'At least one allowed host');
  if (out.length > MAX_ALLOWED_HOSTS) {
    throw new VgsError(400, 'too_many_hosts', `At most ${MAX_ALLOWED_HOSTS} allowed hosts`);
  }
  for (const h of out) {
    if (!HOST.test(h) || IPV4.test(h)) {
      throw new VgsError(400, 'invalid_host', `Not an exact host name: ${h}`);
    }
  }
  return out;
}

// Access tokens last 20 minutes and refresh tokens must not be used: reuse
// each service account's token until close to expiry, then ask again.
const tokens = new Map<string, { token: string; expiresAt: number }>();

export function resetVgsTokenCache(): void {
  tokens.clear();
}

export class Vgs {
  private readonly base: string;
  private readonly f: typeof fetch;

  constructor(private readonly cfg: VgsConfig) {
    this.base = API[cfg.environment ?? 'sandbox'];
    // Unbound: Workers throw "Illegal invocation" when fetch is called as a method.
    this.f = cfg.fetchImpl ?? ((input, init) => fetch(input, init));
  }

  private async fetchToken(): Promise<{ token: string; expiresIn: number }> {
    const res = await this.f(AUTH_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'client_credentials',
        client_id: this.cfg.clientId,
        client_secret: this.cfg.clientSecret
      }).toString(),
      signal: AbortSignal.timeout(CALL_TIMEOUT_MS)
    });
    const body = (await res.json().catch(() => ({}))) as {
      access_token?: string;
      expires_in?: number;
      error?: string;
    };
    if (!res.ok || !body.access_token) {
      throw new VgsError(
        res.status,
        body.error ?? 'auth_failed',
        `VGS sign-in failed: ${res.status}`
      );
    }
    return { token: body.access_token, expiresIn: body.expires_in ?? 1200 };
  }

  private async token(): Promise<string> {
    const now = Date.now();
    const cached = tokens.get(this.cfg.clientId);
    if (cached && cached.expiresAt - 60_000 > now) return cached.token;
    const { token, expiresIn } = await this.fetchToken();
    tokens.set(this.cfg.clientId, { token, expiresAt: now + expiresIn * 1000 });
    return token;
  }

  /**
   * A fresh token for the owner's browser, never cached: each form session
   * gets its own, and the shared cache stays for our own calls.
   */
  async mintToken(): Promise<{ accessToken: string; expiresIn: number }> {
    const { token, expiresIn } = await this.fetchToken();
    return { accessToken: token, expiresIn };
  }

  /** A vaulted card's record (never the number), or null if VGS doesn't know it. */
  async getCard(id: string): Promise<VgsCard | null> {
    try {
      const doc = await this.call<{ data?: VgsCard }>('GET', `/cards/${enc(id)}`);
      return doc?.data ?? null;
    } catch (err) {
      if (err instanceof VgsError && err.status === 404) return null;
      throw err;
    }
  }

  /** Deletes a card from the vault; one that is already gone counts as deleted. */
  async deleteCard(id: string): Promise<void> {
    await this.call('DELETE', `/cards/${enc(id)}`).catch((err) => {
      if (!(err instanceof VgsError && err.status === 404)) throw err;
    });
  }

  // The card and session APIs speak JSON:API; the agent-token and vault APIs plain JSON.
  private async call<T>(
    method: string,
    path: string,
    body?: unknown,
    opts: { type?: string; base?: string } = {}
  ): Promise<T | null> {
    const type = opts.type ?? JSON_API;
    for (let attempt = 0; ; attempt++) {
      const res = await this.f(`${opts.base ?? this.base}${path}`, {
        method,
        headers: {
          Authorization: `Bearer ${await this.token()}`,
          'VGS-Tenant': this.cfg.vaultId,
          Accept: type,
          ...(body === undefined ? {} : { 'Content-Type': type })
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(CALL_TIMEOUT_MS)
      });
      if (res.status === 401 && attempt === 0) {
        tokens.delete(this.cfg.clientId);
        continue;
      }
      if (res.status === 204) return null;
      const data = (await res.json().catch(() => ({}))) as T & {
        errors?: { code?: string; title?: string }[];
        error?: unknown;
      };
      if (!res.ok) {
        // Only a code-shaped code: titles, details and odd codes can echo what we sent (card data included).
        const raw = data.errors?.[0]?.code ?? data.error;
        const code =
          typeof raw === 'string' && /^[a-z][a-z0-9_]{0,63}$/.test(raw) ? raw : 'vgs_error';
        throw new VgsError(
          res.status,
          code,
          `VGS ${method} ${path.split('?')[0]} failed: ${res.status} (${code})`
        );
      }
      return data;
    }
  }

  /** A session for one checkout. Its lifetime comes from the tenant's settings (5 minutes by default). */
  async createRevealSession(input: CreateRevealSession): Promise<RevealSession> {
    if (input.cards.length === 0) throw new VgsError(400, 'missing_aliases', 'No card to reveal');
    if (input.cards.length > 1 && input.cards.some((c) => !c.label)) {
      throw new VgsError(400, 'invalid_card_label', 'Each card needs a label');
    }
    if (input.cards.some((c) => c.label !== undefined && !LABEL.test(c.label))) {
      throw new VgsError(
        400,
        'invalid_card_label',
        'Card labels are lowercase, at most 32 characters'
      );
    }
    const parts = input.cards.reduce(
      (n, c) => n + [c.number, c.cvc, c.expiry, c.holder].filter(Boolean).length,
      0
    );
    if (parts > MAX_SESSION_PARTS) {
      throw new VgsError(400, 'too_many_aliases', `At most ${MAX_SESSION_PARTS} aliases`);
    }
    const doc = await this.call<SessionDocument>('POST', '/reveal-sessions', {
      data: {
        type: 'reveal-sessions',
        attributes: {
          allowed_hosts: checkAllowedHosts(input.allowedHosts),
          cards: input.cards,
          ...(input.context ? { context: checkContext(input.context) } : {})
        }
      }
    });
    const id = doc?.data?.id;
    const a = doc?.data?.attributes;
    const complete =
      !!a?.proxy?.url &&
      !!a.proxy.ca_bundle &&
      a.cards?.length === input.cards.length &&
      a.cards.every((c) => !!c.number?.value);
    if (!id || !a?.proxy?.url || !a.proxy.ca_bundle || !a.cards || !complete) {
      // A session we can't use still exists until it expires: end it now.
      if (id) await this.revokeRevealSession(id).catch(() => {});
      throw new VgsError(
        502,
        'unexpected_response',
        'VGS created a session without its proxy or every card'
      );
    }
    return {
      id,
      state: a.state ?? 'active',
      expiresAt: a.expires_at ?? '',
      cards: a.cards.map((c) => ({
        ...(c.label ? { label: c.label } : {}),
        number: c.number!.value!,
        ...(c.cvc?.value ? { cvc: c.cvc.value } : {}),
        ...(c.expiry?.value ? { expiry: c.expiry.value } : {}),
        ...(c.holder?.value ? { holder: c.holder.value } : {})
      })),
      proxy: {
        url: a.proxy.url,
        caBundle: a.proxy.ca_bundle,
        ...(a.proxy.pac_url ? { pacUrl: a.proxy.pac_url } : {})
      }
    };
  }

  /** The session's state, or null if VGS doesn't know it. */
  async getRevealSession(id: string): Promise<RevealSessionStatus | null> {
    try {
      const doc = await this.call<SessionDocument>('GET', `/reveal-sessions/${enc(id)}`);
      const a = doc?.data?.attributes ?? {};
      return {
        id,
        state: a.state ?? 'expired',
        expiresAt: a.expires_at ?? '',
        allowedHosts: a.allowed_hosts ?? [],
        revealCount:
          typeof a.reveal_count === 'number' &&
          Number.isInteger(a.reveal_count) &&
          a.reveal_count >= 0
            ? a.reveal_count
            : null,
        refusalCount: a.refusal_count ?? 0
      };
    } catch (err) {
      if (err instanceof VgsError && err.status === 404) return null;
      throw err;
    }
  }

  /**
   * Ends a session now; revoking twice is fine. A tenant without revocation
   * answers 409 `revocation_list_disabled`: the session then only expires.
   */
  async revokeRevealSession(id: string): Promise<void> {
    await this.call('DELETE', `/reveal-sessions/${enc(id)}`).catch((err) => {
      if (!(err instanceof VgsError && err.status === 404)) throw err;
    });
  }

  /**
   * Enrols a saved card for a network agent token (Mastercard Agent Pay).
   * Null when the network wants a cardholder step first (an OTP or passkey):
   * we don't run those, so such a card keeps paying with its number and code.
   */
  async enrolAgentToken(params: {
    cardId: string;
    email: string;
  }): Promise<{ id: string | null; ready: boolean }> {
    const doc = await this.call<AgentTokenDocument>(
      'POST',
      `/cards/${enc(params.cardId)}/agentic-tokens`,
      { data: { type: 'agentic_tokens', attributes: { consumer_email: params.email } } },
      { type: 'application/json' }
    );
    const a = doc?.data?.attributes;
    const ready =
      a?.enrollment?.status === 'ACTIVE' &&
      a.cardholder_verification === 'none' &&
      a.agentic_enrollment_required !== true;
    return { id: doc?.data?.id ?? null, ready };
  }

  /**
   * A payment credential for one purchase: the token's number and expiry, and a
   * fresh 3-digit code (DTVV) that takes the CVC's place. Secret, like a card number.
   */
  async agentCredential(params: {
    cardId: string;
    tokenId: string;
    amount?: { value: number; currencyNumeric: string };
    merchantName: string;
    merchantUrl: string;
  }): Promise<AgentCredential> {
    const { cardId, tokenId, amount, merchantName, merchantUrl } = params;
    const doc = await this.call<CredentialDocument>(
      'POST',
      `/cards/${enc(cardId)}/agentic-tokens/${enc(tokenId)}/cryptograms`,
      {
        data: {
          type: 'cryptograms',
          attributes: {
            dynamic_data_type: 'DTVV',
            ...(amount
              ? {
                  transaction_amount: amount.value,
                  transaction_currency_code: amount.currencyNumeric
                }
              : {}),
            merchant_name: merchantName,
            merchant_url: merchantUrl
          }
        }
      },
      { type: 'application/json' }
    );
    const a = doc?.data?.attributes;
    // Numbers in the sandbox; read either way in case the API sends strings.
    const month = Number(a?.exp_month);
    const year = Number(a?.exp_year);
    if (
      a?.status !== 'COMPLETED' ||
      !a.network_token ||
      !/^\d{13,19}$/.test(a.network_token) ||
      !a.cryptogram?.value ||
      !/^\d{3}$/.test(a.cryptogram.value) ||
      !(Number.isInteger(month) && month >= 1 && month <= 12) ||
      !(Number.isInteger(year) && year > 0)
    ) {
      throw new VgsError(502, 'no_credential', 'VGS returned no usable payment credential');
    }
    return {
      number: a.network_token,
      code: a.cryptogram.value,
      expMonth: month,
      expYear: year < 100 ? 2000 + year : year
    };
  }

  /** Deletes a card's agent token; one already gone counts as deleted. */
  async deleteAgentToken(params: { cardId: string; tokenId: string }): Promise<void> {
    await this.call(
      'DELETE',
      `/cards/${enc(params.cardId)}/agentic-tokens/${enc(params.tokenId)}`,
      undefined,
      { type: 'application/json' }
    ).catch((err) => {
      if (!(err instanceof VgsError && err.status === 404)) throw err;
    });
  }

  /** Vaults values for an hour at most (VOLATILE) and returns their aliases, in order. */
  async volatileAliases(values: string[]): Promise<string[]> {
    const doc = await this.call<{ data?: { aliases?: { alias?: string }[] }[] }>(
      'POST',
      '/aliases',
      { data: values.map((value) => ({ value, format: 'UUID', storage: 'VOLATILE' })) },
      {
        type: 'application/json',
        base: VAULT_API[this.cfg.environment ?? 'sandbox'](this.cfg.vaultId)
      }
    );
    const aliases = (doc?.data ?? []).map((d) => d.aliases?.[0]?.alias ?? '');
    if (aliases.length !== values.length || aliases.some((a) => !a)) {
      throw new VgsError(502, 'unexpected_response', 'VGS returned too few aliases');
    }
    return aliases;
  }

  /**
   * The tenant's forward proxy CA, the same for every session: a browser can
   * trust it before any session exists.
   */
  async proxyCa(): Promise<{ host: string; scheme: string; port: number; caBundle: string }> {
    const doc = await this.call<{
      data?: { attributes?: { host?: string; scheme?: string; port?: number; ca_bundle?: string } };
    }>('GET', '/reveal-sessions/proxy-ca');
    const a = doc?.data?.attributes;
    if (!a?.ca_bundle) throw new VgsError(502, 'unexpected_response', 'VGS returned no CA bundle');
    return {
      host: a.host ?? '',
      scheme: a.scheme ?? 'https',
      port: a.port ?? 0,
      caBundle: a.ca_bundle
    };
  }
}

/** A card record as VGS returns it: aliases and metadata only. */
export interface VgsCard {
  id: string;
  attributes: {
    pan_alias?: string;
    cvc_alias?: string;
    // When the card last changed at VGS (ISO time): a CVC update moves it.
    updated_at?: string;
    bin?: string;
    last4?: string;
    exp_month?: number | string;
    exp_year?: number | string;
    card_brand?: string;
    enriched_attributes?: { card_properties?: { card_brand?: string } };
    cardholder?: { name?: string };
  };
  // Beside the attributes, not in them: what the add-card form tagged the card with.
  meta?: Record<string, string>;
}

/** An agent token's credential for one purchase. Secret: never in logs or tool results. */
export interface AgentCredential {
  number: string;
  code: string;
  expMonth: number;
  expYear: number;
}

interface AgentTokenDocument {
  data?: {
    id?: string;
    attributes?: {
      enrollment?: { status?: string };
      cardholder_verification?: string;
      agentic_enrollment_required?: boolean;
    };
  };
}

interface CredentialDocument {
  data?: {
    attributes?: {
      status?: string;
      network_token?: string;
      exp_month?: number | string;
      exp_year?: number | string;
      cryptogram?: { value?: string };
    };
  };
}

interface SessionDocument {
  data?: {
    id?: string;
    attributes?: {
      state?: RevealSessionState;
      expires_at?: string;
      allowed_hosts?: string[];
      reveal_count?: unknown;
      refusal_count?: number;
      cards?: {
        label?: string;
        number?: { value?: string };
        cvc?: { value?: string };
        expiry?: { value?: string };
        holder?: { value?: string };
      }[];
      proxy?: { url?: string; ca_bundle?: string; pac_url?: string };
    };
  };
}

const enc = encodeURIComponent;

/** The tenant's client, or null where its credentials aren't set. */
export function vgs(
  env: Pick<Env, 'VGS_VAULT_ID' | 'VGS_CLIENT_ID' | 'VGS_CLIENT_SECRET'>
): Vgs | null {
  if (!env.VGS_VAULT_ID || !env.VGS_CLIENT_ID || !env.VGS_CLIENT_SECRET) return null;
  return new Vgs({
    vaultId: env.VGS_VAULT_ID,
    clientId: env.VGS_CLIENT_ID,
    clientSecret: env.VGS_CLIENT_SECRET
  });
}
