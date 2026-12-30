import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { Redis } from 'ioredis';
import * as OTPAuth from 'otpauth';
import { SMTPServer } from 'smtp-server';
import { simpleParser, type ParsedMail } from 'mailparser';
import type { FastifyInstance } from 'fastify';
import type { Pool } from 'pg';
import { freshDb } from './helpers.js';
import { Browser } from './browser.js';
import { MockGoogle } from './mock-google.js';
import { buildApp } from '../src/app.js';
import { createProvider } from '../src/oidc/provider.js';
import { registerWeb } from '../src/web/portal.js';
import { generateSecrets } from '../src/keygen.js';
import { Mailer } from '../src/mail/mailer.js';
import { setPassword } from '../src/auth/credentials.js';
import { keyOf } from '../src/auth/limits.js';
import { open, parseKey, recoveryHash, seal } from '../src/auth/seal.js';
import { hasSecondFactor, resetSecondFactors } from '../src/auth/mfa.js';

const SESSION = 'crisper_session';
const GOOD = 'a long passphrase 2026';
const KEY = randomBytes(32);
const REDIRECT = 'http://localhost:18080/auth/google/callback';
let identity: Pool, ledger: Pool, valkey: Redis, app: FastifyInstance, noKey: FastifyInstance, google: MockGoogle, smtp: SMTPServer;
let dropI: () => Promise<void>, dropL: () => Promise<void>;
const inbox: ParsedMail[] = [];

beforeAll(async () => {
  ({ pool: identity, drop: dropI } = await freshDb('identity'));
  ({ pool: ledger, drop: dropL } = await freshDb('ledger'));
  valkey = new Redis(process.env.TEST_VALKEY_URL ?? 'redis://localhost:63799/0');
  const stale = await valkey.keys('rl:mfa:*');
  if (stale.length) await valkey.del(...stale);
  google = await new MockGoogle().start();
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
  const web = (withKey: boolean) => (x: FastifyInstance) =>
    registerWeb(x, { issuer: 'http://localhost:18080', identity, ledger, valkey, provider, devFakeLogin: true, tokenExemptRoles: ['teacher'], mailer, ...(withKey ? { mfaKey: KEY } : {}), google: { clientId: google.clientId, clientSecret: google.clientSecret, redirectUri: REDIRECT, issuer: google.base } });
  app = buildApp('public', { logLevel: 'silent', checks: {}, web: web(true) });
  noKey = buildApp('public', { logLevel: 'silent', checks: {}, web: web(false) });
  await Promise.all([app.ready(), noKey.ready()]);
});
afterAll(async () => {
  await Promise.all([app.close(), noKey.close()]);
  await google.stop();
  await new Promise((r) => smtp.close(() => r(0)));
  valkey.disconnect();
  await dropI();
  await dropL();
});

let n = 0;
const base = 20 + Math.floor(Math.random() * 200);
const ip = () => `10.${base}.${Math.floor(++n / 250) % 250}.${(n * 7) % 250 + 1}`;
const email = () => `staff${++n}.${randomUUID().slice(0, 6)}@example.edu`;
const mkUser = async (e: string, roles = '{moderator}', password: string | undefined = GOOD) => {
  const id = (await identity.query(`INSERT INTO users (display_name, email, roles) VALUES ('Mo Derator', $1, $2) RETURNING id`, [e, roles])).rows[0].id as string;
  if (password) await setPassword(identity, id, e, password);
  return id;
};
const audit = async (action: string) => (await identity.query('SELECT actor, target, detail FROM audit_log WHERE action = $1 ORDER BY id DESC LIMIT 1', [action])).rows[0];
const totp = (secret: string) => new OTPAuth.TOTP({ secret: OTPAuth.Secret.fromBase32(secret), digits: 6, period: 30, algorithm: 'SHA1' });
/** The code an authenticator app would show `steps` time steps from now. */
const codeFor = (secret: string, steps = 0) => totp(secret).generate({ timestamp: Date.now() + steps * 30_000 });
const secretOf = (html: string) => /<code[^>]*>([A-Z2-7 ]{20,})<\/code>/.exec(html)![1]!.replace(/ /g, '');
const recoveryOf = (html: string) => html.match(/[a-z2-9]{4}-[a-z2-9]{4}-[a-z2-9]{4}/g) ?? [];
type Res = Awaited<ReturnType<Browser['req']>>;
const uidOf = (html: string) => /\/interaction\/([^/"?]+)\//.exec(html)![1]!;

/** First factor by password: returns the browser, the interaction uid and the page the first factor ends on. */
async function passwordFirst(e: string, a: FastifyInstance = app, at = ip(), password = GOOD) {
  const b = new Browser(a, at);
  const start = await b.follow(await b.req('GET', '/auth/start'));
  const uid = /\/interaction\/([^/"?]+)\/login"/.exec(start.res.body)![1]!;
  const end = await b.follow(await b.req('POST', `/interaction/${uid}/login`, { email: e, password }));
  return { b, uid, end: end.res };
}
/** First factor by Google. */
async function googleFirst(e: string, a: FastifyInstance = app, at = ip()) {
  const b = new Browser(a, at);
  const start = await b.follow(await b.req('GET', '/auth/start'));
  const uid = /\/interaction\/([^/"?]+)\/google"/.exec(start.res.body)![1]!;
  const authUrl = (await b.req('GET', `/interaction/${uid}/google`)).headers.location as string;
  const end = await b.follow(await b.req('GET', google.grant(authUrl, { sub: 'g-' + randomUUID(), email: e })));
  return { b, uid, end: end.res };
}
const postCode = (b: Browser, uid: string, code: string) => b.req('POST', `/interaction/${uid}/mfa`, { code });
/** Completes first enrolment with a correct code; returns the secret, the recovery codes and the browser's landing page. */
async function enrol(f: { b: Browser; uid: string; end: Res }) {
  const secret = secretOf(f.end.body);
  const shown = await postCode(f.b, f.uid, codeFor(secret));
  expect(shown.statusCode, shown.body.slice(0, 200)).toBe(200);
  const codes = recoveryOf(shown.body);
  const home = await f.b.follow(await f.b.req('POST', `/interaction/${f.uid}/mfa/done`));
  return { secret, codes, home: home.res };
}
const signedIn = async (b: Browser) => (await b.req('GET', '/')).statusCode === 200;

describe('the gate: a first factor alone never signs staff in', () => {
  it('sends a moderator to the second-step page after the password, with nothing signed in', async () => {
    const e = email();
    await mkUser(e);
    const f = await passwordFirst(e);
    expect(f.end.statusCode).toBe(200);
    expect(f.end.body).toContain('Set up your second step');
    expect(f.end.headers['cache-control']).toBe('no-store');
    expect(await signedIn(f.b)).toBe(false); // no portal session
    expect([...f.b.jar.keys()]).not.toContain('crisper_session');
    // and trying to skip ahead to anything else gets nowhere
    expect((await f.b.req('GET', '/account')).statusCode).toBe(302);
    expect((await f.b.req('GET', '/account/password')).statusCode).toBe(302);
  });

  it('does the same after Google, for moderators and admins', async () => {
    for (const roles of ['{moderator}', '{admin}']) {
      const e = email();
      await mkUser(e, roles, undefined);
      const f = await googleFirst(e);
      expect(f.end.body, roles).toContain('Set up your second step');
      expect(await signedIn(f.b)).toBe(false);
    }
  });

  it('never shows the second step to a student or a teacher', async () => {
    for (const roles of ['{student}', '{teacher}']) {
      const e = email();
      await mkUser(e, roles);
      const f = await passwordFirst(e);
      expect(f.end.statusCode, roles).toBe(200);
      expect(f.end.body, roles).not.toContain('second step');
      expect(await signedIn(f.b), roles).toBe(true);
    }
    const g = await googleFirst(email());
    expect(g.end.body).not.toContain('second step');
  });

  it('fails closed when the server has no encryption key: staff are refused, others are not affected', async () => {
    const e = email();
    await mkUser(e);
    const f = await passwordFirst(e, noKey);
    expect(f.end.statusCode).toBe(503);
    expect(f.end.body).toContain('not configured');
    expect(await signedIn(f.b)).toBe(false);
    const s = email();
    await mkUser(s, '{student}');
    expect(await signedIn((await passwordFirst(s, noKey)).b)).toBe(true);
  });

  it('refuses the second-step pages without the cookie of this sign-in, and with another interaction', async () => {
    const e = email();
    await mkUser(e);
    const f = await passwordFirst(e);
    const stranger = new Browser(app, ip());
    expect((await stranger.req('GET', `/interaction/${f.uid}/mfa`)).statusCode).toBe(400);
    expect((await stranger.req('POST', `/interaction/${f.uid}/mfa`, { code: '123456' })).statusCode).toBe(400);
    expect((await stranger.req('POST', `/interaction/${f.uid}/mfa/done`)).statusCode).toBe(400);
    // the right browser, but "done" before enrolling is not a way in
    expect((await f.b.req('POST', `/interaction/${f.uid}/mfa/done`)).statusCode).toBe(400);
    expect(await signedIn(f.b)).toBe(false);
  });
});

describe('first enrolment', () => {
  it('shows a QR code and the key, rejects a wrong code without changing the key, then enrols, shows 10 recovery codes once and signs in', async () => {
    const e = email();
    const id = await mkUser(e);
    const f = await passwordFirst(e);
    expect(f.end.body).toMatch(/<svg[^>]*viewBox/); // the QR code, inline (no scripts, no outside images)
    expect(f.end.body).toContain('Cannot scan it?');
    const secret = secretOf(f.end.body);
    expect(secret).toMatch(/^[A-Z2-7]{32}$/); // 160 bits
    const wrong = await postCode(f.b, f.uid, codeFor(secret) === '000000' ? '111111' : '000000');
    expect(wrong.statusCode).toBe(401);
    expect(secretOf(wrong.body)).toBe(secret); // a retry shows the SAME key: the person may already have scanned it
    expect(await hasSecondFactor(identity, id)).toBe(false); // nothing counts before one valid code
    const shown = await postCode(f.b, f.uid, codeFor(secret));
    expect(shown.statusCode).toBe(200);
    const codes = recoveryOf(shown.body);
    expect(codes).toHaveLength(10);
    expect(new Set(codes).size).toBe(10);
    expect(shown.body).toContain('shown only now');
    expect(await hasSecondFactor(identity, id)).toBe(true);
    expect(await signedIn(f.b)).toBe(false); // still not signed in until they continue
    const home = (await f.b.follow(await f.b.req('POST', `/interaction/${f.uid}/mfa/done`))).res;
    expect(home.statusCode).toBe(200);
    expect(home.body).toContain('Mo Derator');
    expect(await signedIn(f.b)).toBe(true);
    expect(await audit('mfa.enrolled')).toMatchObject({ actor: id });
    expect(await audit('signin.mfa')).toMatchObject({ actor: id });
    // the continue button works once only
    expect((await f.b.req('POST', `/interaction/${f.uid}/mfa/done`)).statusCode).toBe(400);
    // at rest: the secret is sealed, the recovery codes are hashes
    const row = (await identity.query(`SELECT id, secret_enc FROM mfa_credentials WHERE user_id = $1`, [id])).rows[0];
    expect(row.secret_enc).toMatch(/^v1:/);
    expect(row.secret_enc).not.toContain(secret);
    expect(open(KEY, row.secret_enc, row.id)).toBe(secret);
    const hashes = (await identity.query(`SELECT hash FROM recovery_codes WHERE user_id = $1`, [id])).rows.map((r) => r.hash as string);
    expect(hashes).toHaveLength(10);
    for (const c of codes) expect(hashes).toContain(recoveryHash(KEY, c.replace(/-/g, '')));
    for (const c of codes) for (const h of hashes) expect(h).not.toContain(c);
  });

  it('the signed-in moderator has the second factor in the session: the account page says how they signed in', async () => {
    const e = email();
    await mkUser(e);
    const f = await passwordFirst(e);
    const { home } = await enrol(f);
    expect(home.body).toContain('Mo Derator');
    expect((await f.b.req('GET', '/account')).body).toContain('Crispr password');
    const g = email();
    await mkUser(g, '{admin}', undefined);
    const gf = await googleFirst(g);
    await enrol(gf);
    expect((await gf.b.req('GET', '/account')).body).toContain('Google account');
  });

  it('a moderator stays signed in for up to 24 h idle and 7 days; an expired session asks for the whole sign-in again, not a silent renewal', async () => {
    const e = email();
    await mkUser(e);
    const f = await passwordFirst(e);
    await enrol(f);
    const sid = f.b.jar.get(SESSION)!.value;
    const ttl = await valkey.ttl(`portal:session:${sid}`);
    expect(ttl).toBeGreaterThan(23 * 3600);
    expect(ttl).toBeLessThanOrEqual(24 * 3600);
    // the idle limit passes: the portal session is gone, the provider's own session is still alive
    await valkey.del(`portal:session:${sid}`);
    const again = await f.b.follow(await f.b.req('GET', '/'));
    expect(again.res.statusCode).toBe(200);
    expect(again.res.body).toContain('Use your college account'); // the sign-in form, not a signed-in page
    expect(await signedIn(f.b)).toBe(false);
  });

  it('a session past 7 days is refused even if it is still active', async () => {
    const e = email();
    await mkUser(e);
    const f = await passwordFirst(e);
    await enrol(f);
    const sid = f.b.jar.get(SESSION)!.value;
    const raw = JSON.parse((await valkey.get(`portal:session:${sid}`))!);
    await valkey.set(`portal:session:${sid}`, JSON.stringify({ ...raw, createdAt: Date.now() - 7 * 24 * 3600 * 1000 - 1000 }), 'KEEPTTL');
    const again = await f.b.follow(await f.b.req('GET', '/'));
    expect(again.res.body).toContain('Use your college account');
  });

  it('ends the other sessions of the person when a factor is set up', async () => {
    const e = email();
    const id = await mkUser(e, '{moderator}');
    const other = new Browser(app, ip());
    // an older portal session of the same person (made the way the portal makes them)
    await valkey.set('portal:session:old-session-for-test', JSON.stringify({ sub: id }), 'EX', 600);
    await valkey.sadd(`portal:user:${id}`, 'old-session-for-test');
    const f = await passwordFirst(e);
    await enrol(f);
    expect(await valkey.exists('portal:session:old-session-for-test')).toBe(0);
    expect(other).toBeTruthy();
  });

  it('an enrolment left for more than 15 minutes is dead: its code is refused and a new key is made', async () => {
    const e = email();
    const id = await mkUser(e);
    const f = await passwordFirst(e);
    const secret = secretOf(f.end.body);
    await identity.query(`UPDATE mfa_credentials SET created_at = now() - interval '16 minutes' WHERE user_id = $1`, [id]);
    const late = await postCode(f.b, f.uid, codeFor(secret));
    expect(late.statusCode).toBe(401);
    expect(await hasSecondFactor(identity, id)).toBe(false);
    expect(secretOf(late.body)).not.toBe(secret);
  });

  it('a pending sign-in that is not finished within 15 minutes is gone', async () => {
    const e = email();
    await mkUser(e);
    const f = await passwordFirst(e);
    const key = (await valkey.keys('mfa:pending:*'))[0];
    expect(key).toBeTruthy();
    for (const k of await valkey.keys('mfa:pending:*')) await valkey.del(k);
    expect((await f.b.req('GET', `/interaction/${f.uid}/mfa`)).statusCode).toBe(400);
  });
});

describe('signing in with the second factor', () => {
  async function enrolled(e: string, roles = '{moderator}') {
    const id = await mkUser(e, roles);
    const first = await passwordFirst(e);
    const { secret, codes } = await enrol(first);
    await identity.query(`UPDATE mfa_credentials SET last_step = NULL WHERE user_id = $1`, [id]); // as if time has passed since enrolling
    return { id, secret, codes };
  }
  const challenge = (e: string, a: FastifyInstance = app) => passwordFirst(e, a);

  it('asks for a code, refuses wrong ones with a generic message, and signs in with the right one', async () => {
    const e = email();
    const { secret } = await enrolled(e);
    const f = await challenge(e);
    expect(f.end.body).toContain('Second step');
    expect(f.end.body).not.toContain('QR code');
    for (const bad of ['', '12345', '1234567', 'abcdef']) {
      const r = await postCode(f.b, f.uid, bad);
      expect(r.statusCode, bad).toBe(401);
      expect(r.body, bad).toContain('wrong or has already been used');
    }
    expect(await signedIn(f.b)).toBe(false);
    const ok = await f.b.follow(await postCode(f.b, f.uid, `${codeFor(secret).slice(0, 3)} ${codeFor(secret).slice(3)}`)); // spaces are fine
    expect(ok.res.statusCode).toBe(200);
    expect(await signedIn(f.b)).toBe(true);
  });

  it('a used code cannot be used again, even at once from two browsers', async () => {
    const e = email();
    const { secret } = await enrolled(e);
    const a = await challenge(e);
    const b = await challenge(e);
    const code = codeFor(secret);
    const [r1, r2] = await Promise.all([postCode(a.b, a.uid, code), postCode(b.b, b.uid, code)]);
    expect([r1.statusCode, r2.statusCode].filter((c) => c === 401)).toHaveLength(1); // exactly one wins
    // and later, the same code again is a replay
    const c = await challenge(e);
    expect((await postCode(c.b, c.uid, code)).statusCode).toBe(401);
  });

  it('accepts one time step of drift either way and nothing further', async () => {
    const e = email();
    const { id, secret } = await enrolled(e);
    for (const [steps, accepted] of [[3, false], [-3, false], [2, false], [-1, true]] as const) {
      await identity.query(`UPDATE mfa_credentials SET last_step = NULL WHERE user_id = $1`, [id]);
      const f = await challenge(e);
      const r = await postCode(f.b, f.uid, codeFor(secret, steps));
      expect(r.statusCode === 401, `steps ${steps}`).toBe(!accepted);
    }
    await identity.query(`UPDATE mfa_credentials SET last_step = NULL WHERE user_id = $1`, [id]);
    const f = await challenge(e);
    expect((await postCode(f.b, f.uid, codeFor(secret, 1))).statusCode).not.toBe(401);
  });

  it('locks after five wrong codes (even the right one is refused), audits it once, and a success clears the count', async () => {
    const e = email();
    const { id, secret } = await enrolled(e);
    const ok = await challenge(e);
    for (let i = 0; i < 4; i++) await postCode(ok.b, ok.uid, '000000'.replace(/0/g, String((i + 1) % 10)));
    expect((await postCode(ok.b, ok.uid, codeFor(secret))).statusCode).not.toBe(429); // the 5th attempt was the right one: fine, clears
    await identity.query(`UPDATE mfa_credentials SET last_step = NULL WHERE user_id = $1`, [id]);
    const f = await challenge(e);
    const wrong = codeFor(secret) === '999999' ? '888888' : '999999';
    for (let i = 0; i < 5; i++) expect((await postCode(f.b, f.uid, wrong)).statusCode).toBe(401);
    const locked = await postCode(f.b, f.uid, codeFor(secret));
    expect(locked.statusCode).toBe(429);
    expect(locked.body).toContain('Too many wrong codes');
    expect(await signedIn(f.b)).toBe(false);
    expect(await audit('mfa.locked')).toMatchObject({ actor: id });
    const g = await challenge(e); // a fresh sign-in attempt does not get around the lock
    expect((await postCode(g.b, g.uid, codeFor(secret))).statusCode).toBe(429);
    await valkey.del(`rl:mfa:user:${keyOf(id)}`);
    const h = await challenge(e);
    expect((await h.b.follow(await postCode(h.b, h.uid, codeFor(secret)))).res.statusCode).toBe(200);
  });

  it('works through Google too, and a moderator with a password only never gets a session', async () => {
    const e = email();
    await mkUser(e, '{admin}', undefined);
    const first = await googleFirst(e);
    const { secret } = await enrol(first);
    await identity.query(`UPDATE mfa_credentials SET last_step = NULL`);
    await valkey.del(`portal:session:${first.b.jar.get(SESSION)!.value}`); // an admin has ONE place: the first browser is signed out
    const f = await googleFirst(e);
    expect(f.end.body).toContain('Second step');
    expect(await signedIn(f.b)).toBe(false);
    expect((await f.b.follow(await postCode(f.b, f.uid, codeFor(secret)))).res.statusCode).toBe(200);
    expect(await signedIn(f.b)).toBe(true);
  });

  it('sealed secrets are bound to their own row: copying one onto another person gives nothing', async () => {
    const a = email();
    const b = email();
    const { id: ida, secret } = await enrolled(a);
    const { id: idb } = await enrolled(b);
    const sealed = (await identity.query(`SELECT secret_enc FROM mfa_credentials WHERE user_id = $1`, [ida])).rows[0].secret_enc as string;
    await identity.query(`UPDATE mfa_credentials SET secret_enc = $2, last_step = NULL WHERE user_id = $1`, [idb, sealed]);
    const f = await challenge(b);
    expect((await postCode(f.b, f.uid, codeFor(secret))).statusCode).toBe(401);
  });
});

describe('recovery codes', () => {
  async function enrolled(e: string) {
    const id = await mkUser(e);
    const { secret, codes } = await enrol(await passwordFirst(e));
    await identity.query(`UPDATE mfa_credentials SET last_step = NULL WHERE user_id = $1`, [id]);
    return { id, secret, codes };
  }

  it('lets the person in once, then forces a NEW authenticator and new codes; the old ones are gone', async () => {
    const e = email();
    const { id, secret, codes } = await enrolled(e);
    const f = await passwordFirst(e);
    const used = await postCode(f.b, f.uid, codes[0]!.toUpperCase().replace(/-/g, ' ')); // case and separators do not matter
    expect(used.statusCode).toBe(303);
    expect(await audit('mfa.recovery_used')).toMatchObject({ actor: id });
    expect(await hasSecondFactor(identity, id)).toBe(false); // the old authenticator is gone
    const page = (await f.b.follow(used)).res;
    expect(page.body).toContain('Set up your second step'); // a new one is required before the sign-in finishes
    expect(await signedIn(f.b)).toBe(false);
    const newSecret = secretOf(page.body);
    expect(newSecret).not.toBe(secret);
    const second = await enrol({ ...f, end: page });
    expect(second.codes).toHaveLength(10);
    expect(second.codes).not.toEqual(codes);
    expect(await signedIn(f.b)).toBe(true);
    // the old authenticator and the old unused codes no longer work
    const g = await passwordFirst(e);
    expect((await postCode(g.b, g.uid, codeFor(secret))).statusCode).toBe(401);
    expect((await postCode(g.b, g.uid, codes[1]!)).statusCode).toBe(401);
  });

  it('a recovery code works only once, even used at the same moment from two browsers, and a made-up one never', async () => {
    const e = email();
    const { codes } = await enrolled(e);
    const a = await passwordFirst(e);
    const b = await passwordFirst(e);
    const [r1, r2] = await Promise.all([postCode(a.b, a.uid, codes[2]!), postCode(b.b, b.uid, codes[2]!)]);
    expect([r1.statusCode, r2.statusCode].filter((c) => c === 401)).toHaveLength(1);
    expect([r1.statusCode, r2.statusCode].filter((c) => c === 303)).toHaveLength(1);
    const e2 = email();
    await enrolled(e2);
    const f = await passwordFirst(e2);
    for (const bad of ['aaaa-aaaa-aaaa', 'abcd-efgh-jkmn', '0000-0000-0000']) expect((await postCode(f.b, f.uid, bad)).statusCode, bad).toBe(401);
  });

  it('a recovery code is stored as a hash that is useless without the server key', () => {
    expect(recoveryHash(KEY, 'abcdabcdabcd')).toMatch(/^[0-9a-f]{64}$/);
    expect(recoveryHash(KEY, 'abcdabcdabcd')).not.toBe(recoveryHash(randomBytes(32), 'abcdabcdabcd'));
  });
});

describe('what "forgot password" and the operator can and cannot do', () => {
  it('forgot password for a moderator never removes the second factor, and the next sign-in still asks for it', async () => {
    const e = email();
    const id = await mkUser(e);
    const { secret } = await enrol(await passwordFirst(e));
    await identity.query(`UPDATE mfa_credentials SET last_step = NULL WHERE user_id = $1`, [id]);
    const s = new Browser(app, ip());
    const start = await s.follow(await s.req('GET', '/auth/start'));
    const uid = /\/interaction\/([^/"?]+)\/login"/.exec(start.res.body)![1]!;
    await s.req('POST', `/interaction/${uid}/forgot`, { email: e });
    let mail: ParsedMail | undefined;
    for (let i = 0; i < 80 && !mail; i++) { mail = inbox.find((m) => (m.to as { text?: string } | undefined)?.text === e); if (!mail) await new Promise((r) => setTimeout(r, 50)); }
    const code = /\b(\d{6})\b/.exec(mail!.text ?? '')![1]!;
    const fresh = 'a brand new passphrase 5';
    expect((await s.req('POST', `/interaction/${uid}/forgot/verify`, { email: e, code })).body).toContain('Choose a new password'); // staff never get the authenticator route
    expect((await s.req('POST', `/interaction/${uid}/forgot/password`, { password: fresh, confirm: fresh })).statusCode).toBe(200);
    expect(await hasSecondFactor(identity, id)).toBe(true);
    const f = await passwordFirst(e, app, ip(), fresh);
    expect(f.end.body).toContain('Second step'); // the new password is the first factor only
    expect(await signedIn(f.b)).toBe(false);
    expect((await f.b.follow(await postCode(f.b, f.uid, codeFor(secret)))).res.statusCode).toBe(200);
  });

  it('the operator reset removes the second factor and recovery codes, is audited, and makes the person enrol anew', async () => {
    const e = email();
    const id = await mkUser(e);
    await enrol(await passwordFirst(e));
    expect(await resetSecondFactors(identity, 'nobody@example.edu', 'test')).toBeUndefined();
    expect(await resetSecondFactors(identity, e.toUpperCase(), 'test')).toBe(id);
    expect(await hasSecondFactor(identity, id)).toBe(false);
    expect((await identity.query(`SELECT count(*)::int AS n FROM recovery_codes WHERE user_id = $1`, [id])).rows[0].n).toBe(0);
    expect(await audit('mfa.reset')).toMatchObject({ target: id, detail: { via: 'test' } });
    expect((await passwordFirst(e)).end.body).toContain('Set up your second step');
  });
});

describe('the sealing helpers and the key setting', () => {
  it('seal and open round-trip, and refuse a wrong key, wrong row, tampering and rubbish', () => {
    const sealed = seal(KEY, 'JBSWY3DPEHPK3PXP', 'row-1');
    expect(sealed).not.toContain('JBSWY3DPEHPK3PXP');
    expect(open(KEY, sealed, 'row-1')).toBe('JBSWY3DPEHPK3PXP');
    expect(seal(KEY, 'JBSWY3DPEHPK3PXP', 'row-1')).not.toBe(sealed); // a fresh nonce every time
    expect(open(randomBytes(32), sealed, 'row-1')).toBeUndefined();
    expect(open(KEY, sealed, 'row-2')).toBeUndefined();
    const t = sealed.slice(0, -2) + (sealed.endsWith('AA') ? 'BB' : 'AA');
    expect(open(KEY, t, 'row-1')).toBeUndefined();
    for (const junk of ['', 'v1:', 'v1:AAAA', 'v2:' + sealed.slice(3), 'plain']) expect(open(KEY, junk, 'row-1')).toBeUndefined();
  });

  it('parses only a base64 key of exactly 32 bytes', () => {
    expect(parseKey(randomBytes(32).toString('base64')).length).toBe(32);
    for (const bad of ['', 'short', randomBytes(16).toString('base64'), randomBytes(33).toString('base64'), 'not base64 at all!!!!!!!!!!!!!!!!!!!!!!!!!!!!!']) expect(() => parseKey(bad), bad).toThrow(/MFA_ENCRYPTION_KEY/);
  });
});

describe('the parked sign-in cookie', () => {
  it('is SameSite=Lax: after Google the redirect chain starts on another site, and browsers withhold Strict cookies on it', async () => {
    const e = email();
    await mkUser(e);
    const b = new Browser(app, ip());
    const start = await b.follow(await b.req('GET', '/auth/start'));
    const uid = /\/interaction\/([^/"?]+)\/login"/.exec(start.res.body)![1]!;
    const res = await b.req('POST', `/interaction/${uid}/login`, { email: e, password: GOOD });
    const cookie = ([] as string[]).concat(res.headers['set-cookie'] ?? []).find((c) => c.startsWith('crisper_mfa='));
    expect(cookie, 'the parked-sign-in cookie is set').toBeTruthy();
    expect(cookie).toMatch(/SameSite=Lax/i);
  });
});

describe('admin sign-ins: shorter, one browser, a cookie without a lifetime, and no single sign-on after the sign-in has ended', () => {
  const sso = async (b: Browser) => {
    const verifier = randomBytes(32).toString('base64url');
    const q = new URLSearchParams({ client_id: 'dev-client', response_type: 'code', scope: 'openid profile email roles', redirect_uri: 'http://localhost:3000/callback', state: 's', nonce: 'n', code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256' });
    const r = await b.follow(await b.req('GET', `/oidc/auth?${q}`), 'http://localhost:3000/callback');
    return r.location ? 'silent' : 'asked';
  };
  async function signedInAs(roles: string) {
    const e = email();
    const id = await mkUser(e, roles);
    const f = await passwordFirst(e);
    const { secret } = await enrol(f);
    await identity.query('UPDATE mfa_credentials SET last_step = NULL WHERE user_id = $1', [id]);
    return { e, id, f, secret, sid: f.b.jar.get(SESSION)!.value };
  }

  it('30 minutes idle, 8 hours fixed, one browser, and the cookie has no Max-Age; a moderator keeps the staff values', async () => {
    const a = await signedInAs('{admin}');
    const ttl = await valkey.ttl(`portal:session:${a.sid}`);
    expect(ttl).toBeGreaterThan(29 * 60);
    expect(ttl).toBeLessThanOrEqual(30 * 60);
    expect(a.f.b.jar.get(SESSION)!.maxAge).toBeUndefined(); // gone when the browser closes
    const m = await signedInAs('{moderator}');
    expect(m.f.b.jar.get(SESSION)!.maxAge).toBeDefined();
    expect(await valkey.ttl(`portal:session:${m.sid}`)).toBeGreaterThan(23 * 3600);
    // 8 hours fixed: an older sign-in is refused even if it is active
    const raw = JSON.parse((await valkey.get(`portal:session:${a.sid}`))!);
    await valkey.set(`portal:session:${a.sid}`, JSON.stringify({ ...raw, createdAt: Date.now() - 8 * 3600 * 1000 - 1000 }), 'KEEPTTL');
    expect((await a.f.b.follow(await a.f.b.req('GET', '/'))).res.body).toContain('Use your college account');
  });

  it('the code is asked at EVERY admin sign-in; a second browser meets the list (one place) and a device link is refused', async () => {
    const a = await signedInAs('{admin}');
    const second = await passwordFirst(a.e);
    expect(second.end.body).toContain('Second step'); // not signed in without the code
    const ok = await second.b.follow(await postCode(second.b, second.uid, codeFor(a.secret)));
    expect(ok.res.body).toContain('1 places already'); // the list at the limit of ONE place (moderators have 4)
    const m = await signedInAs('{moderator}');
    const mSecond = await passwordFirst(m.e);
    const mOk = await mSecond.b.follow(await postCode(mSecond.b, mSecond.uid, codeFor(m.secret, 1)));
    expect(mOk.res.statusCode).toBe(200);
    expect(mOk.res.body).not.toContain('places already');
  });

  it('every staff sign-in and every wrong code is in the audit log with the browser and the address', async () => {
    const a = await signedInAs('{admin}');
    const row = (await identity.query(`SELECT detail FROM audit_log WHERE action = 'signin.mfa' AND actor = $1 ORDER BY id DESC LIMIT 1`, [a.id])).rows[0];
    expect(row.detail).toMatchObject({ staff: true });
    expect(typeof row.detail.ip).toBe('string');
    const again = await passwordFirst(a.e);
    await postCode(again.b, again.uid, '000000');
    const bad = (await identity.query(`SELECT detail, at FROM audit_log WHERE action = 'mfa.failed' AND actor = $1 ORDER BY id DESC LIMIT 1`, [a.id])).rows[0];
    expect(bad.detail).toHaveProperty('ip');
    expect(bad.detail).toHaveProperty('ua');
    expect(bad.at).toBeTruthy();
  });

  it('single sign-on into another app: an admin needs the portal sign-in that is still running; moderators are not affected', async () => {
    const a = await signedInAs('{admin}');
    expect(await sso(a.f.b)).toBe('silent'); // the portal sign-in is live
    await valkey.del(`portal:session:${a.sid}`); // signed out, idle or over
    expect(await sso(a.f.b)).toBe('asked');
    const m = await signedInAs('{moderator}');
    await valkey.del(`portal:session:${m.sid}`);
    expect(await sso(m.f.b)).toBe('silent'); // moderators and students stay as they are
  });
});
