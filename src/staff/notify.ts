import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';

/**
 * A notice for one person, written by this app for the answers of people on the team only (a reply, a decision). Everything else in the inbox still comes
 * through the receiver. Never fails the caller: a missing notice must not undo the decision.
 */
export async function notify(identity: Pool, userId: string, kind: string, title: string, body: string): Promise<void> {
  try {
    await identity.query(`INSERT INTO notices (user_id, kind, title, body, source_event_id) VALUES ($1, $2, $3, $4, $5)`, [userId, kind, title.slice(0, 200), body.slice(0, 1000), randomUUID()]);
  } catch {
    /* the notice is a courtesy */
  }
}

export const audit = (identity: Pool, actor: string, action: string, target: string | null, detail: object = {}): Promise<unknown> =>
  identity.query(`INSERT INTO audit_log (actor, action, target, detail) VALUES ($1, $2, $3, $4)`, [actor, action, target, JSON.stringify(detail)]);
