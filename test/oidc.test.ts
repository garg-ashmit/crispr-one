import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createHash, randomBytes } from 'node:crypto';
import { DEFAULT_SESSIONS, lifetimesOf, maxSessionsOf, parseSessionPolicy } from '../src/sessionPolicy.js';
import { Redis } from 'ioredis';
import { createLocalJWKSet, decodeJwt, jwtVerify } from 'jose';
import type { FastifyInstance } from 'fastify';
import type { Pool } from 'pg';
import { freshDb, pinTestRules } from './helpers.js';
import { buildApp } from '../src/app.js';
import { createProvider, RESOURCE } from '../src/oidc/provider.js';
import { registerWeb } from '../src/web/portal.js';
import { generateSecrets } from '../src/keygen.js';
import { DEV_USERS, seedDevData } from '../src/seed.js';
import { loadConfig } from '../src/config.js';
import { Browser, ISSUER } from './browser.js';
import sharp from 'sharp';
import { MemoryStore } from '../src/storage/store.js';
import { processAvatar } from '../src/web/avatar.js';
import { ipAllowed, parseAllowList } from '../src/web/net.js';

const VALKEY = process.env.TEST_VALKEY_URL ?? 'redis://localhost:63799/0';

let identity: Pool, ledger: Pool, valkey: Redis, app: FastifyInstance, dropI: () => Promise<void>, dropL: () => Promise<void>;
let jwks: { keys: object[] };
const store = new MemoryStore();
// AuthBahn's clients exactly as the AuthBahn chat specified them (AUTHBAHN_REQUIREMENTS.txt, A2)
const WEB_SECRET = 'w'.repeat(40);
const EXT_REDIRECT = 'https://abcdefghijklmnopabcdefghijklmnop.chromiumapp.org/cb';
const AUTHBAHN_CLIENTS = [
  { client_id: 'authbahn-extension', redirect_uris: [EXT_REDIRECT] },
  { client_id: 'authbahn-agent', redirect_uris: ['http://127.0.0.1/callback'], native: true },
  { client_id: 'authbahn-web', redirect_uris: ['http://192.0.2.84:8090/portal/callback', 'https://authbahn.example.org/portal/callback'], post_logout_redirect_uris: ['http://192.0.2.84:8090/portal/signin'], client_secret: WEB_SECRET },
];

async function makeApp(devFakeLogin: boolean, withStore = true, devLoginAllow?: string[]): Promise<FastifyInstance> {
  const secrets = await generateSecrets();
  jwks = secrets.jwks;
  const provider = createProvider({ issuer: ISSUER, jwks, cookieKeys: secrets.cookieKeys, valkey, identity, portalBase: ISSUER, devClients: true, extraClients: AUTHBAHN_CLIENTS });
  const a = buildApp('public', { logLevel: 'silent', checks: {}, web: (x) => registerWeb(x, { issuer: ISSUER, identity, ledger, valkey, provider, devFakeLogin, ...(devLoginAllow ? { devLoginAllow } : {}), tokenExemptRoles: ['teacher'], ...(withStore ? { store, envName: 'dev' } : {}) }) });
  await a.ready();
  return a;
}

beforeAll(async () => {
  ({ pool: identity, drop: dropI } = await freshDb('identity'));
  ({ pool: ledger, drop: dropL } = await freshDb('ledger'));
  await pinTestRules(ledger);
  valkey = new Redis(VALKEY);
  await seedDevData(identity, ledger);
  await seedDevData(identity, ledger); // idempotent
  app = await makeApp(true);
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

/** Full authorization-code flow for the dev client as the given dummy user; returns the code. */
async function codeFlow(b: Browser, userId: string, scope = 'openid profile email roles offline_access') {
  const { verifier, challenge } = pkce();
  const q = new URLSearchParams({ client_id: 'dev-client', response_type: 'code', scope, redirect_uri: 'http://localhost:3000/callback', state: 's1', nonce: 'n1', code_challenge: challenge, code_challenge_method: 'S256', prompt: 'consent' }); // offline_access needs prompt=consent
  const page = await b.go(`/oidc/auth?${q}`);
  expect(page.res.statusCode).toBe(200);
  const uid = /\/interaction\/([^/"]+)\/dev-login/.exec(page.res.body)![1]!;
  const post = await b.req('POST', `/interaction/${uid}/dev-login`, { userId });
  const done = await b.follow(post, 'http://localhost:3000/callback');
  const loc = new URL(done.location!);
  expect(loc.searchParams.get('state')).toBe('s1');
  return { code: loc.searchParams.get('code')!, verifier };
}

const token = (b: Browser, form: Record<string, string>) => b.req('POST', '/oidc/token', { client_id: 'dev-client', ...form });

describe('provider basics', () => {
  it('publishes discovery and JWKS, S256 only', async () => {
    const d = (await app.inject({ url: '/.well-known/openid-configuration', headers: { host: 'localhost:18080' } })).json();
    expect(d.issuer).toBe(ISSUER);
    expect(d.code_challenge_methods_supported).toEqual(['S256']);
    expect(d.jwks_uri).toBe(`${ISSUER}/oidc/jwks`);
    const keys = (await app.inject('/oidc/jwks')).json().keys;
    expect(keys[0]).toMatchObject({ kty: 'EC', alg: 'ES256', use: 'sig' });
    expect(keys[0].d).toBeUndefined(); // the private part never leaves
  });

  it('requires PKCE and refuses the implicit flow', async () => {
    const b = new Browser(app);
    const base = { client_id: 'dev-client', redirect_uri: 'http://localhost:3000/callback', scope: 'openid', state: 'x', nonce: 'y' };
    const noPkce = await b.req('GET', `/oidc/auth?${new URLSearchParams({ ...base, response_type: 'code' })}`);
    expect(noPkce.headers.location ?? noPkce.body).toMatch(/invalid_request|code_challenge/);
    const implicit = await b.req('GET', `/oidc/auth?${new URLSearchParams({ ...base, response_type: 'id_token', ...pkceParams() })}`);
    expect(`${implicit.headers.location ?? ''}${implicit.body}`).toMatch(/unsupported_response_type|invalid_request|error/);
    const plain = await b.req('GET', `/oidc/auth?${new URLSearchParams({ ...base, response_type: 'code', code_challenge: 'abc', code_challenge_method: 'plain' })}`);
    expect(`${plain.headers.location ?? ''}${plain.body}`).toMatch(/error/);
  });

  it('rejects an unregistered redirect_uri without redirecting to it', async () => {
    const b = new Browser(app);
    const r = await b.req('GET', `/oidc/auth?${new URLSearchParams({ client_id: 'dev-client', redirect_uri: 'https://evil.example/cb', response_type: 'code', scope: 'openid', ...pkceParams() })}`);
    expect(r.headers.location ?? '').not.toContain('evil.example');
    expect(r.statusCode).toBeGreaterThanOrEqual(400);
  });
});
const pkceParams = () => ({ code_challenge: pkce().challenge, code_challenge_method: 'S256' });

describe('tokens for every category of dummy user', () => {
  for (const u of DEV_USERS) {
    const role = u.roles[0]!;
    it(`${role}: JWT access token, id token and claims`, async () => {
      const b = new Browser(app);
      const { code, verifier } = await codeFlow(b, u.id);
      const t = await token(b, { grant_type: 'authorization_code', code, redirect_uri: 'http://localhost:3000/callback', code_verifier: verifier });
      expect(t.statusCode).toBe(200);
      const tokens = t.json();
      const keys = createLocalJWKSet((await app.inject('/oidc/jwks')).json());

      const { payload: at, protectedHeader } = await jwtVerify(tokens.access_token, keys, { issuer: ISSUER, audience: RESOURCE });
      expect(protectedHeader.alg).toBe('ES256');
      expect(at).toMatchObject({ sub: u.id, email: u.email, roles: [...u.roles], aud: RESOURCE, iss: ISSUER });
      expect(at.exp! - at.iat!).toBe(600); // 10 minutes

      const { payload: id } = await jwtVerify(tokens.id_token, keys, { issuer: ISSUER, audience: 'dev-client' });
      expect(id).toMatchObject({ sub: u.id, name: u.name, email: u.email, email_verified: true, roles: [...u.roles], nonce: 'n1' });
      const staff = role === 'moderator';
      expect(id.acr).toBe(staff ? 'urn:crisper:mfa' : undefined);
      expect(id.amr).toEqual(staff ? ['otp'] : undefined);
      expect(tokens.refresh_token).toBeTruthy();
    });
  }

  describe('acr and amr in the ACCESS token (staff pages gate on them)', () => {
    const exchange = async (b: Browser, userId: string) => {
      const { code, verifier } = await codeFlow(b, userId);
      return (await token(b, { grant_type: 'authorization_code', code, redirect_uri: 'http://localhost:3000/callback', code_verifier: verifier })).json();
    };
    const claims = (t: { access_token: string }) => decodeJwt(t.access_token);
    const MOD = DEV_USERS[2].id, STUDENT = DEV_USERS[0].id;

    it('a moderator who proved a second factor: acr and amr of the real sign-in, from the code and again after every refresh', async () => {
      const b = new Browser(app);
      const t1 = await exchange(b, MOD);
      expect(claims(t1)).toMatchObject({ acr: 'urn:crisper:mfa', amr: ['otp'], roles: ['moderator'] });
      const t2 = (await token(b, { grant_type: 'refresh_token', refresh_token: t1.refresh_token })).json();
      expect(claims(t2)).toMatchObject({ acr: 'urn:crisper:mfa', amr: ['otp'] });
      const t3 = (await token(b, { grant_type: 'refresh_token', refresh_token: t2.refresh_token })).json();
      expect(claims(t3)).toMatchObject({ acr: 'urn:crisper:mfa', amr: ['otp'] });
    });
    it('a student carries no acr, also after a refresh', async () => {
      const b = new Browser(app);
      const t1 = await exchange(b, STUDENT);
      expect(claims(t1).acr).toBeUndefined();
      const t2 = (await token(b, { grant_type: 'refresh_token', refresh_token: t1.refresh_token })).json();
      expect(claims(t2).acr).toBeUndefined();
      expect(claims(t2).roles).toEqual(['student']);
    });
    it('never from the role: a person who signed in WITHOUT a second factor and is made moderator later still has no acr', async () => {
      const b = new Browser(app);
      const t1 = await exchange(b, STUDENT);
      await identity.query(`UPDATE users SET roles = '{moderator}' WHERE id = $1`, [STUDENT]);
      try {
        const t2 = (await token(b, { grant_type: 'refresh_token', refresh_token: t1.refresh_token })).json();
        expect(claims(t2).roles).toEqual(['moderator']);
        expect(claims(t2).acr).toBeUndefined();
        expect(claims(t2).amr).toBeUndefined();
      } finally {
        await identity.query(`UPDATE users SET roles = '{student}' WHERE id = $1`, [STUDENT]);
      }
    });
    it('the ID token and the access token say the same thing', async () => {
      const t = await exchange(new Browser(app), MOD);
      const id = decodeJwt(t.id_token);
      expect([claims(t).acr, claims(t).amr]).toEqual([id.acr, id.amr]);
    });
  });

  it('an authorization code works once, and only with its own verifier', async () => {
    const b = new Browser(app);
    const { code, verifier } = await codeFlow(b, DEV_USERS[0].id);
    const bad = await token(b, { grant_type: 'authorization_code', code, redirect_uri: 'http://localhost:3000/callback', code_verifier: randomBytes(40).toString('base64url') });
    expect(bad.statusCode).toBe(400);
    const b2 = new Browser(app);
    const f = await codeFlow(b2, DEV_USERS[0].id);
    expect((await token(b2, { grant_type: 'authorization_code', code: f.code, redirect_uri: 'http://localhost:3000/callback', code_verifier: f.verifier })).statusCode).toBe(200);
    expect((await token(b2, { grant_type: 'authorization_code', code: f.code, redirect_uri: 'http://localhost:3000/callback', code_verifier: f.verifier })).statusCode).toBe(400);
  });

  it('rotates refresh tokens and revokes the family when an old one is reused', async () => {
    const b = new Browser(app);
    const { code, verifier } = await codeFlow(b, DEV_USERS[0].id);
    const first = (await token(b, { grant_type: 'authorization_code', code, redirect_uri: 'http://localhost:3000/callback', code_verifier: verifier })).json();
    const r1 = await token(b, { grant_type: 'refresh_token', refresh_token: first.refresh_token });
    expect(r1.statusCode).toBe(200);
    const second = r1.json();
    expect(second.refresh_token).not.toBe(first.refresh_token);
    // replaying the OLD token is theft: refused, and the newest token dies with it
    expect((await token(b, { grant_type: 'refresh_token', refresh_token: first.refresh_token })).statusCode).toBe(400);
    expect((await token(b, { grant_type: 'refresh_token', refresh_token: second.refresh_token })).statusCode).toBe(400);
  });
});

describe('the portal, signed in through our own provider', () => {
  async function portalLogin(a: FastifyInstance, userId: string) {
    for (const id of await valkey.smembers(`portal:user:${userId}`)) await valkey.del(`portal:session:${id}`); // many tests sign the same dummy person in: start from none, the limit has its own tests
    await valkey.del(`portal:user:${userId}`);
    const b = new Browser(a);
    const start = await b.req('GET', '/auth/start');
    const page = await b.follow(start);
    const uid = /\/interaction\/([^/"]+)\/dev-login/.exec(page.res.body)![1]!;
    const post = await b.req('POST', `/interaction/${uid}/dev-login`, { userId });
    const home = await b.follow(post);
    return { b, home: home.res };
  }

  const APPS = { CONTENT_PORTAL_URL: 'https://course.example.org', RENTAL_URL: 'https://rent.example.org', CAMPUS_DROP_URL: 'https://drop.example.org', TECHPULSE_URL: 'https://tp.example.org', CAMPUS_GIT_URL: 'https://git.example.org', AUTHBAHN_WEB_URL: 'https://ab.example.org', MODERATOR_PORTAL_URL: 'https://mod.example.org' };
  beforeAll(() => { Object.assign(process.env, APPS); });
  afterAll(() => { for (const k of Object.keys(APPS)) delete process.env[k]; });

  const expected: Record<string, { balance: string | null; moderation: boolean }> = {
    student: { balance: '19', moderation: false },
    teacher: { balance: null, moderation: false }, // outside the token system
    moderator: { balance: '5', moderation: true },
  };
  for (const u of DEV_USERS) {
    const role = u.roles[0]!;
    it(`${role}: lands on the home page designed for them`, async () => {
      const { home } = await portalLogin(app, u.id);
      expect(home.statusCode).toBe(200);
      expect(home.body).toContain(`Welcome back, ${u.name}`);
      const e = expected[role]!;
      if (e.balance !== null) expect(home.body).toContain(`>${e.balance}<`);
      else expect(home.body).toContain('You are never limited by tokens');
      for (const t of ['Course portal', 'AuthBahn', 'Git', 'Rentals', 'Campus Drop', 'TechPulse']) expect(home.body).toContain(`<b>${t}</b>`);
      expect(home.body.includes('<b>Moderator portal</b>')).toBe(e.moderation); // staff only
      for (const t of ['Files', 'Game Lobbies']) expect(home.body).not.toContain(t); // no tile without a link ...
      expect(home.body).toContain('<b>Vanika</b>'); // ... except Vanika, which says "Coming soon" and is not a link
      expect(home.body).toContain('<div class="tile soon"');
    });
  }

  it('teachers are outside the token system everywhere', async () => {
    const { b, home } = await portalLogin(app, DEV_USERS[1].id);
    expect(home.body).not.toContain('href="/tokens"');
    expect((await b.req('GET', '/tokens')).headers.location).toBe('/');
    expect((await b.req('GET', '/account')).body).toContain('Where you are signed in');
    expect((await b.req('GET', '/docs')).body).not.toContain('href="/tokens"');
    const student = (await portalLogin(app, DEV_USERS[0].id)).home.body;
    expect(student).toContain('href="/tokens"');
  });

  it('shows identical top bar and footer on every signed-in page', async () => {
    const { b, home } = await portalLogin(app, DEV_USERS[0].id);
    const pages = [home.body, (await b.req('GET', '/tokens')).body, (await b.req('GET', '/account')).body, (await b.req('GET', '/docs')).body, (await b.req('GET', '/help')).body, (await b.req('GET', '/account/edit')).body];
    const bar = (h: string) => h.slice(h.indexOf('<body'), h.indexOf('<main')).replace(/ class="on" aria-current="page"/g, '').replace(/class="me on"/g, 'class="me"').replace(/value="[^"]*"/g, '').replace(/\s+/g, ' ');
    for (const p of pages) {
      expect(bar(p)).toBe(bar(pages[0]!));
      expect(p).toContain('href="/docs"');
      expect(p).toContain('id="menu"'); // the phone menu: works without a script (the address #menu opens it)
      expect(p).toContain('href="#menu"');
      const bb = p.slice(p.indexOf('class="bb"'), p.indexOf('</nav>', p.indexOf('class="bb"')));
      expect(bb).not.toContain('/docs'); // the bottom bar is Home, Tokens, Help, Account
      expect(bb.match(/<a /g)).toHaveLength(4);
      expect(bb).toContain('href="/account"');
      expect(p).toContain('Central Research Initiative and Student Public Relations');
      expect(p.match(/<footer/g)).toHaveLength(1);
    }
    expect(pages[0]).toMatch(/<a href="\/" class="on" aria-current="page">Home</); // the current page is marked
    expect(pages[1]).toMatch(/<a href="\/tokens" class="on" aria-current="page">Tokens</);
    expect(pages[2]).toContain('action="/logout"');
    // the account page has no Sign out at the bottom: the current browser's row has its own button
    expect(pages[2]).toContain('Sign out of this browser');
    expect(pages[2]).toMatch(/class="line place here"/);
    const acc = pages[2]!;
    expect(acc.slice(acc.lastIndexOf('</section>'), acc.indexOf('</main>'))).not.toContain('Sign out');
  });

  it('style sheets and scripts are revalidated (ETag, 304) so a phone never keeps an old one; the hidden file box cannot widen the page', async () => {
    const css = await app.inject({ method: 'GET', url: '/assets/app.css' });
    expect(css.headers['cache-control']).toBe('no-cache');
    const tag = String(css.headers.etag);
    expect(tag).toMatch(/^"[\w-]{22}"$/);
    expect((await app.inject({ method: 'GET', url: '/assets/app.css', headers: { 'if-none-match': tag } })).statusCode).toBe(304);
    const home = (await (await portalLogin(app, DEV_USERS[0].id)).b.req('GET', '/help')).body;
    expect(home).toMatch(/href="\/assets\/app\.css\?v=[0-9a-f]{10}"/); // a new release is a new address
    expect(home).toMatch(/src="\/assets\/ui\.js\?v=[0-9a-f]{10}"/);
    expect((await app.inject({ method: 'GET', url: '/assets/app.css?v=abc' })).statusCode).toBe(200);
    expect((await (await portalLogin(app, DEV_USERS[0].id)).b.req('GET', '/docs')).body).not.toContain('Apps running');
    expect(css.body).toMatch(/\.field input\.hide\{width:1px;/);
    expect((await app.inject({ method: 'GET', url: '/assets/logo-on-light.png' })).headers['cache-control']).toContain('max-age');
  });

  it('the Documentation page has the three finished pictures inline, the contents list names them, and nothing private', async () => {
    const { b } = await portalLogin(app, DEV_USERS[0].id);
    const d = (await b.req('GET', '/docs')).body;
    expect(d.match(/<svg /g)!.length).toBeGreaterThanOrEqual(3);
    for (const t of ['System design of Crispr One', 'How an app goes live', 'The server']) { expect(d).toContain(`<h2>${t}</h2>`); expect(d).toContain(`>${t}</a>`); }
    for (const t of ['Node.js and Fastify', 'PostgreSQL', 'Valkey (Redis-compatible)', 'Garage', 'RabbitMQ', 'ClamAV', 'Nginx']) expect(d).toContain(`<b>${t}</b>`);
    expect(d.match(/Swipe to see everything/g)).toHaveLength(3);
    expect(d).toContain('This machine has been up for');
    expect(d).not.toMatch(/How an app goes live<\/text>.*Docker 2|\b\d{1,3}(\.\d{1,3}){3}\b/);
  });

  it('builds the home tiles from the service_tiles table, so apps can be added later', async () => {
    await identity.query(`INSERT INTO service_tiles (slug, name, description, icon, url, status, sort_order) VALUES ('demo-app', 'Demo app', 'A connected app.', 'git', 'https://example.org/demo', 'live', 5)`);
    await identity.query(`INSERT INTO service_tiles (slug, name, description, status) VALUES ('secret-app', 'Secret app', 'Hidden.', 'hidden')`);
    await identity.query(`INSERT INTO service_tiles (slug, name, description, required_roles, url, status) VALUES ('staff-app', 'Staff app', 'Staff only.', '{moderator}', 'https://example.org/staff', 'live')`);
    const student = (await portalLogin(app, DEV_USERS[0].id)).home.body;
    expect(student).toContain('href="https://example.org/demo"');
    expect(student).toContain('Demo app');
        expect(student).not.toContain('Secret app');
    expect(student).not.toContain('Staff app');
    expect((await portalLogin(app, DEV_USERS[2].id)).home.body).toContain('Staff app'); // moderators see moderator-only tiles
    await expect(identity.query(`INSERT INTO service_tiles (slug, name, description, status) VALUES ('bad', 'x', 'y', 'live')`)).rejects.toThrow(); // live needs a url
    await expect(identity.query(`INSERT INTO service_tiles (slug, name, description, url) VALUES ('bad2', 'x', 'y', 'javascript:alert(1)')`)).rejects.toThrow();
    await identity.query(`DELETE FROM service_tiles WHERE slug IN ('demo-app', 'secret-app', 'staff-app')`);
  });

  it('shows an app tile only when its address is set, with its own accent colour', async () => {
    const { b, home } = await portalLogin(app, DEV_USERS[0].id);
    expect(home.body).toContain('href="https://ab.example.org"');
    delete process.env.AUTHBAHN_WEB_URL;
    const without = (await b.req('GET', '/')).body;
    expect(without).not.toContain('<b>AuthBahn</b>');
    process.env.AUTHBAHN_WEB_URL = 'http://ab.example.org'; // http is refused outside localhost
    expect((await b.req('GET', '/')).body).not.toContain('<b>AuthBahn</b>');
    process.env.AUTHBAHN_WEB_URL = 'https://ab.example.org';
    expect(home.body).toMatch(/--ac:#2E9C8B[^>]*><div class="ic">/);
    expect(home.body).toMatch(/--ac:#A9854F/); // Rentals has its own colour
  });

  it('edit profile works: saves, shows everywhere, is audited and is CSRF-protected', async () => {
    const { b } = await portalLogin(app, DEV_USERS[0].id);
    const form = (await b.req('GET', '/account/edit')).body;
    expect(form).toContain('Edit profile');
    expect(form).toContain('value="Aarav Student"');
    expect(form).not.toContain('student@dev.example.test'); // no e-mail box, no role box
    expect(form).toContain('name="bio"');
    const csrf = /name="csrf" value="([^"]+)"/.exec(form)![1]!;
    expect((await b.req('POST', '/account/edit', { csrf: 'wrong', displayName: 'X' })).statusCode).toBe(403);
    expect((await b.req('POST', '/account/edit', { csrf, displayName: '   ' })).statusCode).toBe(400);
    expect((await b.req('POST', '/account/edit', { csrf, displayName: 'a'.repeat(81) })).statusCode).toBe(400);
    const ok = await b.req('POST', '/account/edit', { csrf, displayName: '  Aarav   <b>K</b> Student ' });
    expect(ok.statusCode).toBe(302);
    const saved = (await b.follow(ok)).res.body;
    expect(saved).toContain('Your profile was saved.');
    const home = (await b.req('GET', '/')).body;
    expect(home).toContain('Welcome back, Aarav &lt;b&gt;K&lt;/b&gt; Student');
    expect(home).not.toContain('<b>K</b>');
    const row = (await identity.query(`SELECT display_name, email FROM users WHERE id = $1`, [DEV_USERS[0].id])).rows[0];
    expect(row).toMatchObject({ display_name: 'Aarav <b>K</b> Student', email: 'student@dev.example.test' });
    expect((await identity.query(`SELECT count(*)::int AS n FROM audit_log WHERE action = 'profile.update' AND actor = $1`, [DEV_USERS[0].id])).rows[0].n).toBeGreaterThan(0);
    await identity.query(`UPDATE users SET display_name = 'Aarav Student' WHERE id = $1`, [DEV_USERS[0].id]);
  });

  it('notification switches persist per user; the two-step row links to the security page and the password row links to the password page', async () => {
    const { b } = await portalLogin(app, DEV_USERS[2].id);
    const state = async () => /aria-label="Token changes"|aria-checked="(true|false)" aria-label="Token changes"/.exec((await b.req('GET', '/account')).body);
    const acc = (await b.req('GET', '/account')).body;
    expect(acc).toMatch(/aria-checked="true" aria-label="Token changes"/);
    expect(acc).toMatch(/<a class="btn" href="\/account\/security">Set up<\/a>/);
    expect(acc).toMatch(/<a class="btn" href="\/account\/password">Set<\/a>/); // this account has no password yet
    const csrf = /name="csrf" value="([^"]+)"/.exec(acc)![1]!;
    expect((await b.req('POST', '/account/prefs', { csrf: 'x', key: 'n1' })).statusCode).toBe(403);
    expect((await b.req('POST', '/account/prefs', { csrf, key: 'nope' })).statusCode).toBe(400);
    expect((await b.req('POST', '/account/prefs', { csrf, key: 'n1' })).statusCode).toBe(302);
    expect((await b.req('GET', '/account')).body).toMatch(/aria-checked="false" aria-label="Token changes"/);
    const other = await portalLogin(app, DEV_USERS[0].id);
    expect((await other.b.req('GET', '/account')).body).toMatch(/aria-checked="true" aria-label="Token changes"/); // not shared between users
    await b.req('POST', '/account/prefs', { csrf, key: 'n1' });
    expect((await b.req('GET', '/account')).body).toMatch(/aria-checked="true" aria-label="Token changes"/);
    void state;
  });

  it("registers AuthBahn's three clients: extension, loopback desktop app and confidential web page", async () => {
    const reach = async (client: string, redirect: string) => {
      const b = new Browser(app);
      const q = new URLSearchParams({ client_id: client, response_type: 'code', scope: 'openid profile email roles', redirect_uri: redirect, state: 's', nonce: 'n', ...pkceParams() });
      const r = await b.go(`/oidc/auth?${q}`);
      return { b, r };
    };
    // extension: the browser identity API redirect
    expect((await reach('authbahn-extension', EXT_REDIRECT)).r.res.body).toContain('One login for every CRISPR service.');
    // desktop app: RFC 8252 loopback, ANY port on 127.0.0.1 is accepted, other hosts are not
    for (const port of [53211, 40000, 8123]) expect((await reach('authbahn-agent', `http://127.0.0.1:${port}/callback`)).r.res.body).toContain('One login for every CRISPR service.');
    const wrongHost = await reach('authbahn-agent', 'http://192.168.1.5:53211/callback');
    expect(wrongHost.r.res.statusCode).toBeGreaterThanOrEqual(400);
    expect(`${wrongHost.r.res.headers.location ?? ''}`).not.toContain('192.168.1.5');
    const wrongPath = await reach('authbahn-agent', 'http://127.0.0.1:53211/steal');
    expect(wrongPath.r.res.statusCode).toBeGreaterThanOrEqual(400);
    // web page: both registered redirect URIs work, others do not
    for (const u of AUTHBAHN_CLIENTS[2]!.redirect_uris) expect((await reach('authbahn-web', u)).r.res.body).toContain('One login for every CRISPR service.');
    expect((await reach('authbahn-web', 'http://192.0.2.84:8090/portal/other')).r.res.statusCode).toBeGreaterThanOrEqual(400);
    // other clients' redirects do not work for it
    expect((await reach('authbahn-web', EXT_REDIRECT)).r.res.statusCode).toBeGreaterThanOrEqual(400);
    // the confidential client must authenticate at the token endpoint; the public ones need no secret but still PKCE
    const b = new Browser(app);
    const noSecret = await b.req('POST', '/oidc/token', { client_id: 'authbahn-web', grant_type: 'authorization_code', code: 'x', redirect_uri: AUTHBAHN_CLIENTS[2]!.redirect_uris[0]!, code_verifier: 'y'.repeat(50) });
    expect(noSecret.statusCode).toBe(401);
    const wrongSecret = await b.req('POST', '/oidc/token', { grant_type: 'authorization_code', code: 'x', redirect_uri: AUTHBAHN_CLIENTS[2]!.redirect_uris[0]!, code_verifier: 'y'.repeat(50) }, { authorization: `Basic ${Buffer.from('authbahn-web:wrong').toString('base64')}` });
    expect(wrongSecret.statusCode).toBe(401);
    // no refresh tokens for AuthBahn unless asked: the web client never requested offline_access
    expect((await reach('authbahn-web', AUTHBAHN_CLIENTS[2]!.redirect_uris[0]!)).r.res.statusCode).toBe(200);
    // PKCE stays mandatory for every one of them
    const noPkce = await b.req('GET', `/oidc/auth?${new URLSearchParams({ client_id: 'authbahn-agent', response_type: 'code', scope: 'openid', redirect_uri: 'http://127.0.0.1:5000/callback', state: 's', nonce: 'n' })}`);
    expect(`${noPkce.headers.location ?? ''}${noPkce.body}`).toMatch(/error/);
  });

  it('has no dev sign-in at all when DEV_FAKE_LOGIN is off', async () => {
    const prod = await makeApp(false);
    const b = new Browser(prod);
    const page = await b.go('/auth/start');
    expect(page.res.body).not.toContain('dev-login');
    expect(page.res.body).not.toContain('Aarav');
    const direct = await b.req('POST', '/interaction/anything/dev-login', { userId: DEV_USERS[0].id });
    expect(direct.statusCode).toBe(404);
    await prod.close();
  });
});

describe('profile photo', () => {
  const png = (w: number, h: number) => sharp({ create: { width: w, height: h, channels: 3, background: { r: 31, g: 174, b: 152 } } }).png().toBuffer();
  const csrfOf = async (b: Browser) => /name="csrf" value="([^"]+)"/.exec((await b.req('GET', '/account/edit')).body)![1]!;
  async function login(userId: string) {
    const b = new Browser(app);
    const page = await b.follow(await b.req('GET', '/auth/start'));
    const uid = /\/interaction\/([^/"]+)\/dev-login/.exec(page.res.body)![1]!;
    await b.follow(await b.req('POST', `/interaction/${uid}/dev-login`, { userId }));
    return b;
  }

  it('processing: square 256 WebP, metadata stripped, only real pictures accepted', async () => {
    const withExif = await sharp(await png(600, 400)).withMetadata({ exif: { IFD0: { Copyright: 'secret-location' } } }).jpeg().toBuffer();
    expect((await sharp(withExif).metadata()).exif).toBeTruthy();
    const out = await processAvatar(withExif);
    const meta = await sharp(out).metadata();
    expect(meta).toMatchObject({ format: 'webp', width: 256, height: 256 });
    expect(meta.exif).toBeUndefined();
    expect(out.includes(Buffer.from('secret-location'))).toBe(false);
    for (const bad of [Buffer.from('just text'), Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'), await sharp(await png(100, 100)).gif().toBuffer(), await png(32, 32), await png(6000, 6000), await png(4100, 100), Buffer.alloc(0)]) {
      await expect(processAvatar(bad)).rejects.toThrow();
    }
  });

  it('upload stores a processed image under the contract key, serves it to members only and swaps the avatar everywhere', async () => {
    const b = await login(DEV_USERS[0].id);
    const sub = DEV_USERS[0].id;
    const form = (await b.req('GET', '/account/edit')).body;
    expect(form).toContain('Choose a photo');
    expect(form).toContain('type="file"');
    expect(form).not.toContain('/photo/');
    const csrf = await csrfOf(b);
    const up = await b.upload('/account/photo', { csrf }, { name: 'me.png', type: 'image/png', data: await png(800, 600) });
    expect(up.statusCode).toBe(302);
    expect([...store.objects.keys()].filter((k) => /^dev\/crisper-one\/\d{4}\/[0-9a-f-]{36}$/.test(k))).toHaveLength(1);
    const saved = (await b.follow(up)).res.body;
    expect(saved).toContain('Your photo was updated.');
    expect(saved).toContain(`/photo/${sub}?v=`);
    expect(saved).toContain('Remove photo');
    const img = await b.req('GET', `/photo/${sub}`);
    expect(img.statusCode).toBe(200);
    expect(img.headers['content-type']).toBe('image/webp');
    expect(img.headers['cache-control']).toContain('private');
    expect(await sharp(img.rawPayload).metadata()).toMatchObject({ width: 256, height: 256 });
    const home = (await b.req('GET', '/')).body;
    expect(home).toContain(`/photo/${sub}?v=`);
    expect(home).not.toContain('>AS</div>');
    expect((await b.req('GET', '/account')).body).toContain(`/photo/${sub}?v=`);
    // other signed-in members can see it, strangers cannot, and bad ids are 404
    const other = await login(DEV_USERS[2].id);
    expect((await other.req('GET', `/photo/${sub}`)).statusCode).toBe(200);
    expect((await new Browser(app).req('GET', `/photo/${sub}`)).statusCode).toBe(302);
    expect((await other.req('GET', '/photo/not-a-uuid')).statusCode).toBe(404);
    expect((await other.req('GET', `/photo/${DEV_USERS[1].id}`)).statusCode).toBe(404);
    // a new photo replaces the old object
    const firstKey = [...store.objects.keys()][0]!;
    await b.upload('/account/photo', { csrf }, { name: 'b.png', type: 'image/png', data: await png(300, 300) });
    expect(store.objects.size).toBe(1);
    expect(store.objects.has(firstKey)).toBe(false);
    expect((await identity.query(`SELECT count(*)::int AS n FROM audit_log WHERE action = 'profile.photo' AND actor = $1`, [sub])).rows[0].n).toBe(2);
    // remove
    const rm = await b.req('POST', '/account/photo/remove', { csrf });
    expect(rm.statusCode).toBe(302);
    expect(store.objects.size).toBe(0);
    expect((await b.req('GET', `/photo/${sub}`)).statusCode).toBe(404);
    expect((await b.req('GET', '/')).body).not.toContain('/photo/');
    expect((await b.req('POST', '/account/photo/remove', { csrf: 'bad' })).statusCode).toBe(403);
  });

  it('refuses bad uploads and leaves nothing behind', async () => {
    const b = await login(DEV_USERS[0].id);
    const csrf = await csrfOf(b);
    const before = store.objects.size;
    const send = (data: Buffer, type = 'image/png', fields: Record<string, string> = { csrf }) => b.upload('/account/photo', fields, { name: 'x', type, data });
    expect((await send(Buffer.from('not an image'))).statusCode).toBe(400);
    expect((await send(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'), 'image/svg+xml')).statusCode).toBe(400);
    expect((await send(await sharp(await png(100, 100)).gif().toBuffer(), 'image/gif')).statusCode).toBe(400);
    expect((await send(await png(20, 20))).statusCode).toBe(400);
    expect((await send(randomBytes(2.5 * 1024 * 1024))).statusCode).toBe(413);
    expect((await send(await png(200, 200), 'image/png', { csrf: 'wrong' })).statusCode).toBe(403);
    expect((await b.upload('/account/photo', { csrf })).statusCode).toBe(400); // no file
    const lied = await send(Buffer.from('MZ\x90\x00 pretend exe'), 'image/jpeg'); // claims JPEG, is not
    expect(lied.statusCode).toBe(400);
    expect(store.objects.size).toBe(before);
    expect((await new Browser(app).upload('/account/photo', { csrf }, { name: 'x', type: 'image/png', data: await png(200, 200) })).statusCode).toBe(302); // signed out: sent to sign in
    expect(store.objects.size).toBe(before);
  });

  it('is switched off cleanly when no object storage is configured', async () => {
    const bare = await makeApp(true, false);
    const b = new Browser(bare);
    const page = await b.follow(await b.req('GET', '/auth/start'));
    const uid = /\/interaction\/([^/"]+)\/dev-login/.exec(page.res.body)![1]!;
    await b.follow(await b.req('POST', `/interaction/${uid}/dev-login`, { userId: DEV_USERS[0].id }));
    const form = (await b.req('GET', '/account/edit')).body;
    expect(form).toContain('Photo upload is not switched on');
    expect(form).not.toContain('type="file"');
    const csrf = /name="csrf" value="([^"]+)"/.exec(form)![1]!;
    expect((await b.upload('/account/photo', { csrf }, { name: 'x', type: 'image/png', data: await png(200, 200) })).statusCode).toBe(503);
    await bare.close();
  });
});

describe('config', () => {
  const env = { DATABASE_URL: 'x', LEDGER_DATABASE_URL: 'x', VALKEY_URL: 'x', OIDC_JWKS: '{"keys":[]}', OIDC_COOKIE_KEYS: 'k', OIDC_ISSUER: 'https://one.example.org' };
  it('treats empty optional settings as unset, as the compose file passes them, so the app still starts', () => {
    const c = loadConfig({ ...env, OIDC_ISSUER: 'http://localhost:18080', GOOGLE_CLIENT_ID: 'id', GOOGLE_CLIENT_SECRET: 's'.repeat(35), GOOGLE_REDIRECT_URI: '', SMTP_HOST: '', SMTP_PORT: '', SMTP_TLS: '', SMTP_USER: '', SMTP_PASSWORD: '', SMTP_FROM: '', AMQP_URL: '', OIDC_CLIENTS: '', SERVICE_CLIENTS: '', TRUST_PROXY: '', S3_ENDPOINT: '' });
    expect(c.google?.redirectUri).toBe('http://localhost:18080/auth/google/callback');
    expect(c.mail).toBeUndefined();
    expect(c.s3).toBeUndefined();
    expect(c.amqpUrl).toBeUndefined();
    expect(c.extraClients).toEqual([]);
    expect(c.trustProxy).toBe(false);
    expect(loadConfig({ ...env, OIDC_ISSUER: 'http://localhost:18080', GOOGLE_CLIENT_ID: '', GOOGLE_CLIENT_SECRET: '' }).google).toBeUndefined();
  });

  it('reads the optional Google hosted domain and rejects nonsense', () => {
    const e = { ...env, OIDC_ISSUER: 'http://localhost:18080', GOOGLE_CLIENT_ID: 'id', GOOGLE_CLIENT_SECRET: 's'.repeat(35) };
    expect(loadConfig(e).google?.hostedDomain).toBeUndefined();
    expect(loadConfig({ ...e, GOOGLE_HOSTED_DOMAIN: '' }).google?.hostedDomain).toBeUndefined();
    expect(loadConfig({ ...e, GOOGLE_HOSTED_DOMAIN: ' example.edu ' }).google?.hostedDomain).toBe('example.edu');
    expect(() => loadConfig({ ...e, GOOGLE_HOSTED_DOMAIN: 'example.edu/evil' })).toThrow(/GOOGLE_HOSTED_DOMAIN/);
    expect(() => loadConfig({ ...e, GOOGLE_HOSTED_DOMAIN: '@example.edu' })).toThrow(/GOOGLE_HOSTED_DOMAIN/);
  });

  it('reads optional object storage settings', () => {
    expect(loadConfig(env).s3).toBeUndefined();
    const c = loadConfig({ ...env, S3_ENDPOINT: 'http://garage:3900', S3_ACCESS_KEY: 'k', S3_SECRET_KEY: 's', S3_BUCKET: 'avatars' });
    expect(c.s3).toMatchObject({ endpoint: 'http://garage:3900', region: 'garage', bucket: 'avatars', forcePathStyle: true });
    expect(() => loadConfig({ ...env, S3_ENDPOINT: 'http://garage:3900' })).toThrow(/S3_ACCESS_KEY/);
    expect(loadConfig(env).envName).toBe('dev');
  });

  it('reads exempt roles and extra clients, and rejects malformed clients', () => {
    expect(loadConfig(env).tokenExemptRoles).toEqual(['teacher']);
    expect(loadConfig({ ...env, TOKEN_EXEMPT_ROLES: 'teacher, alumni' }).tokenExemptRoles).toEqual(['teacher', 'alumni']);
    const c = loadConfig({ ...env, OIDC_CLIENTS: '[{"client_id":"authbahn","redirect_uris":["https://a.example/cb"]}]' });
    expect(c.extraClients[0]!.client_id).toBe('authbahn');
    expect(() => loadConfig({ ...env, OIDC_CLIENTS: '[{"client_id":"Bad Id","redirect_uris":["https://a.example/cb"]}]' })).toThrow(/bad client/);
    expect(() => loadConfig({ ...env, OIDC_CLIENTS: '[{"client_id":"ok-app","redirect_uris":["javascript:alert(1)"]}]' })).toThrow(/bad URL/);
    expect(() => loadConfig({ ...env, OIDC_CLIENTS: '[{"client_id":"ok-app","redirect_uris":["https://a.example/cb"],"client_secret":"short"}]' })).toThrow(/too short/);
    expect(loadConfig({ ...env, SERVICE_CLIENTS: JSON.stringify([{ client_id: 'authbahn', client_secret: 's'.repeat(32), scopes: ['ledger:earn'] }]) }).serviceClients).toHaveLength(1);
    expect(() => loadConfig({ ...env, SERVICE_CLIENTS: JSON.stringify([{ client_id: 'authbahn', client_secret: 'short', scopes: ['ledger:earn'] }]) })).toThrow(/at least 32/);
    expect(() => loadConfig({ ...env, SERVICE_CLIENTS: JSON.stringify([{ client_id: 'authbahn', client_secret: 's'.repeat(32), scopes: ['ledger:admin'] }]) })).toThrow(/bad scopes/);
  });
});

describe('dev sign-in is limited to allowed source addresses', () => {
  const panel = async (remote: string, headers: Record<string, string> = {}) => {
    const b = new Browser(app, remote);
    const start = await b.req('GET', '/auth/start', undefined, headers);
    const page = await b.follow(start);
    return { b, body: page.res.body, uid: /\/interaction\/([^/"?]+)/.exec(page.res.body)?.[1] };
  };

  it('loopback (the default allow list) gets the dev panel; any other address gets the normal sign-in only', async () => {
    expect((await panel('127.0.0.1')).body).toContain('name="userId"');
    expect((await panel('::1')).body).toContain('name="userId"');
    const other = await panel('192.0.2.55');
    expect(other.body).toContain('One login for every CRISPR service.');
    expect(other.body).not.toContain('name="userId"');
    expect(other.body).not.toContain('Aarav');
  });

  it('refuses the dev-login POST from a disallowed address even with a valid interaction, and ignores forged X-Forwarded-For', async () => {
    const spoof = await panel('192.0.2.55', { 'x-forwarded-for': '127.0.0.1', 'x-real-ip': '127.0.0.1' });
    expect(spoof.body).not.toContain('name="userId"');
    // a real interaction from an allowed address, replayed from a different address
    const mine = await panel('127.0.0.1');
    const stolen = new Browser(app, '192.0.2.55');
    stolen.jar = new Map(mine.b.jar);
    const r = await stolen.req('POST', `/interaction/${mine.uid}/dev-login`, { userId: DEV_USERS[2].id }, { 'x-forwarded-for': '127.0.0.1' });
    expect(r.statusCode).toBe(404);
  });

  it('an extended allow list (team laptops) works, and a typo fails loudly at start-up', async () => {
    const wide = await makeApp(true, true, ['127.0.0.1/32', '192.0.2.0/24']);
    const b = new Browser(wide, '192.0.2.55');
    const page = await b.follow(await b.req('GET', '/auth/start'));
    expect(page.res.body).toContain('name="userId"');
    const out = new Browser(wide, '198.51.100.56');
    expect((await out.follow(await out.req('GET', '/auth/start'))).res.body).not.toContain('name="userId"');
    await wide.close();
    expect(() => parseAllowList(['192.168.1.0/33'])).toThrow(/bad prefix/);
    expect(() => parseAllowList(['not-an-ip'])).toThrow(/bad address/);
    expect(() => loadConfig({ DATABASE_URL: 'x', LEDGER_DATABASE_URL: 'x', VALKEY_URL: 'x', OIDC_JWKS: '{"keys":[]}', OIDC_COOKIE_KEYS: 'k', OIDC_ISSUER: 'http://localhost:18080', DEV_LOGIN_ALLOW: '10.0.0.0/99' })).toThrow(/bad prefix/);
  });

  it('matching rules: CIDR and IPv4-mapped IPv6', () => {
    const bl = parseAllowList(['127.0.0.1', '10.1.0.0/16', '::1']);
    expect(ipAllowed(bl, '127.0.0.1')).toBe(true);
    expect(ipAllowed(bl, '::ffff:127.0.0.1')).toBe(true);
    expect(ipAllowed(bl, '10.1.200.7')).toBe(true);
    expect(ipAllowed(bl, '10.2.0.1')).toBe(false);
    expect(ipAllowed(bl, '::1')).toBe(true);
    expect(ipAllowed(bl, 'garbage')).toBe(false);
  });

  it('proxy trust defaults to none and the dev flags stay localhost-only', () => {
    const env = { DATABASE_URL: 'x', LEDGER_DATABASE_URL: 'x', VALKEY_URL: 'x', OIDC_JWKS: '{"keys":[]}', OIDC_COOKIE_KEYS: 'k', DEV_FAKE_LOGIN: '1' };
    expect(loadConfig({ ...env, OIDC_ISSUER: 'http://localhost:18080', DEV_LOGIN_ALLOW: '127.0.0.1/32, 10.1.0.0/16' }).devLoginAllow).toEqual(['127.0.0.1/32', '10.1.0.0/16']);
    expect(loadConfig({ ...env, OIDC_ISSUER: 'http://localhost:18080' }).trustProxy).toBe(false);
    expect(loadConfig({ ...env, OIDC_ISSUER: 'http://localhost:18080', TRUST_PROXY: '127.0.0.1' }).trustProxy).toEqual(['127.0.0.1']);
    for (const bad of ['https://one.example.org', 'http://192.0.2.84:18080', 'http://203.0.113.141:18080', 'http://one.example.org']) expect(() => loadConfig({ ...env, OIDC_ISSUER: bad }), bad).toThrow(/only allowed/);
  });
});

describe('config safety', () => {
  const base = { DATABASE_URL: 'x', LEDGER_DATABASE_URL: 'x', VALKEY_URL: 'x', OIDC_JWKS: '{"keys":[]}', OIDC_COOKIE_KEYS: 'k' };
  it('refuses dev login or seeding behind a real issuer, and allows it on localhost', () => {
    expect(() => loadConfig({ ...base, OIDC_ISSUER: 'https://one.example.org', DEV_FAKE_LOGIN: '1' })).toThrow(/only allowed/);
    expect(() => loadConfig({ ...base, OIDC_ISSUER: 'https://one.example.org', DEV_SEED: '1' })).toThrow(/only allowed/);
    expect(loadConfig({ ...base, OIDC_ISSUER: 'http://localhost:18080', DEV_FAKE_LOGIN: '1' }).devFakeLogin).toBe(true);
    expect(loadConfig({ ...base, OIDC_ISSUER: 'https://one.example.org' }).devFakeLogin).toBe(false);
    expect(() => loadConfig({ ...base })).toThrow(/OIDC_ISSUER/);
  });
});
describe('clients written by deploy/make-clients.py', () => {
  it('are accepted by the server start-up check (the script and the config must agree)', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'mk-'));
    writeFileSync(path.join(dir, '.env'), 'AUTHBAHN_EXTENSION_ID=abcdefghijklmnopabcdefghijklmnop\nAUTHBAHN_WEB_URL=https://authbahn.example\nCONTENT_PORTAL_URL=https://content.example\n', { mode: 0o600 });
    const run = spawnSync('python3', ['-I', path.resolve('deploy/make-clients.py')], { cwd: dir, encoding: 'utf8' });
    expect(run.status, run.stderr).toBe(0);
    const env: Record<string, string> = {};
    for (const l of readFileSync(path.join(dir, '.env'), 'utf8').split('\n')) if (l.includes('=')) env[l.split('=')[0]!] = l.split('=').slice(1).join('=').replace(/^'|'$/g, '');
    const cfg = loadConfig({ DATABASE_URL: 'x', LEDGER_DATABASE_URL: 'x', VALKEY_URL: 'x', OIDC_JWKS: '{"keys":[]}', OIDC_COOKIE_KEYS: 'k', OIDC_ISSUER: 'https://one.example.test', OIDC_CLIENTS: env.OIDC_CLIENTS!, SERVICE_CLIENTS: env.SERVICE_CLIENTS! });
    expect(cfg.serviceClients.map((c) => c.client_id).sort()).toEqual(['authbahn', 'content-portal-ledger', 'rental-service']);
    expect(cfg.serviceClients.find((c) => c.client_id === 'content-portal-ledger')!.scopes).toEqual(['ledger:earn', 'ledger:read']);
    expect(cfg.extraClients.map((c) => c.client_id).sort()).toEqual(['authbahn-agent', 'authbahn-extension', 'authbahn-web', 'content-portal']); // no RENTAL_URL: no rental-portal
  });
  const mk = (envText: string) => {
    const dir = mkdtempSync(path.join(tmpdir(), 'mk-'));
    writeFileSync(path.join(dir, '.env'), envText, { mode: 0o600 });
    const run = spawnSync('python3', ['-I', path.resolve('deploy/make-clients.py')], { cwd: dir, encoding: 'utf8' });
    return { run, env: readFileSync(path.join(dir, '.env'), 'utf8') };
  };
  it('rental-portal (public, PKCE) is created only when RENTAL_URL is set, and rental-service stays the service client only', () => {
    const { run, env } = mk('RENTAL_URL=https://rental.example\n');
    expect(run.status, run.stderr).toBe(0);
    const oidc = JSON.parse(/OIDC_CLIENTS='(.*)'/.exec(env)![1]!) as Array<{ client_id: string; redirect_uris: string[]; post_logout_redirect_uris?: string[]; client_secret?: string }>;
    const rp = oidc.find((c) => c.client_id === 'rental-portal')!;
    expect(rp.redirect_uris).toEqual(['https://rental.example/auth/callback']);
    expect(rp.post_logout_redirect_uris).toEqual(['https://rental.example/']);
    expect(rp.client_secret).toBeUndefined();
    expect(oidc.some((c) => c.client_id === 'rental-service')).toBe(false);
    expect(JSON.parse(/SERVICE_CLIENTS='(.*)'/.exec(env)![1]!).some((c: { client_id: string }) => c.client_id === 'rental-service')).toBe(true);
    expect(mk('').env).not.toContain('rental-portal');
    expect(mk('RENTAL_URL=http://rental.example\n').run.status).not.toBe(0); // https only
  });
  it('campus-git (confidential), game-lobbies, campus-drop, techpulse and staff-hub (public, PKCE) are created only when their address is set, with offline_access for techpulse only', () => {
    expect(mk('').env).not.toMatch(/campus-git|game-lobbies|campus-drop|techpulse|staff-hub/);
    const { run, env } = mk('CAMPUS_GIT_URL=https://git.example.org\nGAME_LOBBIES_URL=https://games.example.org\nCAMPUS_DROP_URL=https://drop.example.org\nTECHPULSE_URL=https://news.example.org\nSTAFF_HUB_URL=https://staff.example.org\n');
    expect(run.status, run.stderr).toBe(0);
    const oidc = JSON.parse(/OIDC_CLIENTS='(.*)'/.exec(env)![1]!) as Array<{ client_id: string; redirect_uris: string[]; post_logout_redirect_uris?: string[]; client_secret?: string; scope?: string }>;
    const get = (id: string) => oidc.find((c) => c.client_id === id)!;
    expect(get('campus-git').redirect_uris).toEqual(['https://git.example.org/user/oauth2/crisper-one/callback']);
    expect(get('campus-git').client_secret).toMatch(/^[0-9a-f]{64}$/);
    for (const [id, host] of [['game-lobbies', 'games'], ['campus-drop', 'drop'], ['techpulse', 'news']] as const) {
      expect(get(id).redirect_uris).toEqual([`https://${host}.example.org/auth/callback`]);
      expect(get(id).post_logout_redirect_uris).toEqual([`https://${host}.example.org/`]);
      expect(get(id).client_secret).toBeUndefined();
    }
    expect(get('staff-hub').redirect_uris).toEqual(['https://staff.example.org/callback']);
    expect(get('staff-hub').post_logout_redirect_uris).toEqual(['https://staff.example.org/']);
    expect(get('staff-hub').client_secret).toBeUndefined();
    for (const id of ['campus-git', 'game-lobbies', 'campus-drop', 'staff-hub']) expect(get(id).scope).toBe('openid profile email roles');
    expect(get('techpulse').scope).toBe('openid profile email roles offline_access'); // the one app that keeps a refresh token
    // the server's start-up check accepts them, and a scope it does not know is refused
    const base = { DATABASE_URL: 'x', LEDGER_DATABASE_URL: 'x', VALKEY_URL: 'x', OIDC_JWKS: '{"keys":[]}', OIDC_COOKIE_KEYS: 'k', OIDC_ISSUER: 'https://one.example.test' };
    expect(loadConfig({ ...base, OIDC_CLIENTS: JSON.stringify(oidc) }).extraClients.map((c) => c.client_id)).toContain('campus-git');
    expect(() => loadConfig({ ...base, OIDC_CLIENTS: JSON.stringify([{ ...get('techpulse'), scope: 'openid admin' }]) })).toThrow(/bad scope/);
    expect(mk('CAMPUS_GIT_URL=http://git.example.org\n').run.status).not.toBe(0); // https only
    expect(mk('STAFF_HUB_URL=http://staff.example.org\n').run.status).not.toBe(0);
  });
  it('a name used twice is refused with a clear message, by the script and by the server start-up check', () => {
    const old = JSON.stringify([{ client_id: 'content-portal-ledger', redirect_uris: ['https://x.example/cb'] }]);
    const r = mk(`OIDC_CLIENTS='${old}'\n`);
    expect(r.run.status).not.toBe(0);
    expect(r.run.stderr).toMatch(/content-portal-ledger already exists in OIDC_CLIENTS.*one name, one client/);
    const base = { DATABASE_URL: 'x', LEDGER_DATABASE_URL: 'x', VALKEY_URL: 'x', OIDC_JWKS: '{"keys":[]}', OIDC_COOKIE_KEYS: 'k', OIDC_ISSUER: 'http://localhost:18080' };
    const secret = 's'.repeat(32);
    expect(() => loadConfig({ ...base, OIDC_CLIENTS: JSON.stringify([{ client_id: 'rental-service', redirect_uris: ['https://r.example/cb'] }]), SERVICE_CLIENTS: JSON.stringify([{ client_id: 'rental-service', client_secret: secret, scopes: ['ledger:read'] }]) }))
      .toThrow(/client "rental-service" is listed twice \(OIDC_CLIENTS and SERVICE_CLIENTS\).*different names/);
    expect(() => loadConfig({ ...base, SERVICE_CLIENTS: JSON.stringify([{ client_id: 'authbahn', client_secret: secret, scopes: ['ledger:read'] }, { client_id: 'authbahn', client_secret: secret, scopes: ['ledger:read'] }]) })).toThrow(/listed twice/);
  });
  it('rental:backend is allowed for rental-service only', () => {
    const base = { DATABASE_URL: 'x', LEDGER_DATABASE_URL: 'x', VALKEY_URL: 'x', OIDC_JWKS: '{"keys":[]}', OIDC_COOKIE_KEYS: 'k', OIDC_ISSUER: 'http://localhost:18080' };
    const one = (id: string) => loadConfig({ ...base, SERVICE_CLIENTS: JSON.stringify([{ client_id: id, client_secret: 's'.repeat(32), scopes: ['rental:backend'] }]) });
    expect(one('rental-service').serviceClients).toHaveLength(1);
    expect(() => one('authbahn')).toThrow(/bad scopes/);
  });
});

describe('session settings and the staff caps', () => {
  const DAYS = 24 * 3600;
  const staffUser = DEV_USERS.find((u) => (u.roles as readonly string[]).includes('moderator'))!;
  const student = DEV_USERS.find((u) => (u.roles as readonly string[]).includes('student'))!;
  const refreshKey = (v: string) => `oidc:RefreshToken:${v}`;

  it('settings are validated: defaults, overrides, and a typo stops the start instead of loosening a limit', () => {
    expect(parseSessionPolicy({})).toEqual(DEFAULT_SESSIONS);
    expect(parseSessionPolicy({ STAFF_IDLE_HOURS: '', USER_IDLE_DAYS: '  ' })).toEqual(DEFAULT_SESSIONS); // compose passes unset settings as empty strings
    expect(parseSessionPolicy({ STAFF_IDLE_HOURS: '2', STAFF_ABSOLUTE_DAYS: '3', USER_ABSOLUTE_DAYS: '90', USER_MAX_BROWSERS: '2' })).toMatchObject({ staffIdleHours: 2, staffAbsoluteDays: 3, userAbsoluteDays: 90, userMaxBrowsers: 2, staffMaxBrowsers: 4 });
    for (const bad of [{ STAFF_ABSOLUTE_DAYS: '0' }, { STAFF_ABSOLUTE_DAYS: '31' }, { STAFF_IDLE_HOURS: '7.5' }, { STAFF_IDLE_HOURS: '1e2' }, { USER_MAX_BROWSERS: '-1' }, { USER_IDLE_DAYS: 'thirty' }, { USER_MAX_BROWSERS: '21' }]) {
      expect(() => parseSessionPolicy(bad), JSON.stringify(bad)).toThrow(/must be a whole number/);
    }
    expect(() => parseSessionPolicy({ USER_IDLE_DAYS: '100', USER_ABSOLUTE_DAYS: '90' })).toThrow(/cannot be longer/);
    expect(() => parseSessionPolicy({ STAFF_IDLE_HOURS: '100', STAFF_ABSOLUTE_DAYS: '2' })).toThrow(/cannot be longer/);
    expect(lifetimesOf(DEFAULT_SESSIONS, true)).toEqual({ idle: 24 * 3600, abs: 7 * DAYS });
    expect(lifetimesOf(DEFAULT_SESSIONS, false)).toEqual({ idle: 30 * DAYS, abs: 90 * DAYS });
    expect(lifetimesOf(DEFAULT_SESSIONS, true, true)).toEqual({ idle: 30 * 60, abs: 8 * 3600 }); // admins: 30 minutes idle, 8 hours fixed
    expect(maxSessionsOf(DEFAULT_SESSIONS, true, true)).toBe(1);
    expect(parseSessionPolicy({ ADMIN_IDLE_MINUTES: '10', ADMIN_ABSOLUTE_HOURS: '4', ADMIN_MAX_BROWSERS: '2' })).toMatchObject({ adminIdleMinutes: 10, adminAbsoluteHours: 4, adminMaxBrowsers: 2 });
    expect(() => parseSessionPolicy({ ADMIN_IDLE_MINUTES: '600' })).toThrow(/ADMIN_IDLE_MINUTES/);
    expect(() => parseSessionPolicy({ ADMIN_IDLE_MINUTES: '120', ADMIN_ABSOLUTE_HOURS: '1' })).toThrow(/ADMIN_IDLE_MINUTES/);
    expect(maxSessionsOf(DEFAULT_SESSIONS, true)).toBe(4);
    expect(maxSessionsOf(DEFAULT_SESSIONS, false)).toBe(4);
  });

  it('a staff refresh-token family ends 7 days after its first token, however often it is used; other people keep 90 days', async () => {
    const b = new Browser(app);
    const { code, verifier } = await codeFlow(b, staffUser.id);
    const first = (await token(b, { grant_type: 'authorization_code', code, redirect_uri: 'http://localhost:3000/callback', code_verifier: verifier })).json();
    const t1 = await valkey.ttl(refreshKey(first.refresh_token));
    expect(t1).toBeGreaterThan(7 * DAYS - 120);
    expect(t1).toBeLessThanOrEqual(7 * DAYS);
    // three days later (the token says it was first issued 3 days ago) a rotation must NOT start a new 7 days
    const raw = JSON.parse((await valkey.get(refreshKey(first.refresh_token)))!);
    raw.iiat -= 3 * DAYS;
    await valkey.set(refreshKey(first.refresh_token), JSON.stringify(raw), 'KEEPTTL');
    const second = (await token(b, { grant_type: 'refresh_token', refresh_token: first.refresh_token })).json();
    const t2 = await valkey.ttl(refreshKey(second.refresh_token));
    expect(t2).toBeLessThanOrEqual(4 * DAYS);
    expect(t2).toBeGreaterThan(4 * DAYS - 120);
    // and past the 7 days there is nothing left to rotate
    const old = JSON.parse((await valkey.get(refreshKey(second.refresh_token)))!);
    old.iiat -= 5 * DAYS;
    await valkey.set(refreshKey(second.refresh_token), JSON.stringify(old), 'KEEPTTL');
    const third = (await token(b, { grant_type: 'refresh_token', refresh_token: second.refresh_token })).json();
    expect(await valkey.ttl(refreshKey(third.refresh_token))).toBeLessThanOrEqual(1); // clamped to the minimum: expires at once

    const sb = new Browser(app);
    const sf = await codeFlow(sb, student.id);
    const s1 = (await token(sb, { grant_type: 'authorization_code', code: sf.code, redirect_uri: 'http://localhost:3000/callback', code_verifier: sf.verifier })).json();
    expect(await valkey.ttl(refreshKey(s1.refresh_token))).toBeGreaterThan(89 * DAYS);
  });

  it('single sign-on into other apps ends for staff after the cap: an old staff session is asked to sign in again, a student is not', async () => {
    /** The provider's own session record of this browser (its cookie holds the session uid). */
    const sessionKey = async (b: Browser) => {
      const v = b.jar.get('_session')!.value;
      return `oidc:Session:${(await valkey.get(`oidc:uid:${v}`)) ?? v}`;
    };
    const ask = async (b: Browser) => {
      const { challenge } = pkce();
      const q = new URLSearchParams({ client_id: 'dev-client', response_type: 'code', scope: 'openid', redirect_uri: 'http://localhost:3000/callback', state: 's2', code_challenge: challenge, code_challenge_method: 'S256' });
      return b.follow(await b.req('GET', `/oidc/auth?${q}`), 'http://localhost:3000/callback');
    };
    for (const [u, staffRole] of [[staffUser, true], [student, false]] as const) {
      const b = new Browser(app);
      await codeFlow(b, u.id);
      const silent = await ask(b);
      expect(silent.location, `${u.roles[0]} is answered silently while the sign-in is fresh`).toContain('code=');
      const k = await sessionKey(b);
      const p = JSON.parse((await valkey.get(k))!);
      expect(p.accountId).toBe(u.id);
      p.loginTs -= 8 * DAYS; // the sign-in is now 8 days old
      await valkey.set(k, JSON.stringify(p), 'KEEPTTL');
      const later = await ask(b);
      if (staffRole) {
        expect(later.location, 'a staff sign-in older than the cap is not answered silently').toBeUndefined();
        expect(later.res.body).toContain('dev-login'); // the sign-in page again
      } else {
        expect(later.location, 'a student is still answered silently').toContain('code=');
      }
    }
  });
});
void decodeJwt;
