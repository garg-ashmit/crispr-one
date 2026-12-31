import { createHash, randomUUID } from 'node:crypto';
import type { Pool } from 'pg';

const PRODUCER = 'crisper-one';

/** The same person always gets the same event id, so a repeated call (or a retry) can never queue a second welcome. */
const eventIdFor = (userId: string): string => {
  const h = createHash('sha256').update(`user.registered:${userId}`).digest();
  h[6] = (h[6]! & 0x0f) | 0x40; // version 4 shape
  h[8] = (h[8]! & 0x3f) | 0x80;
  const x = h.subarray(0, 16).toString('hex');
  return `${x.slice(0, 8)}-${x.slice(8, 12)}-${x.slice(12, 16)}-${x.slice(16, 20)}-${x.slice(20)}`;
};

/**
 * Queues user.registered (the contract's event for a new account) in the ledger outbox, where the relay publishes it. The inbox receiver turns it into the
 * welcome notice. Identity and ledger are two databases, so this is a second step after the account exists: if it fails the person simply gets no
 * welcome notice (they are signed in and everything else works), and the caller logs it.
 */
export async function announceRegistered(identity: Pool, ledger: Pool, userId: string): Promise<boolean> {
  const { rows } = await identity.query<{ email: string; roles: string[] }>('SELECT email, roles FROM users WHERE id = $1', [userId]);
  const u = rows[0];
  if (!u) return false;
  const id = eventIdFor(userId);
  const payload = {
    id, type: 'user.registered', version: 1, occurred_at: new Date().toISOString(), producer: PRODUCER,
    data: { user_id: userId, email_domain: u.email.split('@')[1]?.toLowerCase() ?? '', roles: u.roles },
  };
  const r = await ledger.query('INSERT INTO outbox (id, type, aggregate_id, seq, payload) VALUES ($1,$2,$3,$4,$5) ON CONFLICT (id) DO NOTHING', [id, 'user.registered', userId, Date.now(), JSON.stringify(payload)]);
  return (r.rowCount ?? 0) > 0;
}

/** Queues user.renamed when a person chose a new stage name, so apps that keep a copy of the name can update it. One event per change. */
export async function announceRenamed(ledger: Pool, userId: string, displayName: string): Promise<void> {
  const id = randomUUID();
  const payload = { id, type: 'user.renamed', version: 1, occurred_at: new Date().toISOString(), producer: PRODUCER, data: { user_id: userId, display_name: displayName } };
  await ledger.query('INSERT INTO outbox (id, type, aggregate_id, seq, payload) VALUES ($1,$2,$3,$4,$5)', [id, 'user.renamed', userId, Date.now(), JSON.stringify(payload)]);
}
