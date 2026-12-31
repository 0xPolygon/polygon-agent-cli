// The owner's sign-in on the site itself: after an email code or Google
// sign-in (done by the worker, see owner-signin.ts), the browser holds an
// HttpOnly cookie naming the agent wallet. It lets the owner see and
// disconnect connected agents, and decide on a connecting one.

import type { SignedIn } from './owner-signin.ts';

import { AuthError, b64urlEncode, decodeJson, encodeJson, hmac, safeEqual } from './agent-auth.ts';

export const SESSION_COOKIE = 'agentconnect_session';
export const SESSION_TTL_SECONDS = 14 * 24 * 60 * 60;

interface SessionClaims {
  w: string;
  e: string | null;
  iat: number;
  exp: number;
}

export async function issueSession(
  who: SignedIn,
  secret: string,
  now = Math.floor(Date.now() / 1000)
): Promise<string> {
  const claims: SessionClaims = {
    w: who.wallet.toLowerCase(),
    e: who.email,
    iat: now,
    exp: now + SESSION_TTL_SECONDS
  };
  const payload = encodeJson(claims);
  return `os1.${payload}.${await hmac(secret, `os1.${payload}`)}`;
}

// Signing out has to end the session here too: clearing the browser's cookie
// leaves any copy of it valid. KV can take about a minute to show the record
// everywhere, which is fine against a cookie that would otherwise last two weeks.
async function signedOutKey(token: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token));
  return `signed-out:${b64urlEncode(new Uint8Array(digest))}`;
}

/** Ends a session everywhere its cookie was copied. Only a valid one is recorded. */
export async function endSession(token: string, secret: string, kv: KVNamespace): Promise<void> {
  await verifySession(token, secret, kv);
  // Outlives the cookie, whose own expiry takes over from there.
  await kv.put(await signedOutKey(token), '1', { expirationTtl: SESSION_TTL_SECONDS });
}

const cutoffKey = (wallet: string) => `signed-out-before:${wallet}`;

/** Ends every session of this wallet, on any browser, that began up to now. */
export async function endAllSessions(
  wallet: string,
  kv: KVNamespace,
  now = Math.floor(Date.now() / 1000)
): Promise<void> {
  await kv.put(cutoffKey(wallet), String(now), { expirationTtl: SESSION_TTL_SECONDS });
}

export async function verifySession(
  token: string,
  secret: string,
  kv: KVNamespace,
  now = Math.floor(Date.now() / 1000)
): Promise<SignedIn> {
  const parts = token.split('.');
  if (parts.length !== 3 || parts[0] !== 'os1') throw new AuthError('malformed', 'Sign in again');
  if (!safeEqual(await hmac(secret, `os1.${parts[1]}`), parts[2])) {
    throw new AuthError('bad_signature', 'Sign in again');
  }
  const claims = decodeJson<SessionClaims>(parts[1]);
  // Counted from the sign-in, so cookies issued with a longer life end on time too.
  if (typeof claims.iat !== 'number' || claims.iat + SESSION_TTL_SECONDS < now) {
    throw new AuthError('expired', 'Your sign-in expired. Sign in again.');
  }
  const [signedOut, cutoff] = await Promise.all([
    kv.get(await signedOutKey(token)),
    kv.get(cutoffKey(claims.w))
  ]);
  if (signedOut || (cutoff && claims.iat <= Number(cutoff))) {
    throw new AuthError('signed_out', 'You signed out. Sign in again.');
  }
  return { wallet: claims.w, email: claims.e };
}

export function readSessionCookie(req: Request): string | null {
  const cookies = req.headers.get('Cookie') ?? '';
  for (const part of cookies.split(';')) {
    const [name, ...rest] = part.trim().split('=');
    if (name === SESSION_COOKIE) return rest.join('=') || null;
  }
  return null;
}

export function sessionCookie(req: Request, value: string | null): string {
  const secure = new URL(req.url).protocol === 'https:' ? '; Secure' : '';
  const life = value ? `Max-Age=${SESSION_TTL_SECONDS}` : 'Max-Age=0';
  return `${SESSION_COOKIE}=${value ?? ''}; Path=/; HttpOnly; SameSite=Lax; ${life}${secure}`;
}

/**
 * The owner behind this request's session cookie. Changes must come from this
 * site: SameSite=Lax already keeps the cookie off cross-site posts, and the
 * Origin check covers browsers that send it anyway.
 */
export async function sessionIdentity(
  req: Request,
  secret: string,
  kv: KVNamespace
): Promise<SignedIn | null> {
  const token = readSessionCookie(req);
  if (!token) return null;
  if (req.method !== 'GET' && req.headers.get('Origin') !== new URL(req.url).origin) {
    throw new AuthError('bad_origin', 'Requests must come from this site');
  }
  return verifySession(token, secret, kv);
}
