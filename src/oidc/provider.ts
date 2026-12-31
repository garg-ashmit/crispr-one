import Provider, { errors, interactionPolicy } from 'oidc-provider';
import { DEFAULT_SESSIONS, type SessionPolicy } from '../sessionPolicy.js';
import { LEDGER_AUDIENCE, LEDGER_SCOPES } from '../ledger/api.js';
import type { Redis } from 'ioredis';
import type { Pool } from 'pg';
import { valkeyAdapter } from './adapter.js';

// Must be an absolute URI (resource indicators). This is the "aud" of access tokens issued to people.
export const RESOURCE = 'urn:crisper:api';
export const PORTAL_CLIENT = 'crisper-portal';
/** Backend API tokens of rental-service: aud urn:crisper:rental, scope rental:backend, only for this one client. */
export const RENTAL_AUDIENCE = 'urn:crisper:rental';
export const RENTAL_SCOPE = 'rental:backend';
export const RENTAL_CLIENT = 'rental-service';

export interface ProviderOptions {
  issuer: string;
  jwks: { keys: object[] };
  cookieKeys: string[];
  valkey: Redis;
  /** Read pool on crisper_identity (users). */
  identity: Pool;
  /** Redirect and logout URIs of the first-party portal. */
  portalBase: string;
  /** Extra first-party test clients for other apps (dev only). */
  devClients: boolean;
  /** First-party apps registered by configuration (OIDC_CLIENTS). */
  extraClients?: { client_id: string; redirect_uris: string[]; post_logout_redirect_uris?: string[]; native?: boolean; client_secret?: string; scope?: string }[];
  /** Services that call the ledger with client credentials (id, secret, the scopes each may use). */
  serviceClients?: { client_id: string; client_secret: string; scopes: string[] }[];
  /** Session settings: STAFF_ABSOLUTE_DAYS caps a staff refresh-token family and single sign-on into other apps. */
  sessions?: SessionPolicy;
}

const DAY = 24 * 3600;

/**
 * Standard, certified flows only: authorization code + PKCE (S256), no implicit, refresh rotation with reuse detection
 * (the library's own), JWT access tokens through resource indicators. No custom token or session logic.
 */
export function createProvider(o: ProviderOptions): Provider {
  const pub = (id: string, redirect: string[], extra: object = {}) => ({
    client_id: id,
    token_endpoint_auth_method: 'none',
    application_type: 'web',
    grant_types: ['authorization_code', 'refresh_token'],
    response_types: ['code'],
    redirect_uris: redirect,
    id_token_signed_response_alg: 'ES256',
    ...extra,
  });
  const clients = [
    pub(PORTAL_CLIENT, [`${o.portalBase}/auth/callback`], { post_logout_redirect_uris: [`${o.portalBase}/`] }),
    ...(o.devClients
      ? [pub('dev-client', ['http://localhost:3000/callback', 'http://localhost:3001/callback'], { post_logout_redirect_uris: ['http://localhost:3000/'] })]
      : []),
    ...(o.extraClients ?? []).map((c) =>
      pub(c.client_id, c.redirect_uris, {
        ...(c.post_logout_redirect_uris ? { post_logout_redirect_uris: c.post_logout_redirect_uris } : {}),
        // RFC 8252 loopback clients (desktop apps): any port on 127.0.0.1 matches
        ...(c.native ? { application_type: 'native' } : {}),
        // server-side apps keep a secret; PKCE is still required
        // the scopes this app may ask for (default: all the provider knows); an app that does not need offline_access is not given it
        ...(c.scope ? { scope: c.scope } : {}),
        ...(c.client_secret ? { token_endpoint_auth_method: 'client_secret_basic', client_secret: c.client_secret } : {}),
      }),
    ),
    ...(o.serviceClients ?? []).map((c) => ({
      client_id: c.client_id,
      client_secret: c.client_secret,
      token_endpoint_auth_method: 'client_secret_basic',
      grant_types: ['client_credentials'],
      id_token_signed_response_alg: 'ES256',
      response_types: [],
      redirect_uris: [],
      scope: c.scopes.join(' '),
    })),
  ];
  const isService = (client: { grantTypeAllowed?: (g: string) => boolean } | undefined): boolean => !!client?.grantTypeAllowed?.('client_credentials');

  // Single sign-on must not outlive the cap either: once a moderator's or admin's sign-in is older than STAFF_ABSOLUTE_DAYS, any app asking for a login
  // sends them through the sign-in again (second step included) instead of being answered silently from the provider session.
  const staffAbs = (o.sessions ?? DEFAULT_SESSIONS).staffAbsoluteDays * DAY;
  const staffPolicy = interactionPolicy.base();
  staffPolicy.get('login')!.checks.add(
    new interactionPolicy.Check('staff_sign_in_too_old', 'Moderators and admins sign in again after a fixed time', async (ctx: { oidc: { session?: { accountId?: string; past: (s: number) => boolean }; result?: { login?: unknown } } }) => {
      const s = ctx.oidc.session;
      if (!s?.accountId || ctx.oidc.result?.login || !s.past(staffAbs)) return interactionPolicy.Check.NO_NEED_TO_PROMPT;
      const acct = await loadUser(o.identity, s.accountId);
      return acct?.roles.some((r) => r === 'moderator' || r === 'admin') ? interactionPolicy.Check.REQUEST_PROMPT : interactionPolicy.Check.NO_NEED_TO_PROMPT;
    }) as never,
    1,
  );

  // An ADMIN's single sign-on is tied to the admin's portal sign-in: after it has ended (signed out, idle, 8 hours) or when it is older than the admin cap,
  // an app asking for a login sends the admin through the sign-in again, second step included. No silent login from an old provider session.
  const adminAbs = (o.sessions ?? DEFAULT_SESSIONS).adminAbsoluteHours * 3600;
  staffPolicy.get('login')!.checks.add(
    new interactionPolicy.Check('admin_sign_in_ended', 'An admin needs the portal sign-in that is still running', async (ctx: { oidc: { session?: { accountId?: string; past: (s: number) => boolean }; result?: { login?: unknown } } }) => {
      const s = ctx.oidc.session;
      if (!s?.accountId || ctx.oidc.result?.login) return interactionPolicy.Check.NO_NEED_TO_PROMPT;
      const acct = await loadUser(o.identity, s.accountId);
      if (!acct?.roles.includes('admin')) return interactionPolicy.Check.NO_NEED_TO_PROMPT;
      if (s.past(adminAbs)) return interactionPolicy.Check.REQUEST_PROMPT;
      for (const id of await o.valkey.smembers(`portal:user:${s.accountId}`)) if (await o.valkey.exists(`portal:session:${id}`)) return interactionPolicy.Check.NO_NEED_TO_PROMPT;
      return interactionPolicy.Check.REQUEST_PROMPT;
    }) as never,
    2,
  );

  const ownClients = new Set<string>([PORTAL_CLIENT, ...(o.devClients ? ['dev-client'] : []), ...(o.extraClients ?? []).map((c) => c.client_id)]);
  const provider = new Provider(o.issuer, {
    adapter: valkeyAdapter(o.valkey) as never,
    clients,
    jwks: o.jwks as never,
    cookies: { keys: o.cookieKeys },
    scopes: ['openid', 'profile', 'email', 'roles', 'offline_access', ...LEDGER_SCOPES, RENTAL_SCOPE],
    claims: {
      // The library's own defaults (keep them: replacing the object drops acr, amr, auth_time, iss and sid) plus ours.
      acr: null,
      amr: null,
      auth_time: null,
      iss: null,
      sid: null,
      // A claim only reaches the ID token if a requested scope maps to it, so the authentication-context claims ride on openid.
      openid: ['sub', 'sid', 'auth_time', 'acr', 'amr'],
      profile: ['name', 'real_name'],
      email: ['email', 'email_verified'],
      roles: ['roles'],
    },
    // Staff who used a second factor carry acr = this value (and amr). Declaring it makes the provider emit the acr claim.
    acrValues: ['urn:crisper:mfa'],
    pkce: { required: () => true },
    routes: {
      authorization: '/oidc/auth',
      token: '/oidc/token',
      jwks: '/oidc/jwks',
      userinfo: '/oidc/me',
      revocation: '/oidc/token/revocation',
      end_session: '/oidc/session/end',
      introspection: '/oidc/token/introspection',
      code_verification: '/oidc/device',
      device_authorization: '/oidc/device/auth',
      pushed_authorization_request: '/oidc/request',
      backchannel_authentication: '/oidc/backchannel',
    },
    interactions: { url: (_ctx: unknown, interaction: { uid: string }) => `/interaction/${interaction.uid}`, policy: staffPolicy },
    ttl: {
      AccessToken: 600, // 10 min
      ClientCredentials: 600,
      AuthorizationCode: 60,
      IdToken: 600,
      // People keep 90 days (renewed by each use: every use rotates the token and reuse revokes the family). A MODERATOR's or ADMIN's family ends STAFF_ABSOLUTE_DAYS
      // after its first token, which is issued by the sign-in that proved the second factor (iiat is kept through every rotation): use never extends it
      //. The role is read by findAccount, which runs before any refresh token is issued, and is left on the request.
      RefreshToken: (ctx: unknown, token: { iiat?: number }) => {
        if (!(ctx as { crisperStaff?: boolean } | undefined)?.crisperStaff) return 90 * DAY;
        const cap = (ctx as { crisperAdmin?: boolean } | undefined)?.crisperAdmin ? adminAbs : staffAbs; // an admin's family ends with the admin's sign-in cap
        const left = cap - (Math.floor(Date.now() / 1000) - (token.iiat ?? Math.floor(Date.now() / 1000)));
        return Math.max(1, Math.min(90 * DAY, left));
      },
      Session: 7 * DAY,
      Grant: 90 * DAY,
      Interaction: 3600,
    },
    features: {
      devInteractions: { enabled: false },
      resourceIndicators: {
        enabled: true,
        defaultResource: (_ctx: unknown, client: Parameters<typeof isService>[0] & { clientId?: string }) =>
          (isService(client) ? LEDGER_AUDIENCE : RESOURCE) as string,
        useGrantedResource: () => true,
        // People get tokens for the platform API, services get tokens for the ledger, and never the other way round.
        getResourceServerInfo: (_ctx: unknown, indicator: string, client: Parameters<typeof isService>[0] & { clientId?: string }) => {
          // The rental backend audience belongs to ONE client. Everyone else, people included, gets invalid_target.
          if (indicator === RENTAL_AUDIENCE) {
            if (isService(client) && client?.clientId === RENTAL_CLIENT) {
              return { scope: RENTAL_SCOPE, audience: RENTAL_AUDIENCE, accessTokenFormat: 'jwt', accessTokenTTL: 600, jwt: { sign: { alg: 'ES256' } } };
            }
            throw new errors.InvalidTarget();
          }
          if (indicator === LEDGER_AUDIENCE && isService(client)) {
            return { scope: LEDGER_SCOPES.join(' '), audience: LEDGER_AUDIENCE, accessTokenFormat: 'jwt', accessTokenTTL: 600, jwt: { sign: { alg: 'ES256' } } };
          }
          if (indicator === RESOURCE && !isService(client)) {
            return { scope: 'openid profile email roles offline_access', audience: RESOURCE, accessTokenFormat: 'jwt', accessTokenTTL: 600, jwt: { sign: { alg: 'ES256' } } };
          }
          throw new errors.InvalidTarget();
        },
      },
      clientCredentials: { enabled: true },
      revocation: { enabled: true },
    },
    extraTokenClaims: async (ctx: unknown, token: unknown) => {
      const accountId = (token as { accountId?: string }).accountId;
      if (!accountId) return undefined; // service clients: no person, no acr
      const acct = await loadUser(o.identity, accountId);
      if (!acct) return undefined;
      // acr and amr describe HOW THIS PERSON REALLY SIGNED IN. The access token itself does not store them, so they are read from the
      // authorization code or the refresh token it is being made from (a refresh copies them forward from the sign-in). Never from the role.
      const e = (ctx as { oidc?: { entities?: Record<string, { acr?: unknown; amr?: unknown } | undefined> } } | undefined)?.oidc?.entities;
      const from = e?.AuthorizationCode ?? e?.RefreshToken;
      const acr = typeof from?.acr === 'string' && from.acr ? from.acr : undefined;
      const amr = Array.isArray(from?.amr) && from.amr.every((x) => typeof x === 'string') ? (from.amr as string[]) : undefined;
      const authTime = typeof (from as { authTime?: unknown } | undefined)?.authTime === 'number' ? (from as { authTime: number }).authTime : undefined;
      return { email: acct.email, roles: acct.roles, ...(authTime ? { auth_time: authTime } : {}), ...(acr ? { acr } : {}), ...(amr?.length ? { amr } : {}) };
    },
    findAccount: async (ctx: unknown, id: string) => {
      const acct = await loadUser(o.identity, id);
      if (!acct) return undefined;
      // Left on the request for the refresh-token lifetime above (the token endpoint always calls findAccount before it issues a token).
      if (ctx && typeof ctx === 'object') { (ctx as { crisperStaff?: boolean; crisperAdmin?: boolean }).crisperStaff = acct.roles.some((r) => r === 'moderator' || r === 'admin'); (ctx as { crisperAdmin?: boolean }).crisperAdmin = acct.roles.includes('admin'); }
      // real_name (scope profile) only goes to our own clients, never to one we did not register ourselves.
      const own = ownClients.has((ctx as { oidc?: { client?: { clientId?: string } } } | undefined)?.oidc?.client?.clientId ?? '');
      return {
        accountId: id,
        claims: async () => ({ sub: id, name: acct.name, ...(own ? { real_name: acct.realName } : {}), email: acct.email, email_verified: true, roles: acct.roles }),
      };
    },
  } as never);
  provider.proxy = true;
  return provider;
}

interface User {
  name: string;
  realName: string;
  email: string;
  roles: string[];
}

export async function loadUser(pool: Pool, id: string): Promise<User | undefined> {
  if (!/^[0-9a-f-]{36}$/i.test(id)) return undefined;
  const { rows } = await pool.query<{ display_name: string; real_name: string | null; email: string; roles: string[] }>(
    `SELECT display_name, real_name, email, roles FROM users WHERE id = $1 AND status = 'active'`,
    [id],
  );
  return rows[0] ? { name: rows[0].display_name, realName: rows[0].real_name ?? rows[0].display_name, email: String(rows[0].email), roles: rows[0].roles } : undefined;
}
