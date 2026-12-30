import { createHash } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { ForbiddenReasonError, IdempotencyConflictError, InsufficientFundsError, InvalidRequestError, recordMovement, TokenExemptError, UnknownReasonError } from './ledger.js';

// LEDGER HOLDS (CONTRACT.txt, "LEDGER HOLD API v0.1"). A hold reserves tokens (accounts.held) and moves nothing. Settling books an ordinary spend; releasing
// or letting it expire frees the reservation. The database keeps balance >= held (constraint available_not_negative), so no spend can use held tokens.

export class HoldNotFoundError extends Error {
  constructor() {
    super('no such hold');
  }
}
/** The hold is already settled, released or expired, so this operation cannot apply. */
export class HoldClosedError extends Error {
  constructor(public readonly status: string) {
    super(`the hold is ${status}`);
  }
}

const PG_CHECK_VIOLATION = '23514';
export const HOLD_HOURS = 24;

export interface HoldRequest {
  client: string;
  idempotencyKey: string;
  userId: string;
  reason: string;
  quantity?: number;
  reference: string;
  message?: string;
}
export interface HoldResult {
  holdId: string;
  amount: number;
  expiresAt: Date;
  replayed: boolean;
}
export interface HoldOptions {
  isExempt?: (userId: string) => Promise<boolean>;
}

const hash = (parts: unknown[]): string => createHash('sha256').update(JSON.stringify(parts)).digest('hex');

async function rollback(c: PoolClient): Promise<void> {
  await c.query('ROLLBACK').catch(() => undefined);
}

/**
 * Frees every hold that ran past its 24 hours (all users, or one). Safe to run at any time and in parallel: rows being settled are skipped and found next time.
 * Returns how many holds expired.
 */
export async function sweepExpired(pool: Pool, userId?: string): Promise<number> {
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    const due = await c.query<{ id: string; user_id: string; amount: string }>(
      `SELECT id, user_id, amount FROM holds WHERE status = 'held' AND expires_at <= now() AND ($1::uuid IS NULL OR user_id = $1)
        ORDER BY expires_at LIMIT 500 FOR UPDATE SKIP LOCKED`,
      [userId ?? null],
    );
    if (due.rows.length === 0) {
      await c.query('COMMIT');
      return 0;
    }
    await c.query(`UPDATE holds SET status = 'expired', closed_at = now() WHERE id = ANY($1::uuid[])`, [due.rows.map((r) => r.id)]);
    const per = new Map<string, number>();
    for (const r of due.rows) per.set(r.user_id, (per.get(r.user_id) ?? 0) + Number(r.amount));
    for (const [u, amount] of [...per].sort(([a], [b]) => (a < b ? -1 : 1))) {
      await c.query('UPDATE accounts SET held = held - $2 WHERE user_id = $1', [u, amount]); // sorted: a fixed lock order for parallel sweeps
    }
    await c.query('COMMIT');
    return due.rows.length;
  } catch (e) {
    await rollback(c);
    throw e;
  } finally {
    c.release();
  }
}

/** Reserve tokens for a rental. Idempotent per (client, idempotency key). */
export async function createHold(pool: Pool, r: HoldRequest, opts: HoldOptions = {}): Promise<HoldResult> {
  const quantity = r.quantity ?? 1;
  if (!Number.isSafeInteger(quantity) || quantity < 1) throw new InvalidRequestError('quantity must be a positive integer');
  if (!r.client || !r.idempotencyKey || !r.reason || !r.userId) throw new InvalidRequestError('missing field');
  if (typeof r.reference !== 'string' || r.reference.length < 1 || r.reference.length > 200) throw new InvalidRequestError('reference is required (at most 200 characters)');
  if (r.message !== undefined && (typeof r.message !== 'string' || r.message.length > 300)) throw new InvalidRequestError('message must be at most 300 characters');
  if (await opts.isExempt?.(r.userId)) throw new TokenExemptError();
  const h = hash([r.userId, r.reason, quantity, r.reference]);
  await sweepExpired(pool, r.userId); // an expired hold must not keep the member's tokens locked
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    const rule = await c.query<{ amount_per_unit: string; max_quantity: number }>('SELECT amount_per_unit, max_quantity FROM rules WHERE reason = $1 AND kind = $2 AND active', [r.reason, 'spend']);
    if (!rule.rows[0]) throw new UnknownReasonError(r.reason);
    if (!(await c.query('SELECT 1 FROM client_reasons WHERE client_id = $1 AND reason = $2', [r.client, r.reason])).rows[0]) throw new ForbiddenReasonError(r.client, r.reason);
    if (quantity > rule.rows[0].max_quantity) throw new InvalidRequestError(`quantity exceeds ${rule.rows[0].max_quantity}`);
    const unit = Number(rule.rows[0].amount_per_unit);
    const amount = unit * quantity;

    const ins = await c.query<{ id: string; expires_at: Date }>(
      `INSERT INTO holds (app, idempotency_key, request_hash, user_id, reason, quantity, unit_amount, amount, reference, message, expires_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10, now() + make_interval(hours => $11))
       ON CONFLICT (app, idempotency_key) DO NOTHING RETURNING id, expires_at`,
      [r.client, r.idempotencyKey, h, r.userId, r.reason, quantity, unit, amount, r.reference, r.message?.trim() || null, HOLD_HOURS],
    );
    if (!ins.rows[0]) {
      const prev = await c.query<{ id: string; request_hash: string; amount: string; expires_at: Date }>('SELECT id, request_hash, amount, expires_at FROM holds WHERE app = $1 AND idempotency_key = $2', [r.client, r.idempotencyKey]);
      await c.query('ROLLBACK');
      const row = prev.rows[0];
      if (!row) throw new Error('idempotent hold vanished');
      if (row.request_hash !== h) throw new IdempotencyConflictError();
      return { holdId: row.id, amount: Number(row.amount), expiresAt: row.expires_at, replayed: true };
    }
    await c.query(`INSERT INTO accounts (kind, user_id, balance) VALUES ('user', $1, 0) ON CONFLICT (user_id) DO NOTHING`, [r.userId]);
    try {
      // takes the row lock; the CHECK refuses more than the available tokens; a frozen balance cannot be reserved (the normal "not enough tokens" way)
      const held = await c.query('UPDATE accounts SET held = held + $2 WHERE user_id = $1 AND NOT frozen', [r.userId, amount]);
      if (!held.rowCount) throw new InsufficientFundsError();
    } catch (e) {
      if ((e as { code?: string }).code === PG_CHECK_VIOLATION) throw new InsufficientFundsError();
      throw e;
    }
    await c.query('COMMIT');
    return { holdId: ins.rows[0].id, amount, expiresAt: ins.rows[0].expires_at, replayed: false };
  } catch (e) {
    await rollback(c);
    throw e;
  } finally {
    c.release();
  }
}

interface HoldRow {
  id: string; app: string; user_id: string; reason: string; quantity: number; unit_amount: string; amount: string; reference: string; message: string | null;
  status: string; expired: boolean; settle_key: string | null; settled_quantity: number | null; settled_amount: string | null; release_key: string | null;
}
async function lockHold(c: PoolClient, client: string, holdId: string): Promise<HoldRow> {
  const { rows } = await c.query<HoldRow>(
    `SELECT id, app, user_id, reason, quantity, unit_amount, amount, reference, message, status, (expires_at <= now()) AS expired, settle_key, settled_quantity, settled_amount, release_key
       FROM holds WHERE id = $1 FOR UPDATE`,
    [holdId],
  );
  // A hold of another service looks exactly like a missing one.
  if (!rows[0] || rows[0].app !== client) throw new HoldNotFoundError();
  return rows[0];
}
/** Marks a still-open hold as expired and frees its reservation (inside the caller's transaction, row already locked). */
async function expireLocked(c: PoolClient, h: HoldRow): Promise<void> {
  await c.query(`UPDATE holds SET status = 'expired', closed_at = now() WHERE id = $1`, [h.id]);
  await c.query('UPDATE accounts SET held = held - $2 WHERE user_id = $1', [h.user_id, h.amount]);
}

export interface SettleResult {
  amount: number;
  balanceAfter: number;
  txnId: string;
  replayed: boolean;
}

/** Book the spend for (part of) a hold: quantity <= held, the rest is released. Idempotent per hold: the same key and quantity replay, anything else conflicts. */
export async function settleHold(pool: Pool, client: string, holdId: string, idempotencyKey: string, quantity?: number): Promise<SettleResult> {
  if (!idempotencyKey || idempotencyKey.length > 200) throw new InvalidRequestError('idempotency_key is required');
  if (quantity !== undefined && (!Number.isSafeInteger(quantity) || quantity < 1)) throw new InvalidRequestError('quantity must be a positive integer');
  const c = await pool.connect();
  let closedBecauseExpired = false;
  try {
    await c.query('BEGIN');
    const h = await lockHold(c, client, holdId);
    const q = quantity ?? h.quantity;
    if (h.status === 'settled') {
      await c.query('ROLLBACK');
      if (h.settle_key !== idempotencyKey || h.settled_quantity !== q) throw new IdempotencyConflictError();
      const prev = await pool.query<{ id: string; balance_after: string }>(
        `SELECT t.id, a.balance_after FROM transactions t JOIN token_activity a ON a.txn_id = t.id WHERE t.app = $1 AND t.idempotency_key = $2`,
        [client, `hold:${holdId}:settle`],
      );
      return { amount: Number(h.settled_amount), balanceAfter: Number(prev.rows[0]?.balance_after ?? 0), txnId: prev.rows[0]?.id ?? '', replayed: true };
    }
    if (h.status !== 'held') throw new HoldClosedError(h.status);
    if (h.expired) {
      await expireLocked(c, h);
      closedBecauseExpired = true;
      await c.query('COMMIT');
    } else {
      if (q > h.quantity) throw new InvalidRequestError(`quantity exceeds the held ${h.quantity}`);
      const amount = Number(h.unit_amount) * q;
      const txn = await c.query<{ id: string }>(
        `INSERT INTO transactions (app, idempotency_key, request_hash, kind, user_id, amount, quantity, reason, reference, message)
         VALUES ($1,$2,$3,'spend',$4,$5,$6,$7,$8,$9) RETURNING id`,
        [client, `hold:${holdId}:settle`, hash([holdId, q]), h.user_id, amount, q, h.reason, h.reference, h.message],
      );
      const accts = await c.query<{ id: string }>(`SELECT id FROM accounts WHERE name = 'sink'`);
      // balance falls by what is spent, held falls by the whole hold: the unused part becomes available again.
      const upd = await c.query<{ id: string; balance: string }>('UPDATE accounts SET balance = balance - $2, held = held - $3 WHERE user_id = $1 RETURNING id, balance', [h.user_id, amount, Number(h.amount)]);
      const balanceAfter = Number(upd.rows[0]!.balance);
      await recordMovement(c, {
        txnId: txn.rows[0]!.id, userAcct: upd.rows[0]!.id, systemAcct: accts.rows[0]!.id, delta: -amount, userId: h.user_id, client, kind: 'spend', reason: h.reason, amount, balanceAfter,
        reference: h.reference, message: h.message ?? undefined,
      });
      await c.query(`UPDATE holds SET status = 'settled', closed_at = now(), settle_key = $2, settled_quantity = $3, settled_amount = $4 WHERE id = $1`, [h.id, idempotencyKey, q, amount]);
      await c.query('COMMIT');
      return { amount, balanceAfter, txnId: txn.rows[0]!.id, replayed: false };
    }
  } catch (e) {
    await rollback(c);
    if ((e as { code?: string }).code === PG_CHECK_VIOLATION) throw new InsufficientFundsError();
    throw e;
  } finally {
    c.release();
  }
  if (closedBecauseExpired) throw new HoldClosedError('expired');
  throw new Error('unreachable');
}

/** Free a hold. Releasing a hold that is already released or expired is not an error (the reservation is gone either way); a settled hold cannot be released. */
export async function releaseHold(pool: Pool, client: string, holdId: string, idempotencyKey: string): Promise<{ status: 'released' | 'expired'; replayed: boolean }> {
  if (!idempotencyKey || idempotencyKey.length > 200) throw new InvalidRequestError('idempotency_key is required');
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    const h = await lockHold(c, client, holdId);
    if (h.status === 'settled') throw new HoldClosedError('settled');
    if (h.status === 'released' || h.status === 'expired') {
      await c.query('COMMIT');
      return { status: h.status, replayed: true };
    }
    if (h.expired) {
      await expireLocked(c, h);
      await c.query('COMMIT');
      return { status: 'expired', replayed: false };
    }
    await c.query(`UPDATE holds SET status = 'released', closed_at = now(), release_key = $2 WHERE id = $1`, [h.id, idempotencyKey]);
    await c.query('UPDATE accounts SET held = held - $2 WHERE user_id = $1', [h.user_id, h.amount]);
    await c.query('COMMIT');
    return { status: 'released', replayed: false };
  } catch (e) {
    await rollback(c);
    throw e;
  } finally {
    c.release();
  }
}

/** What is reserved for a member right now (for the summary). */
export async function heldAmount(pool: Pool, userId: string): Promise<number> {
  const { rows } = await pool.query<{ held: string }>('SELECT held FROM accounts WHERE user_id = $1', [userId]);
  return rows[0] ? Number(rows[0].held) : 0;
}
