import { randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import type { Pool } from 'pg';
import * as OTPAuth from 'otpauth';
import { renderSVG } from 'uqr';
import { open, recoveryHash, seal } from './seal.js';

// TOTP (RFC 6238: 6 digits, 30 s, SHA-1, what authenticator apps support) and single-use recovery codes. Maintained libraries do the maths (otpauth);
// we add: sealing at rest, one use per time step, drift of one step either way, and atomic single-use recovery codes.

const ISSUER = 'Crispr One';
const PERIOD = 30;
const RECOVERY_ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789'; // no look-alikes (i l o 0 1)
export const RECOVERY_COUNT = 10;

const totpFor = (secretBase32: string, label: string): OTPAuth.TOTP =>
  new OTPAuth.TOTP({ issuer: ISSUER, label, algorithm: 'SHA1', digits: 6, period: PERIOD, secret: OTPAuth.Secret.fromBase32(secretBase32) });

export interface Credential {
  id: string;
  userId: string;
  confirmed: boolean;
}

/** True once the person has a CONFIRMED authenticator. */
export async function hasSecondFactor(pool: Pool, userId: string): Promise<boolean> {
  return ((await pool.query(`SELECT 1 FROM mfa_credentials WHERE user_id = $1 AND confirmed_at IS NOT NULL`, [userId])).rowCount ?? 0) > 0;
}

export const ENROL_MINUTES = 15;

/**
 * The enrolment the person is working on: the unconfirmed credential if it is still inside its 15-minute window (so a reload or a wrong code shows the
 * same QR code), else a new one with a fresh 160-bit secret. Returns undefined when a confirmed authenticator already exists (never replaced here).
 */
export async function getOrStartEnrolment(pool: Pool, key: Buffer, userId: string, email: string): Promise<{ secret: string; uri: string; qrSvg: string } | undefined> {
  if (await hasSecondFactor(pool, userId)) return undefined;
  const live = (await pool.query<{ id: string; secret_enc: string }>(
    `SELECT id, secret_enc FROM mfa_credentials WHERE user_id = $1 AND confirmed_at IS NULL AND created_at > now() - make_interval(mins => $2)`, [userId, ENROL_MINUTES],
  )).rows[0];
  let secret = live ? open(key, live.secret_enc, live.id) : undefined;
  if (!secret) {
    secret = new OTPAuth.Secret({ size: 20 }).base32;
    const id = (await pool.query<{ id: string }>(`SELECT gen_random_uuid() AS id`)).rows[0]!.id;
    await pool.query(`DELETE FROM mfa_credentials WHERE user_id = $1 AND confirmed_at IS NULL`, [userId]);
    await pool.query(`INSERT INTO mfa_credentials (id, user_id, kind, secret_enc) VALUES ($1, $2, 'totp', $3)`, [id, userId, seal(key, secret, id)]);
  }
  const uri = totpFor(secret, email).toString();
  return { secret, uri, qrSvg: renderSVG(uri, { ecc: 'M', border: 2 }) };
}

/** Constant-time check of a 6-digit code against steps -1, 0, +1. Returns the matching step, or undefined. */
function matchStep(secretBase32: string, token: string, now: number): number | undefined {
  const totp = totpFor(secretBase32, 'x');
  const base = Math.floor(now / 1000 / PERIOD);
  let found: number | undefined;
  for (const delta of [-1, 0, 1]) {
    const expect = Buffer.from(totp.generate({ timestamp: (base + delta) * PERIOD * 1000 }));
    const got = Buffer.from(token);
    if (expect.length === got.length && timingSafeEqual(expect, got) && found === undefined) found = base + delta;
  }
  return found;
}

/**
 * Verifies a code for the person's credential and burns its time step atomically: the same code (or an older one) cannot be used again, even by two
 * requests at the same moment. `confirmed` selects the credential being enrolled (false) or the working one (true).
 */
export async function verifyTotp(pool: Pool, key: Buffer, userId: string, token: string, opts: { confirmed: boolean; now?: number }): Promise<boolean> {
  return (await verifyTotpResult(pool, key, userId, token, opts)) === 'ok';
}

/** Like verifyTotp, but says WHY a code was refused: 'used' = a right code of a time step that was already spent, 'wrong' = anything else. */
export async function verifyTotpResult(pool: Pool, key: Buffer, userId: string, token: string, opts: { confirmed: boolean; now?: number }): Promise<'ok' | 'wrong' | 'used'> {
  if (!/^\d{6}$/.test(token)) return 'wrong';
  const row = (await pool.query<{ id: string; secret_enc: string }>(
    `SELECT id, secret_enc FROM mfa_credentials WHERE user_id = $1 AND kind = 'totp' AND (confirmed_at IS NOT NULL) = $2
       AND (confirmed_at IS NOT NULL OR created_at > now() - make_interval(mins => $3))`, [userId, opts.confirmed, ENROL_MINUTES],
  )).rows[0];
  if (!row) return 'wrong';
  const secret = open(key, row.secret_enc, row.id);
  if (!secret) return 'wrong';
  const step = matchStep(secret, token, opts.now ?? Date.now());
  if (step === undefined) return 'wrong';
  const used = await pool.query(
    `UPDATE mfa_credentials SET last_step = $2, last_used_at = now(), confirmed_at = COALESCE(confirmed_at, now())
     WHERE id = $1 AND (last_step IS NULL OR last_step < $2)`, [row.id, step],
  );
  return (used.rowCount ?? 0) === 1 ? 'ok' : 'used';
}

const newRecoveryCode = (): string => {
  const c = Array.from({ length: 12 }, () => RECOVERY_ALPHABET[randomInt(RECOVERY_ALPHABET.length)]).join('');
  return `${c.slice(0, 4)}-${c.slice(4, 8)}-${c.slice(8)}`;
};
export const normalizeRecovery = (v: string): string => v.toLowerCase().replace(/[\s-]/g, '');
export const looksLikeRecovery = (v: string): boolean => new RegExp(`^[${RECOVERY_ALPHABET}]{12}$`).test(normalizeRecovery(v));

/** Replaces the person's recovery codes with a fresh set of 10 and returns them, in clear, once. Only hashes are stored. */
export async function newRecoveryCodes(pool: Pool, key: Buffer, userId: string): Promise<string[]> {
  const codes = Array.from({ length: RECOVERY_COUNT }, newRecoveryCode);
  await pool.query(`DELETE FROM recovery_codes WHERE user_id = $1`, [userId]);
  for (const c of codes) await pool.query(`INSERT INTO recovery_codes (user_id, hash) VALUES ($1, $2)`, [userId, recoveryHash(key, normalizeRecovery(c))]);
  return codes;
}

/** Uses one recovery code, atomically: true exactly once per code. */
export async function useRecoveryCode(pool: Pool, key: Buffer, userId: string, code: string): Promise<boolean> {
  if (!looksLikeRecovery(code)) return false;
  const r = await pool.query(`UPDATE recovery_codes SET used_at = now() WHERE user_id = $1 AND hash = $2 AND used_at IS NULL`, [userId, recoveryHash(key, normalizeRecovery(code))]);
  return (r.rowCount ?? 0) === 1;
}

/** Removes every second-factor credential and recovery code of a person. The caller audits it and ends the person's sessions. */
export async function removeSecondFactors(pool: Pool, userId: string): Promise<void> {
  await pool.query(`DELETE FROM recovery_codes WHERE user_id = $1`, [userId]);
  await pool.query(`DELETE FROM mfa_credentials WHERE user_id = $1`, [userId]);
}

export const randomId = (): string => randomBytes(32).toString('base64url');

/**
 * Operator reset (break-glass): removes every second-factor credential and recovery code of the person with this e-mail, audited, so they enrol anew at
 * their next sign-in. Returns the person's id, or undefined if there is no such account. "Forgot password" never does this: a moderator cannot remove
 * their own second factor by e-mail.
 */
export async function resetSecondFactors(pool: Pool, email: string, via: string): Promise<string | undefined> {
  const id = (await pool.query<{ id: string }>('SELECT id FROM users WHERE email = $1', [email.trim().toLowerCase()])).rows[0]?.id;
  if (!id) return undefined;
  await removeSecondFactors(pool, id);
  await pool.query(`INSERT INTO audit_log (actor, action, target, detail) VALUES (NULL, 'mfa.reset', $1, $2)`, [id, JSON.stringify({ via })]);
  return id;
}
