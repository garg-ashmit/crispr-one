import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import pg from 'pg';
import { freshDb } from './helpers.js';
import { loadReceiverConfig } from '../src/inbox/config.js';
import { handleMessage } from '../src/inbox/receiver.js';

// The receiver's database role really can write the inbox tables and nothing else; the portal's role cannot write notices.
// Roles are cluster-wide: they are created here with the real names and a throwaway password (the test Postgres is for tests only).
const admin = process.env.TEST_PG_URL ?? 'postgres://postgres:test@localhost:54329/postgres';
const PW = 'test-only-pw';
let pool: pg.Pool, drop: () => Promise<void>, dbName: string;
let asReceiver: pg.Pool, asApp: pg.Pool;
let user: string;

async function ensureRole(c: pg.Client, name: string): Promise<void> {
  try { await c.query(`CREATE ROLE ${name} LOGIN PASSWORD '${PW}'`); } catch (e) { if ((e as { code?: string }).code !== '42710' && (e as { code?: string }).code !== '23505') throw e; }
  await c.query(`ALTER ROLE ${name} WITH LOGIN PASSWORD '${PW}'`);
}

beforeAll(async () => {
  ({ pool, drop } = await freshDb('identity'));
  dbName = (await pool.query('SELECT current_database() AS d')).rows[0].d as string;
  const a = new pg.Client({ connectionString: admin });
  await a.connect();
  await ensureRole(a, 'crisper_inbox_receiver');
  await ensureRole(a, 'crisper_identity_app');
  await a.query(`GRANT CONNECT ON DATABASE ${dbName} TO crisper_inbox_receiver, crisper_identity_app`);
  await a.end();
  await pool.query('GRANT USAGE ON SCHEMA public TO crisper_inbox_receiver, crisper_identity_app');
  // the real grants file, as the migrate job applies it (the app role first gets what the server's default privileges give it)
  await pool.query('GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO crisper_identity_app');
  await pool.query(readFileSync(new URL('../db/grants-identity.sql', import.meta.url), 'utf8'));
  const url = (u: string) => admin.replace(/\/\/[^@]+@/, `//${u}:${PW}@`).replace(/\/[^/]+$/, `/${dbName}`);
  asReceiver = new pg.Pool({ connectionString: url('crisper_inbox_receiver'), max: 3 });
  asApp = new pg.Pool({ connectionString: url('crisper_identity_app'), max: 3 });
  asReceiver.on('error', () => undefined);
  asApp.on('error', () => undefined);
  user = (await pool.query(`INSERT INTO users (display_name, email) VALUES ('T','t@example.edu') RETURNING id`)).rows[0].id as string;
});
afterAll(async () => {
  await asReceiver.end();
  await asApp.end();
  await drop();
});

const denied = async (p: pg.Pool, sql: string, params: unknown[] = []): Promise<void> => {
  await expect(p.query(sql, params), sql).rejects.toMatchObject({ code: '42501' }); // insufficient_privilege
};

describe('the notice receiver role (crisper_inbox_receiver)', () => {
  it('works through the real handler: writes notices and handled ids, reads the three switch columns', async () => {
    const cfg = loadReceiverConfig({ INBOX_DATABASE_URL: 'p', INBOX_AMQP_URL: 'a', OIDC_ISSUER: 'https://one.example' });
    await pool.query(`INSERT INTO user_preferences (user_id, key, enabled) VALUES ($1, 'upload_reviews', false)`, [user]);
    const earned = (u: string) => Buffer.from(JSON.stringify({ id: randomUUID(), type: 'token.earned', version: 1, occurred_at: new Date().toISOString(), producer: 'crisper-one', data: { txn_id: randomUUID(), user_id: u, amount: 2, reason: 'x', balance_after: 2, app: 'a' } }));
    expect((await handleMessage({ db: asReceiver, cfg }, earned(user))).outcome).toBe('created');
    const off = Buffer.from(JSON.stringify({ id: randomUUID(), type: 'upload.approved', version: 1, occurred_at: new Date().toISOString(), producer: 'content-portal', data: { upload_id: randomUUID(), user_id: user, moderator_id: randomUUID() } }));
    expect((await handleMessage({ db: asReceiver, cfg }, off)).outcome).toBe('switched_off');
    expect((await handleMessage({ db: asReceiver, cfg }, earned(randomUUID()))).outcome).toBe('unknown_user');
  });

  it('cannot read or write accounts, sign-ins, sessions, second factors or the audit log', async () => {
    for (const t of ['users', 'identities', 'mfa_credentials', 'recovery_codes', 'audit_log', 'sign_in_allowlist', 'service_tiles']) await denied(asReceiver, `SELECT * FROM ${t}`);
    await denied(asReceiver, `INSERT INTO users (display_name, email) VALUES ('x','x@example.edu')`);
    await denied(asReceiver, `UPDATE users SET roles = '{admin}'`);
    await denied(asReceiver, `DELETE FROM users`);
    await denied(asReceiver, `INSERT INTO audit_log (actor, action, target, detail) VALUES (NULL, 'x', NULL, '{}')`);
  });

  it('reads only three columns of user_preferences and cannot change them', async () => {
    expect((await asReceiver.query('SELECT user_id, key, enabled FROM user_preferences')).rowCount).toBeGreaterThan(0);
    await denied(asReceiver, 'SELECT * FROM user_preferences');
    await denied(asReceiver, 'SELECT created_at FROM user_preferences');
    await denied(asReceiver, `UPDATE user_preferences SET enabled = true`);
    await denied(asReceiver, `INSERT INTO user_preferences (user_id, key, enabled) VALUES ($1, 'new_signins', true)`, [user]);
  });

  it('cannot rewrite a notice (no update), cannot touch the migration table, cannot create anything', async () => {
    await denied(asReceiver, `UPDATE notices SET title = 'x'`);
    await denied(asReceiver, `UPDATE notices SET read_at = now()`);
    await denied(asReceiver, 'SELECT * FROM pgmigrations');
    await denied(asReceiver, 'CREATE TABLE sneaky (a int)');
  });
});

describe("the portal's role (crisper_identity_app)", () => {
  it('reads notices, marks them read and deletes them; it can write only the team answers, never another notice, and cannot change a text', async () => {
    const id = (await asApp.query('SELECT id FROM notices WHERE user_id = $1 LIMIT 1', [user])).rows[0].id as string;
    expect((await asApp.query('UPDATE notices SET read_at = now(), updated_at = now() WHERE id = $1', [id])).rowCount).toBe(1);
    await denied(asApp, `INSERT INTO notices (user_id, kind, title, body, source_event_id) VALUES ($1,'welcome','t','b',$2)`, [user, randomUUID()]); // not a team answer
    await denied(asApp, `INSERT INTO notices (user_id, kind, title, body, source_event_id) VALUES ($1,'token_earned','t','b',$2)`, [user, randomUUID()]);
    await asApp.query(`INSERT INTO notices (user_id, kind, title, body, source_event_id) VALUES ($1,'help_reply','t','b',$2)`, [user, randomUUID()]); // a team answer is allowed
    await denied(asApp, `UPDATE notices SET title = 'tampered' WHERE id = $1`, [id]);
    await denied(asApp, `UPDATE notices SET user_id = $2 WHERE id = $1`, [id, randomUUID()]);
    await denied(asApp, 'SELECT * FROM inbox_events');
    await denied(asApp, `INSERT INTO inbox_events (event_id, type) VALUES ($1, 'x')`, [randomUUID()]);
  });
  it('the portal role can never make an administrator (insert or update); the operator (another role) still can; moderators and students are fine', async () => {
    const u = (await pool.query(`INSERT INTO users (display_name, email) VALUES ('G','guard@example.edu') RETURNING id`)).rows[0].id as string;
    await denied(asApp, `UPDATE users SET roles = '{student,admin}' WHERE id = $1`, [u]);
    await denied(asApp, `UPDATE users SET roles = '{admin}' WHERE id = $1`, [u]);
    await denied(asApp, `INSERT INTO users (display_name, email, roles) VALUES ('H','guard2@example.edu','{admin}')`);
    await asApp.query(`UPDATE users SET roles = '{moderator}' WHERE id = $1`, [u]); // the staff API promotes to moderator
    await asApp.query(`UPDATE users SET roles = '{student}', display_name = 'G2' WHERE id = $1`, [u]);
    await pool.query(`UPDATE users SET roles = '{admin}' WHERE id = $1`, [u]); // role.sh: not the app's role
    expect((await pool.query('SELECT roles FROM users WHERE id = $1', [u])).rows[0].roles).toEqual(['admin']);
    await asApp.query(`UPDATE users SET display_name = 'G3' WHERE id = $1`, [u]); // an admin's other columns can still change
    await asApp.query(`UPDATE users SET roles = '{student}' WHERE id = $1`, [u]); // and an admin can be demoted by the app
  });
  it('account deletion by the portal role still removes the notices (the foreign key cascades)', async () => {
    const u = (await pool.query(`INSERT INTO users (display_name, email) VALUES ('D','d@example.edu') RETURNING id`)).rows[0].id as string;
    await pool.query(`INSERT INTO notices (user_id, kind, title, body, source_event_id) VALUES ($1,'welcome','t','b',$2)`, [u, randomUUID()]);
    await asApp.query('DELETE FROM users WHERE id = $1', [u]);
    expect((await pool.query('SELECT count(*)::int AS n FROM notices WHERE user_id = $1', [u])).rows[0].n).toBe(0);
  });
});
