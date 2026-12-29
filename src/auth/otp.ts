import { createHash, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import type { Redis } from 'ioredis';
import { keyOf } from './limits.js';

// One-time codes for "forgot password": 6 digits, valid for 10 minutes, at most 5 wrong guesses, single use, stored only as a salted hash.
export const OTP_MINUTES = 10;
const MAX_ATTEMPTS = 5;
const k = (email: string): string => `otp:${keyOf(email)}`;
const digest = (salt: string, code: string): string => createHash('sha256').update(`${salt}:${code}`).digest('hex');

/** Issues a new code for this address. Any earlier code for it stops working. Returns the code to e-mail. */
export async function issueOtp(valkey: Redis, email: string): Promise<string> {
  const code = String(randomInt(0, 1_000_000)).padStart(6, '0');
  const salt = randomBytes(12).toString('hex');
  await valkey.multi().del(k(email)).hset(k(email), { salt, hash: digest(salt, code), attempts: 0 }).expire(k(email), OTP_MINUTES * 60).exec();
  return code;
}

// Atomic: counts the attempt, deletes the code when the limit is passed, and returns what is needed to compare, all in one step, so parallel
// guesses cannot exceed the limit and cannot see a half-deleted record.
const ATTEMPT = `
if redis.call('EXISTS', KEYS[1]) == 0 then return {-1} end
local n = redis.call('HINCRBY', KEYS[1], 'attempts', 1)
if n > tonumber(ARGV[1]) then redis.call('DEL', KEYS[1]) return {-2} end
return {n, redis.call('HGET', KEYS[1], 'salt'), redis.call('HGET', KEYS[1], 'hash')}`;

export type OtpResult = 'ok' | 'wrong' | 'expired' | 'locked';

export async function checkOtp(valkey: Redis, email: string, code: unknown): Promise<OtpResult> {
  const given = typeof code === 'string' ? code.replace(/\s+/g, '') : '';
  const [n, salt, hash] = (await valkey.eval(ATTEMPT, 1, k(email), MAX_ATTEMPTS)) as [number, string?, string?];
  if (n === -1) return 'expired'; // none issued, or it expired, or it was already used: the same answer for all three
  if (n === -2) return 'locked';
  if (!salt || !hash) return 'expired';
  const a = Buffer.from(digest(salt, /^\d{6}$/.test(given) ? given : 'x'));
  const b = Buffer.from(hash);
  if (a.length === b.length && timingSafeEqual(a, b) && /^\d{6}$/.test(given)) {
    await valkey.del(k(email));
    return 'ok';
  }
  return 'wrong';
}
