import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomBytes, randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { Redis } from 'ioredis';
import * as OTPAuth from 'otpauth';
import { SMTPServer } from 'smtp-server';
import { simpleParser, type ParsedMail } from 'mailparser';
import type { FastifyInstance } from 'fastify';
import type { Pool } from 'pg';
import { freshDb } from './helpers.js';
import { Browser, chooseOldest } from './browser.js';
import { buildApp } from '../src/app.js';
import { createProvider } from '../src/oidc/provider.js';
import { registerWeb } from '../src/web/portal.js';
import { generateSecrets } from '../src/keygen.js';
import { Mailer } from '../src/mail/mailer.js';
import { setPassword } from '../src/auth/credentials.js';
import { hasSecondFactor } from '../src/auth/mfa.js';

// Two-step verification for students and teachers (their choice), the forgot-password routes that depend on it, and the session limits.
const GOOD = 'a long passphrase 2026';
const KEY = randomBytes(32);
let identity: Pool, ledger: Pool, valkey: Redis, app: FastifyInstance, smtp: SMTPServer;
let dropI: () => Promise<void>, dropL: () => Promise<void>;
const inbox: ParsedMail[] = [];

beforeAll(async () => {
  ({ pool: identity, drop: dropI } = await freshDb('identity'));
  ({ pool: ledger, drop: dropL } = await freshDb('ledger'));
  valkey = new Redis(process.env.TEST_VALKEY_URL ?? 'redis://localhost:63799/0');
  const stale = await valkey.keys('rl:*');
  if (stale.length) await valkey.del(...stale);
  smtp = new SMTPServer({
    authOptional: true, disabledCommands: ['STARTTLS'],
    onData(stream, _s, cb) {
      const chunks: Buffer[] = [];
      stream.on('data', (c: Buffer) => chunks.push(c));
      stream.on('end', () => void simpleParser(Buffer.concat(chunks)).then((m) => { inbox.push(m); cb(); }));
    },
  });
  const port = await new Promise<number>((r) => smtp.listen(0, '127.0.0.1', () => r((smtp.server.address() as AddressInfo).port)));
  const mailer = new Mailer({ host: '127.0.0.1', port, user: undefined, password: undefined, tls: 'none', from: 'CRISPR <crisper@example.test>' });
  const s = await generateSecrets();
  const provider = createProvider({ issuer: 'http://localhost:18080', jwks: s.jwks, cookieKeys: s.cookieKeys, valkey, identity, portalBase: 'http://localhost:18080', devClients: true });
  app = buildApp('public', { logLevel: 'silent', checks: {}, web: (x: FastifyInstance) => registerWeb(x, { issuer: 'http://localhost:18080', identity, ledger, valkey, provider, devFakeLogin: true, tokenExemptRoles: ['teacher'], mailer, mfaKey: KEY }) });
  await app.ready();
});
afterAll(async () => {
  await app.close();
  await new Promise((r) => smtp.close(() => r(0)));
  valkey.disconnect();
  await dropI();
  await dropL();
});

let n = 0;
const base = 20 + Math.floor(Math.random() * 200);
const ip = () => `10.${base}.${Math.floor(++n / 250) % 250}.${(n * 7) % 250 + 1}`;
const email = () => `stud${++n}.${randomUUID().slice(0, 6)}@example.edu`;
const mkUser = async (e: string, roles = '{student}') => {
  const id = (await identity.query(`INSERT INTO users (display_name, email, roles) VALUES ('Stu Dent', $1, $2) RETURNING id`, [e, roles])).rows[0].id as string;
  await setPassword(identity, id, e, GOOD);
  return id;
};
const totp = (secret: string) => new OTPAuth.TOTP({ secret: OTPAuth.Secret.fromBase32(secret), digits: 6, period: 30, algorithm: 'SHA1' });
const codeFor = (secret: string) => totp(secret).generate();
const fresh = (id: string) => identity.query(`UPDATE mfa_credentials SET last_step = NULL WHERE user_id = $1`, [id]); // time passing between two uses
const secretOf = (html: string) => /<code[^>]*>([A-Z2-7 ]{20,})<\/code>/.exec(html)![1]!.replace(/ /g, '');
const recoveryOf = (html: string) => html.match(/[a-z2-9]{4}-[a-z2-9]{4}-[a-z2-9]{4}/g) ?? [];
const csrfOf = (html: string) => /name="csrf" value="([^"]+)"/.exec(html)![1]!;
const SESSION = 'crisper_session';

async function passwordFirst(e: string, password = GOOD, a: FastifyInstance = app) {
  const b = new Browser(a, ip());
  const start = await b.follow(await b.req('GET', '/auth/start'));
  const uid = /\/interaction\/([^/"?]+)\/login"/.exec(start.res.body)![1]!;
  const end = await b.follow(await b.req('POST', `/interaction/${uid}/login`, { email: e, password }));
  return { b, uid, end: end.res };
}
/** A signed-in student (no two-step yet). */
async function signedIn(e: string) {
  const f = await passwordFirst(e);
  expect(f.end.statusCode).toBe(200);
  expect(f.end.body).not.toContain('Second step');
  return f;
}
/** Turns two-step verification on through the Security page. */
async function turnOn(b: Browser) {
  const setup = await b.req('GET', '/account/security/setup');
  expect(setup.statusCode).toBe(200);
  const secret = secretOf(setup.body);
  const done = await b.req('POST', '/account/security/confirm', { csrf: csrfOf(setup.body), code: codeFor(secret) });
  expect(done.statusCode, done.body.slice(0, 300)).toBe(200);
  return { secret, codes: recoveryOf(done.body), csrf: csrfOf(setup.body) };
}
const waitMail = async (to: string): Promise<string> => {
  for (let i = 0; i < 100; i++) {
    const m = [...inbox].reverse().find((x) => (x.to as { text?: string } | undefined)?.text === to);
    if (m) return /\b(\d{6})\b/.exec(m.text ?? '')![1]!;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error('no mail');
};
async function forgotStart(e: string) {
  const b = new Browser(app, ip());
  const start = await b.follow(await b.req('GET', '/auth/start'));
  const uid = /\/interaction\/([^/"?]+)\/login"/.exec(start.res.body)![1]!;
  await b.req('POST', `/interaction/${uid}/forgot`, { email: e });
  const code = await waitMail(e);
  inbox.length = 0;
  return { b, uid, code };
}

describe('a student turns two-step verification on', () => {
  it('shows the Security page, asks for a code before it counts, and the next sign-in then needs it', async () => {
    const e = email();
    const id = await mkUser(e);
    const f = await signedIn(e);
    expect((await f.b.req('GET', '/account/security')).body).toContain('Turn it on');
    expect((await f.b.req('GET', '/account')).body).toContain('>Set up</a>');
    const setup = await f.b.req('GET', '/account/security/setup');
    const secret = secretOf(setup.body);
    const csrf = csrfOf(setup.body);
    expect((await f.b.req('POST', '/account/security/confirm', { csrf: 'x', code: codeFor(secret) })).statusCode).toBe(403); // CSRF
    expect((await f.b.req('POST', '/account/security/confirm', { csrf, code: '000000' })).statusCode).toBe(401);
    expect(await hasSecondFactor(identity, id)).toBe(false); // not on until a code was right
    const done = await f.b.req('POST', '/account/security/confirm', { csrf, code: codeFor(secret) });
    expect(done.statusCode).toBe(200);
    expect(recoveryOf(done.body)).toHaveLength(10);
    expect(await hasSecondFactor(identity, id)).toBe(true);
    expect((await f.b.req('GET', '/account')).body).toContain('Authenticator is on.');
    // a new browser: the password alone no longer signs in
    await fresh(id);
    const g = await passwordFirst(e);
    expect(g.end.body).toContain('Second step');
    expect((await g.b.req('GET', '/')).statusCode).toBe(302);
    const ok = await g.b.follow(await g.b.req('POST', `/interaction/${g.uid}/mfa`, { code: codeFor(secret) }));
    expect(ok.res.statusCode).toBe(200);
    expect((await g.b.req('GET', '/account')).body).toContain('Crispr password');
    // a wrong code never signs in
    await fresh(id);
    const h = await passwordFirst(e);
    expect((await h.b.req('POST', `/interaction/${h.uid}/mfa`, { code: '000000' })).statusCode).toBe(401);
  });

  it('a recovery code signs a student in with two-step verification OFF; a student without it never sees the step', async () => {
    const e = email();
    const id = await mkUser(e);
    const f = await signedIn(e);
    const { codes } = await turnOn(f.b);
    const g = await passwordFirst(e);
    const ok = await g.b.follow(await g.b.req('POST', `/interaction/${g.uid}/mfa`, { code: codes[0]! }));
    expect(ok.res.statusCode).toBe(200);
    expect(await hasSecondFactor(identity, id)).toBe(false);
    const again = await passwordFirst(e);
    expect(again.end.body).not.toContain('Second step');
  });

  it('turning it off and asking for new recovery codes need a current code; moderators cannot turn it off', async () => {
    const e = email();
    const id = await mkUser(e);
    const f = await signedIn(e);
    const { secret, codes } = await turnOn(f.b);
    const off = await f.b.req('GET', '/account/security/off');
    const csrf = csrfOf(off.body);
    expect((await f.b.req('POST', '/account/security/off', { csrf, code: '000000' })).statusCode).toBe(401);
    expect(await hasSecondFactor(identity, id)).toBe(true);
    await fresh(id);
    const renew = await f.b.req('POST', '/account/security/codes', { csrf, code: codeFor(secret) });
    expect(renew.statusCode).toBe(200);
    const newCodes = recoveryOf(renew.body);
    expect(newCodes).toHaveLength(10);
    expect(newCodes).not.toContain(codes[0]);
    await fresh(id);
    const gone = await f.b.req('POST', '/account/security/off', { csrf, code: codeFor(secret) });
    expect(gone.statusCode).toBe(200);
    expect(await hasSecondFactor(identity, id)).toBe(false);
    const m = email();
    await mkUser(m, '{moderator}');
    const staff = await passwordFirst(m);
    const setup = await staff.b.req('POST', `/interaction/${staff.uid}/mfa`, { code: codeFor(secretOf(staff.end.body)) });
    await staff.b.follow(await staff.b.req('POST', `/interaction/${staff.uid}/mfa/done`));
    expect(setup.statusCode).toBe(200);
    const sc = csrfOf((await staff.b.req('GET', '/account/security/codes')).body);
    expect((await staff.b.req('POST', '/account/security/off', { csrf: sc, code: '000000' })).statusCode).toBe(403);
  });

  it('the Security page needs a signed-in session', async () => {
    const b = new Browser(app, ip());
    for (const u of ['/account/security', '/account/security/setup', '/account/security/codes', '/account/security/off']) expect((await b.req('GET', u)).statusCode).toBe(302);
    expect((await b.req('POST', '/account/security/confirm', { csrf: 'x', code: '123456' })).statusCode).toBe(302);
  });
});

describe('forgot password', () => {
  it('without two-step verification: the e-mailed code, then a new password is REQUIRED (no sign-in from it)', async () => {
    const e = email();
    await mkUser(e);
    const r = await forgotStart(e);
    const step = await r.b.req('POST', `/interaction/${r.uid}/forgot/verify`, { email: e, code: r.code });
    expect(step.body).toContain('Choose a new password');
    expect(step.body).not.toContain('Sign in without changing');
    expect((await r.b.req('POST', `/interaction/${r.uid}/forgot/continue`)).statusCode).toBe(400); // no way to skip
    expect((await r.b.req('GET', '/')).statusCode).toBe(302);
  });

  it('with two-step verification: the mailbox is not enough, the authenticator is needed, then they may sign in as they are', async () => {
    const e = email();
    const id = await mkUser(e);
    const { secret } = await turnOn((await signedIn(e)).b);
    await fresh(id);
    const r = await forgotStart(e);
    const second = await r.b.req('POST', `/interaction/${r.uid}/forgot/verify`, { email: e, code: r.code });
    expect(second.body).toContain('One more step');
    // skipping ahead does nothing
    expect((await r.b.req('POST', `/interaction/${r.uid}/forgot/continue`)).statusCode).toBe(400);
    expect((await r.b.req('POST', `/interaction/${r.uid}/forgot/password`, { password: 'x'.repeat(14), confirm: 'x'.repeat(14) })).statusCode).toBe(400);
    expect((await r.b.req('POST', `/interaction/${r.uid}/forgot/second`, { code: '000000' })).statusCode).toBe(401);
    const offer = await r.b.req('POST', `/interaction/${r.uid}/forgot/second`, { code: codeFor(secret) });
    expect(offer.body).toContain('Sign in without changing my password');
    const done = await r.b.follow(await r.b.req('POST', `/interaction/${r.uid}/forgot/continue`));
    expect(done.res.statusCode).toBe(200);
    expect((await r.b.req('GET', '/account')).statusCode).toBe(200); // signed in
    expect((await passwordFirst(e)).end.body).toContain('Second step'); // the old password still works as it did, and still needs the code
  });

  it('with two-step verification: after both proofs they can choose a new password and are signed in with it set', async () => {
    const e = email();
    const id = await mkUser(e);
    const { secret } = await turnOn((await signedIn(e)).b);
    await fresh(id);
    const r = await forgotStart(e);
    await r.b.req('POST', `/interaction/${r.uid}/forgot/verify`, { email: e, code: r.code });
    await r.b.req('POST', `/interaction/${r.uid}/forgot/second`, { code: codeFor(secret) });
    const newPw = 'a different long passphrase 31';
    expect((await r.b.req('POST', `/interaction/${r.uid}/forgot/password`, { password: 'short', confirm: 'short' })).statusCode).toBe(400);
    const done = await r.b.follow(await r.b.req('POST', `/interaction/${r.uid}/forgot/password`, { password: newPw, confirm: newPw }));
    expect(done.res.statusCode).toBe(200);
    expect((await r.b.req('GET', '/account')).statusCode).toBe(200);
    expect((await passwordFirst(e, GOOD)).end.body).toContain('wrong');
    expect((await passwordFirst(e, newPw)).end.body).toContain('Second step');
  });

  it('with two-step verification and no phone: a recovery code turns it off and a new password is required', async () => {
    const e = email();
    const id = await mkUser(e);
    const { codes } = await turnOn((await signedIn(e)).b);
    const r = await forgotStart(e);
    await r.b.req('POST', `/interaction/${r.uid}/forgot/verify`, { email: e, code: r.code });
    const out = await r.b.req('POST', `/interaction/${r.uid}/forgot/second`, { code: codes[0]! });
    expect(out.body).toContain('Choose a new password');
    expect(out.body).toContain('now off');
    expect(await hasSecondFactor(identity, id)).toBe(false);
    expect((await r.b.req('POST', `/interaction/${r.uid}/forgot/continue`)).statusCode).toBe(400);
    expect((await r.b.req('POST', `/interaction/${r.uid}/forgot/password`, { password: 'yet another long passphrase 5', confirm: 'yet another long passphrase 5' })).statusCode).toBe(200);
  });

  it('five wrong authenticator codes lock the person out of this route for 15 minutes', async () => {
    const e = email();
    const id = await mkUser(e);
    const { secret } = await turnOn((await signedIn(e)).b);
    await fresh(id);
    const r = await forgotStart(e);
    await r.b.req('POST', `/interaction/${r.uid}/forgot/verify`, { email: e, code: r.code });
    for (let i = 0; i < 4; i++) expect((await r.b.req('POST', `/interaction/${r.uid}/forgot/second`, { code: '000000' })).statusCode).toBe(401);
    expect((await r.b.req('POST', `/interaction/${r.uid}/forgot/second`, { code: '000000' })).statusCode).toBe(401);
    expect((await r.b.req('POST', `/interaction/${r.uid}/forgot/second`, { code: codeFor(secret) })).statusCode).toBe(429);
  });

  it('a ticket belongs to one browser: another browser cannot use it', async () => {
    const e = email();
    await mkUser(e);
    const r = await forgotStart(e);
    await r.b.req('POST', `/interaction/${r.uid}/forgot/verify`, { email: e, code: r.code });
    const other = new Browser(app, ip());
    expect((await other.req('POST', `/interaction/${r.uid}/forgot/password`, { password: GOOD + '1', confirm: GOOD + '1' })).statusCode).toBe(400);
  });
});

describe('session lifetimes and the browser limit', () => {
  it('students and teachers have no 7-day limit: a session ten days old still works, and it is only ended after 30 idle days', async () => {
    const e = email();
    await mkUser(e);
    const f = await signedIn(e);
    const sid = f.b.jar.get(SESSION)!.value;
    const ttl = await valkey.ttl(`portal:session:${sid}`);
    expect(ttl).toBeGreaterThan(29 * 24 * 3600);
    const raw = JSON.parse((await valkey.get(`portal:session:${sid}`))!);
    await valkey.set(`portal:session:${sid}`, JSON.stringify({ ...raw, createdAt: Date.now() - 10 * 24 * 3600 * 1000 }), 'KEEPTTL');
    expect((await f.b.req('GET', '/account')).statusCode).toBe(200);
  });

  it('at most 4 places for a student: the fifth sign-in stops at a list, and only the choice ends a sign-in', async () => {
    const e = email();
    await mkUser(e);
    const browsers: Browser[] = [];
    for (let i = 0; i < 4; i++) {
      const f = await signedIn(e);
      browsers.push(f.b);
      await new Promise((r) => setTimeout(r, 5));
    }
    // the fifth: nothing is ended, the person sees the list
    const b5 = new Browser(app, ip());
    const start = await b5.follow(await b5.req('GET', '/auth/start'));
    const uid = /\/interaction\/([^/"?]+)\/login"/.exec(start.res.body)![1]!;
    const end = await b5.follow(await b5.req('POST', `/interaction/${uid}/login`, { email: e, password: GOOD }));
    expect(end.res.body).toContain('4 places already');
    for (const b of browsers) expect((await b.req('GET', '/account')).statusCode).toBe(200);
    expect((await b5.req('GET', '/account')).statusCode).toBe(302); // not signed in yet
    const done = await chooseOldest(b5, end.res.body);
    expect(done.res.statusCode).toBe(200);
    expect((await b5.req('GET', '/account')).statusCode).toBe(200);
    expect((await browsers[0]!.req('GET', '/account')).statusCode).toBe(302); // the one that was chosen
    for (const b of browsers.slice(1)) expect((await b.req('GET', '/account')).statusCode).toBe(200);
  });

  it('a moderator has the same limit of 4 places', async () => {
    const e = email();
    const id = await mkUser(e, '{moderator}');
    const first = await passwordFirst(e);
    const secret = secretOf(first.end.body);
    await first.b.req('POST', `/interaction/${first.uid}/mfa`, { code: codeFor(secret) });
    await first.b.follow(await first.b.req('POST', `/interaction/${first.uid}/mfa/done`));
    const browsers = [first.b];
    for (let i = 0; i < 3; i++) {
      await fresh(id);
      await new Promise((r) => setTimeout(r, 5));
      const f = await passwordFirst(e);
      expect(f.end.body).toContain('Second step');
      await f.b.follow(await f.b.req('POST', `/interaction/${f.uid}/mfa`, { code: codeFor(secret) }));
      browsers.push(f.b);
    }
    await fresh(id);
    const f = await passwordFirst(e);
    const list = await f.b.follow(await f.b.req('POST', `/interaction/${f.uid}/mfa`, { code: codeFor(secret) }));
    expect(list.res.body).toContain('4 places already');
    for (const b of browsers) expect((await b.req('GET', '/account')).statusCode).toBe(200);
    await chooseOldest(f.b, list.res.body);
    expect((await f.b.req('GET', '/account')).statusCode).toBe(200);
    expect((await browsers[0]!.req('GET', '/account')).statusCode).toBe(302);
  });
});
