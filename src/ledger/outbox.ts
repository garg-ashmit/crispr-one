import type { Pool } from 'pg';

/** Publishes one message and resolves only after the broker confirmed it. */
export type Publish = (routingKey: string, body: Buffer, messageId: string) => Promise<void>;

/** One relay at a time across ALL copies of the app (a transaction-scoped advisory lock: it goes away with the transaction, even if a copy dies). */
const RELAY_LOCK = 'crisper-one:outbox-relay';

/**
 * One relay pass: lock a batch of unsent rows, publish them in order, and mark a row sent only after its confirm. A failure stops the pass; confirmed
 * rows stay marked, the rest are retried next time (at-least-once: consumers dedupe on envelope.id).
 * With two copies of the app only one of them relays at a time (the other returns 0 at once and tries again): with SKIP LOCKED alone two relays
 * would take different batches and a person's events could be published out of order. SKIP LOCKED stays as a second guard.
 */
export async function relayOnce(pool: Pool, publish: Publish, batch = 100): Promise<number> {
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    const got = await c.query<{ ok: boolean }>('SELECT pg_try_advisory_xact_lock(hashtext($1)::bigint) AS ok', [RELAY_LOCK]);
    if (!got.rows[0]!.ok) {
      await c.query('ROLLBACK'); // another copy is relaying
      return 0;
    }
    const { rows } = await c.query<{ n: string; id: string; type: string; payload: unknown }>(
      'SELECT n, id, type, payload FROM outbox WHERE sent_at IS NULL ORDER BY n LIMIT $1 FOR UPDATE SKIP LOCKED',
      [batch],
    );
    const done: string[] = [];
    try {
      for (const row of rows) {
        await publish(row.type, Buffer.from(JSON.stringify(row.payload)), row.id);
        done.push(row.n);
      }
    } finally {
      if (done.length) await c.query('UPDATE outbox SET sent_at = now() WHERE n = ANY($1::bigint[])', [done]);
      await c.query('COMMIT');
    }
    return done.length;
  } catch (e) {
    await c.query('ROLLBACK').catch(() => undefined);
    throw e;
  } finally {
    c.release();
  }
}

export async function purgeSent(pool: Pool, olderThanDays: number): Promise<number> {
  const r = await pool.query(`DELETE FROM outbox WHERE sent_at IS NOT NULL AND sent_at < now() - make_interval(days => $1)`, [olderThanDays]);
  return r.rowCount ?? 0;
}

export async function outboxStats(pool: Pool): Promise<{ pending: number; oldestAgeSeconds: number }> {
  const { rows } = await pool.query<{ pending: string; age: string | null }>(
    `SELECT count(*) AS pending, EXTRACT(EPOCH FROM now() - min(created_at)) AS age FROM outbox WHERE sent_at IS NULL`,
  );
  return { pending: Number(rows[0]!.pending), oldestAgeSeconds: rows[0]!.age ? Number(rows[0]!.age) : 0 };
}
