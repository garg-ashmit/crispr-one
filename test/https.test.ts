import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomBytes, randomUUID } from 'node:crypto';
import { Redis } from 'ioredis';
import * as OTPAuth from 'otpauth';
import type { FastifyInstance } from 'fastify';
import type { Pool } from 'pg';
import { freshDb } from './helpers.js';
import { Browser, chooseOldest } from './browser.js';
import { buildApp } from '../src/app.js';
import { createProvider } from '../src/oidc/provider.js';
import { registerWeb } from '../src/web/portal.js';
import { generateSecrets } from '../src/keygen.js';
import { setPassword } from '../src/auth/credentials.js';
import { DEFAULT_SESSIONS } from '../src/sessionPolicy.js';

// Behind the gate over HTTPS (final address): the cookies carry the browser-enforced prefixes and the whole staff sign-in still works.
const ISSUER = 'https://one.example.test';
const GATE = '192.0.2.10';
const GOOD = 'a long passphrase 2026';
let identity: Pool, ledger: Pool, valkey: Redis, app: FastifyInstance;
let dropI: () => Promise<void>, dropL: () => Promise<void>;

beforeAll(async () => {
  ({ pool: identity, drop: dropI } = await freshDb('identity'));
  ({ pool: ledger, drop: dropL } = await freshDb('ledger'));
  valkey = new Redis(process.env.TEST_VALKEY_URL ?? 'redis://localhost:63799/0');
  const s = await generateSecrets();
  const provider = createProvider({ issuer: ISSUER, jwks: s.jwks, cookieKeys: s.cookieKeys, valkey, identity, portalBase: ISSUER, devClients: false });
  app = buildApp('public', {
    logLevel: 'silent', checks: {}, trustProxy: [GATE],
    web: (x) => registerWeb(x, { issuer: ISSUER, identity, ledger, valkey, provider, devFakeLogin: false, tokenExemptRoles: ['teacher'], mfaKey: randomBytes(32) }),
  });
  await app.ready();
});
afterAll(async () => {
  await app.close();
  valkey.disconnect();
  await dropI();
  await dropL();
});

const names = (b: Browser) => [...b.jar.keys()];

describe('over https behind the gate', () => {
  it('names the portal cookies with __Host- / __Secure-, and a staff sign-in with a second step still completes', async () => {
    const email = `staff.${randomUUID().slice(0, 6)}@example.edu`;
    const id = (await identity.query(`INSERT INTO users (display_name, email, roles) VALUES ('Mo Derator', $1, '{moderator}') RETURNING id`, [email])).rows[0].id as string;
    await setPassword(identity, id, email, GOOD);
    const b = new Browser(app, GATE, ISSUER);
    const first = await b.req('GET', '/auth/start');
    const flow = ([] as string[]).concat(first.headers['set-cookie'] ?? []).find((c) => c.startsWith('__Host-crisper_flow='));
    const start = await b.follow(first);
    expect(start.res.statusCode).toBe(200);
    expect(flow, 'the flow cookie is __Host- prefixed').toBeTruthy();
    expect(flow).toMatch(/;\s*Secure/i);
    expect(flow).toMatch(/;\s*Path=\/(;|$)/i);
    expect(flow).not.toMatch(/Domain=/i);
    expect(names(b).some((n) => n === 'crisper_flow')).toBe(false);

    const uid = /\/interaction\/([^/"?]+)\/login"/.exec(start.res.body)![1]!;
    const second = await b.follow(await b.req('POST', `/interaction/${uid}/login`, { email, password: GOOD }));
    expect(second.res.body).toContain('Set up your second step');
    expect(names(b)).toContain('__Secure-crisper_mfa');
    const secret = /<code[^>]*>([A-Z2-7 ]{20,})<\/code>/.exec(second.res.body)![1]!.replace(/ /g, '');
    const code = new OTPAuth.TOTP({ secret: OTPAuth.Secret.fromBase32(secret), digits: 6, period: 30, algorithm: 'SHA1' }).generate();
    expect((await b.req('POST', `/interaction/${uid}/mfa`, { code })).statusCode).toBe(200);
    const home = await b.follow(await b.req('POST', `/interaction/${uid}/mfa/done`));
    expect(home.res.statusCode, home.res.body.slice(0, 200)).toBe(200);
    expect(names(b)).toContain('__Host-crisper_session');
    expect(names(b)).not.toContain('crisper_session');
    expect((await b.req('GET', '/')).statusCode).toBe(200); // signed in
    const out = await b.req('POST', '/auth/logout', { csrf: '' });
    expect(out.statusCode).toBeGreaterThanOrEqual(300); // refused without the token, but must not crash on the prefixed clear
  });

  it('serves the public home and privacy pages without signing in: no scripts, no outside resources, the contact is a setting and is escaped', async () => {
    const was = { c: process.env.PRIVACY_CONTACT, t: process.env.TRIAL_MODE };
    try {
      process.env.PRIVACY_CONTACT = 'privacy@example.org';
      process.env.TRIAL_MODE = '1';
      const b = new Browser(app, GATE, ISSUER); // no cookies at all
      for (const url of ['/info', '/privacy']) {
        const r = await b.req('GET', url);
        expect(r.statusCode, url).toBe(200);
        expect(r.body).not.toMatch(/<script/i);
        expect(r.body).not.toMatch(/(src|href)="https?:\/\//i); // nothing loaded from or linking to another site
        expect(r.body).toContain('Trial: your data will be deleted before the official start.');
      }
      const privacy = (await b.req('GET', '/privacy')).body;
      expect(privacy).toContain('mailto:privacy@example.org');
      for (const word of ['What is stored', 'What is not stored', 'Cookies', 'Deleting your data']) expect(privacy).toContain(word);
      expect(privacy).toContain('under a random number that no longer leads to you'); // the promise the deletion command keeps
      expect(privacy).toContain('other apps are told to delete');
      expect((await b.req('GET', '/info')).body).toContain('href="/privacy"');
      process.env.PRIVACY_CONTACT = '"><script>alert(1)</script>@x.example';
      expect((await b.req('GET', '/privacy')).body).not.toContain('<script>alert'); // an odd value is dropped, never printed
      process.env.TRIAL_MODE = '0';
      expect((await b.req('GET', '/info')).body).not.toContain('Trial: your data');
    } finally {
      if (was.c === undefined) delete process.env.PRIVACY_CONTACT; else process.env.PRIVACY_CONTACT = was.c;
      if (was.t === undefined) delete process.env.TRIAL_MODE; else process.env.TRIAL_MODE = was.t;
    }
  });

  it('the portal follows the session settings: a moderator\'s idle time, fixed days and browser limit come from the policy', async () => {
    const s = await generateSecrets();
    const provider = createProvider({ issuer: ISSUER, jwks: s.jwks, cookieKeys: s.cookieKeys, valkey, identity, portalBase: ISSUER, devClients: false });
    const key = randomBytes(32);
    const tight = buildApp('public', {
      logLevel: 'silent', checks: {}, trustProxy: [GATE],
      web: (x) => registerWeb(x, { issuer: ISSUER, identity, ledger, valkey, provider, devFakeLogin: false, tokenExemptRoles: ['teacher'], mfaKey: key, sessions: { ...DEFAULT_SESSIONS, staffIdleHours: 2, staffAbsoluteDays: 3, staffMaxBrowsers: 1 } }),
    });
    await tight.ready();
    try {
      const email = `tight.${randomUUID().slice(0, 6)}@example.edu`;
      const id = (await identity.query(`INSERT INTO users (display_name, email, roles) VALUES ('Tight', $1, '{moderator}') RETURNING id`, [email])).rows[0].id as string;
      await setPassword(identity, id, email, GOOD);
      const signIn = async (enrolSecret?: string) => {
        const b = new Browser(tight, GATE, ISSUER);
        const start = await b.follow(await b.req('GET', '/auth/start'));
        const uid = /\/interaction\/([^/"?]+)\/login"/.exec(start.res.body)![1]!;
        const page = await b.follow(await b.req('POST', `/interaction/${uid}/login`, { email, password: GOOD }));
        const secret = enrolSecret ?? /<code[^>]*>([A-Z2-7 ]{20,})<\/code>/.exec(page.res.body)![1]!.replace(/ /g, '');
        let code = new OTPAuth.TOTP({ secret: OTPAuth.Secret.fromBase32(secret), digits: 6, period: 30, algorithm: 'SHA1' }).generate();
        if (enrolSecret) await identity.query('UPDATE mfa_credentials SET last_step = NULL WHERE user_id = $1', [id]); // time has passed since the last code
        const posted = await b.req('POST', `/interaction/${uid}/mfa`, { code });
        const last = !enrolSecret ? await b.follow(await b.req('POST', `/interaction/${uid}/mfa/done`)) : await b.follow(posted);
        return { b, secret, last };
      };
      const first = await signIn();
      const sid = first.b.jar.get('__Host-crisper_session')!.value;
      const ttl = await valkey.ttl(`portal:session:${sid}`);
      expect(ttl).toBeGreaterThan(2 * 3600 - 120);
      expect(ttl).toBeLessThanOrEqual(2 * 3600);
      // one browser only: signing in again ends the first
      const second = await signIn(first.secret);
      expect(second.last.res.body).toContain('1 places already'); // the list, nothing ended yet
      expect((await first.b.req('GET', '/')).statusCode).toBe(200);
      await chooseOldest(second.b, second.last.res.body);
      expect((await second.b.req('GET', '/')).statusCode).toBe(200);
      expect((await first.b.req('GET', '/')).statusCode).toBe(302);
    } finally {
      await tight.close();
    }
  });
});
