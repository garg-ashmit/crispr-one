import { randomUUID } from 'node:crypto';
import type { Redis } from 'ioredis';
import type { Pool } from 'pg';
import type { ObjectStore } from '../storage/store.js';

// DELETING A PERSON. Removes what identifies the person: name, address, photo, password, second factors, sessions and grants.
// The LEDGER rows stay (append-only) under the old random id, which then leads to nobody. Other apps are told with the user.deleted event so that they delete theirs.
// Run by an operator on the server (deploy/account.sh), never from the web app.

export class NoSuchAccountError extends Error {
  constructor() {
    super('no such account');
  }
}
export class LastAdminError extends Error {
  constructor() {
    super('this is the only administrator: removing them would leave nobody to run the platform (use --even-last-admin if that is really meant)');
  }
}
/** The person is gone but the event could not be queued: run `account.sh announce <user id>` to send it. */
export class EventNotQueuedError extends Error {
  constructor(public readonly userId: string, cause: unknown) {
    super(`the account is deleted but the user.deleted event was NOT queued (${(cause as Error).message}); run: ./account.sh announce ${userId}`);
  }
}

export interface DeleteDeps {
  identity: Pool;
  ledger: Pool;
  valkey: Redis;
  /** Absent: no profile photo can be removed (reported). */
  store?: ObjectStore | undefined;
}
export interface DeleteReport {
  userId: string;
  dryRun: boolean;
  roles: string[];
  hasPhoto: boolean;
  identities: number;
  secondFactors: number;
  recoveryCodes: number;
  portalSessions: number;
  providerSessions: number;
  grants: number;
  openHolds: number;
  ledgerRowsKept: number;
}

const PRODUCER = 'crisper-one';

/** Every key of a model whose JSON says it belongs to this account (a small keyspace: an operator command, not a request path). */
export async function keysOfAccount(valkey: Redis, model: 'Session' | 'Grant', accountId: string): Promise<string[]> {
  const found: string[] = [];
  let cursor = '0';
  do {
    const [next, batch] = await valkey.scan(cursor, 'MATCH', `oidc:${model}:*`, 'COUNT', 500);
    cursor = next;
    if (batch.length === 0) continue;
    const raws = await valkey.mget(batch);
    batch.forEach((k, i) => {
      try {
        if (raws[i] && (JSON.parse(raws[i]!) as { accountId?: string }).accountId === accountId) found.push(k);
      } catch {
        /* not ours */
      }
    });
  } while (cursor !== '0');
  return found;
}

export async function deleteAccount(d: DeleteDeps, email: string, opts: { dryRun: boolean; evenLastAdmin?: boolean }): Promise<DeleteReport> {
  const u = (await d.identity.query<{ id: string; roles: string[]; avatar_key: string | null }>('SELECT id, roles, avatar_key FROM users WHERE email = $1', [email.trim().toLowerCase()])).rows[0];
  if (!u) throw new NoSuchAccountError();
  if (u.roles.includes('admin') && !opts.evenLastAdmin) {
    const others = (await d.identity.query<{ n: string }>(`SELECT count(*) AS n FROM users WHERE 'admin' = ANY(roles) AND id <> $1 AND status = 'active'`, [u.id])).rows[0]!.n;
    if (Number(others) === 0) throw new LastAdminError();
  }
  const count = async (sql: string): Promise<number> => Number((await d.identity.query<{ n: string }>(sql, [u.id])).rows[0]!.n);
  const portalIds = await d.valkey.smembers(`portal:user:${u.id}`);
  const sessions = await keysOfAccount(d.valkey, 'Session', u.id);
  const grants = await keysOfAccount(d.valkey, 'Grant', u.id);
  const report: DeleteReport = {
    userId: u.id, dryRun: opts.dryRun, roles: u.roles, hasPhoto: !!u.avatar_key,
    identities: await count('SELECT count(*) AS n FROM identities WHERE user_id = $1'),
    secondFactors: await count('SELECT count(*) AS n FROM mfa_credentials WHERE user_id = $1'),
    recoveryCodes: await count('SELECT count(*) AS n FROM recovery_codes WHERE user_id = $1'),
    portalSessions: portalIds.length, providerSessions: sessions.length, grants: grants.length,
    openHolds: Number((await d.ledger.query<{ n: string }>(`SELECT count(*) AS n FROM holds WHERE user_id = $1 AND status = 'held'`, [u.id])).rows[0]!.n),
    ledgerRowsKept: Number((await d.ledger.query<{ n: string }>('SELECT count(*) AS n FROM transactions WHERE user_id = $1', [u.id])).rows[0]!.n),
  };
  if (opts.dryRun) return report;

  // 1. The person's rows, in one transaction (preferences go with the user row). The audit row names only the random id.
  const c = await d.identity.connect();
  try {
    await c.query('BEGIN');
    await c.query('DELETE FROM recovery_codes WHERE user_id = $1', [u.id]);
    await c.query('DELETE FROM mfa_credentials WHERE user_id = $1', [u.id]);
    await c.query('DELETE FROM identities WHERE user_id = $1', [u.id]);
    await c.query('DELETE FROM users WHERE id = $1', [u.id]);
    await c.query(`INSERT INTO audit_log (actor, action, target, detail) VALUES (NULL, 'account.deleted', $1, $2)`, [u.id, JSON.stringify({ via: 'account-cli' })]);
    await c.query('COMMIT');
  } catch (e) {
    await c.query('ROLLBACK').catch(() => undefined);
    throw e;
  } finally {
    c.release();
  }

  // 2. Sessions and grants. Without the user row none of them could be used again anyway; they are removed so that nothing of the person stays in Valkey.
  for (const id of portalIds) await d.valkey.del(`portal:session:${id}`);
  await d.valkey.del(`portal:user:${u.id}`);
  for (const k of sessions) await d.valkey.del(k);
  for (const k of grants) {
    const grantId = k.slice('oidc:Grant:'.length);
    const tokens = await d.valkey.lrange(`oidc:grant:${grantId}`, 0, -1);
    if (tokens.length) await d.valkey.del(...tokens);
    await d.valkey.del(`oidc:grant:${grantId}`, k);
  }

  // 3. The photo.
  if (u.avatar_key && d.store) await d.store.delete(u.avatar_key).catch(() => undefined);

  // 4. The ledger keeps its rows. Open holds are released (nobody is left to settle them) and the other apps are told.
  try {
    await announceDeleted(d.ledger, u.id, true);
  } catch (e) {
    throw new EventNotQueuedError(u.id, e);
  }
  return report;
}

/** Releases the person's open holds and queues the user.deleted event, in one ledger transaction. Safe to run again (consumers deduplicate on the event id and deleting twice is harmless). */
export async function announceDeleted(ledger: Pool, userId: string, releaseHolds: boolean): Promise<void> {
  const c = await ledger.connect();
  try {
    await c.query('BEGIN');
    if (releaseHolds) {
      const open = await c.query<{ amount: string }>(`UPDATE holds SET status = 'released', closed_at = now(), release_key = 'account-deleted' WHERE user_id = $1 AND status = 'held' RETURNING amount`, [userId]);
      const total = open.rows.reduce((s, r) => s + Number(r.amount), 0);
      if (total > 0) await c.query('UPDATE accounts SET held = held - $2 WHERE user_id = $1', [userId, total]);
    }
    const id = randomUUID();
    const payload = { id, type: 'user.deleted', version: 1, occurred_at: new Date().toISOString(), producer: PRODUCER, data: { user_id: userId } };
    await c.query('INSERT INTO outbox (id, type, aggregate_id, seq, payload) VALUES ($1,$2,$3,$4,$5)', [id, 'user.deleted', userId, Date.now(), JSON.stringify(payload)]);
    await c.query('COMMIT');
  } catch (e) {
    await c.query('ROLLBACK').catch(() => undefined);
    throw e;
  } finally {
    c.release();
  }
}

/** Ends everything a person is signed in with: portal sessions, the provider's sessions and every grant with its tokens (refresh tokens included). */
export async function endEverything(valkey: Redis, userId: string): Promise<void> {
  for (const id of await valkey.smembers(`portal:user:${userId}`)) await valkey.del(`portal:session:${id}`);
  await valkey.del(`portal:user:${userId}`);
  for (const k of await keysOfAccount(valkey, 'Session', userId)) await valkey.del(k);
  for (const k of await keysOfAccount(valkey, 'Grant', userId)) {
    const grantId = k.slice('oidc:Grant:'.length);
    const tokens = await valkey.lrange(`oidc:grant:${grantId}`, 0, -1);
    if (tokens.length) await valkey.del(...tokens);
    await valkey.del(`oidc:grant:${grantId}`, k);
  }
}
