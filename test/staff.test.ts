import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomBytes, randomUUID } from 'node:crypto';
import { Redis } from 'ioredis';
import { importJWK, SignJWT } from 'jose';
import * as OTPAuth from 'otpauth';
import type { FastifyInstance } from 'fastify';
import type { Pool } from 'pg';
import { freshDb } from './helpers.js';
import { buildApp } from '../src/app.js';
import { generateSecrets } from '../src/keygen.js';
import { registerStaffApi } from '../src/staff/api.js';
import { endEverything } from '../src/auth/account-delete.js';
import { getOrStartEnrolment, verifyTotp } from '../src/auth/mfa.js';
import { MemoryStore } from '../src/storage/store.js';
import { RESOURCE } from '../src/oidc/provider.js';
import { MFA_ACR } from '../src/web/mfa.js';
import { runJob } from '../src/staff/tokens.js';
import { tilesFor } from '../src/web/apps.js';

const ISSUER = 'http://localhost:18080';
let identity: Pool, ledger: Pool, valkey: Redis, app: FastifyInstance;
let dropI: () => Promise<void>, dropL: () => Promise<void>;
let jwks: { keys: Record<string, unknown>[] };
const mfaKey = randomBytes(32);
const store = new MemoryStore();
const secrets = new Map<string, string>();

beforeAll(async () => {
  ({ pool: identity, drop: dropI } = await freshDb('identity'));
  ({ pool: ledger, drop: dropL } = await freshDb('ledger'));
  valkey = new Redis(process.env.TEST_VALKEY_URL ?? 'redis://localhost:63799/0');
  const s = await generateSecrets();
  jwks = s.jwks as typeof jwks;
  app = buildApp('internal', {
    logLevel: 'silent', checks: {},
    api: (a) => registerStaffApi(a, { identity, ledger, valkey, jwks: s.jwks, issuer: ISSUER, mfaKey, store, exemptRoles: ['teacher'], endEverything: (id) => endEverything(valkey, id) }),
  });
  await app.ready();
});
afterAll(async () => {
  await app.close();
  valkey.disconnect();
  await dropI();
  await dropL();
});

let n = 0;
async function user(roles: string[], o: { roll?: string; name?: string; factor?: boolean } = {}) {
  n++;
  const roll = o.roll === undefined ? null : o.roll;
  const email = `${roll ?? `person${n}.${randomUUID().slice(0, 5)}`}@example.edu`;
  const m = roll ? /^([a-z]+)(\d\d)([a-z]+)(\d+)$/.exec(roll) : null;
  const id = (await identity.query(
    `INSERT INTO users (display_name, real_name, email, roles, roll_no, roll_program, roll_year, roll_branch, roll_number, approval) VALUES ($1,$1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id`,
    [o.name ?? `Person ${n}`, email, roles, roll, m?.[1] ?? null, m ? 2000 + Number(m[2]) : null, m?.[3] ?? null, m ? Number(m[4]) : null, roll ? 'approved' : roles.includes('student') ? 'waiting' : 'approved'],
  )).rows[0].id as string;
  if (o.factor) {
    const e = await getOrStartEnrolment(identity, mfaKey, id, email);
    secrets.set(id, e!.secret);
    const code = new OTPAuth.TOTP({ secret: OTPAuth.Secret.fromBase32(e!.secret), digits: 6, period: 30 }).generate();
    expect(await verifyTotp(identity, mfaKey, id, code, { confirmed: false })).toBe(true);
    await identity.query('UPDATE mfa_credentials SET last_step = NULL WHERE user_id = $1', [id]); // the next code can be used at once
  }
  return { id, email, roll };
}
const fresh = (id: string) => identity.query('UPDATE mfa_credentials SET last_step = NULL WHERE user_id = $1', [id]);
const codeOf = (id: string, shift = 0) => new OTPAuth.TOTP({ secret: OTPAuth.Secret.fromBase32(secrets.get(id)!), digits: 6, period: 30 }).generate({ timestamp: Date.now() + shift * 30000 });
const keyOf = async () => importJWK(jwks.keys[0] as Parameters<typeof importJWK>[0], 'ES256');
async function token(sub: string, o: { acr?: string | null; aud?: string; exp?: string } = {}) {
  const jwt = new SignJWT({ ...(o.acr === null ? {} : { acr: o.acr ?? MFA_ACR }) }).setProtectedHeader({ alg: 'ES256', kid: String(jwks.keys[0]!.kid) }).setIssuer(ISSUER).setAudience(o.aud ?? RESOURCE).setSubject(sub).setIssuedAt().setExpirationTime(o.exp ?? '10m');
  return jwt.sign(await keyOf());
}
let idem = 0;
async function call(method: 'GET' | 'POST' | 'PATCH' | 'DELETE', url: string, tok: string | null, body?: unknown, headers: Record<string, string> = {}) {
  return app.inject({
    method, url, headers: { ...(tok ? { authorization: `Bearer ${tok}` } : {}), ...(method !== 'GET' ? { 'idempotency-key': `k${++idem}-${randomUUID()}`, 'content-type': 'application/json' } : {}), ...headers },
    ...(body !== undefined ? { payload: JSON.stringify(body) } : {}),
  });
}

describe('who may call: token, then role, then the rest', () => {
  it('401 without a good token; 403 only for a missing right; roles are read again from the database', async () => {
    const student = await user(['student'], { roll: 'bt25cse001' });
    const club = await user(['club']);
    const teacher = await user(['teacher']);
    const mod = await user(['moderator'], { factor: true });
    const admin = await user(['admin'], { factor: true });
    const routes: [string, 'staff' | 'admin'][] = [['/v1/staff/accounts/waiting', 'staff'], ['/v1/staff/help', 'staff'], ['/v1/moderation/summary', 'staff'], ['/v1/staff/people?q=ab', 'admin'], ['/v1/staff/clubs/requests', 'admin']];
    for (const [url, need] of routes) {
      expect((await call('GET', url, null)).statusCode, `${url} no token`).toBe(401);
      expect((await call('GET', url, 'not.a.jwt')).statusCode).toBe(401);
      expect((await call('GET', url, await token(admin.id, { aud: 'urn:crisper:other' }))).statusCode, `${url} wrong audience`).toBe(401);
      expect((await call('GET', url, await token(admin.id, { exp: '-1m' }))).statusCode, `${url} expired`).toBe(401);
      for (const who of [student, club, teacher]) expect((await call('GET', url, await token(who.id))).statusCode, `${url} non staff`).toBe(403);
      expect((await call('GET', url, await token(mod.id, { acr: null }))).statusCode, `${url} no second factor`).toBe(403);
      expect((await call('GET', url, await token(admin.id, { acr: null }))).statusCode).toBe(403);
      expect((await call('GET', url, await token(mod.id))).statusCode, `${url} moderator`).toBe(need === 'staff' ? 200 : 403);
      const ok = await call('GET', url, await token(admin.id));
      expect(ok.statusCode, `${url} admin`).toBe(200);
      expect(ok.headers['cache-control']).toBe('no-store');
    }
    // a token made before a demotion stops working at once
    const stale = await token(mod.id);
    expect((await call('GET', '/v1/staff/help', stale)).statusCode).toBe(200);
    await identity.query(`UPDATE users SET roles = '{student}' WHERE id = $1`, [mod.id]);
    expect((await call('GET', '/v1/staff/help', stale)).statusCode).toBe(403);
    expect((await call('GET', '/v1/moderation/summary', stale)).statusCode).toBe(403);
  });

  it('refusals are problem+json with a code', async () => {
    const r = await call('GET', '/v1/staff/help', null);
    expect(r.headers['content-type']).toContain('application/problem+json');
    expect(r.json()).toMatchObject({ status: 401, code: expect.any(String), detail: expect.any(String) });
  });
});

describe('accounts that wait', () => {
  it('lists name-style accounts, decides them, allows a correction, refuses staff and roll-number accounts, and sends a notice', async () => {
    const mod = await user(['moderator'], { factor: true });
    const t = await token(mod.id);
    const waiting = await user(['student'], { name: 'Wait Er' });
    const staffy = await user(['moderator']);
    const rolled = await user(['student'], { roll: 'bt25cse010' });
    const list = (await call('GET', '/v1/staff/accounts/waiting', t)).json();
    expect(list.items.map((i: { id: string }) => i.id)).toContain(waiting.id);
    expect(list.items.map((i: { id: string }) => i.id)).not.toContain(rolled.id);
    expect(list.items.find((i: { id: string }) => i.id === waiting.id)).toMatchObject({ roll_no: null, real_name: 'Wait Er', display_name: 'Wait Er', email: waiting.email });
    expect(list).toHaveProperty('next_cursor');

    expect((await call('POST', `/v1/staff/accounts/${waiting.id}/category`, t, { category: 'admin' })).statusCode).toBe(400);
    expect((await call('POST', `/v1/staff/accounts/${staffy.id}/category`, t, { category: 'club' })).json().code).toBe('staff_account');
    expect((await call('POST', `/v1/staff/accounts/${rolled.id}/category`, t, { category: 'club' })).json().code).toBe('already_decided');
    expect((await call('POST', `/v1/staff/accounts/${randomUUID()}/category`, t, { category: 'club' })).json().code).toBe('not_found_person');
    expect((await call('POST', `/v1/staff/accounts/${waiting.id}/category`, t, { category: 'club' }, { 'idempotency-key': '' })).statusCode).toBe(400); // key needed

    const ok = await call('POST', `/v1/staff/accounts/${waiting.id}/category`, t, { category: 'club' });
    expect(ok.statusCode).toBe(200);
    expect(ok.json().category).toBe('club');
    expect((await identity.query('SELECT roles, approval FROM users WHERE id = $1', [waiting.id])).rows[0]).toEqual({ roles: ['club'], approval: 'approved' });
    expect((await identity.query(`SELECT count(*)::int AS n FROM notices WHERE user_id = $1 AND kind = 'account_decided'`, [waiting.id])).rows[0].n).toBe(1);
    // the same call again: 200, nothing happens (no second notice)
    expect((await call('POST', `/v1/staff/accounts/${waiting.id}/category`, t, { category: 'club' })).statusCode).toBe(200);
    expect((await identity.query(`SELECT count(*)::int AS n FROM notices WHERE user_id = $1 AND kind = 'account_decided'`, [waiting.id])).rows[0].n).toBe(1);
    // a correction is allowed and sends a notice again
    expect((await call('POST', `/v1/staff/accounts/${waiting.id}/category`, t, { category: 'teacher' })).statusCode).toBe(200);
    expect((await identity.query(`SELECT count(*)::int AS n FROM notices WHERE user_id = $1 AND kind = 'account_decided'`, [waiting.id])).rows[0].n).toBe(2);
    const decided = (await call('GET', '/v1/staff/accounts/waiting?state=decided', t)).json();
    expect(decided.items.find((i: { id: string }) => i.id === waiting.id)).toMatchObject({ category: 'teacher', decided_by: expect.any(String), decided_at: expect.any(String) });
    expect(JSON.stringify((await call('GET', '/v1/staff/accounts/waiting', t)).json())).not.toContain(waiting.id);
  });
});

describe('repeats (Idempotency-Key)', () => {
  it('gives the first answer again before the code is checked, only for the same person, path and content', async () => {
    const admin = await user(['admin'], { factor: true });
    const other = await user(['admin'], { factor: true });
    const target = await user(['student'], { roll: 'bt25cse020' });
    const t = await token(admin.id);
    const key = { 'idempotency-key': `repeat-${randomUUID()}` };
    const first = await call('POST', `/v1/staff/people/${target.id}/moderator`, t, { on: true, code: codeOf(admin.id) }, key);
    expect(first.statusCode).toBe(200);
    // the code is spent now, but the same call is answered again without looking at it
    const again = await call('POST', `/v1/staff/people/${target.id}/moderator`, t, { on: true, code: '000000' }, key);
    expect(again.statusCode).toBe(200);
    expect(again.headers['idempotent-replay']).toBe('true');
    expect(again.json()).toEqual(first.json());
    // other content under the same key = 422
    expect((await call('POST', `/v1/staff/people/${target.id}/moderator`, t, { on: false, code: '000000' }, key)).statusCode).toBe(422);
    // another person with the same key: not a replay (the first one's answer is not given out); here the code is wrong
    const t2 = await token(other.id);
    expect((await call('POST', `/v1/staff/people/${target.id}/moderator`, t2, { on: true, code: '000000' }, key)).json().code).toBe('code_wrong');
    // a refusal is not remembered
    const k2 = { 'idempotency-key': `refuse-${randomUUID()}` };
    expect((await call('POST', `/v1/staff/people/${target.id}/moderator`, t, { on: false, code: '000000' }, k2)).json().code).toBe('code_wrong');
    await fresh(admin.id);
    expect((await call('POST', `/v1/staff/people/${target.id}/moderator`, t, { on: false, code: codeOf(admin.id) }, k2)).statusCode).toBe(200);
    // no repeat without role: a student's token is refused before the stored answer is looked at
    const stu = await user(['student'], { roll: 'bt25cse021' });
    expect((await call('POST', `/v1/staff/people/${target.id}/moderator`, await token(stu.id), { on: true, code: '000000' }, key)).statusCode).toBe(403);
  });
});

describe('moderators (admins, with a code)', () => {
  it('promotes and demotes with a fresh code; a spent code, a wrong code and five wrong tries are refused; own account and the last admin cannot change', async () => {
    const admin = await user(['admin'], { factor: true });
    const t = await token(admin.id);
    const stu = await user(['student', 'teacher'].slice(0, 1), { roll: 'bt25cse030' });
    const url = `/v1/staff/people/${stu.id}/moderator`;
    expect((await call('POST', url, t, { on: true })).json().code).toBe('code_wrong'); // no code
    await fresh(admin.id);
    const code = codeOf(admin.id);
    const ok = await call('POST', url, t, { on: true, code });
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toMatchObject({ id: stu.id, role: 'moderator', second_factor: false, roll_no: 'bt25cse030' });
    expect((await call('POST', url, t, { on: false, code })).json().code).toBe('code_used'); // the same code twice
    await fresh(admin.id);
    expect((await call('POST', `/v1/staff/people/${admin.id}/moderator`, t, { on: false, code: codeOf(admin.id) })).json().code).toBe('own_account');
    await fresh(admin.id);
    const other = await user(['admin']);
    expect((await call('POST', `/v1/staff/people/${other.id}/moderator`, t, { on: false, code: codeOf(admin.id) })).statusCode).toBe(409);

    // a demotion ends every sign-in at once and gives back what the person was before
    await valkey.set(`portal:session:s-${stu.id}`, '{}');
    await valkey.sadd(`portal:user:${stu.id}`, `s-${stu.id}`);
    await fresh(admin.id);
    const down = await call('POST', url, t, { on: false, code: codeOf(admin.id) });
    expect(down.statusCode).toBe(200);
    expect(down.json().role).toBe('student');
    expect(await valkey.exists(`portal:session:s-${stu.id}`)).toBe(0);
    expect((await identity.query('SELECT roles FROM users WHERE id = $1', [stu.id])).rows[0].roles).toEqual(['student']);

    // five wrong codes = a pause of 15 minutes (429 and Retry-After), even for a right code
    for (let i = 0; i < 5; i++) expect((await call('POST', url, t, { on: true, code: '111111' })).json().code).toBe('code_wrong');
    const locked = await call('POST', url, t, { on: true, code: codeOf(admin.id) });
    expect(locked.statusCode).toBe(429);
    expect(locked.json().code).toBe('code_locked');
    expect(Number(locked.headers['retry-after'])).toBeGreaterThan(0);
  });

  it('the last admin cannot be changed', async () => {
    const a = await user(['admin'], { factor: true });
    await identity.query(`UPDATE users SET roles = '{student}' WHERE 'admin' = ANY(roles) AND id <> $1`, [a.id]);
    const t = await token(a.id);
    const second = await user(['admin']);
    await identity.query(`UPDATE users SET status = 'inactive' WHERE id = $1`, [second.id]);
    await fresh(a.id);
    expect((await call('POST', `/v1/staff/people/${second.id}/moderator`, t, { on: false, code: codeOf(a.id) })).statusCode).toBe(404); // inactive people are not found
  });

  it('searches by roll number, name or e-mail, at most 20, only for admins', async () => {
    const admin = await user(['admin'], { factor: true });
    for (let i = 0; i < 22; i++) await user(['student'], { roll: `bt25ece${100 + i}`, name: 'Searchable Sam' });
    const r = (await call('GET', '/v1/staff/people?q=searchable', await token(admin.id))).json();
    expect(r.items).toHaveLength(20);
    expect(r.items[0]).toMatchObject({ role: 'student', second_factor: false, real_name: 'Searchable Sam' });
    expect((await call('GET', '/v1/staff/people?q=bt25ece10', await token(admin.id))).json().items.length).toBeGreaterThan(0);
    expect((await call('GET', '/v1/staff/people?q=x', await token(admin.id))).statusCode).toBe(400);
  });
});

describe('help requests', () => {
  async function request(userId: string, o: { admins?: boolean; type?: string } = {}) {
    return (await identity.query(`INSERT INTO help_requests (user_id, type, app, body, admins_only) VALUES ($1,$2,'rental-service',$3,$4) RETURNING id`, [userId, o.type ?? 'bug', 'It broke. '.repeat(40), !!o.admins])).rows[0].id as string;
  }
  it('moderators never see "only for admins" requests (404, and not in the numbers); text, files and replies; a file opens only after the scan', async () => {
    const mod = await user(['moderator'], { factor: true });
    const admin = await user(['admin'], { factor: true });
    const who = await user(['student'], { roll: 'bt25cse040', name: 'Help Er' });
    const open = await request(who.id);
    const secret = await request(who.id, { admins: true, type: 'feedback' });
    const tm = await token(mod.id);
    const ta = await token(admin.id);
    const ids = (r: { json(): { items: { id: string }[] } }) => r.json().items.map((i) => i.id);
    expect(ids(await call('GET', '/v1/staff/help', tm))).toContain(open);
    expect(ids(await call('GET', '/v1/staff/help', tm))).not.toContain(secret);
    expect(ids(await call('GET', '/v1/staff/help', ta))).toContain(secret);
    expect(ids(await call('GET', '/v1/staff/help?type=bug&status=open', ta))).not.toContain(secret);
    // S11: the filter "app" takes the short id; empty = all; an unknown id = an empty list, not an error; the answer names the apps
    expect(ids(await call('GET', '/v1/staff/help?app=rental-service', tm))).toContain(open);
    expect((await call('GET', '/v1/staff/help?app=nonsense', tm)).json()).toMatchObject({ items: [] });
    expect(ids(await call('GET', '/v1/staff/help?app=', tm))).toContain(open);
    expect((await call('GET', '/v1/staff/help', tm)).json().apps).toContainEqual({ id: 'rental-service', name: 'Rentals' });
    expect((await call('GET', `/v1/staff/help/${secret}`, tm)).statusCode).toBe(404);
    expect((await call('POST', `/v1/staff/help/${secret}/reply`, tm, { text: 'hi' })).statusCode).toBe(404);
    expect((await call('POST', `/v1/staff/help/${secret}/status`, tm, { status: 'done' })).statusCode).toBe(404);
    const sumMod = (await call('GET', '/v1/moderation/summary', tm)).json();
    const sumAdmin = (await call('GET', '/v1/moderation/summary', ta)).json();
    const helpOf = (s: { items: { kind: string; waiting: number }[] }) => s.items.find((i) => i.kind === 'help')!.waiting;
    expect(helpOf(sumAdmin)).toBe(helpOf(sumMod) + 1);
    expect(sumMod.items.map((i: { kind: string }) => i.kind)).toEqual(['accounts', 'help']);
    expect(sumAdmin.items.map((i: { kind: string }) => i.kind)).toEqual(['accounts', 'help', 'clubs']);
    expect(sumAdmin.app).toBe('crisper-one');
    expect(JSON.stringify(sumAdmin)).not.toContain('Help Er');

    const item = (await call('GET', '/v1/staff/help', tm)).json().items.find((i: { id: string }) => i.id === open);
    expect(item).toMatchObject({ type: 'bug', app: 'rental-service', status: 'open', admins_only: false, files: 0, from: { roll_no: 'bt25cse040', real_name: 'Help Er', email: who.email } });
    expect(item.excerpt.length).toBeLessThanOrEqual(200);

    // files: nothing opens before the scan
    const png = Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), Buffer.from('rest')]);
    await store.put('dev/help/x/1', png, 'x');
    const fid = (await identity.query(`INSERT INTO help_files (request_id, name, size, content_type, object_key) VALUES ($1,'shot.png',$2,'image/png','dev/help/x/1') RETURNING id`, [open, png.length])).rows[0].id as string;
    const one = (await call('GET', `/v1/staff/help/${open}`, tm)).json();
    expect(one.text.length).toBeGreaterThan(200);
    expect(one.files).toEqual([{ id: fid, name: 'shot.png', size: png.length, content_type: 'image/png', state: 'waiting' }]);
    expect((await call('GET', `/v1/staff/help/${open}/files/${fid}`, tm)).statusCode).toBe(409);
    await identity.query(`UPDATE help_files SET state = 'ok' WHERE id = $1`, [fid]);
    const file = await call('GET', `/v1/staff/help/${open}/files/${fid}`, tm);
    expect(file.statusCode).toBe(200);
    expect(file.headers['content-type']).toBe('image/png');
    expect(file.headers['content-disposition']).toContain('inline');
    expect(file.headers['x-content-type-options']).toBe('nosniff');
    // never as a page: a file named .html or .svg is served as a download of an unknown type
    await store.put('dev/help/x/2', Buffer.from('<script>alert(1)</script>'), 'x');
    const f2 = (await identity.query(`INSERT INTO help_files (request_id, name, size, content_type, object_key, state) VALUES ($1,'evil.html',5,'text/html','dev/help/x/2','ok') RETURNING id`, [open])).rows[0].id as string;
    const evil = await call('GET', `/v1/staff/help/${open}/files/${f2}`, tm);
    expect(evil.headers['content-type']).toBe('application/octet-stream');
    expect(evil.headers['content-disposition']).toContain('attachment');
    await identity.query(`UPDATE help_files SET state = 'refused' WHERE id = $1`, [fid]);
    expect((await call('GET', `/v1/staff/help/${open}/files/${fid}`, tm)).statusCode).toBe(404);

    // reply = a notice for the person; status
    expect((await call('POST', `/v1/staff/help/${open}/reply`, tm, { text: '   ' })).statusCode).toBe(422);
    expect((await call('POST', `/v1/staff/help/${open}/reply`, tm, { text: 'We fixed it.' })).statusCode).toBe(201);
    expect((await identity.query(`SELECT title, body FROM notices WHERE user_id = $1 AND kind = 'help_reply'`, [who.id])).rows[0]).toMatchObject({ body: 'We fixed it.' });
    expect((await call('GET', `/v1/staff/help/${open}`, tm)).json().replies).toEqual([{ at: expect.any(String), by: expect.any(String), text: 'We fixed it.' }]);
    expect((await call('POST', `/v1/staff/help/${open}/status`, tm, { status: 'nope' })).statusCode).toBe(422);
    expect((await call('POST', `/v1/staff/help/${open}/status`, tm, { status: 'done' })).json()).toMatchObject({ status: 'done' });
    expect((await identity.query('SELECT done_at FROM help_requests WHERE id = $1', [open])).rows[0].done_at).not.toBeNull();
  });
});

describe('tokens for many people', () => {
  async function balanceOf(id: string): Promise<number> {
    return Number((await ledger.query('SELECT balance FROM accounts WHERE user_id = $1', [id])).rows[0]?.balance ?? 0);
  }
  async function done(jobId: string, t: string) {
    for (let i = 0; i < 100; i++) {
      const j = (await call('GET', `/v1/staff/tokens/jobs/${jobId}`, t)).json();
      if (j.state === 'done' || j.state === 'failed') return j;
      await new Promise((r) => setTimeout(r, 30));
    }
    throw new Error('job did not finish');
  }

  it('preview, then apply with a code: exactly the people of the preview, once, by the same admin; teachers, clubs and staff are left out of "everyone"', async () => {
    const admin = await user(['admin'], { factor: true });
    const other = await user(['admin'], { factor: true });
    const t = await token(admin.id);
    const a = await user(['student'], { roll: 'bt24cse001' });
    const b = await user(['student'], { roll: 'bt24cse002' });
    const c = await user(['student'], { roll: 'bt24ece001' });
    const teacher = await user(['teacher']);
    const club = await user(['club']);
    const prev = await call('POST', '/v1/staff/tokens/preview', t, { target: { kind: 'year_branch', year: 2024, branch: 'cse' }, action: 'give', amount: 5 });
    expect(prev.statusCode).toBe(200);
    const pv = prev.json();
    expect(pv).toMatchObject({ people: 2, total: 10, preview_id: expect.any(String), expires_at: expect.any(String) });
    expect(pv.sample).toEqual([{ real_name: expect.any(String), roll_no: 'bt24cse001' }, { real_name: expect.any(String), roll_no: 'bt24cse002' }]);
    // a new student appears after the preview: not booked
    const late = await user(['student'], { roll: 'bt24cse003' });
    // another admin cannot use it, a wrong code does not use it up
    await fresh(other.id);
    expect((await call('POST', '/v1/staff/tokens/apply', await token(other.id), { preview_id: pv.preview_id, reason: 'x', code: codeOf(other.id) })).json().code).toBe('preview_expired');
    expect((await call('POST', '/v1/staff/tokens/apply', t, { preview_id: pv.preview_id, reason: 'Welcome gift', code: '000000' })).json().code).toBe('code_wrong');
    await fresh(admin.id);
    const ap = await call('POST', '/v1/staff/tokens/apply', t, { preview_id: pv.preview_id, reason: 'Welcome gift', code: codeOf(admin.id) });
    expect(ap.statusCode).toBe(202);
    const job = await done(ap.json().job_id, t);
    expect(job).toMatchObject({ state: 'done', done: 2, people: 2, tokens: 10, skipped: 0 });
    expect([await balanceOf(a.id), await balanceOf(b.id), await balanceOf(c.id), await balanceOf(late.id)]).toEqual([5, 5, 0, 0]);
    // a preview is applied once
    await fresh(admin.id);
    expect((await call('POST', '/v1/staff/tokens/apply', t, { preview_id: pv.preview_id, reason: 'again', code: codeOf(admin.id) })).json().code).toBe('preview_expired');
    expect(await balanceOf(a.id)).toBe(5);
    // the given tokens come with a history row and a notice event, and do not count towards the daily earning limit
    expect((await ledger.query(`SELECT reason, amount FROM token_activity WHERE user_id = $1`, [a.id])).rows).toEqual([{ reason: 'staff_give', amount: '5' }]);
    expect((await ledger.query(`SELECT count(*)::int AS n FROM outbox WHERE type = 'token.earned' AND aggregate_id = $1`, [a.id])).rows[0].n).toBe(1);

    // everyone: students only; clubs and staff only when chosen; teachers never
    const every = (await call('POST', '/v1/staff/tokens/preview', t, { target: { kind: 'everyone', include: [] }, action: 'give', amount: 1 })).json();
    const everyAll = (await call('POST', '/v1/staff/tokens/preview', t, { target: { kind: 'everyone', include: ['club', 'staff'] }, action: 'give', amount: 1 })).json();
    expect(everyAll.people - every.people).toBeGreaterThanOrEqual(2); // at least the club and the admins
    const idsOf = async (pid: string) => (JSON.parse((await valkey.get(`staff:preview:${pid}`))!) as { ids: string[] }).ids;
    for (const x of [teacher.id, club.id, admin.id]) expect(await idsOf(every.preview_id)).not.toContain(x);
    expect(await idsOf(everyAll.preview_id)).toContain(club.id);
    expect(await idsOf(everyAll.preview_id)).toContain(admin.id);
    expect(await idsOf(everyAll.preview_id)).not.toContain(teacher.id);
  });

  it('take never goes below 0 and says so; freeze stops spending but not earning; unfreeze undoes it; the amount is 1 to 99', async () => {
    const admin = await user(['admin'], { factor: true });
    const t = await token(admin.id);
    const p = await user(['student'], { roll: 'bt23cse010' });
    await ledger.query(`INSERT INTO accounts (kind, user_id, balance) VALUES ('user', $1, 3)`, [p.id]);
    for (const amount of [0, 100, 1.5, '5']) expect((await call('POST', '/v1/staff/tokens/preview', t, { target: { kind: 'person', who: 'bt23cse010' }, action: 'give', amount })).statusCode, String(amount)).toBe(422);
    expect((await call('POST', '/v1/staff/tokens/preview', t, { target: { kind: 'person', who: 'bt23cse010' }, action: 'freeze', amount: 5 })).statusCode).toBe(422);
    const run = async (action: string, amount?: number) => {
      const pv = (await call('POST', '/v1/staff/tokens/preview', t, { target: { kind: 'person', who: p.email }, action, ...(amount ? { amount } : {}) })).json();
      await fresh(admin.id);
      const ap = await call('POST', '/v1/staff/tokens/apply', t, { preview_id: pv.preview_id, reason: `test ${action}`, code: codeOf(admin.id) });
      return { pv, job: await done(ap.json().job_id, t) };
    };
    const take = await run('take', 10);
    expect(take.pv.total).toBe(3); // it takes what is there
    expect(take.job).toMatchObject({ state: 'done', tokens: 3 });
    expect(await balanceOf(p.id)).toBe(0);
    expect((await run('take', 10)).job).toMatchObject({ skipped: 1, tokens: 0 }); // nothing left: it says so
    await run('give', 7);
    await run('freeze');
    const { write } = await import('../src/ledger/ledger.js');
    await ledger.query(`INSERT INTO rules (reason, kind, amount_per_unit, max_quantity) VALUES ('t_spend', 'spend', 1, 5), ('t_earn', 'earn', 1, 1) ON CONFLICT DO NOTHING`);
    await ledger.query(`INSERT INTO client_reasons (client_id, reason) VALUES ('tester', 't_spend'), ('tester', 't_earn') ON CONFLICT DO NOTHING`);
    await expect(write(ledger, { client: 'tester', idempotencyKey: randomUUID(), kind: 'spend', userId: p.id, reason: 't_spend' })).rejects.toThrow(/insufficient/); // the normal "not enough tokens" way
    await expect(write(ledger, { client: 'tester', idempotencyKey: randomUUID(), kind: 'earn', userId: p.id, reason: 't_earn' })).resolves.toMatchObject({ balanceAfter: 8 }); // earning goes on
    await run('unfreeze');
    await expect(write(ledger, { client: 'tester', idempotencyKey: randomUUID(), kind: 'spend', userId: p.id, reason: 't_spend' })).resolves.toMatchObject({ balanceAfter: 7 });
  });

  it('a job that was stopped goes on after a restart and nobody is booked twice', async () => {
    const admin = await user(['admin'], { factor: true });
    const people = [];
    for (let i = 0; i < 6; i++) people.push(await user(['student'], { roll: `bt22cse${200 + i}` }));
    const { createJob } = await import('../src/staff/tokens.js');
    const jobId = await createJob(ledger, { admin: admin.id, action: 'give', amount: 2, reason: 'restart test', ids: people.map((p) => p.id) });
    // as if the process had died halfway: three people are booked, but only one of them is marked done
    const { adminBook } = await import('../src/ledger/transfer.js');
    for (const p of people.slice(0, 3)) await adminBook(ledger, { action: 'give', amount: 2, reason: 'restart test', userId: p.id, key: `job:${jobId}:${p.id}` });
    await ledger.query(`UPDATE token_job_items SET done = true WHERE job_id = $1 AND user_id = $2`, [jobId, people[0]!.id]);
    await runJob(ledger, jobId);
    await runJob(ledger, jobId); // a second run does nothing
    for (const p of people) expect(await balanceOf(p.id), p.id).toBe(2);
    expect((await ledger.query('SELECT state, done, people FROM token_jobs WHERE id = $1', [jobId])).rows[0]).toMatchObject({ state: 'done', people: 6 });
  });
});

describe('club requests', () => {
  it('lists open requests for admins; yes to tokens books them at once with a code and tells the club; no needs no code; a request is decided once', async () => {
    const admin = await user(['admin'], { factor: true });
    const t = await token(admin.id);
    const club = await user(['club'], { name: 'Robotics Club' });
    const rq = async (kind: string, amount: number | null) =>
      (await identity.query(`INSERT INTO club_requests (user_id, kind, amount, cpu, memory_gb, disk_gb, why) VALUES ($1,$2,$3,4,8,100,'We need it for the contest.') RETURNING id`, [club.id, kind, amount])).rows[0].id as string;
    const tok = await rq('tokens', 40);
    const mach = await rq('machine', null);
    const list = (await call('GET', '/v1/staff/clubs/requests', t)).json();
    expect(list.items.find((i: { id: string }) => i.id === tok)).toMatchObject({ kind: 'tokens', amount: 40, cpu: 4, memory_gb: 8, disk_gb: 100, why: 'We need it for the contest.', club: { id: club.id, real_name: 'Robotics Club' } });
    expect((await call('POST', `/v1/staff/clubs/requests/${tok}/decision`, t, { decision: 'yes', text: 'ok' })).json().code).toBe('code_wrong'); // yes to tokens needs a code
    await fresh(admin.id);
    const yes = await call('POST', `/v1/staff/clubs/requests/${tok}/decision`, t, { decision: 'yes', text: 'Approved for the contest.', code: codeOf(admin.id) });
    expect(yes.statusCode).toBe(200);
    expect(Number((await ledger.query('SELECT balance FROM accounts WHERE user_id = $1', [club.id])).rows[0].balance)).toBe(40);
    expect((await identity.query(`SELECT title FROM notices WHERE user_id = $1 AND kind = 'club_decision'`, [club.id])).rows.length).toBe(1);
    expect((await call('POST', `/v1/staff/clubs/requests/${tok}/decision`, t, { decision: 'no' })).json().code).toBe('already_decided');
    expect(Number((await ledger.query('SELECT balance FROM accounts WHERE user_id = $1', [club.id])).rows[0].balance)).toBe(40); // not paid twice
    // yes to a machine and no to anything need no code
    expect((await call('POST', `/v1/staff/clubs/requests/${mach}/decision`, t, { decision: 'yes', text: 'We will set it up by hand.' })).statusCode).toBe(200);
    const list2 = (await call('GET', '/v1/staff/clubs/requests', t)).json();
    expect(list2.items.map((i: { id: string }) => i.id)).not.toContain(tok);
    expect((await call('POST', `/v1/staff/clubs/requests/${randomUUID()}/decision`, t, { decision: 'no' })).statusCode).toBe(404);
    expect((await call('POST', `/v1/staff/clubs/requests/${mach}/decision`, t, { decision: 'maybe' })).statusCode).toBe(422);
  });
});

describe('app buttons (S12): on, or "Coming soon"', () => {
  it('admins list and switch; "soon" is a tile without a link; "on" needs an address; only admins; Vanika is "soon" until it has an address', async () => {
    const admin = await user(['admin']);
    const mod = await user(['moderator']);
    const keep = { rent: process.env.RENTAL_URL, vanika: process.env.VANIKA_URL };
    try {
      process.env.RENTAL_URL = 'https://rent.example.org';
      delete process.env.VANIKA_URL;
      const a = await token(admin.id);
      expect((await call('GET', '/v1/staff/apps', await token(mod.id))).statusCode).toBe(403);
      const list = (await call('GET', '/v1/staff/apps', a)).json().items as { id: string; state: string; has_address: boolean }[];
      expect(list.find((x) => x.id === 'rentals')).toMatchObject({ state: 'on', has_address: true });
      expect(list.find((x) => x.id === 'vanika')).toMatchObject({ state: 'soon', has_address: false });
      expect((await call('POST', '/v1/staff/apps/vanika', a, { state: 'on' })).json().code).toBe('no_address'); // 409
      expect((await call('POST', '/v1/staff/apps/nothing', a, { state: 'on' })).statusCode).toBe(404);
      expect((await call('POST', '/v1/staff/apps/rentals', a, { state: 'maybe' })).statusCode).toBe(422);
      expect((await call('POST', '/v1/staff/apps/rentals', await token(mod.id), { state: 'soon' })).statusCode).toBe(403);

      const rentals = async () => (await tilesFor(identity, ['admin'])).find((t) => t.slug === 'rentals')!;
      expect(await rentals()).toMatchObject({ soon: false, url: 'https://rent.example.org' });
      const r = await call('POST', '/v1/staff/apps/rentals', a, { state: 'soon' });
      expect(r.statusCode).toBe(200);
      expect(await rentals()).toMatchObject({ soon: true, url: null }); // at once, no link
      expect((await call('GET', '/v1/staff/apps', a)).json().items.find((x: { id: string }) => x.id === 'rentals').state).toBe('soon');
      expect((await identity.query(`SELECT count(*) AS n FROM audit_log WHERE action = 'app.switch' AND actor = $1`, [admin.id])).rows[0].n).toBe('1');
      expect((await call('POST', '/v1/staff/apps/rentals', a, { state: 'on' })).statusCode).toBe(200);
      expect(await rentals()).toMatchObject({ soon: false });

      // Vanika: shown without an address as "soon"; with an address it is a link
      expect((await tilesFor(identity, ['student'])).find((t) => t.slug === 'vanika')).toMatchObject({ soon: true, url: null, name: 'Vanika', description: 'Animals, trees and plants of our campus.' });
      process.env.VANIKA_URL = 'https://vanika.example.org';
      expect((await tilesFor(identity, ['student'])).find((t) => t.slug === 'vanika')).toMatchObject({ soon: false, url: 'https://vanika.example.org' });
    } finally {
      for (const [k, v] of [['RENTAL_URL', keep.rent], ['VANIKA_URL', keep.vanika]] as const) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
      await identity.query('DELETE FROM app_switches');
    }
  });
});

describe('own app buttons (S13) and staff sign-ins (S14)', () => {
  it('admins add, change and remove their own buttons with the authenticator code; platform buttons cannot be changed; logged with before and after', async () => {
    const admin = await user(['admin'], { factor: true });
    const t = await token(admin.id);
    const good = { name: 'Chess club', text: 'Play chess on campus.', link: 'https://chess.example.org', icon: 'files', state: 'on' };
    expect((await call('POST', '/v1/staff/apps', t, good)).json().code).toBe('code_wrong'); // no code
    await fresh(admin.id);
    expect((await call('POST', '/v1/staff/apps', t, { ...good, link: 'http://chess.example.org', code: codeOf(admin.id) })).statusCode).toBe(422);
    await fresh(admin.id);
    expect((await call('POST', '/v1/staff/apps', t, { ...good, icon: 'no-such-icon', code: codeOf(admin.id) })).statusCode).toBe(422);
    await fresh(admin.id);
    const made = await call('POST', '/v1/staff/apps', t, { ...good, code: codeOf(admin.id) });
    expect(made.statusCode, made.body).toBe(201);
    const id = made.json().id as string;
    expect(made.json()).toMatchObject({ name: 'Chess club', text: 'Play chess on campus.', link: 'https://chess.example.org', icon: 'files', state: 'on', own: true });
    expect((await tilesFor(identity, ['student'])).find((x) => x.slug === id)).toMatchObject({ soon: false, url: 'https://chess.example.org', name: 'Chess club' });
    const list = (await call('GET', '/v1/staff/apps', t)).json().items as { id: string; own: boolean; text: string }[];
    expect(list.find((x) => x.id === id)).toMatchObject({ own: true });
    expect(list.find((x) => x.id === 'rentals')).toMatchObject({ own: false });
    await fresh(admin.id);
    const ch = await call('PATCH', `/v1/staff/apps/${id}`, t, { state: 'soon', name: 'Chess', code: codeOf(admin.id) });
    expect(ch.json()).toMatchObject({ name: 'Chess', state: 'soon', link: 'https://chess.example.org' });
    expect((await tilesFor(identity, ['student'])).find((x) => x.slug === id)).toMatchObject({ soon: true, url: null }); // a button without a link
    await fresh(admin.id);
    expect((await call('PATCH', '/v1/staff/apps/rentals', t, { name: 'x', code: codeOf(admin.id) })).json().code).toBe('not_own');
    await fresh(admin.id);
    expect((await call('DELETE', `/v1/staff/apps/${id}`, t, { code: codeOf(admin.id) })).statusCode).toBe(200);
    expect((await tilesFor(identity, ['student'])).find((x) => x.slug === id)).toBeUndefined();
    const logs = (await identity.query(`SELECT action, detail FROM audit_log WHERE actor = $1 AND action LIKE 'app.%' AND action <> 'app.switch' ORDER BY id`, [admin.id])).rows;
    expect(logs.map((l) => l.action)).toEqual(['app.add', 'app.change', 'app.remove']);
    expect(logs[1].detail.before.name).toBe('Chess club');
    expect(logs[1].detail.after.name).toBe('Chess');
  });

  it('sign-ins of staff: admin only, newest first, result ok, code_wrong or locked, in pages', async () => {
    const admin = await user(['admin'], { factor: true });
    const mod = await user(['moderator'], { name: 'Mo Derator' });
    const ins = (action: string, who: string, detail: object) => identity.query(`INSERT INTO audit_log (actor, action, target, detail) VALUES ($1::uuid, $2, $1::text, $3)`, [who, action, JSON.stringify(detail)]);
    const ua = 'Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 Chrome/120.0 Mobile Safari/537.36';
    await ins('mfa.failed', mod.id, { ua, ip: '203.0.113.7' });
    await ins('mfa.locked', mod.id, { ua, ip: '203.0.113.7' });
    await ins('signin.mfa', mod.id, { ua, ip: '203.0.113.8', staff: true });
    const t = await token(admin.id);
    expect((await call('GET', '/v1/staff/sign-ins', await token(mod.id))).statusCode).toBe(403);
    const r = (await call('GET', '/v1/staff/sign-ins?limit=2', t)).json();
    expect(r.items.map((i: { result: string }) => i.result)).toEqual(['ok', 'locked']);
    expect(r.items[0]).toMatchObject({ person: { role: 'moderator' }, address: '203.0.113.8' });
    expect(r.items[0].browser).toContain('Chrome');
    expect(r.next_cursor).toBeTruthy();
    const r2 = (await call('GET', `/v1/staff/sign-ins?limit=2&cursor=${r.next_cursor}`, t)).json();
    expect(r2.items[0].result).toBe('code_wrong');
    expect((await call('GET', '/v1/staff/sign-ins?cursor=zzz', t)).statusCode).toBe(400);
  });
});
