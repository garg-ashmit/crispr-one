import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import type { Pool } from 'pg';
import { freshDb, pinTestRules } from './helpers.js';
import {
  activity, balance, DailyCapError, ForbiddenReasonError, IdempotencyConflictError, InsufficientFundsError, InvalidRequestError,
  reconcile, UnknownReasonError, write, decodeCursor,
} from '../src/ledger/ledger.js';
import { outboxStats, purgeSent, relayOnce } from '../src/ledger/outbox.js';
import { exemptGuard, isTokenExempt } from '../src/ledger/exempt.js';
import { TokenExemptError } from '../src/ledger/ledger.js';

// ajv ships CommonJS; load it this way so the typings do not fight NodeNext.
const req = createRequire(import.meta.url);
const Ajv2020 = req('ajv/dist/2020.js');
const addFormats = req('ajv-formats');

let pool: Pool;
let drop: () => Promise<void>;
beforeAll(async () => {
  ({ pool, drop } = await freshDb('ledger'));
  await pinTestRules(pool);
});
afterAll(async () => drop());

// upload_approved = 5 (content-portal); session_extension = 1 per unit, max 5 (authbahn). Daily earn cap = 50.
const earn = (userId: string, key = randomUUID(), client = 'content-portal', reason = 'upload_approved') =>
  write(pool, { client, idempotencyKey: key, kind: 'earn', userId, reason, reference: key });
const spend = (userId: string, quantity = 1, key = randomUUID()) =>
  write(pool, { client: 'authbahn', idempotencyKey: key, kind: 'spend', userId, reason: 'session_extension', quantity });

/** Give a user a balance without hitting the daily cap in the test. */
async function fund(userId: string, amount: number): Promise<void> {
  await pool.query(`UPDATE settings SET value = 1000000 WHERE key = 'daily_earn_cap'`);
  for (let i = 0; i < amount / 5; i++) await earn(userId);
  await pool.query(`UPDATE settings SET value = 50 WHERE key = 'daily_earn_cap'`);
}

describe('rules: callers send a reason, never an amount', () => {
  it('takes the amount from the rules table and tracks balance and activity', async () => {
    const u = randomUUID();
    expect(await earn(u)).toMatchObject({ amount: 5, balanceAfter: 5 });
    expect(await spend(u, 3)).toMatchObject({ amount: 3, balanceAfter: 2 });
    expect(await balance(pool, u)).toBe(2);
    const a = await activity(pool, u);
    expect(a.items.map((x) => x.amount)).toEqual([-3, 5]);
    expect(a.items[0]).toMatchObject({ balanceAfter: 2, app: 'authbahn', reason: 'session_extension' });
  });

  it('rejects a client using a reason it is not allowed to, unknown reasons and over-quantity', async () => {
    const u = randomUUID();
    await expect(earn(u, randomUUID(), 'authbahn', 'upload_approved')).rejects.toBeInstanceOf(ForbiddenReasonError);
    await expect(earn(u, randomUUID(), 'content-portal', 'free_money')).rejects.toBeInstanceOf(UnknownReasonError);
    await expect(earn(u, randomUUID(), 'notification-service')).rejects.toBeInstanceOf(ForbiddenReasonError);
    await fund(u, 20);
    await expect(spend(u, 6)).rejects.toBeInstanceOf(InvalidRequestError); // max_quantity 5
    await expect(spend(u, 0)).rejects.toBeInstanceOf(InvalidRequestError);
    // an earn reason cannot be used as a spend and the reverse
    await expect(write(pool, { client: 'content-portal', idempotencyKey: randomUUID(), kind: 'spend', userId: u, reason: 'upload_approved' })).rejects.toBeInstanceOf(UnknownReasonError);
    expect(await reconcile(pool)).toEqual([]);
  });

  it('enforces the daily earn cap, also under concurrency', async () => {
    const u = randomUUID();
    const results = await Promise.allSettled(Array.from({ length: 25 }, () => earn(u)));
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(10); // 10 x 5 = 50
    expect(results.filter((r) => r.status === 'rejected' && r.reason instanceof DailyCapError)).toHaveLength(15);
    expect(await balance(pool, u)).toBe(50);
    // a spend does not free up the cap
    await spend(u, 5);
    await expect(earn(u)).rejects.toBeInstanceOf(DailyCapError);
  });
});

describe('token exemption (teachers)', () => {
  it('exempts only accounts whose every role is exempt', () => {
    expect(isTokenExempt(['teacher'], ['teacher'])).toBe(true);
    expect(isTokenExempt(['teacher', 'student'], ['teacher'])).toBe(false);
    expect(isTokenExempt(['student'], ['teacher'])).toBe(false);
    expect(isTokenExempt([], ['teacher'])).toBe(false);
  });

  it('refuses earn and spend for an exempt account and leaves no trace', async () => {
    const u = randomUUID();
    const exempt = (id: string) => Promise.resolve(id === u);
    await expect(write(pool, { client: 'content-portal', idempotencyKey: randomUUID(), kind: 'earn', userId: u, reason: 'upload_approved' }, { isExempt: exempt })).rejects.toBeInstanceOf(TokenExemptError);
    expect((await pool.query('SELECT count(*)::int AS n FROM transactions WHERE user_id = $1', [u])).rows[0].n).toBe(0);
    const other = randomUUID();
    await expect(write(pool, { client: 'content-portal', idempotencyKey: randomUUID(), kind: 'earn', userId: other, reason: 'upload_approved' }, { isExempt: exempt })).resolves.toBeTruthy();
  });

  it('the in-process guard reads roles through identity', async () => {
    const { pool: idp, drop: dropId } = await freshDb('identity');
    const t = (await idp.query(`INSERT INTO users (display_name, email, roles) VALUES ('T','t@x.y','{teacher}') RETURNING id`)).rows[0].id;
    const both = (await idp.query(`INSERT INTO users (display_name, email, roles) VALUES ('B','b@x.y','{teacher,student}') RETURNING id`)).rows[0].id;
    const guard = exemptGuard(idp, ['teacher']);
    expect(await guard(t)).toBe(true);
    expect(await guard(both)).toBe(false);
    expect(await guard(randomUUID())).toBe(false);
    expect(await guard('not-a-uuid')).toBe(false);
    await dropId();
  }, 30_000); // builds a whole database: slow when the other test files run beside it
});

describe('ledger safety', () => {
  it('refuses to overdraw and lets the same key be retried after a refusal', async () => {
    const u = randomUUID();
    await earn(u);
    const key = randomUUID();
    await expect(spend(u, 6, key)).rejects.toBeInstanceOf(InvalidRequestError);
    await expect(spend(u, 5, randomUUID())).resolves.toBeTruthy(); // balance 0 now
    await expect(spend(u, 1, key)).rejects.toBeInstanceOf(InsufficientFundsError);
    await earn(u);
    expect((await spend(u, 1, key)).balanceAfter).toBe(4);
  });

  it('replaying a request changes nothing', async () => {
    const u = randomUUID();
    const key = randomUUID();
    const first = await earn(u, key);
    const again = await earn(u, key);
    expect(again).toEqual({ ...first, replayed: true });
    expect(await balance(pool, u)).toBe(5);
    expect((await activity(pool, u)).items).toHaveLength(1);
    expect((await pool.query(`SELECT count(*)::int AS n FROM outbox WHERE aggregate_id = $1`, [u])).rows[0].n).toBe(1);
  });

  it('rejects a reused key with a different request', async () => {
    const u = randomUUID();
    const key = randomUUID();
    await earn(u, key);
    await expect(write(pool, { client: 'content-portal', idempotencyKey: key, kind: 'earn', userId: u, reason: 'upload_approved', reference: 'other' })).rejects.toBeInstanceOf(IdempotencyConflictError);
  });

  it('concurrent spends cannot overdraw', async () => {
    const u = randomUUID();
    await fund(u, 50);
    const results = await Promise.allSettled(Array.from({ length: 80 }, () => spend(u, 1)));
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(50);
    expect(results.filter((r) => r.status === 'rejected' && r.reason instanceof InsufficientFundsError)).toHaveLength(30);
    expect(await balance(pool, u)).toBe(0);
  });

  it('concurrent duplicates of one key pay once', async () => {
    const u = randomUUID();
    const key = randomUUID();
    const results = await Promise.all(Array.from({ length: 20 }, () => earn(u, key)));
    expect(results.filter((r) => !r.replayed)).toHaveLength(1);
    expect(await balance(pool, u)).toBe(5);
  });

  it('is append-only at the database level', async () => {
    await earn(randomUUID());
    await expect(pool.query('UPDATE entries SET amount = amount + 1')).rejects.toThrow(/append-only/);
    await expect(pool.query('DELETE FROM token_activity')).rejects.toThrow(/append-only/);
    await expect(pool.query('TRUNCATE entries')).rejects.toThrow(/append-only/);
  });

  it('the database itself refuses a negative balance and an unbalanced transaction', async () => {
    const u = randomUUID();
    await earn(u);
    await expect(pool.query('UPDATE accounts SET balance = -1 WHERE user_id = $1', [u])).rejects.toThrow(/(balance|available)_not_negative/);
    const { rows } = await pool.query<{ id: string }>('SELECT id FROM transactions LIMIT 1');
    const { rows: acc } = await pool.query<{ id: string }>('SELECT id FROM accounts LIMIT 1');
    await expect(pool.query('INSERT INTO entries (txn_id, account_id, amount) VALUES ($1,$2,5)', [rows[0]!.id, acc[0]!.id])).rejects.toThrow(/not balanced/);
  });

  it('reconciliation passes after all of the above and catches drift', async () => {
    expect(await reconcile(pool)).toEqual([]);
    const u = randomUUID();
    await earn(u);
    await pool.query('ALTER TABLE accounts DISABLE TRIGGER ALL');
    await pool.query('UPDATE accounts SET balance = 99 WHERE user_id = $1', [u]);
    await pool.query('ALTER TABLE accounts ENABLE TRIGGER ALL');
    expect(await reconcile(pool)).toEqual([{ userId: u, stored: 99, computed: 5 }]);
    await pool.query('UPDATE accounts SET balance = 5 WHERE user_id = $1', [u]);
  });

  it('pages activity with opaque cursors', async () => {
    const u = randomUUID();
    await fund(u, 20);
    const p1 = await activity(pool, u, 3);
    expect(p1.items).toHaveLength(3);
    expect(p1.next).toMatch(/^[A-Za-z0-9_-]+$/);
    const p2 = await activity(pool, u, 3, p1.next!);
    expect(p2.items).toHaveLength(1);
    expect(p2.next).toBeNull();
    expect(() => decodeCursor('not-a-cursor')).toThrow(InvalidRequestError);
  });
});

describe('outbox and events', () => {
  const ajv = new Ajv2020({ strict: false });
  addFormats(ajv);
  for (const f of ['envelope', 'token.earned', 'token.spent']) ajv.addSchema(JSON.parse(readFileSync(new URL(`./schemas/${f}.schema.json`, import.meta.url), 'utf8')));

  it('writes a contract-valid event in the same transaction as the ledger write', async () => {
    const u = randomUUID();
    const e = await earn(u);
    await fund(u, 5);
    const s = await spend(u, 2);
    const { rows } = await pool.query(`SELECT type, payload, seq FROM outbox WHERE aggregate_id = $1 ORDER BY n`, [u]);
    expect(rows.map((r) => r.type)).toEqual(['token.earned', 'token.earned', 'token.spent']);
    for (const r of rows) {
      const validate = ajv.getSchema(`${r.type}.schema.json`)!;
      expect(validate(r.payload), JSON.stringify(validate.errors)).toBe(true);
    }
    expect(rows[0].payload.data).toMatchObject({ txn_id: e.txnId, user_id: u, amount: 5, reason: 'upload_approved', app: 'content-portal', balance_after: 5 });
    expect(rows[2].payload.data).toMatchObject({ txn_id: s.txnId, amount: 2, app: 'authbahn', balance_after: 8 });
    const seqs = rows.map((r) => Number(r.seq));
    expect(seqs).toEqual([...seqs].sort((a, b) => a - b));
  });

  it('a refused write leaves no event behind', async () => {
    const u = randomUUID();
    await expect(spend(u, 1)).rejects.toBeInstanceOf(InsufficientFundsError);
    expect((await pool.query(`SELECT count(*)::int AS n FROM outbox WHERE aggregate_id = $1`, [u])).rows[0].n).toBe(0);
  });

  it('relay publishes in order, marks sent only after confirm, retries after a failure and purges', async () => {
    await pool.query(`UPDATE outbox SET sent_at = now()`);
    const u = randomUUID();
    await fund(u, 15);
    expect((await outboxStats(pool)).pending).toBe(3);

    const seen: string[] = [];
    let failAt = 2;
    const flaky = async (_k: string, body: Buffer, id: string): Promise<void> => {
      if (seen.length === failAt) throw new Error('broker down');
      seen.push(id);
      expect(JSON.parse(body.toString()).id).toBe(id);
    };
    await expect(relayOnce(pool, flaky)).rejects.toThrow('broker down');
    expect((await outboxStats(pool)).pending).toBe(1); // two confirmed rows were kept marked sent

    failAt = -1;
    expect(await relayOnce(pool, flaky)).toBe(1);
    expect(new Set(seen).size).toBe(3);
    expect(await relayOnce(pool, flaky)).toBe(0);
    expect(await outboxStats(pool)).toEqual({ pending: 0, oldestAgeSeconds: 0 });

    await pool.query(`UPDATE outbox SET sent_at = now() - interval '30 days'`);
    expect(await purgeSent(pool, 14)).toBeGreaterThan(0);
  });

  it('two copies relaying at once: only one relays at a time, nothing is published twice, and one person\'s events stay in order', async () => {
    await pool.query(`UPDATE outbox SET sent_at = now() WHERE sent_at IS NULL`);
    const users = [randomUUID(), randomUUID(), randomUUID()];
    for (const u of users) await fund(u, 20); // 4 events each, interleaved by user below
    const published: { id: string; user: string; seq: number }[] = [];
    const slow = async (_k: string, b: Buffer, id: string): Promise<void> => {
      await new Promise((r) => setTimeout(r, 3 + Math.floor(Math.random() * 4)));
      const m = JSON.parse(b.toString()) as { data: { user_id: string } };
      published.push({ id, user: m.data.user_id, seq: published.length });
    };
    // three "copies" loop until the outbox is empty, side by side, with small batches
    const copy = async () => {
      for (let i = 0; i < 200; i++) {
        const sent = await relayOnce(pool, slow, 3);
        if (sent === 0 && (await pool.query(`SELECT 1 FROM outbox WHERE sent_at IS NULL LIMIT 1`)).rowCount === 0) return;
        await new Promise((r) => setTimeout(r, 1));
      }
    };
    await Promise.all([copy(), copy(), copy()]);
    expect(new Set(published.map((p) => p.id)).size).toBe(published.length); // never twice
    expect(published.length).toBe(12);
    // in the order they were written: one relay at a time cannot interleave batches
    const rows = (await pool.query(`SELECT id FROM outbox WHERE aggregate_id = ANY($1::uuid[]) ORDER BY n`, [users])).rows.map((r) => r.id as string);
    expect(published.map((p) => p.id)).toEqual(rows);
  });
});
