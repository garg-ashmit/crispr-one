import { createHash, randomBytes } from 'node:crypto';
import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from 'jose';

// Google as the upstream "who are you" source. Crisper One stays OUR OpenID provider; apps never see Google tokens.
// The browser leaves for Google (authorization code + PKCE), comes back to /auth/google/callback, and the SERVER exchanges the code with the
// client secret and verifies the ID token itself. Nothing Google says is trusted until the signature, issuer, audience, expiry and nonce check out.

export interface GoogleSettings {
  clientId: string;
  /** Held only by the server. Never sent to a browser, never logged. */
  clientSecret: string;
  /** Must equal an "Authorized redirect URI" of the Google client exactly. */
  redirectUri: string;
  /**
   * Production: the college domain (GOOGLE_HOSTED_DOMAIN). Sent to Google as the `hd` hint, and the signed ID token must carry the same `hd` claim.
   * The real restriction is on Google's side (an "Internal" client only issues tokens to the organisation's own accounts); this is the safety net that
   * keeps working if the client is ever mis-set. Unset in development: Google's own "test users" list decides who can sign in.
   */
  hostedDomain?: string;
  /** Test hook only: the "Google" to talk to. Production uses https://accounts.google.com. */
  issuer?: string;
}

export interface Endpoints {
  issuer: string;
  authorization_endpoint: string;
  token_endpoint: string;
  jwks_uri: string;
}

export interface GoogleIdentity {
  sub: string;
  email: string;
  name: string | undefined;
}

/** A problem the person cannot fix by retrying the same way (the message is safe to show). */
export class GoogleSignInError extends Error {}

const GOOGLE = 'https://accounts.google.com';
const TIMEOUT_MS = 8000;
const b64url = (n: number): string => randomBytes(n).toString('base64url');

const endpointCache = new Map<string, { at: number; value: Endpoints }>();
const keyCache = new Map<string, JWTVerifyGetKey>();

/** Google's discovery document, cached for an hour (the endpoints almost never change). */
export async function discover(issuer = GOOGLE): Promise<Endpoints> {
  const hit = endpointCache.get(issuer);
  if (hit && Date.now() - hit.at < 3_600_000) return hit.value;
  const res = await fetch(`${issuer}/.well-known/openid-configuration`, { signal: AbortSignal.timeout(TIMEOUT_MS) });
  if (!res.ok) throw new Error(`Google discovery failed: ${res.status}`);
  const d = (await res.json()) as Endpoints;
  if (!d.authorization_endpoint || !d.token_endpoint || !d.jwks_uri) throw new Error('Google discovery document is incomplete');
  endpointCache.set(issuer, { at: Date.now(), value: d });
  return d;
}

export interface FlowStart {
  state: string;
  nonce: string;
  verifier: string;
  url: string;
}

/** A fresh authorization request. `prompt=select_account` always lets the person choose which Google account to use; `hd` (if configured) steers the chooser to the college. */
export function startFlow(s: GoogleSettings, ep: Endpoints): FlowStart {
  const state = b64url(24);
  const nonce = b64url(24);
  const verifier = b64url(48);
  const q = new URLSearchParams({
    client_id: s.clientId,
    redirect_uri: s.redirectUri,
    response_type: 'code',
    scope: 'openid email profile',
    state,
    nonce,
    code_challenge: createHash('sha256').update(verifier).digest('base64url'),
    code_challenge_method: 'S256',
    prompt: 'select_account',
    ...(s.hostedDomain ? { hd: s.hostedDomain } : {}),
  });
  return { state, nonce, verifier, url: `${ep.authorization_endpoint}?${q}` };
}

/**
 * Exchanges the code and returns the verified identity. Throws GoogleSignInError for anything wrong with the answer.
 * Whether the person is ALLOWED to sign in (domain or listed address) is a separate decision made by the caller.
 */
export async function completeFlow(s: GoogleSettings, ep: Endpoints, input: { code: string; verifier: string; nonce: string }): Promise<GoogleIdentity> {
  const res = await fetch(ep.token_endpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      code: input.code,
      redirect_uri: s.redirectUri,
      client_id: s.clientId,
      client_secret: s.clientSecret,
      code_verifier: input.verifier,
    }),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!res.ok) throw new GoogleSignInError('Google did not accept the sign-in.');
  const body = (await res.json()) as { id_token?: unknown };
  if (typeof body.id_token !== 'string') throw new GoogleSignInError('Google sent no identity.');

  let keys = keyCache.get(ep.jwks_uri);
  if (!keys) keyCache.set(ep.jwks_uri, (keys = createRemoteJWKSet(new URL(ep.jwks_uri), { timeoutDuration: TIMEOUT_MS })));
  let payload;
  try {
    ({ payload } = await jwtVerify(body.id_token, keys, {
      // Google puts either form in the token; a test "Google" uses its own issuer exactly.
      issuer: ep.issuer === GOOGLE ? [GOOGLE, 'accounts.google.com'] : ep.issuer,
      audience: s.clientId,
      algorithms: ['RS256', 'ES256'],
    }));
  } catch {
    throw new GoogleSignInError('Google\'s answer could not be verified.');
  }
  if (payload.nonce !== input.nonce) throw new GoogleSignInError('The sign-in could not be verified. Start again.');
  if (typeof payload.sub !== 'string' || !payload.sub || payload.sub.length > 255) throw new GoogleSignInError('Google sent no account identifier.');
  if (typeof payload.email !== 'string' || !payload.email) throw new GoogleSignInError('Google sent no e-mail address.');
  // Only an address Google has verified can be trusted as belonging to the person.
  if (payload.email_verified !== true && payload.email_verified !== 'true') throw new GoogleSignInError('Your Google e-mail address is not verified.');
  if (s.hostedDomain && !(typeof payload.hd === 'string' && payload.hd.toLowerCase() === s.hostedDomain.toLowerCase())) {
    throw new GoogleSignInError('Sign in with your college Google account. Accounts from other providers are not accepted.');
  }
  return { sub: payload.sub, email: payload.email, name: typeof payload.name === 'string' ? payload.name : undefined };
}
