import { createHash } from 'node:crypto';
import type { Redis } from 'ioredis';

// Counters live in Valkey (never raw e-mail addresses: a hash). Keys are per account and per address, so guessing against an account that does not
// exist is limited exactly like one that does, and nothing here reveals whether an account exists.
export const keyOf = (v: string): string => createHash('sha256').update(v).digest('hex').slice(0, 32);

/** Counts one hit; returns whether it is still within `limit` per `windowSec`. */
export async function hit(valkey: Redis, key: string, limit: number, windowSec: number): Promise<boolean> {
  const n = await valkey.incr(key);
  if (n === 1) await valkey.expire(key, windowSec);
  return n <= limit;
}

/** How many hits so far (0 if none), without counting. */
export async function count(valkey: Redis, key: string): Promise<number> {
  return Number((await valkey.get(key)) ?? 0);
}

export const clear = (valkey: Redis, key: string): Promise<number> => valkey.del(key);

/** True once (and only once) per window: used for the resend cool-down. */
export async function once(valkey: Redis, key: string, windowSec: number): Promise<boolean> {
  return (await valkey.set(key, '1', 'EX', windowSec, 'NX')) === 'OK';
}
