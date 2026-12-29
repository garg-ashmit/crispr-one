import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import pg from 'pg';
import { freshDb } from './helpers.js';
import { loadReceiverConfig, type ReceiverConfig } from '../src/inbox/config.js';
import { handleMessage, parseEnvelope, Poison, purge } from '../src/inbox/receiver.js';
import { listNotices, markAllRead, markRead, unreadCount } from '../src/inbox/store.js';

const cfg: ReceiverConfig = loadReceiverConfig({
  INBOX_DATABASE_URL: 'postgres://x', INBOX_AMQP_URL: 'amqp://x', OIDC_ISSUER: 'https://one.example', CONTENT_PORTAL_URL: 'https://content.example', RENTAL_URL: 'https://rent.example', INBOX_DAILY_LIMIT: '5',
});
let pool: pg.Pool, drop: () => Promise<void>;
beforeAll(async () => { ({ pool, drop } = await freshDb('identity')); });
afterAll(async () => { await drop(); });

const mkUser = async (): Promise<string> =>
  (await pool.query(`INSERT INTO users (display_name, email) VALUES ('T', $1) RETURNING id`, [`u${randomUUID().slice(0, 8)}@example.edu`])).rows[0].id as string;
const ev = (type: string, producer: string, data: Record<string, unknown>, id: string = randomUUID()) =>
  Buffer.from(JSON.stringify({ id, type, version: 1, occurred_at: new Date().toISOString(), producer, data }));
const earned = (user: string, amount = 3, id?: string) =>
  ev('token.earned', 'crisper-one', { txn_id: randomUUID(), user_id: user, amount, reason: 'upload_approved', balance_after: 12, app: 'content-portal' }, id);
const deps = () => ({ db: pool, cfg });

describe('the receiver turns events into notices', () => {
  it('creates a notice, once: the same envelope id again is a duplicate', async () => {
    const u = await mkUser();
    const id = randomUUID();
    expect((await handleMessage(deps(), earned(u, 3, id))).outcome).toBe('created');
    expect((await handleMessage(deps(), earned(u, 3, id))).outcome).toBe('duplicate');
    const { items } = await listNotices(pool, u);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ kind: 'token_earned', title: 'You earned 3 tokens', read: false, link: 'https://one.example/tokens' });
  });

  it('every consumed kind arrives, with only configured links', async () => {
    const u = await mkUser();
    await handleMessage(deps(), ev('user.registered', 'crisper-one', { user_id: u, roles: [], email_domain: 'example.edu' }));
    await handleMessage(deps(), ev('upload.approved', 'content-portal', { upload_id: randomUUID(), user_id: u, moderator_id: randomUUID(), course: 'CS101' }));
    await handleMessage(deps(), ev('upload.rejected', 'content-portal', { upload_id: randomUUID(), user_id: u, reason: 'blurry' }));
    await handleMessage(deps(), ev('rental.lifecycle_changed', 'rental-service', { rental_id: randomUUID(), owner_sub: u, backend: 'hosting', state: 'stopped', reason: 'no_tokens', delete_after: '2027-03-01T00:00:00Z' }));
    const kinds = (await listNotices(pool, u)).items.map((n) => n.kind).sort();
    expect(kinds).toEqual(['rental_stopped', 'upload_approved', 'upload_rejected', 'welcome']);
    const rental = (await listNotices(pool, u)).items.find((n) => n.kind === 'rental_stopped')!;
    expect(rental.body).toContain('kept until 1 March 2027');
    expect(rental.link).toBe('https://rent.example');
  });

  it('events that need no notice are handled and ignored (account_closed, active)', async () => {
    const u = await mkUser();
    for (const [state, reason] of [['stopped', 'account_closed'], ['active', undefined], ['stopped', 'stopped_by_member']] as const) {
      const r = await handleMessage(deps(), ev('rental.lifecycle_changed', 'rental-service', { rental_id: randomUUID(), owner_sub: u, backend: 'hosting', state, ...(reason ? { reason } : {}) }));
      expect(r.outcome).toBe('ignored');
    }
    expect((await listNotices(pool, u)).items).toHaveLength(0);
  });

  describe('the notification switches', () => {
    it('token notices stop when "token_changes" is off, upload notices when "upload_reviews" is off; welcome and rentals have no switch', async () => {
      const u = await mkUser();
      await pool.query(`INSERT INTO user_preferences (user_id, key, enabled) VALUES ($1, 'token_changes', false), ($1, 'upload_reviews', false)`, [u]);
      expect((await handleMessage(deps(), earned(u))).outcome).toBe('switched_off');
      expect((await handleMessage(deps(), ev('upload.approved', 'content-portal', { upload_id: randomUUID(), user_id: u, moderator_id: randomUUID() }))).outcome).toBe('switched_off');
      expect((await handleMessage(deps(), ev('user.registered', 'crisper-one', { user_id: u, roles: [] }))).outcome).toBe('created');
      expect((await handleMessage(deps(), ev('rental.lifecycle_changed', 'rental-service', { rental_id: randomUUID(), owner_sub: u, backend: 'hosting', state: 'failed' }))).outcome).toBe('created');
      expect((await listNotices(pool, u)).items.map((n) => n.kind).sort()).toEqual(['rental_failed', 'welcome']);
    });
    it('turning a switch on again brings later notices back; "on" is the default', async () => {
      const u = await mkUser();
      await pool.query(`INSERT INTO user_preferences (user_id, key, enabled) VALUES ($1, 'token_changes', false)`, [u]);
      expect((await handleMessage(deps(), earned(u))).outcome).toBe('switched_off');
      await pool.query(`UPDATE user_preferences SET enabled = true WHERE user_id = $1`, [u]);
      expect((await handleMessage(deps(), earned(u))).outcome).toBe('created');
      const v = await mkUser();
      expect((await handleMessage(deps(), earned(v))).outcome).toBe('created');
    });
  });

  it('a person cannot be flooded: at most the daily limit, the rest are dropped', async () => {
    const u = await mkUser();
    const out: string[] = [];
    for (let i = 0; i < 8; i++) out.push((await handleMessage(deps(), earned(u))).outcome);
    expect(out.filter((o) => o === 'created')).toHaveLength(5);
    expect(out.filter((o) => o === 'limited')).toHaveLength(3);
    expect((await listNotices(pool, u, { limit: 100 })).items).toHaveLength(5);
    // somebody else is not affected
    const v = await mkUser();
    expect((await handleMessage(deps(), earned(v))).outcome).toBe('created');
  });

  it('an event for a person who no longer exists is done without error and leaves nothing', async () => {
    const ghost = randomUUID();
    const r = await handleMessage(deps(), earned(ghost));
    expect(r.outcome).toBe('unknown_user');
    expect((await pool.query('SELECT count(*)::int AS n FROM notices WHERE user_id = $1', [ghost])).rows[0].n).toBe(0);
    // and the same event is not handled twice
    expect((await handleMessage(deps(), earned(ghost, 3, r.ev.id))).outcome).toBe('duplicate');
  });

  it('deleting the person deletes the notices (they cannot be left behind)', async () => {
    const u = await mkUser();
    await handleMessage(deps(), earned(u));
    expect((await listNotices(pool, u)).items).toHaveLength(1);
    await pool.query('DELETE FROM users WHERE id = $1', [u]);
    expect((await pool.query('SELECT count(*)::int AS n FROM notices WHERE user_id = $1', [u])).rows[0].n).toBe(0);
  });

  describe('do not trust the sender', () => {
    const U = randomUUID();
    it.each([
      ['token.earned', 'content-portal'], ['token.spent', 'rental-service'], ['user.registered', 'authbahn'],
      ['upload.approved', 'crisper-one'], ['upload.rejected', 'rental-service'], ['rental.lifecycle_changed', 'content-portal'], ['rental.lifecycle_changed', 'crisper-one'],
    ])('%s from %s is refused as poison', (type, producer) => {
      const data: Record<string, Record<string, unknown>> = {
        'token.earned': { txn_id: randomUUID(), user_id: U, amount: 1, reason: 'x', balance_after: 1, app: 'a' },
        'token.spent': { txn_id: randomUUID(), user_id: U, amount: 1, reason: 'x', balance_after: 1, app: 'a' },
        'user.registered': { user_id: U, roles: [] },
        'upload.approved': { upload_id: randomUUID(), user_id: U, moderator_id: randomUUID() },
        'upload.rejected': { upload_id: randomUUID(), user_id: U, reason: 'x' },
        'rental.lifecycle_changed': { rental_id: randomUUID(), owner_sub: U, backend: 'h', state: 'failed' },
      };
      expect(() => parseEnvelope(ev(type, producer, data[type]!))).toThrow(Poison);
    });
    it('a forged event writes nothing', async () => {
      const u = await mkUser();
      await expect(handleMessage(deps(), ev('token.earned', 'content-portal', { txn_id: randomUUID(), user_id: u, amount: 99, reason: 'x', balance_after: 1, app: 'a' }))).rejects.toThrow(Poison);
      expect((await listNotices(pool, u)).items).toHaveLength(0);
    });
    it('not JSON, an unknown type and a schema-invalid body are poison; user.deleted is not consumed here', () => {
      expect(() => parseEnvelope('nope')).toThrow(Poison);
      expect(() => parseEnvelope(ev('user.deleted', 'crisper-one', { user_id: U }))).toThrow(Poison);
      expect(() => parseEnvelope(ev('token.earned', 'crisper-one', { user_id: 'not-a-uuid' }))).toThrow(Poison);
      expect(() => parseEnvelope(ev('token.earned', 'crisper-one', { txn_id: randomUUID(), user_id: U, amount: 1, reason: 'x', balance_after: 1, app: 'a', link: 'https://evil.example' }))).toThrow(Poison);
    });
    it('a hostile reason never reaches the page as markup and is cut in length', async () => {
      const u = await mkUser();
      await handleMessage(deps(), ev('upload.rejected', 'content-portal', { upload_id: randomUUID(), user_id: u, reason: `<img src=x onerror=alert(1)>${'q'.repeat(4000)}` }));
      const n = (await listNotices(pool, u)).items[0]!;
      expect(n.body.length).toBeLessThan(400); // stored as text; the page escapes it (see inbox-web.test.ts)
      expect(n.link).toBe('https://content.example');
    });
  });
});

describe('reading and marking', () => {
  it('lists newest first with a cursor, unread filter, mark read, mark all read', async () => {
    const u = await mkUser();
    for (let i = 0; i < 7; i++) await pool.query(`INSERT INTO notices (user_id, kind, title, body, source_event_id, created_at) VALUES ($1,'welcome',$2,'b',$3, now() - make_interval(mins => $4))`, [u, `n${i}`, randomUUID(), i]);
    const p1 = await listNotices(pool, u, { limit: 3 });
    expect(p1.items.map((n) => n.title)).toEqual(['n0', 'n1', 'n2']);
    const p2 = await listNotices(pool, u, { limit: 3, cursor: p1.next! });
    expect(p2.items.map((n) => n.title)).toEqual(['n3', 'n4', 'n5']);
    const p3 = await listNotices(pool, u, { limit: 3, cursor: p2.next! });
    expect(p3.items.map((n) => n.title)).toEqual(['n6']);
    expect(p3.next).toBeNull();
    expect(await unreadCount(pool, u)).toBe(7);
    expect(await markRead(pool, u, p1.items[0]!.id)).toBe(true);
    expect(await unreadCount(pool, u)).toBe(6);
    expect((await listNotices(pool, u, { unreadOnly: true, limit: 100 })).items).toHaveLength(6);
    expect(await markAllRead(pool, u)).toBe(6);
    expect(await unreadCount(pool, u)).toBe(0);
  });
  it("one person cannot read or mark another person's notice", async () => {
    const a = await mkUser(); const b = await mkUser();
    await handleMessage(deps(), earned(a));
    const id = (await listNotices(pool, a)).items[0]!.id;
    expect(await markRead(pool, b, id)).toBe(false);
    expect(await unreadCount(pool, a)).toBe(1);
    expect((await listNotices(pool, b)).items).toHaveLength(0);
    expect(await markRead(pool, a, 'not-a-uuid')).toBe(false);
    await expect(listNotices(pool, a, { cursor: 'garbage' })).rejects.toThrow();
  });
});

describe('keeping (operator decision: read 90 days, unread 180 days)', () => {
  it('deletes read notices after 90 days and unread ones after 180, and old handled ids after 30', async () => {
    const u = await mkUser();
    const mk = (days: number, read: boolean) => pool.query(
      `INSERT INTO notices (user_id, kind, title, body, source_event_id, created_at, read_at) VALUES ($1,'welcome','t','b',$2, now() - make_interval(days => $3), ${read ? 'now()' : 'NULL'})`, [u, randomUUID(), days]);
    await mk(89, true); await mk(91, true); await mk(179, false); await mk(181, false);
    await pool.query(`INSERT INTO inbox_events (event_id, type, created_at) VALUES ($1, 'x', now() - interval '31 days'), ($2, 'x', now() - interval '5 days')`, [randomUUID(), randomUUID()]);
    const r = await purge(pool, cfg);
    expect(r.notices).toBe(2);
    expect(r.events).toBe(1);
    const left = (await pool.query('SELECT created_at, read_at IS NOT NULL AS read FROM notices WHERE user_id = $1', [u])).rows;
    expect(left).toHaveLength(2);
    expect(left.map((x) => x.read).sort()).toEqual([false, true]);
  });
});

describe('settings', () => {
  it('the receiver needs its own settings and refuses a bad one', () => {
    expect(() => loadReceiverConfig({ INBOX_AMQP_URL: 'amqp://x' })).toThrow(/INBOX_DATABASE_URL/);
    expect(() => loadReceiverConfig({ INBOX_DATABASE_URL: 'postgres://x' })).toThrow(/INBOX_AMQP_URL/);
    expect(() => loadReceiverConfig({ INBOX_DATABASE_URL: 'p', INBOX_AMQP_URL: 'a', CONTENT_PORTAL_URL: 'javascript:alert(1)' })).toThrow(/http/);
    expect(() => loadReceiverConfig({ INBOX_DATABASE_URL: 'p', INBOX_AMQP_URL: 'a', INBOX_DAILY_LIMIT: '0' })).toThrow(/INBOX_DAILY_LIMIT/);
    const c = loadReceiverConfig({ INBOX_DATABASE_URL: 'p', INBOX_AMQP_URL: 'a', CONTENT_PORTAL_URL: '', RENTAL_URL: ' ' });
    expect(c).toMatchObject({ dailyLimit: 50, retention: { readDays: 90, unreadDays: 180 }, links: { content: '', rental: '' } });
  });
  it('the receiver config has no setting for the app\'s own secrets or URLs', () => {
    const src = readFileSync(new URL('../src/inbox/config.ts', import.meta.url), 'utf8');
    for (const forbidden of ['AMQP_URL\'', 'DATABASE_URL\'', 'OIDC_JWKS', 'OIDC_COOKIE_KEYS', 'MFA_ENCRYPTION_KEY', 'GOOGLE_CLIENT_SECRET', 'SMTP_PASSWORD', 'S3_SECRET_KEY']) {
      expect(src.includes(`'${forbidden}`) || src.includes(`env.${forbidden.replace("'", '')}`), forbidden).toBe(false);
    }
  });
});

describe('the laptop switch for making broker objects', () => {
  const env = { INBOX_DATABASE_URL: 'p', INBOX_AMQP_URL: 'a', OIDC_ISSUER: 'https://one.example.org' };
  it('is off by default, works on localhost, and is refused at a real address', () => {
    expect(loadReceiverConfig(env).amqp.selfCreate).toBe(false);
    expect(loadReceiverConfig({ ...env, OIDC_ISSUER: 'http://localhost:18080', INBOX_SELF_CREATE: '1' }).amqp.selfCreate).toBe(true);
    expect(() => loadReceiverConfig({ ...env, INBOX_SELF_CREATE: '1' })).toThrow(/laptop only/);
    expect(() => loadReceiverConfig({ ...env, OIDC_ISSUER: 'http://localhost.evil.example', INBOX_SELF_CREATE: '1' })).toThrow(/laptop only/);
    expect(() => loadReceiverConfig({ ...env, INBOX_SELF_CREATE: 'yes' })).toThrow(/must be 1/);
  });
  it('the app has the same switch', async () => {
    const { loadConfig } = await import('../src/config.js');
    const base = { DATABASE_URL: 'x', LEDGER_DATABASE_URL: 'x', VALKEY_URL: 'x', OIDC_JWKS: '{"keys":[]}', OIDC_COOKIE_KEYS: 'k', OIDC_ISSUER: 'http://localhost:18080' };
    expect(loadConfig(base).amqpSelfCreate).toBe(false);
    expect(loadConfig({ ...base, AMQP_SELF_CREATE: '1' }).amqpSelfCreate).toBe(true);
    expect(() => loadConfig({ ...base, OIDC_ISSUER: 'https://one.example.org', AMQP_SELF_CREATE: '1' })).toThrow(/laptop only/);
  });
});
