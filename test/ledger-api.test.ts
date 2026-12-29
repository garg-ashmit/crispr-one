import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { Redis } from 'ioredis';
import { createLocalJWKSet, decodeJwt, decodeProtectedHeader, jwtVerify } from 'jose';
import type { FastifyInstance } from 'fastify';
import type { Pool } from 'pg';
import { freshDb, pinTestRules } from './helpers.js';
import { buildApp } from '../src/app.js';
import { createProvider } from '../src/oidc/provider.js';
import { registerLedgerApi, LEDGER_AUDIENCE, publicJwks } from '../src/ledger/api.js';
import { registerWeb } from '../src/web/portal.js';
import { generateSecrets } from '../src/keygen.js';
import { DEV_USERS, seedDevData } from '../src/seed.js';
import { write } from '../src/ledger/ledger.js';

const ISSUER = 'http://localhost:18080';
const SECRET = 'a'.repeat(40);
const [STUDENT, TEACHER] = [DEV_USERS[0].id, DEV_USERS[1].id];

let identity: Pool, ledger: Pool, valkey: Redis, pub: FastifyInstance, internal: FastifyInstance, jwks: { keys: object[] };
let dropI: () => Promise<void>, dropL: () => Promise<void>;

beforeAll(async () => {
  ({ pool: identity, drop: dropI } = await freshDb('identity'));
  ({ pool: ledger, drop: dropL } = await freshDb('ledger'));
  await pinTestRules(ledger);
  valkey = new Redis(process.env.TEST_VALKEY_URL ?? 'redis://localhost:63799/0');
  await seedDevData(identity, ledger);
  const s = await generateSecrets();
  jwks = s.jwks;
  const provider = createProvider({
    issuer: ISSUER, jwks, cookieKeys: s.cookieKeys, valkey, identity, portalBase: ISSUER, devClients: true,
    serviceClients: [
      { client_id: 'authbahn', client_secret: SECRET, scopes: ['ledger:earn', 'ledger:spend', 'ledger:read'] },
      { client_id: 'content-portal', client_secret: SECRET.replace(/a/g, 'b'), scopes: ['ledger:earn', 'ledger:read'] },
      { client_id: 'readonly-app', client_secret: SECRET.replace(/a/g, 'c'), scopes: ['ledger:read'] },
      { client_id: 'rental-service', client_secret: SECRET.replace(/a/g, 'd'), scopes: ['ledger:hold', 'ledger:spend', 'ledger:read', 'rental:backend'] },
    ],
  });
  pub = buildApp('public', { logLevel: 'silent', checks: {}, web: (x) => registerWeb(x, { issuer: ISSUER, identity, ledger, valkey, provider, devFakeLogin: true, tokenExemptRoles: ['teacher'] }) });
  internal = buildApp('internal', { logLevel: 'silent', checks: {}, outbox: ledger, api: (x) => registerLedgerApi(x, { ledger, identity, jwks, issuer: ISSUER, exemptRoles: ['teacher'] }) });
  await pub.ready();
  await internal.ready();
});
afterAll(async () => {
  await pub.close();
  await internal.close();
  valkey.disconnect();
  await dropI();
  await dropL();
});

const basic = (id: string, secret: string) => `Basic ${Buffer.from(`${id}:${secret}`).toString('base64')}`;
// A client-credentials token only carries the scopes the caller asks for (standard OAuth2), so callers must send scope=...
const SCOPES: Record<string, string> = { authbahn: 'ledger:earn ledger:spend ledger:read', 'content-portal': 'ledger:earn ledger:read', 'readonly-app': 'ledger:read', 'rental-service': 'ledger:hold ledger:spend ledger:read' };
async function token(id = 'authbahn', secret = SECRET, extra: Record<string, string> = {}) {
  return pub.inject({
    method: 'POST', url: '/oidc/token',
    headers: { host: 'localhost:18080', 'content-type': 'application/x-www-form-urlencoded', authorization: basic(id, secret) },
    payload: new URLSearchParams({ grant_type: 'client_credentials', scope: SCOPES[id] ?? '', ...extra }).toString(),
  });
}
const bearer = async (id = 'authbahn', secret = SECRET) => `Bearer ${(await token(id, secret)).json().access_token}`;
const call = async (method: 'GET' | 'POST', url: string, auth?: string, body?: unknown) =>
  internal.inject({ method, url, headers: { ...(auth ? { authorization: auth } : {}), ...(body ? { 'content-type': 'application/json' } : {}) }, payload: body ? JSON.stringify(body) : undefined });
const earn = async (user: string, key: string, extra: Record<string, unknown> = {}, auth?: string) =>
  call('POST', '/v1/earn', auth ?? (await bearer()), { user_id: user, reason: 'site_report_accepted', idempotency_key: key, ...extra });
const spend = async (user: string, key: string, extra: Record<string, unknown> = {}) =>
  call('POST', '/v1/spend', await bearer(), { user_id: user, reason: 'session_extension', idempotency_key: key, ...extra });
async function newUser(roles = '{student}', status = 'active'): Promise<string> {
  return (await identity.query(`INSERT INTO users (display_name, email, roles, status) VALUES ('U', $1, $2, $3) RETURNING id`, [`${randomUUID()}@x.test`, roles, status])).rows[0].id;
}

describe('service authentication (client credentials)', () => {
  it('issues a ledger-audience JWT with the client id and only the scopes the client may have', async () => {
    const r = await token();
    expect(r.statusCode, r.body).toBe(200);
    const { payload, protectedHeader } = await jwtVerify(r.json().access_token, createLocalJWKSet(publicJwks(jwks) as never), { issuer: ISSUER, audience: LEDGER_AUDIENCE });
    expect(protectedHeader.alg).toBe('ES256');
    expect(payload.client_id).toBe('authbahn');
    expect(payload.acr).toBeUndefined(); // a service is no person: no second factor claim
    expect(payload.amr).toBeUndefined();
    expect(String(payload.scope).split(' ').sort()).toEqual(['ledger:earn', 'ledger:read', 'ledger:spend']);
    expect(payload.exp! - payload.iat!).toBe(600);
    expect(r.json().refresh_token).toBeUndefined();
    const narrow = await token('readonly-app', SECRET.replace(/a/g, 'c'));
    expect((await jwtVerify(narrow.json().access_token, createLocalJWKSet(publicJwks(jwks) as never), { issuer: ISSUER })).payload.scope).toBe('ledger:read');
  });

  it('a token requested without scopes carries none and is refused by the API', async () => {
    const r = await token('authbahn', SECRET, { scope: '' });
    expect(r.statusCode).toBe(200);
    expect((await call('GET', `/v1/users/${STUDENT}/summary`, `Bearer ${r.json().access_token}`)).json().code).toBe('insufficient_scope');
  });

  it('refuses a wrong secret, an unknown client, scopes the client does not have, and the platform audience', async () => {
    expect((await token('authbahn', 'x'.repeat(40))).statusCode).toBe(401);
    expect((await token('nobody', SECRET)).statusCode).toBe(401);
    expect((await token('authbahn', SECRET, { scope: 'ledger:hold' })).statusCode).toBe(400);
    expect((await token('readonly-app', SECRET.replace(/a/g, 'c'), { scope: 'ledger:earn' })).statusCode).toBe(400);
    expect((await token('authbahn', SECRET, { resource: 'urn:crisper:api' })).statusCode).toBe(400);
  });

  it('never lets a person obtain a ledger token', async () => {
    const q = new URLSearchParams({ client_id: 'dev-client', response_type: 'code', scope: 'openid', redirect_uri: 'http://localhost:3000/callback', resource: LEDGER_AUDIENCE, code_challenge: 'x'.repeat(43), code_challenge_method: 'S256' });
    const r = await pub.inject({ url: `/oidc/auth?${q}`, headers: { host: 'localhost:18080' } });
    expect(`${r.headers.location ?? ''}${r.body}`).toMatch(/invalid_target/);
    const direct = await pub.inject({ method: 'POST', url: '/oidc/token', headers: { host: 'localhost:18080', 'content-type': 'application/x-www-form-urlencoded' }, payload: 'grant_type=client_credentials&client_id=dev-client' });
    expect(direct.statusCode).toBeGreaterThanOrEqual(400);
  });

  it('protects every ledger route: no token, wrong audience and missing scope are all refused', async () => {
    for (const [m, u] of [['POST', '/v1/earn'], ['POST', '/v1/spend'], ['GET', `/v1/users/${STUDENT}/summary`], ['GET', `/v1/users/${STUDENT}/activity`]] as const) {
      const none = await call(m, u, undefined, m === 'POST' ? {} : undefined);
      expect(none.statusCode).toBe(401);
      expect(none.headers['content-type']).toContain('application/problem+json');
      expect((await call(m, u, 'Bearer not.a.jwt', m === 'POST' ? {} : undefined)).statusCode).toBe(401);
    }
    expect((await earn(STUDENT, 'k-noscope', {}, await bearer('readonly-app', SECRET.replace(/a/g, 'c')))).statusCode).toBe(403);
    expect((await call('POST', '/v1/spend', await bearer('content-portal', SECRET.replace(/a/g, 'b')), { user_id: STUDENT, reason: 'session_extension', idempotency_key: 'k' })).json().code).toBe('insufficient_scope');
  });
});

describe('earn and spend over HTTP', () => {
  it('earns with a reason, never an amount; the caller is the authenticated client; replays are safe', async () => {
    const u = await newUser();
    const a = await earn(u, 'site:example.com', { reference: 'example.com', message: 'You were the first to report example.com' });
    expect(a.statusCode).toBe(201);
    expect(a.json()).toMatchObject({ amount: 1, balance_after: 1, replayed: false });
    const again = await earn(u, 'site:example.com', { reference: 'example.com', message: 'You were the first to report example.com' });
    expect(again.statusCode).toBe(200);
    expect(again.json()).toMatchObject({ txn_id: a.json().txn_id, replayed: true });
    const act = (await call('GET', `/v1/users/${u}/activity`, await bearer())).json();
    expect(act.items).toHaveLength(1);
    expect(act.items[0]).toMatchObject({ app: 'authbahn', reason: 'site_report_accepted', amount: 1, balance_after: 1, reference: 'example.com', message: 'You were the first to report example.com' });
    // an amount sent by the caller is ignored: there is no such field
    const sneaky = await earn(u, 'site:other.com', { amount: 9999 });
    expect(sneaky.json().amount).toBe(1);
  });

  it('refuses reasons a client may not use, unknown reasons, bad input and a reused key with a different request', async () => {
    const u = await newUser();
    expect((await earn(u, 'k1', {}, await bearer('content-portal', SECRET.replace(/a/g, 'b')))).json().code).toBe('forbidden_reason'); // content-portal may only earn upload_approved
    expect((await earn(u, 'k2', { reason: 'free_money' })).json()).toMatchObject({ code: 'unknown_reason' });
    expect((await call('POST', '/v1/earn', await bearer(), { user_id: 'nope', reason: 'site_report_accepted', idempotency_key: 'k' })).json().code).toBe('invalid_request');
    expect((await call('POST', '/v1/earn', await bearer(), { user_id: u, reason: 'site_report_accepted' })).json().code).toBe('invalid_request');
    expect((await earn(u, 'k3', { message: 'x'.repeat(301) })).json().code).toBe('invalid_request');
    expect((await earn(randomUUID(), 'k4')).json().code).toBe('unknown_user');
    await earn(u, 'k5', { reference: 'a' });
    const clash = await earn(u, 'k5', { reference: 'b' });
    expect(clash.statusCode).toBe(409);
    expect(clash.json().code).toBe('idempotency_conflict');
    expect(clash.headers['content-type']).toContain('application/problem+json');
  });

  it('spends by quantity, refuses to overdraw, and the same key after a refusal can be retried', async () => {
    const u = await newUser();
    await earn(u, 's-a'); await earn(u, 's-b'); await earn(u, 's-c');
    const s1 = await spend(u, 'session:1:ext:1', { quantity: 2 });
    expect(s1.json()).toMatchObject({ amount: 2, balance_after: 1 });
    const short = await spend(u, 'session:1:ext:2', { quantity: 2 });
    expect(short.statusCode).toBe(409);
    expect(short.json().code).toBe('insufficient_funds');
    await earn(u, 's-d');
    expect((await spend(u, 'session:1:ext:2', { quantity: 2 })).statusCode).toBe(201);
    expect((await spend(u, 'q', { quantity: 6 })).json().code).toBe('invalid_request'); // max 5 per rule
    expect((await spend(u, 'q', { quantity: 0 })).json().code).toBe('invalid_request');
  });

  it('parallel spends over HTTP cannot overdraw', async () => {
    const u = await newUser();
    for (let i = 0; i < 10; i++) await earn(u, `p-${i}`);
    const auth = await bearer();
    const results = await Promise.all(Array.from({ length: 30 }, (_, i) => call('POST', '/v1/spend', auth, { user_id: u, reason: 'session_extension', idempotency_key: `par-${i}` })));
    const odd = results.filter((r) => r.statusCode !== 201 && r.json().code !== 'insufficient_funds').map((r) => `${r.statusCode} ${r.body.slice(0, 160)}`);
    expect(odd).toEqual([]);
    expect(results.filter((r) => r.statusCode === 201)).toHaveLength(10);
    expect(results.filter((r) => r.json().code === 'insufficient_funds')).toHaveLength(20);
    expect((await call('GET', `/v1/users/${u}/summary`, auth)).json().balance).toBe(0);
  });

  it('enforces the daily earn cap with its own error', async () => {
    const u = await newUser();
    const auth = await bearer();
    for (let i = 0; i < 50; i++) expect((await call('POST', '/v1/earn', auth, { user_id: u, reason: 'site_report_accepted', idempotency_key: `cap-${i}` })).statusCode).toBe(201);
    const over = await call('POST', '/v1/earn', auth, { user_id: u, reason: 'site_report_accepted', idempotency_key: 'cap-over' });
    expect(over.statusCode).toBe(409);
    expect(over.json().code).toBe('daily_cap_reached');
  });

  it('refuses teachers (exempt_role), unknown users and inactive accounts, and writes nothing', async () => {
    const t = await earn(TEACHER, 'teacher-1');
    expect(t.statusCode).toBe(409);
    expect(t.json().code).toBe('exempt_role');
    expect((await spend(TEACHER, 'teacher-2')).json().code).toBe('exempt_role');
    const inactive = await newUser('{student}', 'inactive');
    expect((await earn(inactive, 'inactive-1')).json().code).toBe('account_inactive');
    expect((await ledger.query('SELECT count(*)::int AS n FROM transactions WHERE user_id = ANY($1)', [[TEACHER, inactive]])).rows[0].n).toBe(0);
    const both = await newUser('{teacher,student}');
    expect((await earn(both, 'both-1')).statusCode).toBe(201); // a teacher who is also a student takes part
  });
});

describe('metrics for the dashboards', () => {
  it('the internal listener exposes outbox gauges and ledger counters by reason and refusal code, without user data', async () => {
    const u = await newUser();
    await earn(u, 'm-1');
    await earn(u, 'm-1'); // replay
    await spend(u, 'm-2', { quantity: 5 }); // refused: insufficient funds
    await call('POST', '/v1/earn', undefined, {});
    const body = (await internal.inject('/metrics')).body;
    expect(body).toMatch(/ledger_writes_total\{[^}]*kind="earn"[^}]*reason="site_report_accepted"[^}]*result="created"[^}]*\} [1-9]/);
    expect(body).toMatch(/ledger_writes_total\{[^}]*result="replayed"[^}]*\} [1-9]/);
    expect(body).toMatch(/ledger_refusals_total\{code="insufficient_funds"[^}]*\} [1-9]/);
    expect(body).toMatch(/ledger_refusals_total\{code="unauthorized"[^}]*\} [1-9]/);
    expect(body).toMatch(/outbox_pending\{[^}]*\} \d+/);
    expect(body).toMatch(/outbox_oldest_age_seconds\{[^}]*\} \d/);
    expect(body).toContain('service="crisper-one"');
    expect(body).not.toContain(u); // never a user id
  });
});

describe('reads', () => {
  it('summary: balance and totals per app; exempt accounts report exempt', async () => {
    const auth = await bearer();
    const s = (await call('GET', `/v1/users/${STUDENT}/summary`, auth)).json();
    expect(s).toMatchObject({ user_id: STUDENT, exempt: false });
    expect(s.balance).toBeGreaterThanOrEqual(19);
    expect(s.totals_by_app.map((t: { app: string }) => t.app)).toEqual(expect.arrayContaining(['authbahn', 'content-portal']));
    expect((await call('GET', `/v1/users/${TEACHER}/summary`, auth)).json()).toMatchObject({ exempt: true, balance: 0 });
    expect((await call('GET', `/v1/users/${randomUUID()}/summary`, auth)).json().code).toBe('unknown_user');
    expect((await call('GET', '/v1/users/nope/summary', auth)).json().code).toBe('invalid_request');
  });

  it('activity: filters by app, pages with opaque cursors, newest first', async () => {
    const u = await newUser();
    const auth = await bearer();
    for (let i = 0; i < 4; i++) await earn(u, `act-${i}`, { message: `m${i}` });
    await call('POST', '/v1/earn', await bearer('content-portal', SECRET.replace(/a/g, 'b')), { user_id: u, reason: 'upload_approved', idempotency_key: 'up-1' });
    const all = (await call('GET', `/v1/users/${u}/activity?limit=100`, auth)).json();
    expect(all.items).toHaveLength(5);
    expect(all.items[0].app).toBe('content-portal');
    const only = (await call('GET', `/v1/users/${u}/activity?app=authbahn&limit=2`, auth)).json();
    expect(only.items.map((i: { message: string }) => i.message)).toEqual(['m3', 'm2']);
    expect(only.next).toMatch(/^[A-Za-z0-9_-]+$/);
    const page2 = (await call('GET', `/v1/users/${u}/activity?app=authbahn&limit=2&cursor=${only.next}`, auth)).json();
    expect(page2.items.map((i: { message: string }) => i.message)).toEqual(['m1', 'm0']);
    expect(page2.next).toBeNull();
    expect((await call('GET', `/v1/users/${u}/activity?cursor=junk`, auth)).json().code).toBe('invalid_request');
    expect((await call('GET', `/v1/users/${TEACHER}/activity`, auth)).json()).toEqual({ items: [], next: null });
  });

  it('history stays append-only and balances still reconcile after all of this', async () => {
    const { reconcile } = await import('../src/ledger/ledger.js');
    expect(await reconcile(ledger)).toEqual([]);
    await expect(ledger.query('UPDATE token_activity SET message = $1', ['tamper'])).rejects.toThrow(/append-only/);
  });
});

describe('the rental backend audience (C7)', () => {
  const RSECRET = SECRET.replace(/a/g, 'd');
  const rental = (id: string, secret: string, extra: Record<string, string>) =>
    pub.inject({
      method: 'POST', url: '/oidc/token',
      headers: { host: 'localhost:18080', 'content-type': 'application/x-www-form-urlencoded', authorization: basic(id, secret) },
      payload: new URLSearchParams({ grant_type: 'client_credentials', ...extra }).toString(),
    });

  it('gives rental-service a 10-minute ES256 JWT with aud urn:crisper:rental and scope rental:backend', async () => {
    const r = await rental('rental-service', RSECRET, { resource: 'urn:crisper:rental', scope: 'rental:backend' });
    expect(r.statusCode, r.body).toBe(200);
    const t = r.json().access_token as string;
    const claims = decodeJwt(t);
    expect(decodeProtectedHeader(t).alg).toBe('ES256');
    expect(claims.aud).toBe('urn:crisper:rental');
    expect(String(claims.scope)).toBe('rental:backend');
    expect((claims.exp ?? 0) - (claims.iat ?? 0)).toBe(600);
    expect(claims.sub ?? claims.client_id).toBeTruthy();
  });

  it('refuses every other client (invalid_target), people included', async () => {
    for (const [id, secret] of [['authbahn', SECRET], ['content-portal', SECRET.replace(/a/g, 'b')], ['readonly-app', SECRET.replace(/a/g, 'c')]] as const) {
      const r = await rental(id, secret, { resource: 'urn:crisper:rental', scope: SCOPES[id]! });
      expect(r.statusCode, id).toBe(400);
      expect(r.json().error, id).toBe('invalid_target');
    }
  });

  it('a rental token is not a ledger token, and the ledger scopes are not rental scopes', async () => {
    const t = (await rental('rental-service', RSECRET, { resource: 'urn:crisper:rental', scope: 'rental:backend' })).json().access_token as string;
    expect((await call('GET', `/v1/users/${await newUser()}/summary`, `Bearer ${t}`)).statusCode).toBe(401); // aud must be urn:crisper:ledger, exactly
    const mixed = await rental('rental-service', RSECRET, { resource: 'urn:crisper:rental', scope: 'ledger:hold' });
    // the rental resource carries rental:backend only: a ledger scope asked for on it is either refused or dropped, never granted
    if (mixed.statusCode === 200) {
      const claims = decodeJwt(mixed.json().access_token as string);
      expect(claims.aud).toBe('urn:crisper:rental');
      expect(String(claims.scope ?? '')).not.toContain('ledger');
    } else expect(mixed.statusCode).toBe(400);
    // and without asking for the rental resource, rental-service gets ledger tokens as usual
    const ledgerTok = (await rental('rental-service', RSECRET, { scope: 'ledger:read' })).json().access_token as string;
    expect(decodeJwt(ledgerTok).aud).toBe('urn:crisper:ledger');
  });
});

describe('holds over HTTP (C8)', () => {
  const rentalBearer = async () => `Bearer ${(await token('rental-service', SECRET.replace(/a/g, 'd'))).json().access_token}`;
  const fundedUser = async (tokens: number) => {
    const u = await newUser();
    for (let i = 0; i < tokens / 5; i++) await write(ledger, { client: 'content-portal', idempotencyKey: randomUUID(), kind: 'earn', userId: u, reason: 'upload_approved' }); // 5 each (pinned for these tests)
    return u;
  };
  const hold = async (u: string, quantity: number, extra: Record<string, unknown> = {}) =>
    call('POST', '/v1/holds', await rentalBearer(), { user_id: u, reason: 'hosting_rental', quantity, reference: 'rental-42', idempotency_key: randomUUID(), ...extra });

  it('hold -> 201 {hold_id, amount, expires_at}; the summary shows held and available; settle -> 200 {amount}', async () => {
    const u = await fundedUser(20);
    const h = await hold(u, 8);
    expect(h.statusCode, h.body).toBe(201);
    const body = h.json();
    expect(body).toMatchObject({ amount: 8 });
    expect(body.hold_id).toMatch(/^[0-9a-f-]{36}$/);
    expect(new Date(body.expires_at).getTime()).toBeGreaterThan(Date.now() + 23 * 3600_000);
    const sum = (await call('GET', `/v1/users/${u}/summary`, await bearer())).json();
    expect(sum).toMatchObject({ balance: 20, held: 8, available: 12 });
    const s = await call('POST', `/v1/holds/${body.hold_id}/settle`, await rentalBearer(), { idempotency_key: 'settle-1', quantity: 5 });
    expect(s.statusCode, s.body).toBe(200);
    expect(s.json()).toMatchObject({ amount: 5, balance_after: 15 });
    expect((await call('GET', `/v1/users/${u}/summary`, await bearer())).json()).toMatchObject({ balance: 15, held: 0, available: 15 });
  });

  it('release -> 200, and the tokens are spendable again', async () => {
    const u = await fundedUser(10);
    const h = (await hold(u, 10)).json();
    expect((await spend(u, randomUUID(), { reason: 'session_extension' })).json().code).toBe('insufficient_funds'); // all 10 are held
    const r = await call('POST', `/v1/holds/${h.hold_id}/release`, await rentalBearer(), { idempotency_key: 'r1' });
    expect(r.statusCode, r.body).toBe(200);
    expect((await spend(u, randomUUID(), { reason: 'session_extension' })).statusCode).toBe(201);
  });

  it('answers with the contract\'s problem codes', async () => {
    const u = await fundedUser(5);
    expect((await hold(u, 6)).json().code).toBe('insufficient_funds');
    expect((await hold(u, 1, { reason: 'session_extension' })).json().code).toBe('forbidden_reason'); // not a rental reason for this client
    expect((await hold(u, 1, { reason: 'nonsense' })).json().code).toBe('unknown_reason');
    expect((await hold(u, 1, { reference: undefined })).json().code).toBe('invalid_request');
    expect((await hold(randomUUID(), 1)).json().code).toBe('unknown_user');
    const t = await newUser('{teacher}');
    expect((await hold(t, 1)).json().code).toBe('exempt_role');
    const h = (await hold(u, 1)).json();
    expect((await call('POST', `/v1/holds/${randomUUID()}/settle`, await rentalBearer(), { idempotency_key: 'x' })).json().code).toBe('hold_not_found');
    expect((await call('POST', `/v1/holds/${h.hold_id}/settle`, await rentalBearer(), {})).json().code).toBe('invalid_request');
    await call('POST', `/v1/holds/${h.hold_id}/release`, await rentalBearer(), { idempotency_key: 'r' });
    const closed = await call('POST', `/v1/holds/${h.hold_id}/settle`, await rentalBearer(), { idempotency_key: 's' });
    expect(closed.statusCode).toBe(409);
    expect(closed.json().code).toBe('hold_closed');
  });

  it('needs the ledger:hold scope; another service cannot touch the hold; a replay is 200 with the same hold', async () => {
    const u = await fundedUser(10);
    const key = randomUUID();
    const a = await hold(u, 3, { idempotency_key: key });
    const b = await hold(u, 3, { idempotency_key: key });
    expect(b.statusCode).toBe(200);
    expect(b.json().hold_id).toBe(a.json().hold_id);
    // authbahn has ledger:earn/spend/read but not ledger:hold
    const noScope = await call('POST', '/v1/holds', await bearer(), { user_id: u, reason: 'hosting_rental', quantity: 1, reference: 'r', idempotency_key: randomUUID() });
    expect(noScope.statusCode).toBe(403);
    expect(noScope.json().code).toBe('insufficient_scope');
    expect((await call('POST', '/v1/holds', undefined, {})).statusCode).toBe(401);
    // a service that has the scope but did not make the hold sees "not found" (use a second rental-like client: content-portal lacks the scope, so check the unit-level rule via a different app id is covered in holds.test.ts)
    const other = await call('POST', `/v1/holds/${a.json().hold_id}/release`, await bearer(), { idempotency_key: 'x' });
    expect(other.statusCode).toBe(403);
  });
});
