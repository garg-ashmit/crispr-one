import type { Pool } from 'pg';
import { normalizeEmail } from '../auth/email.js';

// SECOND LAYER of "who may use Crisper One". The first layer is Google itself (the project's test users now, the college organisation later); this
// list is checked on OUR side as well, so a mistake or change in the Google project cannot let outsiders in. The college domain is the default entry;
// single addresses are exceptions the operator adds by hand (for example a personal address for testing).

export type Kind = 'domain' | 'email';
export interface Entry {
  kind: Kind;
  value: string;
  note: string | null;
}
export type Decision = { allowed: true; via: Kind } | { allowed: false };

/** Lower-cases and trims. Returns undefined unless it is exactly one local part, one @ and one domain. */
export function parseEmail(raw: unknown): { email: string; domain: string } | undefined {
  const email = normalizeEmail(raw);
  return email ? { email, domain: email.slice(email.indexOf('@') + 1) } : undefined;
}

/**
 * The rule. Exact matches only: the whole address, or the whole domain after the @. There is no "ends with", so evil-example.edu,
 * example.edu.evil.com and sub.example.edu are NOT the college domain unless listed on purpose.
 */
export async function checkAllowed(pool: Pool, rawEmail: unknown): Promise<Decision> {
  const n = parseEmail(rawEmail);
  if (!n) return { allowed: false };
  const { rows } = await pool.query<{ kind: Kind }>(
    `SELECT kind FROM sign_in_allowlist WHERE (kind = 'domain' AND value = $1) OR (kind = 'email' AND value = $2) ORDER BY kind LIMIT 1`,
    [n.domain, n.email],
  );
  return rows[0] ? { allowed: true, via: rows[0].kind } : { allowed: false };
}

export async function listAllowlist(pool: Pool): Promise<Entry[]> {
  const { rows } = await pool.query<Entry>('SELECT kind, value, note FROM sign_in_allowlist ORDER BY kind, value');
  return rows;
}

/** Adds an entry (lower-cased). Returns false if it was already there. Throws on a malformed value (the table's CHECK is the real guard). */
export async function addEntry(pool: Pool, kind: Kind, value: string, note?: string): Promise<boolean> {
  const r = await pool.query('INSERT INTO sign_in_allowlist (kind, value, note) VALUES ($1, $2, $3) ON CONFLICT (kind, value) DO NOTHING', [kind, value.trim().toLowerCase(), note ?? null]);
  return (r.rowCount ?? 0) > 0;
}

export async function removeEntry(pool: Pool, value: string): Promise<number> {
  const r = await pool.query('DELETE FROM sign_in_allowlist WHERE value = $1', [value.trim().toLowerCase()]);
  return r.rowCount ?? 0;
}
