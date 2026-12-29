import type { Pool } from 'pg';
import { generatePassword, hashPassword } from './password.js';

export interface PasswordLogin {
  userId: string;
  hash: string;
  mustChange: boolean;
  expiresAt: Date | null;
  status: string;
  name: string;
}

/** The password credential of the account that owns this e-mail address (the e-mail is the username). */
export async function findPasswordLogin(identity: Pool, email: string): Promise<PasswordLogin | undefined> {
  const { rows } = await identity.query<{ id: string; password_hash: string; must_change: boolean; expires_at: Date | null; status: string; display_name: string }>(
    `SELECT u.id, i.password_hash, i.must_change, i.expires_at, u.status, u.display_name
       FROM users u JOIN identities i ON i.user_id = u.id AND i.provider = 'password' WHERE u.email = $1`,
    [email],
  );
  const r = rows[0];
  return r ? { userId: r.id, hash: r.password_hash, mustChange: r.must_change, expiresAt: r.expires_at, status: r.status, name: r.display_name } : undefined;
}

export interface UserRef {
  id: string;
  name: string;
  status: string;
}

export async function userByEmail(identity: Pool, email: string): Promise<UserRef | undefined> {
  const { rows } = await identity.query<{ id: string; display_name: string; status: string }>('SELECT id, display_name, status FROM users WHERE email = $1', [email]);
  return rows[0] ? { id: rows[0].id, name: rows[0].display_name, status: rows[0].status } : undefined;
}

export async function hasPassword(identity: Pool, userId: string): Promise<boolean> {
  return ((await identity.query(`SELECT 1 FROM identities WHERE user_id = $1 AND provider = 'password'`, [userId])).rowCount ?? 0) > 0;
}

/**
 * Creates the account's first, TEMPORARY password: marked must-change and given an expiry. Returns the plain password once, for the welcome
 * message, or undefined if the account already has a password credential. Only a hash is stored.
 */
export async function createTemporaryPassword(identity: Pool, userId: string, email: string, hours: number): Promise<string | undefined> {
  const password = generatePassword();
  const r = await identity.query(
    `INSERT INTO identities (user_id, provider, subject, password_hash, must_change, expires_at)
     VALUES ($1, 'password', $2, $3, true, now() + make_interval(hours => $4)) ON CONFLICT (provider, subject) DO NOTHING`,
    [userId, email, await hashPassword(password), hours],
  );
  return (r.rowCount ?? 0) > 0 ? password : undefined;
}

/** Sets the password the person chose (new or replacing). Clears must-change and the expiry. Never touches another account's credential. */
export async function setPassword(identity: Pool, userId: string, email: string, password: string): Promise<void> {
  await identity.query(
    `INSERT INTO identities (user_id, provider, subject, password_hash, must_change, expires_at, password_changed_at)
     VALUES ($1, 'password', $2, $3, false, NULL, now())
     ON CONFLICT (provider, subject) DO UPDATE SET password_hash = EXCLUDED.password_hash, must_change = false, expires_at = NULL, password_changed_at = now()
       WHERE identities.user_id = EXCLUDED.user_id`,
    [userId, email, await hashPassword(password)],
  );
}
