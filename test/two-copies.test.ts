import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomBytes, randomUUID } from 'node:crypto';
import { Redis } from 'ioredis';
import * as OTPAuth from 'otpauth';
import pg from 'pg';
import type { FastifyInstance } from 'fastify';
import type { Pool } from 'pg';
import { freshDb } from './helpers.js';
import { Browser, ISSUER } from './browser.js';
import { buildApp } from '../src/app.js';
import { createProvider } from '../src/oidc/provider.js';
import { registerWeb } from '../src/web/portal.js';
import { generateSecrets } from '../src/keygen.js';
import { setPassword } from '../src/auth/credentials.js';
import { seedDevData, DEV_USERS } from '../src/seed.js';
import { keyOf } from '../src/auth/limits.js';
import { createHold, heldAmount, sweepExpired } from '../src/ledger/holds.js';
import { write } from '../src/ledger/ledger.js';

// C11: TWO COPIES of the app at the same time (a load balancer in front), ONE database, ONE Valkey, ONE Garage. Every "copy" here has its own database pools, its own
// Valkey connection, its own provider and its own app instance; only the settings (keys) are shared, as two containers started from one .env would be.
// See docs/TWO_COPIES.md for what else changes with two copies.
const GOOD = 'a long passphrase 2026';
const MFA_KEY = randomBytes(32);
interface Copy { app: FastifyInstance; identity: Pool; ledger: Pool; valkey: Redis }
let secrets: Awaited<ReturnType<typeof generateSecrets>>;
let base: { identity: Pool; ledger: Pool };
let A: Copy, B: Copy;
let dropI: () => Promise<void>, dropL: () => Promise<void>;
const url = (p: Pool) => (p as unknown as { options: { connectionString: string } }).options.connectionString;

async function copy(): Promise<Copy> {
  const identity = new pg.Pool({ connectionString: url(base.identity), max: 8 });
  const ledger = new pg.Pool({ connectionString: url(base.ledger), max: 8 });
  identity.on('error', () => undefined);
  ledger.on('error', () => undefined);
  const valkey = new Redis(process.env.TEST_VALKEY_URL ?? 'redis://localhost:63799/0');
  const provider = createProvider({ issuer: ISSUER, jwks: secrets.jwks, cookieKeys: secrets.cookieKeys, valkey, identity, portalBase: ISSUER, devClients: true });
  const app = buildApp('public', { logLevel: 'silent', checks: {}, web: (x) => registerWeb(x, { issuer: ISSUER, identity, ledger, valkey, provider, devFakeLogin: true, tokenExemptRoles: ['teacher'], mfaKey: MFA_KEY }) });
  await app.ready();
  return { app, identity, ledger, valkey };
}

beforeAll(async () => {
  let id: Pool, le: Pool;
  ({ pool: id, drop: dropI } = await freshDb('identity'));
  ({ pool: le, drop: dropL } = await freshDb('ledger'));
  base = { identity: id, ledger: le };
  await le.query(`UPDATE settings SET value = 100000 WHERE key = 'daily_earn_cap'`);
  await seedDevData(id, le);
  secrets = await generateSecrets();
  A = await copy();
  B = await copy();
  const stale = await A.valkey.keys('rl:*');
  if (stale.length) await A.valkey.del(...stale);
});
afterAll(async () => {
  for (const c of [A, B]) {
    await c.app.close();
    c.valkey.disconnect();
    await c.identity.end();
    await c.ledger.end();
  }
  await dropI();
  await dropL();
});

let n = 0;
const ip = () => `10.${150 + Math.floor(Math.random() * 90)}.${Math.floor(++n / 250) % 250}.${(n * 7) % 250 + 1}`;
const email = () => `copy${++n}.${randomUUID().slice(0, 6)}@example.edu`;
const mkUser = async (e: string, roles = '{moderator}') => {
  const id = (await base.identity.query(`INSERT INTO users (display_name, email, roles) VALUES ('Two Copies', $1, $2) RETURNING id`, [e, roles])).rows[0].id as string;
  await setPassword(base.identity, id, e, GOOD);
  return id;
};
const totp = (secret: string) => new OTPAuth.TOTP({ secret: OTPAuth.Secret.fromBase32(secret), digits: 6, period: 30, algorithm: 'SHA1' });
/** The same browser (one cookie jar) talking to copy A or copy B, whichever a load balancer picks. */
function browser(at = ip()) {
  const a = new Browser(A.app, at);
  const b = new Browser(B.app, at);
  b.jar = a.jar;
  return { a, b };
}
const uidOf = (html: string) => /\/interaction\/([^/"?]+)\//.exec(html)![1]!;

describe('two copies of the app, one set of data', () => {
  it('a staff sign-in can start on one copy and finish on the other, and the session is then good on both', async () => {
    const e = email();
    await mkUser(e);
    const { a, b } = browser();
    const start = await a.follow(await a.req('GET', '/auth/start')); // copy A shows the sign-in page
    const uid = uidOf(start.res.body);
    const afterFirst = await b.follow(await b.req('POST', `/interaction/${uid}/login`, { email: e, password: GOOD })); // copy B takes the password
    expect(afterFirst.res.body).toContain('Set up your second step');
    const secret = /<code[^>]*>([A-Z2-7 ]{20,})<\/code>/.exec(afterFirst.res.body)![1]!.replace(/ /g, '');
    const shown = await a.req('POST', `/interaction/${uid}/mfa`, { code: totp(secret).generate() }); // copy A takes the code
    expect(shown.statusCode, shown.body.slice(0, 200)).toBe(200);
    const home = await b.follow(await b.req('POST', `/interaction/${uid}/mfa/done`)); // copy B finishes the sign-in
    expect(home.res.statusCode, home.res.body.slice(0, 200)).toBe(200);
    expect((await a.req('GET', '/account')).statusCode).toBe(200);
    expect((await b.req('GET', '/account')).statusCode).toBe(200);
    // ending the portal session on one copy ends it on the other
    const sid = a.jar.get('crisper_session')!.value;
    await A.valkey.del(`portal:session:${sid}`);
    expect((await b.req('GET', '/account')).statusCode).toBe(302);
  });

  it('the second step counts a code once, even when two copies receive it in the same moment', async () => {
    const e = email();
    const id = await mkUser(e);
    const first = browser();
    const start = await first.a.follow(await first.a.req('GET', '/auth/start'));
    const uid = uidOf(start.res.body);
    const page = await first.a.follow(await first.a.req('POST', `/interaction/${uid}/login`, { email: e, password: GOOD }));
    const secret = /<code[^>]*>([A-Z2-7 ]{20,})<\/code>/.exec(page.res.body)![1]!.replace(/ /g, '');
    await first.a.req('POST', `/interaction/${uid}/mfa`, { code: totp(secret).generate() });
    await first.a.follow(await first.a.req('POST', `/interaction/${uid}/mfa/done`));
    await base.identity.query('UPDATE mfa_credentials SET last_step = NULL WHERE user_id = $1', [id]); // time has passed since enrolment
    // two more sign-ins (two browsers), each parked at the second step; ONE valid code is typed into both at once, one on each copy
    const sign = async (via: 'a' | 'b') => {
      const x = browser();
      const s = await x.a.follow(await x.a.req('GET', '/auth/start'));
      const u = uidOf(s.res.body);
      await x.a.follow(await x.a.req('POST', `/interaction/${u}/login`, { email: e, password: GOOD }));
      return { x, u, via };
    };
    const [p1, p2] = await Promise.all([sign('a'), sign('b')]);
    const code = totp(secret).generate();
    const [r1, r2] = await Promise.all([p1.x.a.req('POST', `/interaction/${p1.u}/mfa`, { code }), p2.x.b.req('POST', `/interaction/${p2.u}/mfa`, { code })]);
    const ok = [r1, r2].filter((r) => r.statusCode === 303 || r.headers.location);
    expect(ok, `${r1.statusCode} ${r2.statusCode}`).toHaveLength(1); // exactly one sign-in used that code
  });

  it('wrong passwords are counted across both copies: five failures anywhere lock the account everywhere', async () => {
    const e = email();
    await mkUser(e, '{student}');
    for (let i = 0; i < 5; i++) {
      const x = browser();
      const via = i % 2 === 0 ? x.a : x.b; // alternate copies
      const s = await via.follow(await via.req('GET', '/auth/start'));
      const r = await via.req('POST', `/interaction/${uidOf(s.res.body)}/login`, { email: e, password: 'wrong ' + i });
      expect(r.statusCode).toBe(401);
    }
    const x = browser();
    const s = await x.b.follow(await x.b.req('GET', '/auth/start'));
    const locked = await x.b.req('POST', `/interaction/${uidOf(s.res.body)}/login`, { email: e, password: GOOD }); // the right password, on the OTHER copy
    expect(locked.statusCode).toBe(429);
    await A.valkey.del(`rl:login:acct:${keyOf(e)}`);
  });

  it('tokens: a code from one copy is exchanged on the other; a refresh token rotates across copies; reusing an old one on either copy ends the family', async () => {
    const student = DEV_USERS.find((u) => (u.roles as readonly string[]).includes('student'))!;
    const x = browser('127.0.0.1'); // the dev sign-in only exists for loopback addresses
    const verifier = randomBytes(40).toString('base64url');
    const { createHash } = await import('node:crypto');
    const q = new URLSearchParams({ client_id: 'dev-client', response_type: 'code', scope: 'openid profile email roles offline_access', redirect_uri: 'http://localhost:3000/callback', state: 's', nonce: 'n', code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256', prompt: 'consent' });
    const page = await x.a.go(`/oidc/auth?${q}`); // copy A starts it
    const post = await x.b.req('POST', `/interaction/${uidOf(page.res.body)}/dev-login`, { userId: student.id }); // copy B signs the person in
    const done = await x.a.follow(post, 'http://localhost:3000/callback'); // copy A completes
    expect(done.location, done.res.statusCode + ' ' + done.res.body.slice(0, 300)).toBeTruthy();
    const code = new URL(done.location!).searchParams.get('code')!;
    const tok = (via: Browser, form: Record<string, string>) => via.req('POST', '/oidc/token', { client_id: 'dev-client', ...form });
    const first = (await tok(x.b, { grant_type: 'authorization_code', code, redirect_uri: 'http://localhost:3000/callback', code_verifier: verifier })).json(); // copy B exchanges
    expect(first.refresh_token).toBeTruthy();
    const second = await tok(x.a, { grant_type: 'refresh_token', refresh_token: first.refresh_token }); // copy A rotates
    expect(second.statusCode).toBe(200);
    expect((await tok(x.b, { grant_type: 'refresh_token', refresh_token: first.refresh_token })).statusCode).toBe(400); // the old one, on the other copy: theft
    expect((await tok(x.a, { grant_type: 'refresh_token', refresh_token: second.json().refresh_token })).statusCode).toBe(400); // the whole family is gone
  });

  it('holds and spends from two copies never use the same tokens twice', async () => {
    const u = randomUUID();
    for (let i = 0; i < 10; i++) await write(base.ledger, { client: 'content-portal', idempotencyKey: randomUUID(), kind: 'earn', userId: u, reason: 'upload_approved' }); // 30 tokens
    const hold = (c: Copy) => createHold(c.ledger, { client: 'rental-service', idempotencyKey: randomUUID(), userId: u, reason: 'hosting_rental', quantity: 1, reference: 'r' });
    const results = await Promise.allSettled(Array.from({ length: 60 }, (_x, i) => hold(i % 2 ? A : B)));
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(30);
    expect(await heldAmount(base.ledger, u)).toBe(30);
  });

  it('two copies sweeping expired holds at the same moment free each hold once', async () => {
    const u = randomUUID();
    for (let i = 0; i < 10; i++) await write(base.ledger, { client: 'content-portal', idempotencyKey: randomUUID(), kind: 'earn', userId: u, reason: 'upload_approved' });
    for (let i = 0; i < 6; i++) await createHold(base.ledger, { client: 'rental-service', idempotencyKey: randomUUID(), userId: u, reason: 'hosting_rental', quantity: 3, reference: 'r' });
    expect(await heldAmount(base.ledger, u)).toBe(18);
    await base.ledger.query(`UPDATE holds SET expires_at = now() - interval '1 minute' WHERE user_id = $1`, [u]);
    await Promise.all([sweepExpired(A.ledger), sweepExpired(B.ledger), sweepExpired(A.ledger, u), sweepExpired(B.ledger, u)]);
    expect(await heldAmount(base.ledger, u)).toBe(0); // not 18 freed twice (the database would have refused a negative amount)
    expect((await base.ledger.query(`SELECT count(*) FROM holds WHERE user_id = $1 AND status = 'expired'`, [u])).rows[0].count).toBe('6');
  });
});
