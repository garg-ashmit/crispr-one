import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomBytes, randomUUID } from 'node:crypto';
import { Redis } from 'ioredis';
import type { FastifyInstance } from 'fastify';
import type { Pool } from 'pg';
import { freshDb } from './helpers.js';
import { Browser } from './browser.js';
import { MockGoogle, type Claims } from './mock-google.js';
import { buildApp } from '../src/app.js';
import { createProvider } from '../src/oidc/provider.js';
import { registerWeb } from '../src/web/portal.js';
import { generateSecrets } from '../src/keygen.js';
import { resolveGoogleAccount } from '../src/web/accounts.js';
import { addEntry, removeEntry } from '../src/web/allowlist.js';

const REDIRECT = 'http://localhost:18080/auth/google/callback';
let identity: Pool, ledger: Pool, valkey: Redis, app: FastifyInstance, strict: FastifyInstance, off: FastifyInstance, google: MockGoogle;
let dropI: () => Promise<void>, dropL: () => Promise<void>;

beforeAll(async () => {
  ({ pool: identity, drop: dropI } = await freshDb('identity'));
  ({ pool: ledger, drop: dropL } = await freshDb('ledger'));
  valkey = new Redis(process.env.TEST_VALKEY_URL ?? 'redis://localhost:63799/0');
  google = await new MockGoogle().start();
  const s = await generateSecrets();
  const provider = createProvider({ issuer: 'http://localhost:18080', jwks: s.jwks, cookieKeys: s.cookieKeys, valkey, identity, portalBase: 'http://localhost:18080', devClients: true });
  const web = (g: boolean, hostedDomain?: string) => (x: FastifyInstance) =>
    registerWeb(x, { mfaKey: randomBytes(32), issuer: 'http://localhost:18080', identity, ledger, valkey, provider, devFakeLogin: true, tokenExemptRoles: ['teacher'], ...(g ? { google: { clientId: google.clientId, clientSecret: google.clientSecret, redirectUri: REDIRECT, issuer: google.base, ...(hostedDomain ? { hostedDomain } : {}) } } : {}) });
  app = buildApp('public', { logLevel: 'silent', checks: {}, web: web(true) }); // development: Google's test users, then OUR sign-in list
  strict = buildApp('public', { logLevel: 'silent', checks: {}, web: web(true, 'example.edu') }); // production: both, plus the hosted-domain setting
  off = buildApp('public', { logLevel: 'silent', checks: {}, web: web(false) });
  await app.ready();
  await strict.ready();
  await off.ready();
});
afterAll(async () => {
  await app.close();
  await strict.close();
  await off.close();
  await google.stop();
  valkey.disconnect();
  await dropI();
  await dropL();
});

const email = (domain = 'example.edu') => `u${randomUUID().slice(0, 8)}@${domain}`;
const users = async (e: string) => (await identity.query('SELECT id, roles, status, display_name FROM users WHERE email = $1', [e])).rows;
const audit = async (action: string) => (await identity.query('SELECT target, detail FROM audit_log WHERE action = $1 ORDER BY id DESC LIMIT 1', [action])).rows[0];

/** Browser clicks "Continue with your college account" on the sign-in page and lands at Google. */
async function atGoogle(b: Browser, a: FastifyInstance = app) {
  const page = await b.follow(await b.req('GET', '/auth/start'));
  const uid = /\/interaction\/([^/"?]+)\/google"/.exec(page.res.body)![1]!;
  const res = await b.req('GET', `/interaction/${uid}/google`);
  return { uid, res, authUrl: res.headers.location as string, a };
}
/** Google answers; the browser follows everything back to the portal home page. */
async function comeBack(b: Browser, authUrl: string, claims: Claims, opts: { signWithOther?: boolean } = {}) {
  const cb = google.grant(authUrl, claims, opts);
  const r = await b.req('GET', cb);
  return { first: r, final: await b.follow(r) };
}
async function signIn(claims: Claims, opts: { signWithOther?: boolean } = {}, a: FastifyInstance = app) {
  const b = new Browser(a);
  const { authUrl } = await atGoogle(b, a);
  return { b, ...(await comeBack(b, authUrl, claims, opts)) };
}

describe('Google sign-in: the happy path', () => {
  it('sends the browser to Google with PKCE, a nonce, a state bound to a cookie, and no secret', async () => {
    const b = new Browser(app);
    const { res, authUrl } = await atGoogle(b);
    expect(res.statusCode).toBe(302);
    const u = new URL(authUrl);
    expect(u.origin).toBe(google.base);
    const q = u.searchParams;
    expect(q.get('client_id')).toBe(google.clientId);
    expect(q.get('redirect_uri')).toBe(REDIRECT);
    expect(q.get('response_type')).toBe('code');
    expect(q.get('scope')).toBe('openid email profile');
    expect(q.get('code_challenge_method')).toBe('S256');
    expect(q.get('code_challenge')).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(q.get('state')!.length).toBeGreaterThanOrEqual(30);
    expect(q.get('nonce')!.length).toBeGreaterThanOrEqual(30);
    expect(q.get('prompt')).toBe('select_account');
    expect(q.has('hd')).toBe(false); // the domain is enforced by us, not by a hint (and exceptions must be possible)
    expect(authUrl).not.toContain(google.clientSecret);
    const cookie = String(res.headers['set-cookie']);
    expect(cookie).toMatch(/crisper_gflow=/);
    expect(cookie).toMatch(/HttpOnly/i);
    expect(cookie).toMatch(/SameSite=Lax/i);
  });

  it('a college account signs in end to end, becomes a student, and the next sign-in reuses the account even if the e-mail changed', async () => {
    const e = email();
    const sub = 'g-' + randomUUID();
    const first = await signIn({ sub, email: e, name: 'New Student' });
    expect(first.first.statusCode).toBe(302);
    expect(first.final.res.statusCode).toBe(200);
    expect(first.final.res.body).toContain('Welcome back, New Student');
    expect(first.final.res.body).toContain('>student</div>');
    const [u] = await users(e);
    expect(u).toMatchObject({ roles: ['student'], status: 'active', display_name: 'New Student' });
    expect((await identity.query(`SELECT count(*)::int AS n FROM identities WHERE provider = 'google' AND subject = $1`, [sub])).rows[0].n).toBe(1);
    expect(await audit('user.created')).toBeTruthy();
    expect((await audit('signin.google')).detail).toMatchObject({ how: 'created' });
    expect((await first.b.req('GET', '/account')).body).toContain('Google account');

    // Google says the same person now has a different address: same sub, same account (the key is the sub, never the e-mail)
    const again = await signIn({ sub, email: email(), name: 'Someone Else' });
    expect(again.final.res.body).toContain('Welcome back, New Student');
    expect((await identity.query(`SELECT count(*)::int AS n FROM identities WHERE provider = 'google' AND subject = $1`, [sub])).rows[0].n).toBe(1);
    expect((await audit('signin.google')).detail).toMatchObject({ how: 'existing' });
  });

  it('cleans the display name and escapes it on the page', async () => {
    const e = email();
    const r = await signIn({ sub: 'g-' + randomUUID(), email: e, name: `<img src=x onerror=alert(1)>\n\t${'a'.repeat(200)}` });
    const [u] = await users(e);
    expect(u!.display_name.length).toBeLessThanOrEqual(80);
    expect(u!.display_name).not.toMatch(/[\u0000-\u001f]/);
    expect(r.final.res.body).not.toContain('<img src=x');
    expect(r.final.res.body).toContain('&lt;img src=x');
  });

  it('links to an existing account with the same verified e-mail and never changes its roles', async () => {
    const e = email();
    const id = (await identity.query(`INSERT INTO users (display_name, email, roles) VALUES ('Tess Teacher', $1, '{teacher}') RETURNING id`, [e])).rows[0].id;
    const r = await signIn({ sub: 'g-' + randomUUID(), email: e.toUpperCase() });
    expect(r.final.res.body).toContain('Welcome back, Tess Teacher');
    expect(r.final.res.body).toContain('>teacher</div>');
    expect((await identity.query('SELECT roles FROM users WHERE id = $1', [id])).rows[0].roles).toEqual(['teacher']);
    expect((await audit('identity.linked')).target).toBe(id);
    expect((await audit('signin.google')).detail).toMatchObject({ how: 'linked' });
  });

  it('two first sign-ins racing for the same Google account create exactly one user', async () => {
    const e = email();
    const sub = 'g-' + randomUUID();
    const results = await Promise.all(Array.from({ length: 6 }, () => resolveGoogleAccount(identity, { sub, email: e, name: 'Racer' })));
    expect(new Set(results.map((r) => (r.ok ? r.userId : 'x'))).size).toBe(1);
    expect((await users(e)).length).toBe(1);
  });
});

describe('Google sign-in: two layers decide who may come in', () => {
  it('layer 2 (our sign-in list) refuses a Gmail address even when Google let it through, creates nothing, and logs only the domain', async () => {
    const e = email('gmail.com');
    const r = await signIn({ sub: 'g-' + randomUUID(), email: e, name: 'Some Gmail User' });
    expect(r.first.statusCode).toBe(403);
    expect(r.first.body).toContain('Sign in with your college Google account');
    expect(await users(e)).toEqual([]);
    expect(r.b.jar.has('crisper_session')).toBe(false);
    const a = await audit('signin.google.denied');
    expect(a.target).toBe('gmail.com');
    expect(JSON.stringify(a)).not.toContain(e); // the address itself is not logged
    expect(a.detail).toMatchObject({ reason: 'not_allowed' });
  });

  it('refuses look-alike domains even when Google has verified them', async () => {
    for (const d of ['evil-example.edu', 'example.edu.evil.com', 'sub.example.edu', 'xexample.edu', 'example.edu.']) {
      const e = email(d);
      expect((await signIn({ email: e })).first.statusCode, d).toBe(403);
      expect(await users(e), d).toEqual([]);
    }
  });

  it('accepts a college address, and a listed exception (any case) as a student; removing the exception refuses it again, with no restart', async () => {
    const college = email();
    expect((await signIn({ sub: 'g-' + randomUUID(), email: college })).final.res.statusCode).toBe(200);
    expect((await audit('signin.google')).detail).toMatchObject({ via: 'domain' });
    const mine = `owner.${randomUUID().slice(0, 6)}@example.org`;
    const sub = 'g-' + randomUUID();
    await addEntry(identity, 'email', mine, 'owner test');
    expect((await signIn({ sub, email: mine.toUpperCase(), name: 'Owner Test' })).final.res.statusCode).toBe(200);
    expect((await audit('signin.google')).detail).toMatchObject({ via: 'email' });
    expect((await users(mine))[0]!.roles).toEqual(['student']);
    expect((await signIn({ email: `other.${randomUUID().slice(0, 6)}@example.org` })).first.statusCode).toBe(403); // not the same provider-wide
    await removeEntry(identity, mine);
    expect((await signIn({ sub, email: mine })).first.statusCode).toBe(403); // the account exists, but the address is no longer allowed
    expect((await signIn({ sub: 'g-' + randomUUID(), email: mine })).first.statusCode).toBe(403);
  });

  it('if the college domain is taken off the list, college addresses are refused too (the list is authoritative)', async () => {
    await removeEntry(identity, 'example.edu');
    try {
      expect((await signIn({ sub: 'g-' + randomUUID(), email: email() })).first.statusCode).toBe(403);
    } finally {
      await addEntry(identity, 'domain', 'example.edu', 'college domain (default)');
    }
    expect((await signIn({ sub: 'g-' + randomUUID(), email: email() })).final.res.statusCode).toBe(200);
  });

  it('in production the hosted-domain setting is a third check: college accounts pass, everything else is refused, and an exception cannot get around it', async () => {
    const b = new Browser(strict);
    const { authUrl } = await atGoogle(b, strict);
    expect(new URL(authUrl).searchParams.get('hd')).toBe('example.edu'); // steers the account chooser to the college
    expect((await signIn({ sub: 'g-' + randomUUID(), email: email(), hd: 'example.edu' }, {}, strict)).final.res.statusCode).toBe(200);
    expect((await signIn({ sub: 'g-' + randomUUID(), email: email(), hd: 'EXAMPLE.EDU' }, {}, strict)).final.res.statusCode).toBe(200);
    for (const [hd, domain] of [[undefined, 'gmail.com'], ['evil.com', 'evil.com'], ['evil-example.edu', 'evil-example.edu'], ['example.edu.evil.com', 'example.edu.evil.com'], ['sub.example.edu', 'sub.example.edu'], [undefined, 'example.edu']] as const) {
      const e = email(domain);
      const r = await signIn({ sub: 'g-' + randomUUID(), email: e, ...(hd ? { hd } : {}) }, {}, strict);
      expect(r.first.statusCode, `${hd}/${domain}`).toBeGreaterThanOrEqual(400);
      expect(await users(e), `${hd}/${domain}`).toEqual([]);
    }
    // a listed personal address is on OUR list but has no hosted domain: production mode refuses it (exceptions are for testing only)
    const mine = `prodcheck.${randomUUID().slice(0, 6)}@example.org`;
    await addEntry(identity, 'email', mine);
    try {
      expect((await signIn({ sub: 'g-' + randomUUID(), email: mine }, {}, strict)).first.statusCode).toBe(400);
    } finally {
      await removeEntry(identity, mine);
    }
  });

  it('refuses a suspended account', async () => {
    const e = email();
    await identity.query(`INSERT INTO users (display_name, email, status) VALUES ('Gone', $1, 'inactive')`, [e]);
    const r = await signIn({ sub: 'g-' + randomUUID(), email: e });
    expect(r.first.statusCode).toBe(403);
    expect(r.first.body).toContain('not active');
    expect((await users(e))[0]!.status).toBe('inactive');
  });

  it('moderators cannot use Google alone: they are sent to the second step and are not signed in (see mfa.test.ts for the whole flow)', async () => {
    const e = email();
    await identity.query(`INSERT INTO users (display_name, email, roles) VALUES ('Mo', $1, '{moderator}')`, [e]);
    const r = await signIn({ sub: 'g-' + randomUUID(), email: e });
    expect(r.final.res.body).toMatch(/second step/i);
    expect(r.b.jar.has('crisper_session')).toBe(false);
  });
});

describe('Google sign-in: a bad answer from Google, or a bad browser', () => {
  const bad: [string, Claims, { signWithOther?: boolean }][] = [
    ['wrong audience (another app)', { email: email(), aud: 'someone-elses-client' }, {}],
    ['wrong issuer', { email: email(), iss: 'https://evil.example' }, {}],
    ['expired token', { email: email(), exp: Math.floor(Date.now() / 1000) - 600 }, {}],
    ['wrong nonce', { email: email(), nonce: 'not-the-nonce' }, {}],
    ['signed with a key Google does not publish', { email: email() }, { signWithOther: true }],
    ['unverified e-mail (boolean)', { email: email(), email_verified: false }, {}],
    ['unverified e-mail (string)', { email: email(), email_verified: 'false' }, {}],
    ['no e-mail at all', { email: undefined }, {}],
    ['empty subject', { email: email(), sub: '' }, {}],
  ];
  for (const [name, claims, opts] of bad) {
    it(`refuses: ${name}`, async () => {
      const r = await signIn(claims, opts);
      expect(r.first.statusCode).toBe(400);
      expect(r.b.jar.has('crisper_session')).toBe(false);
      if (claims.email) expect(await users(claims.email)).toEqual([]);
    });
  }

  it('accepts the string "true" for email_verified, which some Google responses use', async () => {
    expect((await signIn({ sub: 'g-' + randomUUID(), email: email(), email_verified: 'true' })).first.statusCode).toBe(302);
  });

  it('a callback from another browser, with a forged state, or replayed is refused, and never reaches the token endpoint', async () => {
    const b1 = new Browser(app);
    const { authUrl } = await atGoogle(b1);
    const cb = google.grant(authUrl, { sub: 'g-' + randomUUID(), email: email() });
    const before = google.tokenRequests;
    // another browser (no cookie): the attacker tricked a victim, or the victim's URL leaked
    expect((await new Browser(app).req('GET', cb)).statusCode).toBe(400);
    // same browser, tampered state
    const forged = cb.replace(/state=[^&]+/, 'state=' + 'A'.repeat(32));
    expect((await b1.req('GET', forged)).statusCode).toBe(400);
    expect(google.tokenRequests).toBe(before); // none of the refused attempts reached Google's token endpoint
    // the real thing works once, then is a replay
    expect((await b1.req('GET', cb)).statusCode).toBe(302);
    expect((await b1.req('GET', cb)).statusCode).toBe(400);
    expect(google.tokenRequests).toBe(before + 1);
  });

  it('a cancelled Google sign-in is explained, not an error page', async () => {
    const b = new Browser(app);
    const { authUrl } = await atGoogle(b);
    const state = new URL(authUrl).searchParams.get('state');
    const r = await b.req('GET', `${REDIRECT}?error=access_denied&state=${state}`);
    expect(r.statusCode).toBe(400);
    expect(r.body).toContain('cancelled');
  });

  it('the final step needs the same browser and a ticket that works once', async () => {
    const b1 = new Browser(app);
    const { authUrl, uid } = await atGoogle(b1);
    const step = await b1.req('GET', google.grant(authUrl, { sub: 'g-' + randomUUID(), email: email() }));
    const complete = step.headers.location as string;
    expect(complete).toMatch(new RegExp(`^/interaction/${uid}/google-complete\\?ticket=`));
    // a thief with the URL but another browser (even one with its own sign-in under way)
    const b2 = new Browser(app);
    await atGoogle(b2);
    expect((await b2.req('GET', complete)).statusCode).toBe(400);
    // the rightful browser still succeeds, once
    const ok = await b1.req('GET', complete);
    expect(ok.statusCode).toBe(303);
    expect((await b1.req('GET', complete)).statusCode).toBe(400);
  });

  it('an unknown or malformed ticket is refused', async () => {
    const b = new Browser(app);
    const { uid } = await atGoogle(b);
    for (const t of ['', 'x', 'A'.repeat(43), '../../etc/passwd', 'a b']) expect((await b.req('GET', `/interaction/${uid}/google-complete?ticket=${encodeURIComponent(t)}`)).statusCode, t).toBe(400);
    expect((await b.req('GET', `/interaction/${uid}/google-complete`)).statusCode).toBe(400);
  });
});

describe('Google sign-in switched off', () => {
  it('shows the button, and the button explains that Google sign-in is not configured yet', async () => {
    const b = new Browser(off);
    const page = await b.follow(await b.req('GET', '/auth/start'));
    expect(page.res.body).toContain('Continue with your college account');
    const uid = /\/interaction\/([^/"?]+)\/google"/.exec(page.res.body)![1]!;
    const r = await b.req('GET', `/interaction/${uid}/google`);
    expect(r.statusCode).toBe(503);
    expect(r.body).toContain('not switched on');
    expect((await b.req('GET', `${REDIRECT}?code=x&state=y`)).statusCode).toBe(503);
  });
});
