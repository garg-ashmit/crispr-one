import { parseExportSources } from './web/exportApps.js';
export interface Config {
  port: number;
  internalPort: number;
  logLevel: string;
  /** crisper_identity */
  databaseUrl: string;
  databaseReadUrl: string;
  /** crisper_ledger */
  ledgerDatabaseUrl: string;
  ledgerDatabaseReadUrl: string;
  /** Unset in dev without a broker: events then stay in the outbox until a relay can publish them. */
  amqpUrl: string | undefined;
  /** AMQP_SELF_CREATE=1: the app makes its own exchanges (laptop only). Off on every real address: the platform script makes them. */
  amqpSelfCreate: boolean;
  outboxRetentionDays: number;
  /** The issuer comes only from the environment and is never hard-coded. */
  issuer: string;
  valkeyUrl: string;
  oidcJwks: { keys: object[] };
  cookieKeys: string[];
  devFakeLogin: boolean;
  devSeed: boolean;
  /** Source addresses (CIDR) that may use the passwordless dev sign-in. Everyone else sees the normal sign-in only. */
  devLoginAllow: string[];
  /** SHARED_ADDRESSES: addresses that many people come through (AuthBahn's tunnel). Sign-in limits are per attempt and per account there, not per address. */
  sharedAddresses: string[];
  /** Apps asked for "Download my data" (EXPORT_SOURCES, a list of app=address). */
  exportSources: import('./web/exportApps.js').ExportSource[];
  /** Which proxies' X-Forwarded-* headers to trust. false = none (direct exposure): the peer address is the socket address. */
  trustProxy: boolean | string[];
  /** Roles that stand outside the token system. */
  tokenExemptRoles: string[];
  /** SMTP for the two transactional e-mails. Unset: e-mail is off. */
  mail: MailSettings | undefined;
  /** Google sign-in client. Unset: the sign-in page says Google sign-in is not switched on. */
  google: GoogleSettings | undefined;
  /** Seals second-factor secrets (MFA_ENCRYPTION_KEY, base64 of 32 bytes). Unset: staff cannot enrol or sign in (the portal refuses them: fail closed). */
  mfaKey: Buffer | undefined;
  /** Object storage for profile photos. Unset: photo upload is switched off. */
  s3: S3Settings | undefined;
  /** First segment of object keys (dev, staging, production). */
  envName: string;
  /** Extra first-party clients (public, PKCE) registered by configuration, e.g. AuthBahn. */
  extraClients: ExtraClient[];
  /** Services that call the ledger API with client credentials. */
  serviceClients: ServiceClient[];
  /** Session lifetimes and browser limits (STAFF_IDLE_HOURS, STAFF_ABSOLUTE_DAYS, ...). */
  sessions: SessionPolicy;
}

import { selfCreate } from './selfCreate.js';
import type { S3Settings } from './storage/store.js';
import type { GoogleSettings } from './web/google.js';
import { parseKey } from './auth/seal.js';
import { mailSettings, type MailSettings } from './mail/mailer.js';
import { parseAllowList } from './web/net.js';
import { parseSessionPolicy, type SessionPolicy } from './sessionPolicy.js';
import { RENTAL_CLIENT, RENTAL_SCOPE } from './oidc/provider.js';

export interface ExtraClient {
  client_id: string;
  redirect_uris: string[];
  post_logout_redirect_uris?: string[];
  /** RFC 8252 loopback client (desktop app): any port on 127.0.0.1 is accepted. */
  native?: boolean;
  /** Present for server-side apps (confidential client). */
  client_secret?: string;
  /** Scopes this client may ask for (space separated). Unset: all. */
  scope?: string;
}

export interface ServiceClient {
  client_id: string;
  client_secret: string;
  scopes: string[];
}

function need(env: NodeJS.ProcessEnv, name: string): string {
  const v = env[name];
  if (!v) throw new Error(`${name} is required`);
  return v;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const databaseUrl = need(env, 'DATABASE_URL');
  const ledgerDatabaseUrl = need(env, 'LEDGER_DATABASE_URL');
  const devFakeLogin = env.DEV_FAKE_LOGIN === '1';
  // Safety: the passwordless dummy-user login must never run behind a real address.
  if ((devFakeLogin || env.DEV_SEED === '1') && !/^http:\/\/localhost(:\d+)?$/.test(need(env, 'OIDC_ISSUER'))) {
    throw new Error('DEV_FAKE_LOGIN and DEV_SEED are only allowed with an http://localhost issuer');
  }
  const devLoginAllow = (env.DEV_LOGIN_ALLOW ?? '127.0.0.1/32,::1/128').split(',').map((x) => x.trim()).filter(Boolean);
  parseAllowList(devLoginAllow); // fail at start-up on a typo
  const sharedAddresses = (env.SHARED_ADDRESSES ?? '').split(',').map((x) => x.trim()).filter(Boolean);
  parseAllowList(sharedAddresses); // a typo stops the start instead of silently loosening or tightening limits
  return {
    port: Number(env.PORT ?? 8080),
    internalPort: Number(env.INTERNAL_PORT ?? 8081),
    logLevel: env.LOG_LEVEL ?? 'info',
    databaseUrl,
    databaseReadUrl: env.DATABASE_READ_URL ?? databaseUrl,
    ledgerDatabaseUrl,
    ledgerDatabaseReadUrl: env.LEDGER_DATABASE_READ_URL ?? ledgerDatabaseUrl,
    amqpUrl: env.AMQP_URL || undefined,
    amqpSelfCreate: selfCreate(env, 'AMQP_SELF_CREATE'),
    outboxRetentionDays: Number(env.OUTBOX_RETENTION_DAYS ?? 14),
    issuer: need(env, 'OIDC_ISSUER').replace(/\/$/, ''),
    valkeyUrl: need(env, 'VALKEY_URL'),
    oidcJwks: JSON.parse(need(env, 'OIDC_JWKS')) as { keys: object[] },
    cookieKeys: need(env, 'OIDC_COOKIE_KEYS').split(','),
    devFakeLogin,
    devSeed: env.DEV_SEED === '1',
    devLoginAllow,
    sharedAddresses,
    exportSources: parseExportSources(env.EXPORT_SOURCES),
    trustProxy: env.TRUST_PROXY ? env.TRUST_PROXY.split(',').map((x) => x.trim()).filter(Boolean) : false,
    tokenExemptRoles: (env.TOKEN_EXEMPT_ROLES ?? 'teacher').split(',').map((r) => r.trim()).filter(Boolean),
    ...checkedClients(parseClients(env.OIDC_CLIENTS), parseServiceClients(env.SERVICE_CLIENTS)),
    sessions: parseSessionPolicy(env),
    envName: env.ENV_NAME ?? 'dev',
    mail: mailSettings(env),
    mfaKey: env.MFA_ENCRYPTION_KEY ? parseKey(env.MFA_ENCRYPTION_KEY) : undefined, // an empty value (compose passes unset settings as '') means not configured
    google: googleSettings(env, need(env, 'OIDC_ISSUER').replace(/\/$/, '')),
    s3: env.S3_ENDPOINT
      ? { endpoint: env.S3_ENDPOINT, region: env.S3_REGION ?? 'garage', accessKey: need(env, 'S3_ACCESS_KEY'), secretKey: need(env, 'S3_SECRET_KEY'), bucket: need(env, 'S3_BUCKET'), forcePathStyle: env.S3_FORCE_PATH_STYLE !== 'false' }
      : undefined,
  };
}

const PERSON_SCOPES = ['openid', 'profile', 'email', 'roles', 'offline_access'];

/** OIDC_CLIENTS='[{"client_id":"authbahn","redirect_uris":["https://.../callback"]}]'. Public clients only, PKCE always. */
function parseClients(raw: string | undefined): ExtraClient[] {
  if (!raw) return [];
  const list = JSON.parse(raw) as ExtraClient[];
  for (const c of list) {
    if (!/^[a-z0-9][a-z0-9-]{1,40}$/.test(c.client_id) || !c.redirect_uris?.length) throw new Error(`OIDC_CLIENTS: bad client ${JSON.stringify(c.client_id)}`);
    if (c.client_secret !== undefined && c.client_secret.length < 32) throw new Error(`OIDC_CLIENTS: secret of ${c.client_id} is too short`);
    if (c.scope !== undefined && (typeof c.scope !== 'string' || !c.scope.split(' ').every((x) => PERSON_SCOPES.includes(x)))) throw new Error(`OIDC_CLIENTS: bad scope for ${c.client_id}`);
    for (const u of [...c.redirect_uris, ...(c.post_logout_redirect_uris ?? [])]) if (!/^https?:\/\/[^\s#]+$/.test(u)) throw new Error(`OIDC_CLIENTS: bad URL ${u}`);
  }
  return list;
}

/** One name, one client: the same client_id twice (in one list or across sign-in and service clients) is refused here with a clear message, instead of the provider failing later. */
function checkedClients(extraClients: ExtraClient[], serviceClients: ServiceClient[]): { extraClients: ExtraClient[]; serviceClients: ServiceClient[] } {
  const seen = new Map<string, string>();
  for (const [list, names] of [['OIDC_CLIENTS', extraClients], ['SERVICE_CLIENTS', serviceClients]] as const) {
    for (const c of names) {
      const before = seen.get(c.client_id);
      if (before) throw new Error(`client "${c.client_id}" is listed twice (${before} and ${list}): every client name must be used once. A sign-in client and a service client need different names (e.g. content-portal and content-portal-ledger)`);
      seen.set(c.client_id, list);
    }
  }
  return { extraClients, serviceClients };
}

const LEDGER_SCOPES = ['ledger:earn', 'ledger:spend', 'ledger:read', 'ledger:hold'];

/** SERVICE_CLIENTS='[{"client_id":"authbahn","client_secret":"<32+ chars>","scopes":["ledger:earn","ledger:spend","ledger:read"]}]' */
function parseServiceClients(raw: string | undefined): ServiceClient[] {
  if (!raw) return [];
  const list = JSON.parse(raw) as ServiceClient[];
  for (const c of list) {
    if (!/^[a-z0-9][a-z0-9-]{1,40}$/.test(c.client_id)) throw new Error(`SERVICE_CLIENTS: bad client ${JSON.stringify(c.client_id)}`);
    if (typeof c.client_secret !== 'string' || c.client_secret.length < 32) throw new Error(`SERVICE_CLIENTS: secret of ${c.client_id} must be at least 32 characters`);
    // rental:backend (aud urn:crisper:rental) is allowed for rental-service only; everything else must be a ledger scope
    const known = (x: string): boolean => LEDGER_SCOPES.includes(x) || (x === RENTAL_SCOPE && c.client_id === RENTAL_CLIENT);
    if (!c.scopes?.length || c.scopes.some((x) => !known(x))) throw new Error(`SERVICE_CLIENTS: bad scopes for ${c.client_id}`);
  }
  return list;
}

/** GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET (both or neither), optionally GOOGLE_REDIRECT_URI (default <issuer>/auth/google/callback) and GOOGLE_HOSTED_DOMAIN. */
function googleSettings(env: NodeJS.ProcessEnv, issuer: string): GoogleSettings | undefined {
  if (!env.GOOGLE_CLIENT_ID && !env.GOOGLE_CLIENT_SECRET) return undefined;
  if (!env.GOOGLE_CLIENT_ID || !env.GOOGLE_CLIENT_SECRET) throw new Error('GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET must be set together');
  // compose passes unset optional settings as empty strings: empty means "not set"
  const redirectUri = env.GOOGLE_REDIRECT_URI || `${issuer}/auth/google/callback`;
  // Google only accepts https redirect addresses, plus plain http for localhost (development).
  if (!/^https:\/\/[^\s#]+$/.test(redirectUri) && !/^http:\/\/localhost(:\d+)?\/[^\s#]*$/.test(redirectUri)) throw new Error('GOOGLE_REDIRECT_URI must be https, or http://localhost for development');
  const hostedDomain = env.GOOGLE_HOSTED_DOMAIN?.trim().toLowerCase() || undefined;
  if (hostedDomain && !/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/.test(hostedDomain)) throw new Error('GOOGLE_HOSTED_DOMAIN must be a domain name such as example.edu');
  return { clientId: env.GOOGLE_CLIENT_ID, clientSecret: env.GOOGLE_CLIENT_SECRET, redirectUri, ...(hostedDomain ? { hostedDomain } : {}) };
}
