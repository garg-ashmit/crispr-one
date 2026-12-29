import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createHash, randomBytes } from 'node:crypto';
import { Redis } from 'ioredis';
import type { FastifyInstance } from 'fastify';
import type { Pool } from 'pg';
import { freshDb, pinTestRules } from './helpers.js';
import { buildApp } from '../src/app.js';
import { createProvider, RESOURCE } from '../src/oidc/provider.js';
import { registerWeb } from '../src/web/portal.js';
import { registerInboxApi } from '../src/inbox/api.js';
import { generateSecrets } from '../src/keygen.js';
import { DEV_USERS, seedDevData } from '../src/seed.js';
import { Browser, ISSUER } from './browser.js';

// Campus Git (Forgejo) asks /oidc/me with its access token. That token must work there and NOWHERE else.
const SECRET = 'g'.repeat(40);
const CB = 'https://git.example/user/oauth2/crisper-one/callback';
let identity: Pool, ledger: Pool, valkey: Redis, app: FastifyInstance, dropI: () => Promise<void>, dropL: () => Promise<void>;

beforeAll(async () => {
  ({ pool: identity, drop: dropI } = await freshDb('identity'));
  ({ pool: ledger, drop: dropL } = await freshDb('ledger'));
  await pinTestRules(ledger);
  valkey = new Redis(process.env.TEST_VALKEY_URL ?? 'redis://localhost:63799/0');
  await seedDevData(identity, ledger);
  const s = await generateSecrets();
  const provider = createProvider({
    issuer: ISSUER, jwks: s.jwks, cookieKeys: s.cookieKeys, valkey, identity, portalBase: ISSUER, devClients: true,
    extraClients: [{ client_id: 'campus-git', redirect_uris: [CB], client_secret: SECRET, scope: 'openid profile email roles' }],
  });
  app = buildApp('public', {
    logLevel: 'silent', checks: {},
    web: (x) => registerWeb(x, { issuer: ISSUER, identity, ledger, valkey, provider, devFakeLogin: true, tokenExemptRoles: ['teacher'] }),
    publicApi: (x) => registerInboxApi(x, { identity, jwks: s.jwks, issuer: ISSUER }),
  });
  await app.ready();
});
afterAll(async () => {
  await app.close();
  valkey.disconnect();
  await dropI();
  await dropL();
});

const pkce = () => {
  const verifier = randomBytes(40).toString('base64url');
  return { verifier, challenge: createHash('sha256').update(verifier).digest('base64url') };
};

/** The code flow as Forgejo does it: the client authenticates with its secret, and (like Forgejo) sends no resource. */
async function flow(client: 'campus-git' | 'dev-client', userId: string, extra: Record<string, string> = {}, scope = 'openid profile email roles') {
  const b = new Browser(app);
  const { verifier, challenge } = pkce();
  const redirect = client === 'campus-git' ? CB : 'http://localhost:3000/callback';
  const q = new URLSearchParams({ client_id: client, response_type: 'code', scope, redirect_uri: redirect, state: 's', code_challenge: challenge, code_challenge_method: 'S256', ...extra });
  const page = await b.go(`/oidc/auth?${q}`, redirect);
  if (page.location) return { b, rejected: page }; // sent back to the app (with an error)
  if (page.res.statusCode !== 200) return { b, rejected: page };
  const uid = /\/interaction\/([^/"]+)\/dev-login/.exec(page.res.body)![1]!;
  const post = await b.req('POST', `/interaction/${uid}/dev-login`, { userId });
  const done = await b.follow(post, redirect);
  const code = new URL(done.location!).searchParams.get('code')!;
  const headers: Record<string, string> = client === 'campus-git' ? { authorization: `Basic ${Buffer.from(`campus-git:${SECRET}`).toString('base64')}` } : {};
  const t = await b.req('POST', '/oidc/token', { grant_type: 'authorization_code', code, redirect_uri: redirect, code_verifier: verifier, ...(client === 'dev-client' ? { client_id: client } : {}) }, headers);
  return { b, t, rejected: undefined };
}
const isJwt = (v: string) => /^[\w-]+\.[\w-]+\.[\w-]+$/.test(v);
const inbox = (token: string) => app.inject({ method: 'GET', url: '/v1/inbox/unread-count', headers: { authorization: `Bearer ${token}` } });
const me = (b: Browser, token: string) => b.req('GET', '/oidc/me', undefined, { authorization: `Bearer ${token}` });
const MOD = DEV_USERS[2];

describe('Campus Git sign-in', () => {
  it('Forgejo can read /oidc/me with its token: sub, name, e-mail and roles', async () => {
    const { b, t } = await flow('campus-git', MOD.id);
    expect(t!.statusCode, t!.body).toBe(200);
    const token = t!.json().access_token as string;
    const r = await me(b, token);
    expect(r.statusCode, r.body).toBe(200);
    expect(r.json()).toMatchObject({ sub: MOD.id, email: MOD.email, name: MOD.name, roles: ['moderator'] });
    expect(t!.json().id_token).toBeTruthy();
  });

  it('that token is plain: no audience, not a JWT any API could verify', async () => {
    const { t } = await flow('campus-git', MOD.id);
    const token = t!.json().access_token as string;
    expect(isJwt(token)).toBe(false);
  });

  it('that token does not work at another API (the unread-count API refuses it)', async () => {
    const { t } = await flow('campus-git', MOD.id);
    const r = await inbox(t!.json().access_token as string);
    expect(r.statusCode).toBe(401);
  });

  it('Campus Git cannot ask for the platform audience (or any other): invalid_target', async () => {
    const r = await flow('campus-git', MOD.id, { resource: RESOURCE });
    expect(r.rejected, 'the authorization request must be refused').toBeTruthy();
    const loc = r.rejected!.location ?? r.rejected!.res.headers.location ?? r.rejected!.res.body;
    expect(String(loc)).toMatch(/invalid_target/);
    const other = await flow('campus-git', MOD.id, { resource: 'urn:crisper:ledger' });
    expect(String(other.rejected?.location ?? other.rejected?.res.headers.location ?? other.rejected?.res.body)).toMatch(/invalid_target/);
  });

  it('Campus Git gets no refresh token and cannot ask for offline_access (not needed)', async () => {
    const r = await flow('campus-git', MOD.id, {}, 'openid profile email roles offline_access');
    if (r.rejected) return; // refused outright is fine
    expect(r.t!.json().refresh_token).toBeUndefined();
  });

  it('everybody else is unchanged: a normal app still gets a JWT for the platform API, and the API accepts it', async () => {
    const { t } = await flow('dev-client', MOD.id);
    const token = t!.json().access_token as string;
    expect(isJwt(token)).toBe(true);
    expect((await inbox(token)).statusCode).toBe(200);
  });
});

describe('a public app with the standard scopes', () => {
  it('cannot ask for offline_access unless it was given it', async () => {
    const s = await generateSecrets();
    const provider = createProvider({ issuer: ISSUER, jwks: s.jwks, cookieKeys: s.cookieKeys, valkey, identity, portalBase: ISSUER, devClients: false, extraClients: [{ client_id: 'techpulse', redirect_uris: ['https://news.example/auth/callback'], scope: 'openid profile email roles' }] });
    const a = buildApp('public', { logLevel: 'silent', checks: {}, web: (x) => registerWeb(x, { issuer: ISSUER, identity, ledger, valkey, provider, devFakeLogin: true, tokenExemptRoles: ['teacher'] }) });
    await a.ready();
    const b = new Browser(a);
    const q = (scope: string) => new URLSearchParams({ client_id: 'techpulse', response_type: 'code', scope, redirect_uri: 'https://news.example/auth/callback', state: 's', code_challenge: pkce().challenge, code_challenge_method: 'S256', prompt: 'consent' });
    const bad = await b.go(`/oidc/auth?${q('openid profile email roles offline_access')}`, 'https://news.example/');
    expect(String(bad.location ?? bad.res.body)).toMatch(/invalid_scope/);
    const ok = await b.go(`/oidc/auth?${q('openid profile email roles')}`, 'https://news.example/');
    expect(ok.res.statusCode).toBe(200); // the sign-in page
    await a.close();
  });
});

describe('techpulse keeps a refresh token (the one app that proved it needs it)', () => {
  it('with offline_access it gets a refresh token and can use it; the same client without the scope in its list could not', async () => {
    const s = await generateSecrets();
    const CBT = 'https://news.example/auth/callback';
    const provider = createProvider({ issuer: ISSUER, jwks: s.jwks, cookieKeys: s.cookieKeys, valkey, identity, portalBase: ISSUER, devClients: false, extraClients: [{ client_id: 'techpulse', redirect_uris: [CBT], post_logout_redirect_uris: ['https://news.example/'], scope: 'openid profile email roles offline_access' }] });
    const a = buildApp('public', { logLevel: 'silent', checks: {}, web: (x) => registerWeb(x, { issuer: ISSUER, identity, ledger, valkey, provider, devFakeLogin: true, tokenExemptRoles: ['teacher'] }) });
    await a.ready();
    const b = new Browser(a);
    const { verifier, challenge } = pkce();
    const q = new URLSearchParams({ client_id: 'techpulse', response_type: 'code', scope: 'openid profile email roles offline_access', redirect_uri: CBT, state: 's', code_challenge: challenge, code_challenge_method: 'S256', prompt: 'consent' });
    const page = await b.go(`/oidc/auth?${q}`, CBT);
    expect(page.res.statusCode).toBe(200);
    const uid = /\/interaction\/([^/"]+)\/dev-login/.exec(page.res.body)![1]!;
    const done = await b.follow(await b.req('POST', `/interaction/${uid}/dev-login`, { userId: MOD.id }), CBT);
    const code = new URL(done.location!).searchParams.get('code')!;
    const t = await b.req('POST', '/oidc/token', { grant_type: 'authorization_code', code, redirect_uri: CBT, code_verifier: verifier, client_id: 'techpulse' });
    expect(t.statusCode, t.body).toBe(200);
    const rt = t.json().refresh_token as string;
    expect(rt).toBeTruthy();
    const r = await b.req('POST', '/oidc/token', { grant_type: 'refresh_token', refresh_token: rt, client_id: 'techpulse' });
    expect(r.statusCode, r.body).toBe(200);
    expect(r.json().access_token).toBeTruthy();
    await a.close();
  });
});
