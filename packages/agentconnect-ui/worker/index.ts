// agentconnect worker: the SPA (with SPA fallback), the owner's sign-in on the
// site, and connecting agents over MCP.

import type { OAuthHelpers } from '@cloudflare/workers-oauth-provider';
import type { z } from 'zod/v4';

import { AuthorizationError, OAuthProvider } from '@cloudflare/workers-oauth-provider';

import type { McpProps } from './mcp.ts';

import { AuthError } from './agent-auth.ts';
import { logError } from './log.ts';
import { handleMcp } from './mcp.ts';
import { agentKey } from './money/agent-key.ts';
import { setUpAllowance } from './money/connect.ts';
import { MoneyError } from './money/errors.ts';
import { runAsOwner } from './money/owner-run.ts';
import {
  DEFAULT_ALLOWANCE_USD,
  DEFAULT_DAYS,
  MAX_ALLOWANCE_USD,
  MAX_DAYS,
  MIN_ALLOWANCE_USD,
  priceKey
} from './money/plan.ts';
import { publishableKey } from './oms-config.ts';
import {
  issueSession,
  sessionCookie,
  sessionIdentity,
  verifySession,
  readSessionCookie
} from './owner-session.ts';
import { OwnerSignIn, ValidationError } from './owner-signin.ts';
import { CardError, cardsConfigured, paymentCards } from './payment-cards.ts';
import { policyOf, profileForClient } from './profiles.ts';
import { isLocalAgent, redirectHost } from './redirects.ts';
import {
  ActionDecideBody,
  AddCardBody,
  ConnectDecideBody,
  ConnectEmailFinishBody,
  ConnectEmailStartBody,
  ConnectGoogleFinishBody,
  ConnectGoogleStartBody,
  CvcActionView,
  EmailFinishBody,
  EmailStartBody,
  GoogleFinishBody,
  SetDefaultBody
} from './schemas.ts';
import { SealedKv } from './store.ts';

// Each connection that moves money has its own key in a Durable Object.
export { AgentKey } from './money/agent-key.ts';
// One object per browser checkout, owning its container.
export { CheckoutBrowserHost } from './checkout-browser-host.ts';

export interface Env {
  ASSETS: Fetcher;
  // MCP: OAuth grants and tokens (the provider's own records), and its helpers.
  OAUTH_KV?: KVNamespace;
  OAUTH_PROVIDER?: OAuthHelpers;
  // Secrets (wrangler secret put): the session cookie's HMAC key, and the key
  // that seals sign-ins in progress.
  AGENT_CERT_SECRET?: string;
  CREDENTIALS_KEY?: string;
  // Read balances for the MCP get_wallet tool.
  INDEXER_ACCESS_KEY?: string;
  // Each MCP connection's key and allowance (money/agent-key.ts), and Trails
  // for its prices, swaps and bridges.
  AGENT_KEYS?: DurableObjectNamespace;
  TRAILS_API_KEY?: string;
  // OMS project the MCP sign-in uses; defaults to the CLI's.
  OMS_PUBLISHABLE_KEY?: string;
  // MCP clients with their own rules: JSON, OAuth client id to profile (profiles.ts).
  MCP_CLIENT_PROFILES?: string;
  // Our own checkout browsers: one container per checkout, each behind a
  // Durable Object (checkout-browser-host.ts). Without it the browser tools are hidden.
  CHECKOUT_BROWSER?: DurableObjectNamespace;
  // VGS Agent Web Gateway, the card provider for browser checkouts
  // (worker/vgs.ts): the tenant and a service account with reveal-sessions
  // read and write. Sandbox only for now.
  VGS_VAULT_ID?: string;
  VGS_CLIENT_ID?: string;
  VGS_CLIENT_SECRET?: string;
  // VGS service account that may only create cards (scope cards:create): its
  // short-lived tokens go to the owner's browser for the add-card form. Without
  // it, saving cards is hidden.
  VGS_COLLECT_CLIENT_ID?: string;
  VGS_COLLECT_CLIENT_SECRET?: string;
  // VGS service account that may only update cards (scope cards:update): its
  // short-lived tokens let the owner's browser set a fresh CVC on the approval
  // page. Without it, a store that needs a security code can't be paid with a saved card.
  VGS_CVC_CLIENT_ID?: string;
  VGS_CVC_CLIENT_SECRET?: string;
  // Paying in a browser checkout (worker/browser-pay-config.ts), staging only:
  // the hand-vaulted card's aliases (JSON) and the stores it may be used at
  // with their payment hosts (JSON, store origin to hosts).
  VGS_DEMO_CARD?: string;
  VGS_DEMO_STORES?: string;
  // The token OpenAI's plugin portal asks this domain to serve, to prove we own it.
  OPENAI_APPS_CHALLENGE?: string;
  // Caps MCP client registrations per address (wrangler.toml ratelimits).
  REGISTER_LIMITER?: { limit(options: { key: string }): Promise<{ success: boolean }> };
}

function ownerSignIn(env: Env): OwnerSignIn | null {
  if (!env.OAUTH_KV || !env.CREDENTIALS_KEY) return null;
  return new OwnerSignIn(new SealedKv(env.OAUTH_KV, env.CREDENTIALS_KEY), publishableKey(env));
}

/** Where Cloudflare saw this browser: ISO country and subdivision (e.g. CA-ON). */
export function ownerRegion(req: Request): { country: string | null; region: string | null } {
  const cf = (req as Request & { cf?: { country?: string; regionCode?: string } }).cf;
  const country = cf?.country && /^[A-Z]{2}$/.test(cf.country) ? cf.country : null;
  return {
    country,
    region: country && cf?.regionCode ? `${country}-${cf.regionCode}` : null
  };
}

const hexId = () =>
  Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) =>
    b.toString(16).padStart(2, '0')
  ).join('');

async function trailsPrices(env: Env, tokens: { chainId: number; address: string }[]) {
  const prices = new Map<string, number>();
  if (tokens.length === 0) return prices;
  const { TrailsApi } = await import('@0xtrails/api');
  const res = await new TrailsApi(env.TRAILS_API_KEY ?? '').getTokenPrices({
    tokens: tokens.map((t) => ({ chainId: t.chainId, tokenAddress: t.address }))
  });
  for (const entry of res.tokenPrices ?? []) {
    if (typeof entry.priceUsd === 'number' && entry.priceUsd > 0) {
      prices.set(priceKey(entry.token.chainId, entry.token.tokenAddress), entry.priceUsd);
    }
  }
  return prices;
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }
  });
}

function fail(status: number, error: string, message: string): Response {
  return json({ error, message }, status);
}

// OMS refusals (a wrong code, an expired one, too many codes) are the owner's to fix.
function signInFailure(err: unknown): Response {
  const message = err instanceof Error ? err.message : '';
  if (/too many/i.test(message)) {
    return fail(429, 'rate_limited', 'Too many tries. Wait a minute, then try again.');
  }
  if (/code|otp|expired|invalid/i.test(message)) {
    return fail(400, 'sign_in_failed', 'That sign-in did not work. Check the code and try again.');
  }
  return fail(500, 'internal_error', 'Something went wrong');
}

function parse<T>(schema: z.ZodType<T>, body: unknown): T {
  const result = schema.safeParse(body);
  if (!result.success) {
    throw new ValidationError(result.error.issues[0]?.message ?? 'Request body is invalid');
  }
  return result.data;
}

async function readBody(req: Request): Promise<unknown> {
  try {
    return await req.json();
  } catch {
    throw new ValidationError('Request body must be JSON');
  }
}

/**
 * The connect page, an agent consent screen: the owner signs
 * in (or is already signed in on this site), sees what the agent will be able
 * to do, and allows or denies. Allowing issues the grant; either way the page
 * goes back to the agent.
 */
export async function handleConnectApi(req: Request, env: Env, path: string): Promise<Response> {
  const signIn = ownerSignIn(env);
  if (!signIn || !env.OAUTH_PROVIDER || !env.AGENT_CERT_SECRET) {
    return fail(503, 'mcp_unavailable', 'Connecting agents is not configured on this deployment');
  }
  // The profile follows the client and where it sends the owner back.
  const profileOf = (request: { clientId: string; redirectUri: string }) =>
    profileForClient(env.MCP_CLIENT_PROFILES, request.clientId, [request.redirectUri]);
  const movesMoney = (request: { clientId: string; redirectUri: string } | undefined) =>
    !!request && policyOf(profileOf(request)).movesMoney && !!env.AGENT_KEYS;
  // What anyone with the link may see: who is asking, and where access goes.
  const app = (request: { clientId: string; redirectUri: string }) => ({
    // On the owner's own machine: after allowing, the dashboard opens in front.
    localAgent: isLocalAgent(request.redirectUri),
    redirectHost: redirectHost(request.redirectUri),
    asksEachTime: policyOf(profileOf(request)).ownerApproves
  });
  // What the consent screen shows once the owner is known.
  const consent = (
    who: { wallet: string; email: string | null },
    request: { clientId: string; redirectUri: string }
  ) => ({
    signedIn: true,
    email: who.email,
    ...app(request),
    // An agent that may move money asks for an allowance to spend from.
    ...(movesMoney(request)
      ? {
          spending: {
            defaultUsd: DEFAULT_ALLOWANCE_USD,
            defaultDays: DEFAULT_DAYS,
            minUsd: MIN_ALLOWANCE_USD,
            maxUsd: MAX_ALLOWANCE_USD,
            maxDays: MAX_DAYS
          }
        }
      : {})
  });
  try {
    if (path === '/api/connect' && req.method === 'GET') {
      const id = new URL(req.url).searchParams.get('c') ?? '';
      const pending = await signIn.load(id);
      if (!pending.authRequest)
        throw new ValidationError('This link is not for connecting an agent.');
      const base = { clientName: pending.clientName, ...app(pending.authRequest) };
      const money = movesMoney(pending.authRequest);
      const token = readSessionCookie(req);
      const who = token
        ? await verifySession(token, env.AGENT_CERT_SECRET).catch(() => null)
        : null;
      // Only to the browser that signed in: whoever made the link has its id too.
      const signedInHere = pending.signedIn && who?.wallet === pending.signedIn.wallet;
      if (pending.signedIn && signedInHere && (!money || pending.ownerSession)) {
        return json({ ...base, ...consent(pending.signedIn, pending.authRequest) });
      }
      // Approving an allowance needs a fresh sign-in on this page.
      if (money) return json({ ...base, signedIn: false, spending: true });
      // Already signed in on this site: straight to the consent screen.
      if (who) {
        await signIn.markSignedIn(id, who);
        return json({ ...base, ...consent(who, pending.authRequest) });
      }
      return json({ ...base, signedIn: false });
    }
    if (req.method !== 'POST') return fail(405, 'method_not_allowed', 'Use POST');
    const body = await readBody(req);
    // Signed in: remember who, keep them signed in on the site, show consent.
    const signedIn = async (id: string, who: { wallet: string; email: string | null }) => {
      await signIn.markSignedIn(id, who);
      const request = (await signIn.load(id)).authRequest;
      if (!request) throw new ValidationError('This link is not for connecting an agent.');
      return new Response(JSON.stringify(consent(who, request)), {
        headers: {
          'Content-Type': 'application/json',
          'Cache-Control': 'no-store',
          'Set-Cookie': sessionCookie(req, await issueSession(who, env.AGENT_CERT_SECRET!))
        }
      });
    };
    if (path === '/api/connect/email/start') {
      const { c, email } = parse(ConnectEmailStartBody, body);
      await signIn.startEmail(c, email);
      return json({ sent: true });
    }
    // An agent that moves money keeps the owner signed in until they decide.
    const keep = async (id: string) => movesMoney((await signIn.load(id)).authRequest);
    if (path === '/api/connect/email/finish') {
      const { c, code } = parse(ConnectEmailFinishBody, body);
      return signedIn(c, await signIn.finishEmail(c, code, await keep(c)));
    }
    if (path === '/api/connect/google/start') {
      const { c } = parse(ConnectGoogleStartBody, body);
      const url = await signIn.startGoogle(c, `${new URL(req.url).origin}/login`);
      return json({ url });
    }
    if (path === '/api/connect/google/finish') {
      const { c, callbackUrl } = parse(ConnectGoogleFinishBody, body);
      return signedIn(c, await signIn.finishGoogle(c, callbackUrl, await keep(c)));
    }
    if (path === '/api/connect/decide') {
      const { c: id, allow, allowanceUsd, days } = parse(ConnectDecideBody, body);
      const pending = await signIn.load(id);
      if (!pending.authRequest)
        throw new ValidationError('This link is not for connecting an agent.');
      if (!pending.signedIn) throw new ValidationError('Sign in first.');
      const who = pending.signedIn;
      // Only the browser that signed in may decide: whoever started the request
      // knows its id, so the id alone would let them allow it for the owner.
      const owner = await sessionIdentity(req, env.AGENT_CERT_SECRET);
      if (!owner || owner.wallet !== who.wallet) {
        throw new AuthError('unauthorized', 'Sign in on this page to decide.');
      }
      if (allow !== true) {
        // Signs out first if the owner was kept signed in.
        if (pending.ownerSession) await signIn.withOwner(id, async () => {});
        else await signIn.forget(id);
        const back = new URL(pending.authRequest.redirectUri);
        back.searchParams.set('error', 'access_denied');
        back.searchParams.set('error_description', 'The owner did not allow access');
        if (pending.authRequest.state) back.searchParams.set('state', pending.authRequest.state);
        // The metadata says every response names the issuer (RFC 9207), errors too.
        back.searchParams.set('iss', new URL(req.url).origin);
        return json({ redirectTo: back.toString() });
      }
      // The profile is fixed for this connection's life.
      const authRequest = pending.authRequest;
      const profile = profileOf(authRequest);
      let keyId: string | undefined;
      let allowance: Awaited<ReturnType<typeof setUpAllowance>> | undefined;
      if (movesMoney(authRequest)) {
        const id_ = hexId();
        const key = agentKey(env.AGENT_KEYS!, id_);
        allowance = await signIn.withOwner(id, (oms) =>
          setUpAllowance({
            wallet: who.wallet,
            appName: pending.clientName ?? 'An agent',
            allowanceUsd: allowanceUsd ?? Number.NaN,
            days: days ?? Number.NaN,
            deps: {
              owner: oms.wallet,
              indexer: oms.indexer,
              prices: (tokens) => trailsPrices(env, tokens),
              key,
              now: () => new Date()
            }
          })
        );
        keyId = id_;
      } else {
        await signIn.forget(id);
      }
      const props: McpProps = {
        wallet: who.wallet,
        email: who.email,
        profile,
        ...(keyId
          ? { keyId, appName: pending.clientName ?? 'Your agent', ownerRegion: ownerRegion(req) }
          : {})
      };
      const { redirectTo } = await env.OAUTH_PROVIDER.completeAuthorization({
        request: authRequest,
        userId: who.wallet,
        metadata: {
          clientName: pending.clientName,
          email: who.email,
          profile,
          ...(keyId ? { keyId } : {}),
          ...(allowance
            ? { allowanceUsd: allowance.allowanceUsd, expiresAt: allowance.expiresAt }
            : {})
        },
        scope: authRequest.scope,
        props
      });
      return json({ redirectTo });
    }
    return fail(404, 'not_found', 'No such endpoint');
  } catch (err) {
    if (err instanceof AuthError) return fail(401, err.code, err.message);
    if (err instanceof ValidationError) return fail(400, 'invalid_request', err.message);
    if (err instanceof MoneyError) {
      if (err.code !== 'invalid_input') logError('Connecting a client failed', { err });
      return fail(err.code === 'invalid_input' ? 400 : 502, err.code, err.message);
    }
    logError('Connecting a client failed', { err });
    return signInFailure(err);
  }
}

/**
 * Agents connected to the wallet (MCP grants), for the dashboard's Settings.
 * Only the owner signed in on this site may list or disconnect them.
 */
export async function handleAgentsApi(req: Request, env: Env, path: string): Promise<Response> {
  if (!env.OAUTH_PROVIDER || !env.AGENT_CERT_SECRET) {
    return fail(503, 'mcp_unavailable', 'Connecting agents is not configured on this deployment');
  }
  try {
    const owner = await sessionIdentity(req, env.AGENT_CERT_SECRET);
    if (!owner) return fail(401, 'unauthorized', 'Sign in to see connected agents');
    if (path === '/api/agents' && req.method === 'GET') {
      const agents = [];
      let cursor: string | undefined;
      do {
        const page = await env.OAUTH_PROVIDER.listUserGrants(owner.wallet, { cursor });
        for (const g of page.items) {
          const meta = (g.metadata ?? {}) as {
            clientName?: string;
            allowanceUsd?: number;
            expiresAt?: string;
          };
          agents.push({
            id: g.id,
            name: agentName(meta.clientName),
            connectedAt: g.createdAt,
            ...(meta.allowanceUsd !== undefined
              ? { allowanceUsd: meta.allowanceUsd, allowanceEndsAt: meta.expiresAt }
              : {})
          });
        }
        cursor = page.cursor;
      } while (cursor);
      agents.sort((a, b) => b.connectedAt - a.connectedAt);
      return json({ agents });
    }
    const m = /^\/api\/agents\/([^/]+)$/.exec(path);
    if (m && req.method === 'DELETE') {
      const grantId = decodeURIComponent(m[1]);
      // Its key goes too: revoked on OMS, so nothing it approved can be spent.
      const keyId = await grantKeyId(env.OAUTH_PROVIDER, owner.wallet, grantId);
      // It goes first: if it can't be reached, the app stays listed to try again.
      if (keyId) {
        if (!env.AGENT_KEYS) throw new Error('AGENT_KEYS is not bound');
        const res = await agentKey(env.AGENT_KEYS, keyId)({ op: 'revoke', wallet: owner.wallet });
        // Not connected: an earlier try already removed it.
        if (!res.ok && res.error.code !== 'not_connected') {
          throw new Error(`Revoking the connection key failed: ${res.error.error}`);
        }
        if (res.ok && !(res.value as { revoked: boolean }).revoked) {
          throw new Error('The wallet service refused to revoke the connection key');
        }
      }
      await env.OAUTH_PROVIDER.revokeGrant(grantId, owner.wallet);
      return json({ disconnected: true });
    }
    return fail(404, 'not_found', 'No such endpoint');
  } catch (err) {
    if (err instanceof AuthError) return fail(401, err.code, err.message);
    logError('Agents endpoint failed', { err });
    return fail(500, 'internal_error', 'Something went wrong');
  }
}

async function grantKeyId(
  provider: OAuthHelpers,
  wallet: string,
  grantId: string
): Promise<string | undefined> {
  let cursor: string | undefined;
  do {
    const page = await provider.listUserGrants(wallet, { cursor });
    const grant = page.items.find((g) => g.id === grantId);
    if (grant) return (grant.metadata as { keyId?: string } | undefined)?.keyId;
    cursor = page.cursor;
  } while (cursor);
  return undefined;
}

/**
 * The owner's saved cards, for the dashboard's Connected cards tab. The card
 * number never reaches this worker: the browser sends it to VGS and posts only
 * the new card's id here. Only the owner signed in on this site may use it.
 * Errors log codes only: a VGS answer can carry aliases.
 */
export async function handleCardsApi(req: Request, env: Env, path: string): Promise<Response> {
  if (!cardsConfigured(env) || !env.AGENT_CERT_SECRET) {
    return fail(503, 'cards_unavailable', 'Saving cards is not configured on this deployment');
  }
  try {
    const owner = await sessionIdentity(req, env.AGENT_CERT_SECRET);
    if (!owner) return fail(401, 'unauthorized', 'Sign in to manage your cards');
    const cards = paymentCards(env, owner.wallet);
    if (!cards) return fail(503, 'cards_unavailable', 'Saving cards is not configured here');

    if (path === '/api/cards') {
      if (req.method === 'GET') {
        return json({
          cards: await cards.list(),
          collect: { vaultId: env.VGS_VAULT_ID, environment: 'sandbox' }
        });
      }
      if (req.method === 'POST') {
        const { cardId } = parse(AddCardBody, await readBody(req));
        const { card, created } = await cards.add(cardId, { email: owner.email });
        return json({ card }, created ? 201 : 200);
      }
      return fail(405, 'method_not_allowed', 'Use GET or POST');
    }
    if (path === '/api/cards/token') {
      if (req.method !== 'POST') return fail(405, 'method_not_allowed', 'Use POST');
      return json(await cards.collectToken());
    }
    const m = /^\/api\/cards\/([^/]+)$/.exec(path);
    if (m) {
      let id: string;
      try {
        id = decodeURIComponent(m[1]);
      } catch {
        return fail(404, 'not_found', 'No such endpoint');
      }
      if (req.method === 'PATCH') {
        parse(SetDefaultBody, await readBody(req));
        return json({ cards: await cards.setDefault(id) });
      }
      if (req.method === 'DELETE') return json({ cards: await cards.remove(id) });
      return fail(405, 'method_not_allowed', 'Use PATCH or DELETE');
    }
    return fail(404, 'not_found', 'No such endpoint');
  } catch (err) {
    if (err instanceof AuthError) return fail(401, err.code, err.message);
    if (err instanceof ValidationError) return fail(400, 'invalid_request', err.message);
    if (err instanceof CardError) return fail(err.status, err.code, err.message);
    logError('Cards endpoint failed', { err });
    return fail(500, 'internal_error', 'Something went wrong');
  }
}

/**
 * An agent's request waiting for the owner (money/actions.ts): GET shows it,
 * POST {"approve"} answers it. Only the owner signed in on this site, and only
 * for a connection to their own wallet: the connection's key checks the wallet.
 */
export async function handleActionsApi(req: Request, env: Env, path: string): Promise<Response> {
  const signIn = ownerSignIn(env);
  if (!signIn || !env.AGENT_CERT_SECRET || !env.AGENT_KEYS) {
    return fail(503, 'mcp_unavailable', 'Connecting agents is not configured on this deployment');
  }
  const m =
    /^\/api\/actions\/([0-9a-f]{32})\/([0-9a-f]{24})(\/cvc-token|\/signin\/(email|google)\/(start|finish))?$/.exec(
      path
    );
  if (!m) return fail(404, 'not_found', 'No such request');
  const [, keyId, actionId, suffix, method, step] = m;
  const key = agentKey(env.AGENT_KEYS, keyId);
  const answer = (res: Awaited<ReturnType<typeof key>>) => {
    if (res.ok) return json(res.value);
    // Another wallet's connection reads as not found, like a wrong id.
    if (res.error.code === 'not_connected') return fail(404, 'not_found', 'No such request');
    return fail(400, res.error.code, res.error.error);
  };
  try {
    // Signing in on the approval page: the worker's OMS sign-in, kept until the
    // owner answers (an owner action runs from their wallet), and the site's
    // session cookie, as on the connect page.
    if (method) {
      if (req.method !== 'POST') return fail(405, 'method_not_allowed', 'Use POST');
      const body = await readBody(req);
      if (step === 'start') {
        // Validated before the sign-in is created, as the field check was.
        const email = method === 'email' ? parse(EmailStartBody, body).email : '';
        const c = await signIn.create({});
        if (method === 'email') {
          await signIn.startEmail(c, email);
          return json({ c });
        }
        return json({ c, url: await signIn.startGoogle(c, `${new URL(req.url).origin}/login`) });
      }
      const finished =
        method === 'email' ? parse(EmailFinishBody, body) : parse(GoogleFinishBody, body);
      const c = finished.c;
      const who =
        'code' in finished
          ? await signIn.finishEmail(c, finished.code, true)
          : await signIn.finishGoogle(c, finished.callbackUrl, true);
      return new Response(JSON.stringify({ c, signedIn: true }), {
        headers: {
          'Content-Type': 'application/json',
          'Cache-Control': 'no-store',
          'Set-Cookie': sessionCookie(req, await issueSession(who, env.AGENT_CERT_SECRET))
        }
      });
    }

    const owner = await sessionIdentity(req, env.AGENT_CERT_SECRET);
    if (!owner) return fail(401, 'unauthorized', 'Sign in to answer this request');
    // The owner is here in person: keep where they are now for Polymarket's rules.
    if (req.method === 'POST') {
      await key({ op: 'owner_seen', wallet: owner.wallet, region: ownerRegion(req) });
    }
    if (suffix === '/cvc-token') {
      if (req.method !== 'POST') return fail(405, 'method_not_allowed', 'Use POST');
      return answer(await key({ op: 'cvc_token', wallet: owner.wallet, id: actionId }));
    }
    if (req.method === 'GET') {
      const view = await key({ op: 'action', wallet: owner.wallet, id: actionId });
      // The code field's form needs the vault it saves to, as the add-card form does.
      const asksForCvc = view.ok ? CvcActionView.safeParse(view.value) : null;
      if (asksForCvc?.success) {
        return json({
          ...asksForCvc.data,
          cvc: {
            ...asksForCvc.data.cvc,
            collect: { vaultId: env.VGS_VAULT_ID, environment: 'sandbox' }
          }
        });
      }
      return answer(view);
    }
    if (req.method !== 'POST') return fail(405, 'method_not_allowed', 'Use GET or POST');
    const body = parse(ActionDecideBody, await readBody(req));
    const view = await key({ op: 'action', wallet: owner.wallet, id: actionId });
    if (!view.ok) return answer(view);
    const ownerAction = (view.value as { ownerSignIn?: boolean }).ownerSignIn === true;
    if (!ownerAction || body.approve !== true) {
      if (typeof body.c === 'string')
        await signIn.withOwner(body.c, async () => {}).catch(() => {});
      return answer(
        await key({
          op: 'decide',
          wallet: owner.wallet,
          id: actionId,
          approve: body.approve === true,
          ...(body.cvcEntered ? { cvcEntered: true } : {})
        })
      );
    }
    // Runs from the owner's wallet, signed in on this page just now.
    if (typeof body.c !== 'string')
      throw new ValidationError('Sign in on this page to approve it.');
    const pending = await signIn.load(body.c);
    if (!pending.ownerSession || pending.signedIn?.wallet !== owner.wallet) {
      throw new ValidationError('Sign in on this page to approve it.');
    }
    return answer(
      await signIn.withOwner(body.c, async (oms) => {
        const begun = await key({ op: 'owner_begin', wallet: owner.wallet, id: actionId });
        if (!begun.ok) return begun;
        const txs = begun.value as {
          chainId: number;
          transactions: { to: string; data: string }[];
        };
        try {
          const result = await runAsOwner({ oms, wallet: owner.wallet, ...txs });
          return key({ op: 'owner_end', wallet: owner.wallet, id: actionId, result });
        } catch (err) {
          logError('Running an approved action as the owner failed', { err, actionId });
          const e =
            err instanceof MoneyError
              ? err.toJSON()
              : {
                  error: err instanceof Error ? err.message : 'It failed.',
                  code: 'upstream_error' as const
                };
          return key({ op: 'owner_end', wallet: owner.wallet, id: actionId, error: e });
        }
      })
    );
  } catch (err) {
    if (err instanceof AuthError) return fail(401, err.code, err.message);
    if (err instanceof ValidationError) return fail(400, 'invalid_request', err.message);
    logError('Actions endpoint failed', { err });
    return signInFailure(err);
  }
}

/**
 * Signing in on the site: email code or Google (by the worker, like the
 * connect page), ending in a session cookie for the agent wallet.
 */
export async function handleSessionApi(req: Request, env: Env, path: string): Promise<Response> {
  const signIn = ownerSignIn(env);
  if (!signIn || !env.AGENT_CERT_SECRET) {
    return fail(503, 'signin_unavailable', 'Signing in is not configured on this deployment');
  }
  try {
    if (path === '/api/session') {
      if (req.method === 'GET') {
        const token = readSessionCookie(req);
        if (!token) return fail(401, 'unauthorized', 'Not signed in');
        return json(await verifySession(token, env.AGENT_CERT_SECRET));
      }
      if (req.method === 'DELETE') {
        return new Response(JSON.stringify({ signedIn: false }), {
          headers: {
            'Content-Type': 'application/json',
            'Cache-Control': 'no-store',
            'Set-Cookie': sessionCookie(req, null)
          }
        });
      }
      return fail(405, 'method_not_allowed', 'Use GET or DELETE');
    }
    if (req.method !== 'POST') return fail(405, 'method_not_allowed', 'Use POST');
    const body = await readBody(req);
    const finish = async (id: string, who: { wallet: string; email: string | null }) => {
      await signIn.forget(id);
      return new Response(JSON.stringify(who), {
        headers: {
          'Content-Type': 'application/json',
          'Cache-Control': 'no-store',
          'Set-Cookie': sessionCookie(req, await issueSession(who, env.AGENT_CERT_SECRET!))
        }
      });
    };
    if (path === '/api/session/email/start') {
      const { email } = parse(EmailStartBody, body);
      const c = await signIn.create({});
      await signIn.startEmail(c, email);
      return json({ c });
    }
    if (path === '/api/session/email/finish') {
      const { c, code } = parse(EmailFinishBody, body);
      return finish(c, await signIn.finishEmail(c, code));
    }
    if (path === '/api/session/google/start') {
      const c = await signIn.create({});
      return json({ c, url: await signIn.startGoogle(c, `${new URL(req.url).origin}/login`) });
    }
    if (path === '/api/session/google/finish') {
      const { c, callbackUrl } = parse(GoogleFinishBody, body);
      return finish(c, await signIn.finishGoogle(c, callbackUrl));
    }
    return fail(404, 'not_found', 'No such endpoint');
  } catch (err) {
    if (err instanceof AuthError) return fail(401, err.code, err.message);
    if (err instanceof ValidationError) return fail(400, 'invalid_request', err.message);
    logError('Session endpoint failed', { err });
    return signInFailure(err);
  }
}

/**
 * The agent's name as the owner knows it. MCP clients often add the server's
 * label, as in "Claude Code (polygon-wallet)"; drop that.
 */
export function agentName(clientName: string | undefined): string {
  return (clientName ?? '').replace(/\s*\([^)]*\)\s*$/, '').trim() || 'An agent';
}

/** GET /.well-known/openai-apps-challenge: OpenAI's check that we own this domain. */
export function openaiChallenge(env: Env): Response {
  return env.OPENAI_APPS_CHALLENGE
    ? new Response(env.OPENAI_APPS_CHALLENGE, { headers: { 'Content-Type': 'text/plain' } })
    : new Response('Not found', { status: 404 });
}

/** GET /authorize: an MCP client wants access. Hand off to the connect page. */
async function handleAuthorize(req: Request, env: Env): Promise<Response> {
  const signIn = ownerSignIn(env);
  if (!signIn || !env.OAUTH_PROVIDER) {
    return new Response('Connecting agents is not configured on this deployment', { status: 503 });
  }
  let authRequest;
  try {
    authRequest = await env.OAUTH_PROVIDER.parseAuthRequest(req);
  } catch (err) {
    // A request we can answer: back to the client when its redirect is known.
    if (err instanceof AuthorizationError) {
      return err.redirectTo
        ? Response.redirect(err.redirectTo, 302)
        : new Response(err.description ?? 'Invalid authorization request', { status: 400 });
    }
    throw err;
  }
  const client = await env.OAUTH_PROVIDER.lookupClient(authRequest.clientId);
  if (!client) return new Response('Unknown client', { status: 400 });
  const id = await signIn.create({ authRequest, clientName: agentName(client.clientName) });
  return Response.redirect(`${new URL(req.url).origin}/connect?c=${id}`, 302);
}

// The site: the SPA (with SPA fallback), the sign-in API, and the MCP
// connect flow. The OAuth provider sits in front of it for /mcp.
const app = {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === '/authorize') return handleAuthorize(request, env);
    if (url.pathname === '/.well-known/openai-apps-challenge') return openaiChallenge(env);
    // The OAuth provider answers its own metadata; anything else here is not ours.
    if (url.pathname.startsWith('/.well-known/')) return new Response('Not found', { status: 404 });
    if (url.pathname.startsWith('/api/connect'))
      return handleConnectApi(request, env, url.pathname);
    if (url.pathname.startsWith('/api/actions/'))
      return handleActionsApi(request, env, url.pathname);
    if (url.pathname === '/api/agents' || url.pathname.startsWith('/api/agents/'))
      return handleAgentsApi(request, env, url.pathname);
    if (url.pathname === '/api/session' || url.pathname.startsWith('/api/session/'))
      return handleSessionApi(request, env, url.pathname);
    if (url.pathname === '/api/cards' || url.pathname.startsWith('/api/cards/'))
      return handleCardsApi(request, env, url.pathname);
    if (url.pathname.startsWith('/api/')) return fail(404, 'not_found', 'No such endpoint');

    if (!env.ASSETS) {
      return new Response('ASSETS binding is missing', { status: 500 });
    }

    // SPA fallback: serve index.html for non-file paths.
    const res = await env.ASSETS.fetch(request);
    if (res.status !== 404) return res;

    if (/\.[a-z0-9]+$/i.test(url.pathname)) return res;

    const indexUrl = new URL(request.url);
    indexUrl.pathname = '/index.html';
    return env.ASSETS.fetch(new Request(indexUrl.toString(), request));
  }
};

// One provider per origin: the protected resource is this deployment's /mcp.
const providers = new Map<string, OAuthProvider<Env>>();
function oauthFor(origin: string): OAuthProvider<Env> {
  let p = providers.get(origin);
  if (!p) {
    p = new OAuthProvider<Env>({
      apiRoute: '/mcp',
      apiHandler: {
        fetch: (request, env, ctx) =>
          handleMcp(request, env, (ctx as ExecutionContext & { props: McpProps }).props)
      },
      defaultHandler: app,
      authorizeEndpoint: '/authorize',
      tokenEndpoint: '/oauth/token',
      clientRegistrationEndpoint: '/oauth/register',
      scopesSupported: ['wallet'],
      resourceMetadata: {
        resource: `${origin}/mcp`,
        authorization_servers: [origin],
        scopes_supported: ['wallet'],
        bearer_methods_supported: ['header'],
        resource_name: 'Open Money Agent'
      }
    });
    providers.set(origin, p);
  }
  return p;
}

/**
 * Anyone may register an MCP client, so registrations are capped per address
 * (the REGISTER_LIMITER binding). Returns the 429 to send, or null to go on.
 */
export async function limitRegistration(request: Request, env: Env): Promise<Response | null> {
  if (request.method !== 'POST' || new URL(request.url).pathname !== '/oauth/register') return null;
  if (!env.REGISTER_LIMITER) return null;
  const key = request.headers.get('CF-Connecting-IP') ?? 'unknown';
  const { success } = await env.REGISTER_LIMITER.limit({ key });
  if (success) return null;
  return Response.json(
    { error: 'rate_limited', error_description: 'Too many registrations. Try again in a minute.' },
    { status: 429, headers: { 'Retry-After': '60', 'Cache-Control': 'no-store' } }
  );
}

// Cloudflare Workers require a default export. Without the OAuth store the
// site still runs; /mcp answers 404.
// eslint-disable-next-line import-x/no-default-export
export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    if (!env.OAUTH_KV) return app.fetch(request, env);
    const limited = await limitRegistration(request, env);
    if (limited) return limited;
    // A copy of env per request: the provider keeps its helpers on env.OAUTH_PROVIDER
    // and only sets them when missing, so on a shared env the first site served would
    // answer for the other one too (checking its own /mcp as the resource).
    const { OAUTH_PROVIDER: _shared, ...own } = env;
    return oauthFor(new URL(request.url).origin).fetch(request, own, ctx);
  }
};
