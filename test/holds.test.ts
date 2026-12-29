import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import { freshDb } from './helpers.js';
import { balance, ForbiddenReasonError, IdempotencyConflictError, InsufficientFundsError, InvalidRequestError, reconcile, TokenExemptError, write } from '../src/ledger/ledger.js';
import { createHold, heldAmount, HoldClosedError, HoldNotFoundError, releaseHold, settleHold, sweepExpired } from '../src/ledger/holds.js';

let pool: Pool, drop: () => Promise<void>;
beforeAll(async () => {
  ({ pool, drop } = await freshDb('ledger'));
  await pool.query(`UPDATE settings SET value = 100000 WHERE key = 'daily_earn_cap'`);
});
afterAll(async () => drop());

const RENTAL = 'rental-service';
/** A member with `tokens` tokens (content-portal pays 3 per approved upload). */
async function member(tokens: number): Promise<string> {
  const u = randomUUID();
  for (let i = 0; i < tokens / 3; i++) await write(pool, { client: 'content-portal', idempotencyKey: randomUUID(), kind: 'earn', userId: u, reason: 'upload_approved' });
  return u;
}
const hold = (u: string, quantity = 1, extra: Partial<Parameters<typeof createHold>[1]> = {}) =>
  createHold(pool, { client: RENTAL, idempotencyKey: randomUUID(), userId: u, reason: 'hosting_rental', quantity, reference: 'rental-1', ...extra });
const spendNow = (u: string, quantity: number) => write(pool, { client: RENTAL, idempotencyKey: randomUUID(), kind: 'spend', userId: u, reason: 'hosting_rental', quantity });
const state = async (id: string) => (await pool.query(`SELECT status FROM holds WHERE id = $1`, [id])).rows[0].status as string;

describe('holds', () => {
  it('reserves tokens without moving them, and nobody can spend what is held', async () => {
    const u = await member(30);
    const h = await hold(u, 20);
    expect(h.amount).toBe(20);
    expect(h.expiresAt.getTime()).toBeGreaterThan(Date.now() + 23 * 3600_000);
    expect(await balance(pool, u)).toBe(30); // nothing moved
    expect(await heldAmount(pool, u)).toBe(20);
    await expect(spendNow(u, 11)).rejects.toBeInstanceOf(InsufficientFundsError); // only 10 are available
    await expect(spendNow(u, 10)).resolves.toMatchObject({ balanceAfter: 20 });
    await expect(hold(u, 1)).rejects.toBeInstanceOf(InsufficientFundsError); // 0 available now
    expect(await heldAmount(pool, u)).toBe(20); // the refused hold reserved nothing
  });

  it('is idempotent: the same key replays, a different request with that key conflicts', async () => {
    const u = await member(30);
    const key = randomUUID();
    const a = await hold(u, 5, { idempotencyKey: key });
    const b = await hold(u, 5, { idempotencyKey: key });
    expect(b).toMatchObject({ holdId: a.holdId, amount: 5, replayed: true });
    expect(await heldAmount(pool, u)).toBe(5); // reserved once
    await expect(hold(u, 6, { idempotencyKey: key })).rejects.toBeInstanceOf(IdempotencyConflictError);
  });

  it('settles in full: books one ordinary spend, with history and a token.spent event', async () => {
    const u = await member(30);
    const h = await hold(u, 12, { message: 'Hosting for 12 days' });
    const s = await settleHold(pool, RENTAL, h.holdId, 'settle-1');
    expect(s).toMatchObject({ amount: 12, balanceAfter: 18, replayed: false });
    expect(await balance(pool, u)).toBe(18);
    expect(await heldAmount(pool, u)).toBe(0);
    const act = (await pool.query(`SELECT amount, reason, app, reference, message FROM token_activity WHERE user_id = $1 AND amount < 0`, [u])).rows;
    expect(act).toEqual([{ amount: '-12', reason: 'hosting_rental', app: RENTAL, reference: 'rental-1', message: 'Hosting for 12 days' }]);
    const ev = (await pool.query(`SELECT payload FROM outbox WHERE aggregate_id = $1 AND type = 'token.spent'`, [u])).rows;
    expect(ev).toHaveLength(1);
    expect(ev[0].payload.data).toMatchObject({ user_id: u, amount: 12, reason: 'hosting_rental', balance_after: 18, app: RENTAL });
    expect(await reconcile(pool)).toEqual([]);
  });

  it('settles part of a hold: the rest becomes available again', async () => {
    const u = await member(30);
    const h = await hold(u, 20);
    expect(await settleHold(pool, RENTAL, h.holdId, 'k', 7)).toMatchObject({ amount: 7, balanceAfter: 23 });
    expect(await heldAmount(pool, u)).toBe(0);
    await expect(spendNow(u, 23)).resolves.toBeTruthy(); // 23 available, not 10
    const h2 = await hold(await member(30), 3);
    await expect(settleHold(pool, RENTAL, h2.holdId, 'k2', 4)).rejects.toBeInstanceOf(InvalidRequestError); // more than held
    expect(await state(h2.holdId)).toBe('held'); // the refusal changed nothing
  });

  it('settle is idempotent per hold: same key and quantity replay; anything else conflicts; it books once', async () => {
    const u = await member(30);
    const h = await hold(u, 10);
    const a = await settleHold(pool, RENTAL, h.holdId, 'one');
    const b = await settleHold(pool, RENTAL, h.holdId, 'one');
    expect(b).toMatchObject({ amount: 10, replayed: true, txnId: a.txnId, balanceAfter: a.balanceAfter });
    await expect(settleHold(pool, RENTAL, h.holdId, 'two')).rejects.toBeInstanceOf(IdempotencyConflictError);
    await expect(settleHold(pool, RENTAL, h.holdId, 'one', 4)).rejects.toBeInstanceOf(IdempotencyConflictError);
    expect(await balance(pool, u)).toBe(20); // charged once
    expect((await pool.query(`SELECT count(*) FROM transactions WHERE user_id = $1 AND kind = 'spend'`, [u])).rows[0].count).toBe('1');
  });

  it('release frees the reservation; releasing twice is fine; a released hold cannot be settled; a settled one cannot be released', async () => {
    const u = await member(30);
    const h = await hold(u, 25);
    expect(await releaseHold(pool, RENTAL, h.holdId, 'r1')).toMatchObject({ status: 'released', replayed: false });
    expect(await heldAmount(pool, u)).toBe(0);
    expect(await releaseHold(pool, RENTAL, h.holdId, 'r1')).toMatchObject({ replayed: true });
    await expect(settleHold(pool, RENTAL, h.holdId, 's')).rejects.toBeInstanceOf(HoldClosedError);
    const h2 = await hold(u, 5);
    await settleHold(pool, RENTAL, h2.holdId, 's');
    await expect(releaseHold(pool, RENTAL, h2.holdId, 'r')).rejects.toBeInstanceOf(HoldClosedError);
    expect(await balance(pool, u)).toBe(25);
  });

  it('a hold expires by itself after 24 hours: the sweep frees it, and settling it is refused', async () => {
    const u = await member(30);
    const h = await hold(u, 30);
    await pool.query(`UPDATE holds SET expires_at = now() - interval '1 minute' WHERE id = $1`, [h.holdId]); // a day later
    expect(await sweepExpired(pool)).toBeGreaterThanOrEqual(1);
    expect(await state(h.holdId)).toBe('expired');
    expect(await heldAmount(pool, u)).toBe(0);
    await expect(settleHold(pool, RENTAL, h.holdId, 's')).rejects.toBeInstanceOf(HoldClosedError);
    expect(await balance(pool, u)).toBe(30); // nothing was charged
    // without the sweep: the operator's next action frees it too
    const h2 = await hold(u, 30);
    await pool.query(`UPDATE holds SET expires_at = now() - interval '1 minute' WHERE id = $1`, [h2.holdId]);
    await expect(hold(u, 30)).resolves.toBeTruthy(); // creating a hold sweeps this member's expired ones first
    expect(await state(h2.holdId)).toBe('expired');
    const h3 = await hold(await member(30), 1);
    await pool.query(`UPDATE holds SET expires_at = now() - interval '1 minute' WHERE id = $1`, [h3.holdId]);
    await expect(settleHold(pool, RENTAL, h3.holdId, 's')).rejects.toMatchObject({ status: 'expired' });
    expect(await state(h3.holdId)).toBe('expired'); // the refused settle still freed it
  });

  it('only the service that made a hold can settle or release it; others see "not found"', async () => {
    const u = await member(30);
    const h = await hold(u, 5);
    await expect(settleHold(pool, 'authbahn', h.holdId, 's')).rejects.toBeInstanceOf(HoldNotFoundError);
    await expect(releaseHold(pool, 'authbahn', h.holdId, 'r')).rejects.toBeInstanceOf(HoldNotFoundError);
    await expect(settleHold(pool, RENTAL, randomUUID(), 's')).rejects.toBeInstanceOf(HoldNotFoundError);
    expect(await state(h.holdId)).toBe('held');
  });

  it('uses the same reason rules as spends: allowed reasons only, a quantity limit, no teachers, a reference', async () => {
    const u = await member(30);
    await expect(hold(u, 1, { reason: 'upload_approved' })).rejects.toThrow(/unknown or inactive/); // an earn reason is not holdable
    await expect(createHold(pool, { client: 'authbahn', idempotencyKey: randomUUID(), userId: u, reason: 'hosting_rental', quantity: 1, reference: 'x' })).rejects.toBeInstanceOf(ForbiddenReasonError);
    await expect(hold(u, 2001)).rejects.toBeInstanceOf(InvalidRequestError);
    await expect(hold(u, 1, { reference: '' })).rejects.toBeInstanceOf(InvalidRequestError);
    await expect(createHold(pool, { client: RENTAL, idempotencyKey: randomUUID(), userId: u, reason: 'hosting_rental', reference: 'x' }, { isExempt: async () => true })).rejects.toBeInstanceOf(TokenExemptError);
  });

  it('under parallel requests exactly the available tokens can be held, and the database agrees', async () => {
    const u = await member(30);
    const results = await Promise.allSettled(Array.from({ length: 50 }, () => hold(u, 1)));
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(30);
    expect(results.filter((r) => r.status === 'rejected' && r.reason instanceof InsufficientFundsError)).toHaveLength(20);
    expect(await heldAmount(pool, u)).toBe(30);
    // and a spend racing a hold cannot overdraw either
    const v = await member(30);
    const mix = await Promise.allSettled([...Array.from({ length: 20 }, () => hold(v, 1)), ...Array.from({ length: 20 }, () => spendNow(v, 1))]);
    expect(mix.filter((r) => r.status === 'fulfilled')).toHaveLength(30);
    const row = (await pool.query(`SELECT balance, held FROM accounts WHERE user_id = $1`, [v])).rows[0];
    expect(Number(row.balance)).toBeGreaterThanOrEqual(Number(row.held));
    expect(await reconcile(pool)).toEqual([]);
  });

  it('parallel settles of one hold charge once; parallel settle and release end in exactly one outcome', async () => {
    const u = await member(30);
    const h = await hold(u, 10);
    const same = await Promise.allSettled(Array.from({ length: 8 }, () => settleHold(pool, RENTAL, h.holdId, 'same')));
    expect(same.every((r) => r.status === 'fulfilled')).toBe(true);
    expect(await balance(pool, u)).toBe(20);
    const h2 = await hold(u, 10);
    const race = await Promise.allSettled([settleHold(pool, RENTAL, h2.holdId, 'a'), settleHold(pool, RENTAL, h2.holdId, 'b'), releaseHold(pool, RENTAL, h2.holdId, 'c'), releaseHold(pool, RENTAL, h2.holdId, 'd')]);
    expect(race.filter((r) => r.status === 'fulfilled').length).toBeGreaterThanOrEqual(1);
    const st = await state(h2.holdId);
    expect(['settled', 'released']).toContain(st);
    expect(await heldAmount(pool, u)).toBe(0);
    expect(await balance(pool, u)).toBe(st === 'settled' ? 10 : 20);
    expect(await reconcile(pool)).toEqual([]);
  });

  it('the database refuses held > balance and a deleted hold', async () => {
    const u = await member(9);
    await expect(pool.query('UPDATE accounts SET held = 10 WHERE user_id = $1', [u])).rejects.toThrow(/available_not_negative/);
    const h = await hold(u, 1);
    await expect(pool.query('DELETE FROM holds WHERE id = $1', [h.holdId])).rejects.toThrow(/not allowed/);
  });
});
