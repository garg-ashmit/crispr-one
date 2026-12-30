import { createHash, randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';

export type WriteKind = 'earn' | 'spend';

/**
 * Callers never send an amount. They name a reason (and a quantity for spends); the amount comes from the rules table,
 * and `client` (the authenticated service client id) must be allowed to use that reason.
 */
export interface WriteRequest {
  client: string;
  idempotencyKey: string;
  kind: WriteKind;
  userId: string;
  reason: string;
  quantity?: number;
  reference?: string;
  /** Plain-language text shown to the member next to the entry (max 300 characters). */
  message?: string;
}

export interface WriteResult {
  txnId: string;
  amount: number;
  balanceAfter: number;
  replayed: boolean;
}

export class InsufficientFundsError extends Error {
  constructor() {
    super('insufficient funds');
  }
}
export class IdempotencyConflictError extends Error {
  constructor() {
    super('idempotency key was already used with a different request');
  }
}
export class InvalidRequestError extends Error {}
export class TokenExemptError extends Error {
  constructor() {
    super('this account is outside the token system');
  }
}
export class UnknownReasonError extends Error {
  constructor(reason: string) {
    super(`unknown or inactive reason: ${reason}`);
  }
}
export class ForbiddenReasonError extends Error {
  constructor(client: string, reason: string) {
    super(`client ${client} may not use reason ${reason}`);
  }
}
export class DailyCapError extends Error {
  constructor() {
    super('daily earn cap reached');
  }
}

const PG_CHECK_VIOLATION = '23514';
const PRODUCER = 'crisper-one';

function hashRequest(r: WriteRequest, quantity: number): string {
  return createHash('sha256')
    .update(JSON.stringify([r.kind, r.userId, r.reason, quantity, r.reference ?? null]))
    .digest('hex');
}

function validate(r: WriteRequest): number {
  const quantity = r.quantity ?? 1;
  if (!Number.isSafeInteger(quantity) || quantity < 1) throw new InvalidRequestError('quantity must be a positive integer');
  if (!r.client || !r.idempotencyKey || !r.reason || !r.userId) throw new InvalidRequestError('missing field');
  if (r.kind === 'earn' && quantity !== 1) throw new InvalidRequestError('earn takes no quantity');
  if (r.message !== undefined && (typeof r.message !== 'string' || r.message.length > 300)) throw new InvalidRequestError('message must be at most 300 characters');
  return quantity;
}

async function accountId(c: PoolClient, where: 'user_id' | 'name', value: string): Promise<string> {
  const { rows } = await c.query<{ id: string }>(`SELECT id FROM accounts WHERE ${where} = $1`, [value]);
  if (!rows[0]) throw new Error(`account not found: ${value}`);
  return rows[0].id;
}

export interface Movement {
  txnId: string;
  userAcct: string;
  systemAcct: string;
  /** Signed change of the user's balance (positive earn, negative spend). */
  delta: number;
  userId: string;
  client: string;
  kind: WriteKind;
  reason: string;
  /** Unsigned amount, as in the transaction row and the event. */
  amount: number;
  balanceAfter: number;
  reference?: string | undefined;
  message?: string | undefined;
}

/** The double entry, the member's history row and the outbox event of one booked movement. Call inside the transaction that moved the balance. */
export async function recordMovement(c: PoolClient, m: Movement): Promise<void> {
  await c.query(`INSERT INTO entries (txn_id, account_id, amount) VALUES ($1,$2,$3), ($1,$4,$5)`, [m.txnId, m.userAcct, m.delta, m.systemAcct, -m.delta]);
  const act = await c.query<{ id: string }>(
    `INSERT INTO token_activity (txn_id, user_id, app, reason, amount, balance_after, reference, message)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
    [m.txnId, m.userId, m.client, m.reason, m.delta, m.balanceAfter, m.reference ?? null, m.message?.trim() || null],
  );
  const eventId = randomUUID();
  const type = m.kind === 'earn' ? 'token.earned' : 'token.spent';
  const payload = {
    id: eventId,
    type,
    version: 1,
    occurred_at: new Date().toISOString(),
    producer: PRODUCER,
    data: {
      txn_id: m.txnId,
      user_id: m.userId,
      amount: m.amount,
      reason: m.reason,
      ...(m.reference ? { reference: m.reference } : {}),
      balance_after: m.balanceAfter,
      app: m.client,
    },
  };
  // seq: the per-user, monotonic activity id (assigned under the user's row lock), so consumers can order a user's events.
  await c.query('INSERT INTO outbox (id, type, aggregate_id, seq, payload) VALUES ($1,$2,$3,$4,$5)', [eventId, type, m.userId, act.rows[0]!.id, JSON.stringify(payload)]);
}

/**
 * Earn or spend, atomically and idempotently.
 * The balance is changed by a single UPDATE: Postgres row-locks the account, so concurrent writes for one user queue
 * up, the daily cap is checked under that lock, and the balance_not_negative CHECK rejects the write that would
 * overdraw. A rejected write rolls back with its idempotency record, so it can be retried.
 */
export interface WriteOptions {
  /** Returns true for accounts that must not take part in the token system (e.g. teachers). */
  isExempt?: (userId: string) => Promise<boolean>;
}

export async function write(pool: Pool, r: WriteRequest, opts: WriteOptions = {}): Promise<WriteResult> {
  const quantity = validate(r);
  if (await opts.isExempt?.(r.userId)) throw new TokenExemptError();
  const hash = hashRequest(r, quantity);
  const c = await pool.connect();
  try {
    await c.query('BEGIN');

    // 1. Who may do what: reason must be active, of the right kind, and allowed for this client.
    const rule = await c.query<{ amount_per_unit: string; max_quantity: number }>(
      'SELECT amount_per_unit, max_quantity FROM rules WHERE reason = $1 AND kind = $2 AND active',
      [r.reason, r.kind],
    );
    if (!rule.rows[0]) throw new UnknownReasonError(r.reason);
    const allowed = await c.query('SELECT 1 FROM client_reasons WHERE client_id = $1 AND reason = $2', [r.client, r.reason]);
    if (!allowed.rows[0]) throw new ForbiddenReasonError(r.client, r.reason);
    if (quantity > rule.rows[0].max_quantity) throw new InvalidRequestError(`quantity exceeds ${rule.rows[0].max_quantity}`);
    const amount = Number(rule.rows[0].amount_per_unit) * quantity;

    // 2. Idempotency: the first writer of (client, key) proceeds, everyone else replays or conflicts.
    const ins = await c.query<{ id: string }>(
      `INSERT INTO transactions (app, idempotency_key, request_hash, kind, user_id, amount, quantity, reason, reference, message)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
       ON CONFLICT (app, idempotency_key) DO NOTHING RETURNING id`,
      [r.client, r.idempotencyKey, hash, r.kind, r.userId, amount, quantity, r.reason, r.reference ?? null, r.message?.trim() || null],
    );
    if (!ins.rows[0]) {
      // Seen before (possibly by a concurrent request that has not committed yet: the SELECT waits for it).
      const prev = await c.query<{ id: string; request_hash: string; amount: string; balance_after: string }>(
        `SELECT t.id, t.request_hash, t.amount, a.balance_after
           FROM transactions t JOIN token_activity a ON a.txn_id = t.id
          WHERE t.app = $1 AND t.idempotency_key = $2`,
        [r.client, r.idempotencyKey],
      );
      await c.query('ROLLBACK');
      const row = prev.rows[0];
      if (!row) throw new Error('idempotent transaction vanished');
      if (row.request_hash !== hash) throw new IdempotencyConflictError();
      return { txnId: row.id, amount: Number(row.amount), balanceAfter: Number(row.balance_after), replayed: true };
    }
    const txnId = ins.rows[0].id;

    // 3. Move the balance (this takes the user's row lock).
    await c.query(`INSERT INTO accounts (kind, user_id, balance) VALUES ('user', $1, 0) ON CONFLICT (user_id) DO NOTHING`, [r.userId]);
    const userAcct = await accountId(c, 'user_id', r.userId);
    const systemAcct = await accountId(c, 'name', r.kind === 'earn' ? 'mint' : 'sink');
    const delta = r.kind === 'earn' ? amount : -amount;
    let balanceAfter: number;
    try {
      // A frozen balance cannot be spent (earning goes on): it takes the same way out as "not enough tokens".
      const upd = await c.query<{ balance: string }>('UPDATE accounts SET balance = balance + $2 WHERE id = $1 AND ($2::bigint > 0 OR NOT frozen) RETURNING balance', [userAcct, delta]);
      if (!upd.rows[0]) throw new InsufficientFundsError();
      balanceAfter = Number(upd.rows[0].balance);
    } catch (e) {
      if ((e as { code?: string }).code === PG_CHECK_VIOLATION) throw new InsufficientFundsError();
      throw e;
    }

    // 4. Daily earn cap (UTC day), checked while holding the user's row lock so parallel earns cannot slip past it.
    if (r.kind === 'earn') {
      const cap = await c.query<{ value: string }>(`SELECT value FROM settings WHERE key = 'daily_earn_cap'`);
      if (cap.rows[0]) {
        const today = await c.query<{ earned: string }>(
          `SELECT COALESCE(SUM(amount), 0) AS earned FROM token_activity
            WHERE user_id = $1 AND amount > 0 AND reason NOT IN ('staff_give', 'transfer_received') AND at >= date_trunc('day', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'`,
          [r.userId],
        );
        if (Number(today.rows[0]!.earned) + amount > Number(cap.rows[0].value)) throw new DailyCapError();
      }
    }

    // 5. History, then the outbox event in the same transaction.
    await recordMovement(c, { txnId, userAcct, systemAcct, delta, userId: r.userId, client: r.client, kind: r.kind, reason: r.reason, amount, balanceAfter, reference: r.reference, message: r.message });

    await c.query('COMMIT');
    return { txnId, amount, balanceAfter, replayed: false };
  } catch (e) {
    await c.query('ROLLBACK').catch(() => undefined);
    throw e;
  } finally {
    c.release();
  }
}

export async function balance(pool: Pool, userId: string): Promise<number> {
  const { rows } = await pool.query<{ balance: string }>('SELECT balance FROM accounts WHERE user_id = $1', [userId]);
  return rows[0] ? Number(rows[0].balance) : 0;
}

export interface Activity {
  /** Opaque to clients: never expose the raw id, hand out `next` cursors instead. */
  id: number;
  at: Date;
  app: string;
  reason: string;
  amount: number;
  balanceAfter: number;
  reference: string | null;
  message: string | null;
}

export async function activity(pool: Pool, userId: string, limit = 20, cursor?: string, app?: string): Promise<{ items: Activity[]; next: string | null }> {
  const lim = Math.min(Math.max(limit, 1), 100);
  const after = cursor === undefined ? null : decodeCursor(cursor);
  const { rows } = await pool.query(
    `SELECT id, at, app, reason, amount, balance_after, reference, message FROM token_activity
      WHERE user_id = $1 AND ($2::bigint IS NULL OR id < $2) AND ($4::text IS NULL OR app = $4) ORDER BY id DESC LIMIT $3`,
    [userId, after, lim + 1, app ?? null],
  );
  const items = rows.slice(0, lim).map((x) => ({
    id: Number(x.id), at: x.at, app: x.app, reason: x.reason,
    amount: Number(x.amount), balanceAfter: Number(x.balance_after), reference: x.reference, message: x.message,
  }));
  return { items, next: rows.length > lim ? encodeCursor(items[items.length - 1]!.id) : null };
}

// Cursors are opaque to callers (base64url of a small JSON), so the raw bigint ids never leave the module.
export function encodeCursor(id: number): string {
  return Buffer.from(JSON.stringify({ a: id })).toString('base64url');
}
export function decodeCursor(cursor: string): number {
  try {
    const v = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as { a?: unknown };
    if (typeof v.a === 'number' && Number.isSafeInteger(v.a) && v.a > 0) return v.a;
  } catch {
    /* fall through */
  }
  throw new InvalidRequestError('invalid cursor');
}

/** Recompute every user balance from entries and report accounts where the stored balance disagrees. */
export async function reconcile(pool: Pool): Promise<{ userId: string; stored: number; computed: number }[]> {
  const { rows } = await pool.query(
    `SELECT a.user_id, a.balance AS stored, COALESCE(SUM(e.amount), 0) AS computed
       FROM accounts a LEFT JOIN entries e ON e.account_id = a.id
      WHERE a.kind = 'user' GROUP BY a.id HAVING a.balance <> COALESCE(SUM(e.amount), 0)`,
  );
  return rows.map((x) => ({ userId: x.user_id, stored: Number(x.stored), computed: Number(x.computed) }));
}

/** Per calling app: tokens earned and spent, for the portal's "by app" panel. */
export async function totalsByApp(pool: Pool, userId: string): Promise<{ app: string; earned: number; spent: number }[]> {
  const { rows } = await pool.query(
    `SELECT app, COALESCE(SUM(amount) FILTER (WHERE amount > 0), 0) AS earned, COALESCE(-SUM(amount) FILTER (WHERE amount < 0), 0) AS spent
       FROM token_activity WHERE user_id = $1 GROUP BY app ORDER BY app`,
    [userId],
  );
  return rows.map((r) => ({ app: r.app, earned: Number(r.earned), spent: Number(r.spent) }));
}
