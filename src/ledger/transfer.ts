import { createHash, randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { IdempotencyConflictError, InsufficientFundsError } from './ledger.js';

// SENDING TOKENS between two people, and the staff's give / take / freeze. Everything is ONE ledger transaction with its double entry, an idempotency key
// and an outbox event for each side. The two accounts are locked in a fixed order (by id), so parallel sends can neither overdraw nor deadlock.

export const APP = 'crispr-one';
export const WARN_ONE = 10; // a send above this needs a confirmation
export const WARN_DAY = 20; // so does a send that brings the day's total above this

export class TransferRefused extends Error {
  constructor(public readonly code: 'self' | 'frozen' | 'insufficient' | 'invalid') {
    super(code);
  }
}

const hash = (parts: unknown[]): string => createHash('sha256').update(JSON.stringify(parts)).digest('hex');

async function lockedAccounts(c: PoolClient, ids: string[]): Promise<Map<string, { id: string; balance: number; held: number; frozen: boolean }>> {
  for (const u of ids) await c.query(`INSERT INTO accounts (kind, user_id, balance) VALUES ('user', $1, 0) ON CONFLICT (user_id) DO NOTHING`, [u]);
  const { rows } = await c.query<{ id: string; user_id: string; balance: string; held: string; frozen: boolean }>(
    'SELECT id, user_id, balance, held, frozen FROM accounts WHERE user_id = ANY($1::uuid[]) ORDER BY id FOR UPDATE',
    [ids],
  );
  return new Map(rows.map((r) => [r.user_id, { id: r.id, balance: Number(r.balance), held: Number(r.held), frozen: r.frozen }]));
}

async function outbox(c: PoolClient, type: 'token.earned' | 'token.spent', actId: string, d: { txnId: string; userId: string; amount: number; reason: string; reference?: string; balanceAfter: number }): Promise<void> {
  const id = randomUUID();
  const payload = {
    id, type, version: 1, occurred_at: new Date().toISOString(), producer: 'crisper-one',
    data: { txn_id: d.txnId, user_id: d.userId, amount: d.amount, reason: d.reason, ...(d.reference ? { reference: d.reference } : {}), balance_after: d.balanceAfter, app: APP },
  };
  await c.query('INSERT INTO outbox (id, type, aggregate_id, seq, payload) VALUES ($1,$2,$3,$4,$5)', [id, type, d.userId, actId, JSON.stringify(payload)]);
}

export interface SendRequest {
  from: string;
  to: string;
  amount: number;
  idempotencyKey: string;
  /** What each side sees as the other person ("Ina Real"). Short text, never an id. */
  fromName: string;
  toName: string;
}
export interface SendResult { txnId: string; balanceAfter: number; replayed: boolean }

/** How many tokens this person sent today (UTC day). */
export async function sentToday(pool: Pool | PoolClient, userId: string): Promise<number> {
  const { rows } = await pool.query<{ n: string }>(
    `SELECT COALESCE(-SUM(amount), 0) AS n FROM token_activity WHERE user_id = $1 AND reason = 'transfer_sent' AND at >= date_trunc('day', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'`,
    [userId],
  );
  return Number(rows[0]!.n);
}

/** True when this person already made the send with this key (a double click or a retry), so it is answered as done without new questions. */
export async function alreadySent(pool: Pool, from: string, key: string): Promise<boolean> {
  return ((await pool.query('SELECT 1 FROM transactions WHERE app = $1 AND idempotency_key = $2', [APP, `send:${from}:${key}`])).rowCount ?? 0) > 0;
}

/** One transaction, two accounts. Idempotent per (person, key): a repeat gives the first answer. Held tokens and frozen balances cannot be sent. */
export async function send(pool: Pool, r: SendRequest): Promise<SendResult> {
  if (!Number.isSafeInteger(r.amount) || r.amount < 1) throw new TransferRefused('invalid');
  if (r.from === r.to) throw new TransferRefused('self');
  const h = hash([r.from, r.to, r.amount]);
  const key = `send:${r.from}:${r.idempotencyKey}`;
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    const accounts = await lockedAccounts(c, [r.from, r.to]);
    const ins = await c.query<{ id: string }>(
      `INSERT INTO transactions (app, idempotency_key, request_hash, kind, user_id, amount, quantity, reason, reference)
       VALUES ($1,$2,$3,'adjust',$4,$5,1,'transfer_sent',$6) ON CONFLICT (app, idempotency_key) DO NOTHING RETURNING id`,
      [APP, key, h, r.from, r.amount, r.to],
    );
    if (!ins.rows[0]) {
      await c.query('ROLLBACK');
      const prev = await pool.query<{ id: string; request_hash: string; balance_after: string }>(
        `SELECT t.id, t.request_hash, a.balance_after FROM transactions t JOIN token_activity a ON a.txn_id = t.id AND a.user_id = t.user_id WHERE t.app = $1 AND t.idempotency_key = $2`,
        [APP, key],
      );
      const row = prev.rows[0];
      if (!row) throw new Error('idempotent transfer vanished');
      if (row.request_hash !== h) throw new IdempotencyConflictError();
      return { txnId: row.id, balanceAfter: Number(row.balance_after), replayed: true };
    }
    const txnId = ins.rows[0].id;
    const a = accounts.get(r.from)!;
    const b = accounts.get(r.to)!;
    if (a.frozen) throw new TransferRefused('frozen');
    if (a.balance - a.held < r.amount) throw new TransferRefused('insufficient');
    await c.query('UPDATE accounts SET balance = balance - $2 WHERE id = $1', [a.id, r.amount]);
    await c.query('UPDATE accounts SET balance = balance + $2 WHERE id = $1', [b.id, r.amount]);
    await c.query('INSERT INTO entries (txn_id, account_id, amount) VALUES ($1,$2,$3), ($1,$4,$5)', [txnId, a.id, -r.amount, b.id, r.amount]);
    const fromAfter = a.balance - r.amount;
    const toAfter = b.balance + r.amount;
    const sent = await c.query<{ id: string }>(
      `INSERT INTO token_activity (txn_id, user_id, app, reason, amount, balance_after, reference) VALUES ($1,$2,$3,'transfer_sent',$4,$5,$6) RETURNING id`,
      [txnId, r.from, APP, -r.amount, fromAfter, `to ${r.toName}`.slice(0, 120)],
    );
    const got = await c.query<{ id: string }>(
      `INSERT INTO token_activity (txn_id, user_id, app, reason, amount, balance_after, reference) VALUES ($1,$2,$3,'transfer_received',$4,$5,$6) RETURNING id`,
      [txnId, r.to, APP, r.amount, toAfter, `from ${r.fromName}`.slice(0, 120)],
    );
    await outbox(c, 'token.spent', sent.rows[0]!.id, { txnId, userId: r.from, amount: r.amount, reason: 'transfer_sent', reference: `to ${r.toName}`.slice(0, 120), balanceAfter: fromAfter });
    await outbox(c, 'token.earned', got.rows[0]!.id, { txnId, userId: r.to, amount: r.amount, reason: 'transfer_received', reference: `from ${r.fromName}`.slice(0, 120), balanceAfter: toAfter });
    await c.query('COMMIT');
    return { txnId, balanceAfter: fromAfter, replayed: false };
  } catch (e) {
    await c.query('ROLLBACK').catch(() => undefined);
    if (e instanceof TransferRefused && e.code === 'insufficient') throw new InsufficientFundsError();
    throw e;
  } finally {
    c.release();
  }
}

export type AdminAction = 'give' | 'take' | 'freeze' | 'unfreeze';
export interface AdminBooking { action: AdminAction; amount?: number; reason: string; userId: string; key: string }
/** booked = tokens moved (take: what was really there); 0 with skipped = nothing to do for this person. */
export interface AdminResult { booked: number; skipped: boolean }

/**
 * Staff give / take / freeze / unfreeze for ONE person. Idempotent per key (the job id and the person), so a restarted job never books anyone twice.
 * take never goes below 0 and never touches reserved tokens: it takes what is available and says so.
 */
export async function adminBook(pool: Pool, b: AdminBooking): Promise<AdminResult> {
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    const accounts = await lockedAccounts(c, [b.userId]);
    const acct = accounts.get(b.userId)!;
    if (b.action === 'freeze' || b.action === 'unfreeze') {
      const want = b.action === 'freeze';
      const changed = acct.frozen !== want;
      if (changed) await c.query('UPDATE accounts SET frozen = $2 WHERE id = $1', [acct.id, want]);
      await c.query('COMMIT');
      return { booked: 0, skipped: !changed };
    }
    const give = b.action === 'give';
    const amount = give ? b.amount! : Math.min(b.amount!, Math.max(0, acct.balance - acct.held));
    if (amount < 1) {
      await c.query('COMMIT');
      return { booked: 0, skipped: true };
    }
    const reason = give ? 'staff_give' : 'staff_take';
    const ins = await c.query<{ id: string }>(
      `INSERT INTO transactions (app, idempotency_key, request_hash, kind, user_id, amount, quantity, reason, reference, message)
       VALUES ($1,$2,$3,'adjust',$4,$5,1,$6,NULL,$7) ON CONFLICT (app, idempotency_key) DO NOTHING RETURNING id`,
      [APP, b.key, hash([b.action, b.userId, b.amount]), b.userId, amount, reason, b.reason.slice(0, 300)],
    );
    if (!ins.rows[0]) {
      await c.query('ROLLBACK');
      return { booked: 0, skipped: true }; // already booked by an earlier run of the same job
    }
    const txnId = ins.rows[0].id;
    const sys = (await c.query<{ id: string }>('SELECT id FROM accounts WHERE name = $1', [give ? 'mint' : 'sink'])).rows[0]!.id;
    const delta = give ? amount : -amount;
    await c.query('UPDATE accounts SET balance = balance + $2 WHERE id = $1', [acct.id, delta]);
    await c.query('INSERT INTO entries (txn_id, account_id, amount) VALUES ($1,$2,$3), ($1,$4,$5)', [txnId, acct.id, delta, sys, -delta]);
    const after = acct.balance + delta;
    const act = await c.query<{ id: string }>(
      `INSERT INTO token_activity (txn_id, user_id, app, reason, amount, balance_after, message) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
      [txnId, b.userId, APP, reason, delta, after, b.reason.slice(0, 300)],
    );
    await outbox(c, give ? 'token.earned' : 'token.spent', act.rows[0]!.id, { txnId, userId: b.userId, amount, reason, balanceAfter: after });
    await c.query('COMMIT');
    return { booked: amount, skipped: false };
  } catch (e) {
    await c.query('ROLLBACK').catch(() => undefined);
    throw e;
  } finally {
    c.release();
  }
}
