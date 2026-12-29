import type { Pool } from 'pg';
import type { GoogleIdentity } from './google.js';

export type Resolved = { ok: true; userId: string; how: 'existing' | 'linked' | 'created' } | { ok: false; reason: 'inactive' };

/** A name safe to store and show: whitespace collapsed, control characters dropped, at most 80 characters. */
export function cleanName(name: string | undefined, email: string): string {
  const base = (name ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
  return (base || email.split('@')[0] || 'Member').slice(0, 80);
}

/**
 * Finds or creates the Crisper One account for a verified Google identity. The stable key is Google's "sub", never the e-mail (addresses change
 * and get reused). A first sign-in with an e-mail that already has an account links to it; otherwise a student account is created.
 * Roles are NEVER taken from Google: a new account is a student, and teacher or moderator is set by the operator.
 */
export async function resolveGoogleAccount(identity: Pool, g: GoogleIdentity): Promise<Resolved> {
  const email = g.email.trim().toLowerCase();
  for (let attempt = 0; attempt < 2; attempt++) {
    const c = await identity.connect();
    try {
      await c.query('BEGIN');
      const known = await c.query<{ id: string; status: string }>(
        `SELECT u.id, u.status FROM identities i JOIN users u ON u.id = i.user_id WHERE i.provider = 'google' AND i.subject = $1`,
        [g.sub],
      );
      if (known.rows[0]) {
        await c.query('COMMIT');
        return known.rows[0].status === 'active' ? { ok: true, userId: known.rows[0].id, how: 'existing' } : { ok: false, reason: 'inactive' };
      }
      const byEmail = await c.query<{ id: string; status: string }>('SELECT id, status FROM users WHERE email = $1', [email]);
      if (byEmail.rows[0]) {
        if (byEmail.rows[0].status !== 'active') {
          await c.query('COMMIT');
          return { ok: false, reason: 'inactive' };
        }
        await c.query(`INSERT INTO identities (user_id, provider, subject) VALUES ($1, 'google', $2)`, [byEmail.rows[0].id, g.sub]);
        await c.query(`INSERT INTO audit_log (actor, action, target, detail) VALUES ($1, 'identity.linked', $2, '{"provider":"google"}')`, [byEmail.rows[0].id, byEmail.rows[0].id]);
        await c.query('COMMIT');
        return { ok: true, userId: byEmail.rows[0].id, how: 'linked' };
      }
      const created = await c.query<{ id: string }>(`INSERT INTO users (display_name, email) VALUES ($1, $2) RETURNING id`, [cleanName(g.name, email), email]);
      const id = created.rows[0]!.id;
      await c.query(`INSERT INTO identities (user_id, provider, subject) VALUES ($1, 'google', $2)`, [id, g.sub]);
      await c.query(`INSERT INTO audit_log (actor, action, target, detail) VALUES ($1, 'user.created', $2, '{"provider":"google"}')`, [id, id]);
      await c.query('COMMIT');
      return { ok: true, userId: id, how: 'created' };
    } catch (e) {
      await c.query('ROLLBACK').catch(() => undefined);
      // two first sign-ins racing: the loser hits a unique constraint and simply looks the account up again
      if ((e as { code?: string }).code === '23505' && attempt === 0) continue;
      throw e;
    } finally {
      c.release();
    }
  }
  throw new Error('could not resolve the account');
}
