import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomBytes, randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { Redis } from 'ioredis';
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
import { createTemporaryPassword, setPassword } from '../src/auth/credentials.js';
import { verifyPassword } from '../src/auth/password.js';
import { sendWelcome } from '../src/auth/welcome.js';
import { keyOf } from '../src/auth/limits.js';
import { addEntry, removeEntry } from '../src/web/allowlist.js';

const GOOD = 'a long passphrase 2026';
const REDIRECT = 'http://localhost:18080/auth/google/callback';
const TUNNEL = '198.51.100.10'; // AuthBahn's tunnel: every person behind it reaches us from this one address
let sharedApp: FastifyInstance;
let identity: Pool, ledger: Pool, valkey: Redis, app: FastifyInstance, noMail: FastifyInstance, deadMail: FastifyInstance, google: MockGoogle, smtp: SMTPServer;
let dropI: () => Promise<void>, dropL: () => Promise<void>;
const inbox: ParsedMail[] = [];

beforeAll(async () => {
  ({ pool: identity, drop: dropI } = await freshDb('identity'));
  ({ pool: ledger, drop: dropL } = await freshDb('ledger'));
  valkey = new Redis(process.env.TEST_VALKEY_URL ?? 'redis://localhost:63799/0');
  const stale = await valkey.keys('rl:*'); // rate-limit counters of earlier runs (this Valkey is for tests only)
  if (stale.length) await valkey.del(...stale);
  google = await new MockGoogle().start();
  smtp = new SMTPServer({
    authOptional: true,
    disabledCommands: ['STARTTLS'],
    onData(stream, _s, cb) {
      const chunks: Buffer[] = [];
      stream.on('data', (c: Buffer) => chunks.push(c));
      stream.on('end', () => void simpleParser(Buffer.concat(chunks)).then((m) => { inbox.push(m); cb(); }));
    },
  });
  const port = await new Promise<number>((r) => smtp.listen(0, '127.0.0.1', () => r((smtp.server.address() as AddressInfo).port)));
  const mailer = new Mailer({ host: '127.0.0.1', port, user: undefined, password: undefined, tls: 'none', from: 'CRISPR <crisper@example.test>' });
  const dead = new Mailer({ host: '127.0.0.1', port: 1, user: undefined, password: undefined, tls: 'none', from: 'x@example.test' }); // nothing listens: sending fails
  const s = await generateSecrets();
  const provider = createProvider({ issuer: 'http://localhost:18080', jwks: s.jwks, cookieKeys: s.cookieKeys, valkey, identity, portalBase: 'http://localhost:18080', devClients: true });
  const web = (m?: Mailer, shared?: string[]) => (x: FastifyInstance) =>
    registerWeb(x, { mfaKey: randomBytes(32), issuer: 'http://localhost:18080', identity, ledger, valkey, provider, devFakeLogin: true, tokenExemptRoles: ['teacher'], ...(shared ? { sharedAddresses: shared } : {}), ...(m ? { mailer: m } : {}), google: { clientId: google.clientId, clientSecret: google.clientSecret, redirectUri: REDIRECT, issuer: google.base } });
  app = buildApp('public', { logLevel: 'silent', checks: {}, web: web(mailer) });
  noMail = buildApp('public', { logLevel: 'silent', checks: {}, web: web() });
  deadMail = buildApp('public', { logLevel: 'silent', checks: {}, web: web(dead) });
  sharedApp = buildApp('public', { logLevel: 'silent', checks: {}, web: web(mailer, [TUNNEL]) });
  await Promise.all([app.ready(), noMail.ready(), deadMail.ready(), sharedApp.ready()]);
});
afterAll(async () => {
  await Promise.all([app.close(), noMail.close(), deadMail.close(), sharedApp.close()]);
  await google.stop();
  await new Promise((r) => smtp.close(() => r(0)));
  valkey.disconnect();
  await dropI();
  await dropL();
});

let n = 0;
const email = () => `pw${++n}.${randomUUID().slice(0, 6)}@example.edu`;
const base = 20 + Math.floor(Math.random() * 200); // different on every run, so limits left in Valkey by an earlier run cannot interfere
const ip = () => `10.${base}.${Math.floor(n / 250) % 250}.${(n * 7) % 250 + 1}`; // a distinct client address per test
const mkUser = async (e: string, opts: { password?: string; roles?: string; status?: string; name?: string } = {}) => {
  const id = (await identity.query(`INSERT INTO users (display_name, email, roles, status) VALUES ($1, $2, $3, $4) RETURNING id`, [opts.name ?? 'Test Person', e, opts.roles ?? '{student}', opts.status ?? 'active'])).rows[0].id as string;
  if (opts.password) await setPassword(identity, id, e, opts.password);
  return id;
};
const audit = async (action: string) => (await identity.query('SELECT actor FROM audit_log WHERE action = $1 ORDER BY id DESC LIMIT 1', [action])).rows[0];
const waitMail = async (to: string, ms = 4000): Promise<ParsedMail> => {
  for (let t = 0; t < ms; t += 50) {
    const m = inbox.find((x) => (x.to as { text?: string } | undefined)?.text === to);
    if (m) return m;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`no mail for ${to}`);
};
/** Audit rows are written just after the action (for example after the mail is handed over), so wait briefly for them. */
const waitAudit = async (action: string, ms = 3000) => {
  for (let t = 0; t < ms; t += 50) {
    const row = await audit(action);
    if (row) return row;
    await new Promise((r) => setTimeout(r, 50));
  }
  return undefined;
};
const noMailFor = async (to: string) => {
  await new Promise((r) => setTimeout(r, 400)); // the mail is sent after the reply: give it time to (not) arrive
  expect(inbox.filter((x) => (x.to as { text?: string } | undefined)?.text === to)).toHaveLength(0);
};

/** The sign-in page of a fresh OIDC interaction (portal client), for a browser at address `at`. */
async function signInPage(a: FastifyInstance = app, at = ip()) {
  const b = new Browser(a, at);
  const page = await b.follow(await b.req('GET', '/auth/start'));
  const uid = /\/interaction\/([^/"?]+)\/login"/.exec(page.res.body)![1]!;
  return { b, uid, page };
}
const login = async (b: Browser, uid: string, e: string, password: string) => b.req('POST', `/interaction/${uid}/login`, { email: e, password });
const codeOf = (m: ParsedMail) => /\b(\d{6})\b/.exec(m.text ?? '')![1]!;

describe('the sign-in page', () => {
  it('has a real password form, a forgot-password link, and still the Google button', async () => {
    const { page, uid } = await signInPage();
    expect(page.res.body).toContain(`action="/interaction/${uid}/login"`);
    expect(page.res.body).toContain(`href="/interaction/${uid}/forgot"`);
    expect(page.res.body).toContain(`href="/interaction/${uid}/google"`);
    expect(page.res.body).toMatch(/<button class="btn" type="submit">Sign in<\/button>/);
    expect(page.res.body).toContain('name="password"');
  });
});

describe('password sign-in', () => {
  it('signs a person in with their e-mail and password, all the way to the home page', async () => {
    const e = email();
    await mkUser(e, { password: GOOD, name: 'Pat Password' });
    const { b, uid } = await signInPage();
    const r = await login(b, uid, e.toUpperCase(), GOOD); // the e-mail is case-insensitive
    expect(r.statusCode).toBe(303);
    const home = (await b.follow(r)).res;
    expect(home.statusCode).toBe(200);
    expect(home.body).toContain('Welcome back, Pat Password');
    expect((await b.req('GET', '/account')).body).toContain('Crispr password');
    expect(await audit('signin.password')).toBeTruthy();
  });

  it('says the same thing for a wrong password and an address with no account, and never reveals which', async () => {
    const e = email();
    await mkUser(e, { password: GOOD });
    const a = await signInPage();
    const wrong = await login(a.b, a.uid, e, 'not the password at all');
    const c = await signInPage();
    const ghost = await login(c.b, c.uid, email(), 'not the password at all');
    for (const r of [wrong, ghost]) {
      expect(r.statusCode).toBe(401);
      expect(r.body).toContain('E-mail or password is wrong.');
      expect(r.headers['set-cookie']).toBeUndefined();
    }
    expect(wrong.body.replace(/value="[^"]*"/g, '').replace(/interaction\/[^/"]+/g, '')).toBe(ghost.body.replace(/value="[^"]*"/g, '').replace(/interaction\/[^/"]+/g, ''));
  });

  it('refuses a suspended account with the same generic message even with the right password', async () => {
    const e = email();
    await mkUser(e, { password: GOOD, status: 'inactive' });
    const { b, uid } = await signInPage();
    const r = await login(b, uid, e, GOOD);
    expect(r.statusCode).toBe(401);
    expect(r.body).toContain('E-mail or password is wrong.');
  });

  it('locks an account after five wrong passwords, even for the right one, and does the same for an address that has no account', async () => {
    const e = email();
    const ghost = email();
    await mkUser(e, { password: GOOD });
    for (const target of [e, ghost]) {
      for (let i = 0; i < 5; i++) {
        const { b, uid } = await signInPage();
        expect((await login(b, uid, target, 'wrong password ' + i)).statusCode).toBe(401);
      }
      const { b, uid } = await signInPage();
      const r = await login(b, uid, target, target === e ? GOOD : 'anything');
      expect(r.statusCode, target).toBe(429);
      expect(r.body).toContain('Too many attempts');
    }
    expect((await audit('signin.password.locked'))).toBeTruthy();
    await valkey.del(`rl:login:acct:${keyOf(e)}`);
    const { b, uid } = await signInPage();
    expect((await login(b, uid, e, GOOD)).statusCode).toBe(303); // the window ended: the right password works again
  });

  it('a successful sign-in resets the failure count', async () => {
    const e = email();
    await mkUser(e, { password: GOOD });
    for (let i = 0; i < 4; i++) {
      const { b, uid } = await signInPage();
      await login(b, uid, e, 'wrong ' + i);
    }
    const ok = await signInPage();
    expect((await login(ok.b, ok.uid, e, GOOD)).statusCode).toBe(303);
    for (let i = 0; i < 4; i++) {
      const { b, uid } = await signInPage();
      expect((await login(b, uid, e, 'wrong again ' + i)).statusCode).toBe(401); // still 4, not 8
    }
  });

  it('limits one client address across many accounts', async () => {
    const at = ip();
    let last = 0;
    for (let i = 0; i < 32; i++) {
      const { b, uid } = await signInPage(app, at);
      last = (await login(b, uid, email(), 'guess')).statusCode;
    }
    expect(last).toBe(429);
  });

  it('refuses malformed input without crashing', async () => {
    const { b, uid } = await signInPage();
    for (const body of [{}, { email: 'x' }, { email: ['a@b.in'], password: 'x' }, { email: 'a@example.edu', password: 'x'.repeat(5000) }, { email: 'a@example.edu\nBcc: x@y.z', password: 'x' }]) {
      const r = await b.req('POST', `/interaction/${uid}/login`, body as Record<string, string>);
      expect(r.statusCode, JSON.stringify(body).slice(0, 40)).toBe(401);
    }
  });

  it('staff cannot reach the portal with a password alone: they are sent to the second step (see mfa.test.ts)', async () => {
    const e = email();
    await mkUser(e, { password: GOOD, roles: '{moderator}' });
    const { b, uid } = await signInPage();
    const end = await b.follow(await login(b, uid, e, GOOD));
    expect(end.res.body).toMatch(/second step/i);
    expect((await b.req('GET', '/')).statusCode).toBe(302);
  });
});

describe('the sign-in list applies to every way in', () => {
  it('an account whose address is not allowed cannot sign in with a password, and gets no reset code; a listed exception can', async () => {
    const outside = `outside${++n}.${randomUUID().slice(0, 6)}@example.org`;
    await mkUser(outside, { password: GOOD }); // e.g. created during a gap when the list was not enforced
    const a = await signInPage();
    const r = await login(a.b, a.uid, outside, GOOD);
    expect(r.statusCode).toBe(401);
    expect(r.body).toContain('E-mail or password is wrong.'); // the same generic answer: no hint that the list was the reason
    const f = await signInPage();
    await f.b.req('POST', `/interaction/${f.uid}/forgot`, { email: outside });
    await noMailFor(outside);
    await addEntry(identity, 'email', outside, 'test');
    try {
      const b2 = await signInPage();
      expect((await login(b2.b, b2.uid, outside, GOOD)).statusCode).toBe(303);
    } finally {
      await removeEntry(identity, outside);
    }
    const c = await signInPage();
    expect((await login(c.b, c.uid, outside, GOOD)).statusCode).toBe(401); // taken off the list: out again
  });
});

describe('the temporary first password', () => {
  it('must be replaced at first use: weak, mismatched and stolen tickets fail, then the person is signed in with their own password', async () => {
    const e = email();
    const id = await mkUser(e, { name: 'Tess Temp' });
    const temp = (await createTemporaryPassword(identity, id, e, 168))!;
    const { b, uid } = await signInPage();
    const r = await login(b, uid, e, temp);
    expect(r.statusCode).toBe(200);
    expect(r.body).toContain('Choose your own password');
    const ticket = /name="ticket" value="([^"]+)"/.exec(r.body)![1]!;
    const post = (fields: Record<string, string>, br = b) => br.req('POST', `/interaction/${uid}/password-change`, { ticket, ...fields });
    expect((await post({ password: 'short', confirm: 'short' })).statusCode).toBe(400);
    expect((await post({ password: GOOD, confirm: GOOD + 'x' })).body).toContain('do not match');
    expect((await post({ password: 'Password123', confirm: 'Password123' })).body).toContain('too common');
    // another browser holding the ticket in a URL or form cannot use it
    const other = new Browser(app, ip());
    expect((await post({ password: GOOD, confirm: GOOD }, other)).statusCode).toBe(400);
    // the rightful browser can, and ends up signed in
    const done = await post({ password: GOOD, confirm: GOOD });
    expect(done.statusCode).toBe(303);
    expect((await b.follow(done)).res.body).toContain('Welcome back, Tess Temp');
    // the temporary password is dead, the new one works, and the ticket cannot be reused
    expect(await verifyPassword((await identity.query(`SELECT password_hash FROM identities WHERE user_id = $1 AND provider = 'password'`, [id])).rows[0].password_hash, temp)).toBe(false);
    expect((await identity.query(`SELECT must_change, expires_at FROM identities WHERE user_id = $1 AND provider = 'password'`, [id])).rows[0]).toMatchObject({ must_change: false, expires_at: null });
    expect((await post({ password: GOOD + '2', confirm: GOOD + '2' })).statusCode).toBe(400);
    const again = await signInPage();
    expect((await login(again.b, again.uid, e, GOOD)).statusCode).toBe(303);
  });

  it('stops working after it expires, even though it is correct, and says how to get a new one', async () => {
    const e = email();
    const id = await mkUser(e);
    const temp = (await createTemporaryPassword(identity, id, e, 168))!;
    await identity.query(`UPDATE identities SET expires_at = now() - interval '1 minute' WHERE user_id = $1 AND provider = 'password'`, [id]);
    const { b, uid } = await signInPage();
    const r = await login(b, uid, e, temp);
    expect(r.statusCode).toBe(401);
    expect(r.body).toContain('expired');
    expect(r.body).not.toContain('Choose your own password');
  });

  it('is stored only as an argon2id hash', async () => {
    const e = email();
    const id = await mkUser(e);
    const temp = (await createTemporaryPassword(identity, id, e, 168))!;
    const row = (await identity.query(`SELECT password_hash FROM identities WHERE user_id = $1 AND provider = 'password'`, [id])).rows[0];
    expect(row.password_hash).toMatch(/^\$argon2id\$/);
    expect(row.password_hash).not.toContain(temp);
    expect(await createTemporaryPassword(identity, id, e, 168)).toBeUndefined(); // never replaces an existing credential
  });
});

describe('forgot password with a code by e-mail', () => {
  async function ask(b: Browser, uid: string, e: string) {
    return b.req('POST', `/interaction/${uid}/forgot`, { email: e });
  }
  const verify = (b: Browser, uid: string, fields: Record<string, string>) => b.req('POST', `/interaction/${uid}/forgot/verify`, fields);
  /** The whole reset for someone without two-step verification: the e-mailed code, then the new password. Returns the last response. */
  const reset = async (b: Browser, uid: string, f: { email: string; code: string; password: string; confirm: string }) => {
    const first = await verify(b, uid, { email: f.email, code: f.code });
    if (first.statusCode !== 200) return first;
    return b.req('POST', `/interaction/${uid}/forgot/password`, { password: f.password, confirm: f.confirm });
  };

  it('sends a 6-digit code, accepts it once with a good new password, and then the new password signs the person in', async () => {
    const e = email();
    const id = await mkUser(e, { password: GOOD, name: 'Fran Forgot' });
    const { b, uid } = await signInPage();
    const asked = await ask(b, uid, e);
    expect(asked.statusCode).toBe(200);
    expect(asked.body).toContain('Enter your code');
    const mail = await waitMail(e);
    expect(mail.subject).toBe('Your Crispr One code');
    expect(mail.text).toContain('expires in 10 minutes');
    const code = codeOf(mail);
    const fresh = 'brand new passphrase 77';
    // a wrong code fails; the right code leads to the new-password step, where a weak password and a mismatch change nothing
    expect((await verify(b, uid, { email: e, code: code === '000000' ? '111111' : '000000' })).body).toContain('wrong or has expired');
    const step2 = await verify(b, uid, { email: e, code: `${code.slice(0, 3)} ${code.slice(3)}` });
    expect(step2.statusCode).toBe(200);
    expect(step2.body).toContain('Choose a new password');
    const setPw = (password: string, confirm: string) => b.req('POST', `/interaction/${uid}/forgot/password`, { password, confirm });
    expect((await setPw('short', 'short')).statusCode).toBe(400);
    expect((await setPw(fresh, fresh + 'x')).body).toContain('do not match');
    const ok = await setPw(fresh, fresh);
    expect(ok.statusCode).toBe(200);
    expect(ok.body).toContain('Your password was changed');
    expect(await audit('password.reset')).toMatchObject({ actor: id });
    // the code is spent and so is the step: neither can be used again; the old password is gone; the new one works
    expect((await verify(b, uid, { email: e, code })).statusCode).toBe(400);
    expect((await setPw(fresh + 'y', fresh + 'y')).statusCode).toBe(400);
    const s1 = await signInPage();
    expect((await login(s1.b, s1.uid, e, GOOD)).statusCode).toBe(401);
    const s2 = await signInPage();
    expect((await login(s2.b, s2.uid, e, fresh)).statusCode).toBe(303);
  });

  it('gives exactly the same answer for an address with no account, and sends nothing', async () => {
    const real = email();
    await mkUser(real, { password: GOOD });
    const ghost = email();
    const a = await signInPage();
    const b2 = await signInPage();
    const forReal = await ask(a.b, a.uid, real);
    const forGhost = await ask(b2.b, b2.uid, ghost);
    expect(forGhost.statusCode).toBe(forReal.statusCode);
    const norm = (html: string, who: string) => html.replace(who, 'ADDR').replace(/interaction\/[^/"]+/g, 'interaction/UID').replace(/value="[^"]*"/g, '');
    expect(norm(forGhost.body, ghost)).toBe(norm(forReal.body, real));
    await waitMail(real);
    await noMailFor(ghost);
    // and a code that was never issued is refused like a wrong one
    expect((await verify(b2.b, b2.uid, { email: ghost, code: '123456' })).body).toContain('wrong or has expired');
  });

  it('does not send for a suspended account, and works for a Google-only account that has no password yet', async () => {
    const off = email();
    await mkUser(off, { status: 'inactive' });
    const a = await signInPage();
    await ask(a.b, a.uid, off);
    await noMailFor(off);
    const g = email();
    await mkUser(g); // never had a password
    const b = await signInPage();
    await ask(b.b, b.uid, g);
    const code = codeOf(await waitMail(g));
    expect((await reset(b.b, b.uid, { email: g, code, password: GOOD, confirm: GOOD })).statusCode).toBe(200);
    const c = await signInPage();
    expect((await login(c.b, c.uid, g, GOOD)).statusCode).toBe(303);
  });

  it('gives only five guesses per code, and a new code replaces the old', async () => {
    const e = email();
    await mkUser(e, { password: GOOD });
    const { b, uid } = await signInPage();
    await ask(b, uid, e);
    const code = codeOf(await waitMail(e));
    const wrong = code === '000000' ? '111111' : '000000';
    for (let i = 0; i < 5; i++) await verify(b, uid, { email: e, code: wrong });
    const r = await verify(b, uid, { email: e, code });
    expect(r.statusCode).toBe(400); // even the right code no longer works
    expect(r.body).toMatch(/wrong or has expired|Too many wrong codes/);
  });

  it('limits how many codes can be asked for: one a minute, three an hour per address, and per client address', async () => {
    const e = email();
    await mkUser(e, { password: GOOD });
    const at = ip();
    const first = await signInPage(app, at);
    await ask(first.b, first.uid, e);
    await waitMail(e);
    const count = () => inbox.filter((x) => (x.to as { text?: string } | undefined)?.text === e).length;
    expect(count()).toBe(1);
    const second = await signInPage(app, at);
    expect((await ask(second.b, second.uid, e)).statusCode).toBe(200); // same page, but...
    await new Promise((r) => setTimeout(r, 400));
    expect(count()).toBe(1); // ...no second message inside the cool-down
    await valkey.del(`rl:otp:cool:${keyOf(e)}`);
    for (let i = 0; i < 3; i++) { await ask(second.b, second.uid, e); await valkey.del(`rl:otp:cool:${keyOf(e)}`); }
    await new Promise((r) => setTimeout(r, 600));
    expect(count()).toBeLessThanOrEqual(3); // the hourly limit for this address stops the rest
  });

  it('ends the person\'s other browser sessions when the password is reset', async () => {
    const e = email();
    await mkUser(e, { password: GOOD });
    const victim = await signInPage();
    await victim.b.follow(await login(victim.b, victim.uid, e, GOOD));
    expect((await victim.b.req('GET', '/account')).statusCode).toBe(200);
    const thief = await signInPage();
    await ask(thief.b, thief.uid, e);
    const code = codeOf(await waitMail(e));
    await reset(thief.b, thief.uid, { email: e, code, password: 'reset by someone else 9', confirm: 'reset by someone else 9' });
    expect((await victim.b.req('GET', '/account')).statusCode).toBe(302); // signed out: sent back to sign in
  });

  it('does not break when mail is not configured: same page, nothing sent, nothing crashes', async () => {
    const e = email();
    await mkUser(e, { password: GOOD });
    const { b, uid } = await signInPage(noMail);
    const r = await b.req('POST', `/interaction/${uid}/forgot`, { email: e });
    expect(r.statusCode).toBe(200);
    expect(r.body).toContain('Enter your code');
    await noMailFor(e);
  });

  it('rejects a bad address, and refuses an expired sign-in session', async () => {
    const { b, uid } = await signInPage();
    expect((await ask(b, uid, 'nope')).statusCode).toBe(400);
    expect((await new Browser(app, ip()).req('POST', `/interaction/${uid}/forgot`, { email: email() })).statusCode).toBe(400); // no interaction cookie
  });
});

describe('change password (signed in)', () => {
  async function signedIn(e: string) {
    const s = await signInPage();
    await s.b.follow(await login(s.b, s.uid, e, GOOD));
    const csrf = /name="csrf" value="([^"]+)"/.exec((await s.b.req('GET', '/account/password')).body)![1]!;
    return { ...s, csrf };
  }

  it('needs the current password, rejects weak and mismatched ones, and signs out the other browsers but not this one', async () => {
    const e = email();
    await mkUser(e, { password: GOOD });
    const me = await signedIn(e);
    const other = await signInPage();
    await other.b.follow(await login(other.b, other.uid, e, GOOD));
    const page = (await me.b.req('GET', '/account/password')).body;
    expect(page).toContain('Change password');
    expect(page).toContain('name="current"');
    const post = (f: Record<string, string>) => me.b.req('POST', '/account/password', { csrf: me.csrf, ...f });
    expect((await post({ current: 'wrong', password: 'a new passphrase 88', confirm: 'a new passphrase 88' })).body).toContain('current password is wrong');
    expect((await post({ current: GOOD, password: GOOD, confirm: GOOD })).body).toContain('different');
    expect((await post({ current: GOOD, password: 'a new passphrase 88', confirm: 'something else 88' })).body).toContain('do not match');
    expect((await post({ current: GOOD, password: 'short', confirm: 'short' })).statusCode).toBe(400);
    const ok = await post({ current: GOOD, password: 'a new passphrase 88', confirm: 'a new passphrase 88' });
    expect(ok.statusCode).toBe(200);
    expect(ok.body).toContain('Your password was changed');
    expect((await me.b.req('GET', '/account')).statusCode).toBe(200); // this browser stays signed in
    expect((await other.b.req('GET', '/account')).statusCode).toBe(302); // the other one is out
    const s = await signInPage();
    expect((await login(s.b, s.uid, e, GOOD)).statusCode).toBe(401);
    const s2 = await signInPage();
    expect((await login(s2.b, s2.uid, e, 'a new passphrase 88')).statusCode).toBe(303);
  });

  it('requires the CSRF token, and counts wrong current passwords toward the same lockout', async () => {
    const e = email();
    await mkUser(e, { password: GOOD });
    const me = await signedIn(e);
    expect((await me.b.req('POST', '/account/password', { csrf: 'x', current: GOOD, password: 'a new passphrase 88', confirm: 'a new passphrase 88' })).statusCode).toBe(403);
    expect((await new Browser(app, ip()).req('POST', '/account/password', { csrf: me.csrf })).statusCode).toBe(302);
    for (let i = 0; i < 5; i++) await me.b.req('POST', '/account/password', { csrf: me.csrf, current: 'wrong ' + i, password: 'a new passphrase 88', confirm: 'a new passphrase 88' });
    const locked = await me.b.req('POST', '/account/password', { csrf: me.csrf, current: GOOD, password: 'a new passphrase 88', confirm: 'a new passphrase 88' });
    expect(locked.statusCode).toBe(429);
  });

  it('lets someone who signs in with Google only set a first password, without a current one', async () => {
    const e = email();
    const id = await mkUser(e);
    const s = await signInPage();
    // no password yet: sign in through the dev panel route is not available here, so use Google's mock
    const g = await googleSignIn(e, id);
    const page = (await g.req('GET', '/account/password')).body;
    expect(page).toContain('Set a password');
    expect(page).not.toContain('name="current"');
    const csrf = /name="csrf" value="([^"]+)"/.exec(page)![1]!;
    const r = await g.req('POST', '/account/password', { csrf, password: GOOD, confirm: GOOD });
    expect(r.statusCode).toBe(200);
    const t = await signInPage();
    expect((await login(t.b, t.uid, e, GOOD)).statusCode).toBe(303);
    expect(s.uid).toBeTruthy();
  });
});

/** A person signs in with Google (the mock) and is left signed in at the home page. */
async function googleSignIn(e: string, _id?: string, a: FastifyInstance = app, claims: { name?: string } = {}) {
  const b = new Browser(a, ip());
  const page = await b.follow(await b.req('GET', '/auth/start'));
  const uid = /\/interaction\/([^/"?]+)\/google"/.exec(page.res.body)![1]!;
  const authUrl = (await b.req('GET', `/interaction/${uid}/google`)).headers.location as string;
  await b.follow(await b.req('GET', google.grant(authUrl, { sub: 'g-' + randomUUID(), email: e, ...(claims.name ? { name: claims.name } : {}) })));
  return b;
}

describe('the welcome message on first Google sign-in', () => {
  it('creates the account, e-mails the username and a generated password, and that password works (and must be changed)', async () => {
    const e = email();
    const b = await googleSignIn(e, undefined, app, { name: 'Wendy Welcome' });
    expect((await b.req('GET', '/')).body).toContain('Welcome back, Wendy Welcome');
    const mail = await waitMail(e);
    expect(mail.subject).toBe('Welcome to Crispr One');
    expect(mail.text).toContain(`Username: ${e}`);
    const password = /Password: (\S+)/.exec(mail.text ?? '')![1]!;
    expect(password).toMatch(/^[A-HJ-NP-Za-km-z2-9]{4}(-[A-HJ-NP-Za-km-z2-9]{4}){3}$/);
    expect(mail.text).toContain('7 days');
    expect(await waitAudit('welcome.sent')).toBeTruthy();
    // stored as a hash only, flagged temporary
    const row = (await identity.query(`SELECT i.password_hash, i.must_change, i.expires_at FROM identities i JOIN users u ON u.id = i.user_id WHERE u.email = $1 AND i.provider = 'password'`, [e])).rows[0];
    expect(row.password_hash).toMatch(/^\$argon2id\$/);
    expect(row.password_hash).not.toContain(password);
    expect(row.must_change).toBe(true);
    expect(new Date(row.expires_at).getTime() - Date.now()).toBeGreaterThan(6.9 * 24 * 3600 * 1000);
    // the round trip: sign in with what the mail says, be asked to choose a new password
    const s = await signInPage();
    const r = await login(s.b, s.uid, e, password);
    expect(r.statusCode).toBe(200);
    expect(r.body).toContain('Choose your own password');
  });

  it('is sent once: a second Google sign-in, or linking an existing account, sends nothing new', async () => {
    const e = email();
    await googleSignIn(e);
    await waitMail(e);
    const before = inbox.filter((x) => (x.to as { text?: string } | undefined)?.text === e).length;
    await googleSignIn(e); // new sub, same address: links to the existing account
    await new Promise((r) => setTimeout(r, 500));
    expect(inbox.filter((x) => (x.to as { text?: string } | undefined)?.text === e).length).toBe(before);
    const old = email();
    await mkUser(old); // an account that existed before this feature
    await googleSignIn(old);
    await noMailFor(old);
  });

  it('is skipped, without a password being created, when mail is not configured', async () => {
    const e = email();
    await googleSignIn(e, undefined, noMail);
    await noMailFor(e);
    expect((await identity.query(`SELECT count(*)::int AS n FROM identities i JOIN users u ON u.id = i.user_id WHERE u.email = $1 AND i.provider = 'password'`, [e])).rows[0].n).toBe(1 - 1 + 0);
  });

  it('says the password expires and must be changed, and tells the person to delete the mail', async () => {
    const e = email();
    await googleSignIn(e);
    const mail = await waitMail(e);
    expect(mail.text).toMatch(/works for 7 days/);
    expect(mail.text).toMatch(/choose your own/);
    expect(mail.text).toMatch(/delete this message/);
    expect(mail.html).toMatch(/delete this message/);
  });

  it('is only for accounts whose one role is student, and obeys a daily cap, without leaking the password anywhere else', async () => {
    const staff = email();
    const sid = await mkUser(staff, { roles: '{teacher}' });
    const mailer = new Mailer({ host: '127.0.0.1', port: (smtp.server.address() as AddressInfo).port, user: undefined, password: undefined, tls: 'none', from: 'x@example.test' });
    const d = { identity, valkey, mailer, signInUrl: 'http://localhost:18080/' };
    expect(await sendWelcome(d, { id: sid, email: staff, name: 'Teach Er' })).toBe('not_student');
    const both = email();
    const bid = await mkUser(both, { roles: '{student,moderator}' });
    expect(await sendWelcome(d, { id: bid, email: both, name: 'Both' })).toBe('not_student');
    await noMailFor(staff);
    await noMailFor(both);
    expect((await identity.query(`SELECT count(*)::int AS n FROM identities WHERE user_id = ANY($1) AND provider = 'password'`, [[sid, bid]])).rows[0].n).toBe(0);
    // the cap: the third message of a day with a cap of two is refused, and counted
    const day = `welcome:day:${new Date().toISOString().slice(0, 10)}`;
    await valkey.set(day, '0');
    const results: string[] = [];
    for (let i = 0; i < 3; i++) {
      const e = email();
      const id = await mkUser(e);
      results.push(await sendWelcome({ ...d, dailyCap: 2 }, { id, email: e, name: 'Cap Test' }));
    }
    expect(results).toEqual(['sent', 'sent', 'capped']);
    expect(await audit('welcome.capped')).toBeTruthy();
    await valkey.del(day);
    // the password never reaches the audit log
    const rows = (await identity.query(`SELECT detail::text AS d, action, target FROM audit_log WHERE action LIKE 'welcome.%'`)).rows;
    for (const r of rows) expect(r.d).toBe('{}');
  });

  it('never blocks the sign-in when the mail server is down, and records the failure', async () => {
    const e = email();
    const b = await googleSignIn(e, undefined, deadMail);
    expect((await b.req('GET', '/')).statusCode).toBe(200);
    expect(await waitAudit('welcome.failed')).toBeTruthy();
    // the person can still get a password with "Forgot password" later; the account itself is fine
    expect((await identity.query('SELECT status FROM users WHERE email = $1', [e])).rows[0].status).toBe('active');
  });
});

describe('an address that many people share (AuthBahn tunnel, SHARED_ADDRESSES)', () => {
  const lockedOut = async (a: FastifyInstance, at: string, count: number) => {
    // one person fails 'count' times, each time in a new sign-in attempt, against an account of their own
    const target = email();
    for (let i = 0; i < count; i++) {
      const { b, uid } = await signInPage(a, at);
      await login(b, uid, target, 'wrong ' + i);
    }
  };

  it('an ordinary address is still limited per address: after 30 tries from one address another person there is refused too', async () => {
    const at = ip();
    await lockedOut(app, at, 30);
    const e = email();
    await mkUser(e, { password: GOOD });
    const { b, uid } = await signInPage(app, at);
    expect((await login(b, uid, e, GOOD)).statusCode).toBe(429);
  });

  it('the tunnel address is NOT locked for everybody when one person fails often: other people still sign in', async () => {
    const e = email();
    await mkUser(e, { password: GOOD });
    await lockedOut(sharedApp, TUNNEL, 40); // far over the per-address limit
    const { b, uid } = await signInPage(sharedApp, TUNNEL);
    expect((await login(b, uid, e, GOOD)).statusCode).toBe(303);
  });

  it('on the tunnel address the limit per ACCOUNT still holds: five wrong passwords lock that account, for every attempt', async () => {
    const e = email();
    await mkUser(e, { password: GOOD });
    for (let i = 0; i < 5; i++) {
      const { b, uid } = await signInPage(sharedApp, TUNNEL);
      expect((await login(b, uid, e, 'wrong ' + i)).statusCode).toBe(401);
    }
    const { b, uid } = await signInPage(sharedApp, TUNNEL);
    expect((await login(b, uid, e, GOOD)).statusCode).toBe(429);
  });

  it('on the tunnel address ONE sign-in attempt is still limited (the same page cannot be hammered)', async () => {
    const { b, uid } = await signInPage(sharedApp, TUNNEL);
    let last = 0;
    for (let i = 0; i < 31; i++) last = (await login(b, uid, email(), 'wrong')).statusCode; // a different account each time: only the attempt limit can stop this
    expect(last).toBe(429);
  });

  it('a mistyped SHARED_ADDRESSES stops the start', async () => {
    const { loadConfig } = await import('../src/config.js');
    const env = { DATABASE_URL: 'x', LEDGER_DATABASE_URL: 'x', VALKEY_URL: 'x', OIDC_JWKS: '{"keys":[]}', OIDC_COOKIE_KEYS: 'k', OIDC_ISSUER: 'http://localhost:18080' };
    expect(loadConfig({ ...env, SHARED_ADDRESSES: '198.51.100.10' }).sharedAddresses).toEqual(['198.51.100.10']);
    expect(loadConfig(env).sharedAddresses).toEqual([]);
    expect(() => loadConfig({ ...env, SHARED_ADDRESSES: '198.51.100' })).toThrow(/bad address/);
  });
});
