import type { Pool } from 'pg';
import type { GoogleIdentity } from './google.js';
import { parseRoll } from '../people.js';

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
        await refreshReal(c, known.rows[0].id, g, email);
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
        await refreshReal(c, byEmail.rows[0].id, g, email);
        await c.query(`INSERT INTO audit_log (actor, action, target, detail) VALUES ($1, 'identity.linked', $2, '{"provider":"google"}')`, [byEmail.rows[0].id, byEmail.rows[0].id]);
        await c.query('COMMIT');
        return { ok: true, userId: byEmail.rows[0].id, how: 'linked' };
      }
      const roll = parseRoll(email);
      const created = await c.query<{ id: string }>(
        `INSERT INTO users (display_name, real_name, email, roll_no, roll_program, roll_year, roll_branch, roll_number, approval) VALUES ($1, $1, $2, $3, $4, $5, $6, $7, $8) RETURNING id`,
        // A name-style e-mail (no roll number) works as a student and waits for a decision by staff.
        [cleanName(g.name, email), email, roll?.rollNo ?? null, roll?.program ?? null, roll?.year ?? null, roll?.branch ?? null, roll?.number ?? null, roll ? 'approved' : 'waiting'],
      );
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

type Db = { query: (text: string, values?: unknown[]) => Promise<unknown> };
/** At every sign-in: the real name comes from the college account (the person cannot change it) and the roll number from the e-mail. */
async function refreshReal(c: Db, userId: string, g: GoogleIdentity, email: string): Promise<void> {
  const roll = parseRoll(email);
  await c.query(
    `UPDATE users SET real_name = $2::text, roll_no = CASE WHEN $3::text IS NOT NULL AND NOT EXISTS (SELECT 1 FROM users o WHERE o.roll_no = $3::text AND o.id <> $1) THEN $3::text ELSE roll_no END, roll_program = COALESCE($4::text, roll_program), roll_year = COALESCE($5::smallint, roll_year), roll_branch = COALESCE($6::text, roll_branch), roll_number = COALESCE($7::int, roll_number) WHERE id = $1 AND (real_name IS DISTINCT FROM $2::text OR roll_no IS NULL)`,
    [userId, cleanName(g.name, email), roll?.rollNo ?? null, roll?.program ?? null, roll?.year ?? null, roll?.branch ?? null, roll?.number ?? null],
  );
}
