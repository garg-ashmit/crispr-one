import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import { freshDb } from './helpers.js';
import { write, ForbiddenReasonError } from '../src/ledger/ledger.js';

// The rules a freshly migrated ledger really has (no test pinning): Content Portal's token values from the operator and the operator.
let pool: Pool, drop: () => Promise<void>;
beforeAll(async () => ({ pool, drop } = await freshDb('ledger')));
afterAll(async () => drop());

const earn = (userId: string, client: string, reason: string, quantity = 1) =>
  write(pool, { client, idempotencyKey: randomUUID(), kind: 'earn', userId, reason, quantity });

describe('Content Portal rules', () => {
  it('upload_approved pays 3 and upload_effort pays 1, at most one unit each', async () => {
    const r = (await pool.query(`SELECT reason, kind, amount_per_unit::int AS a, max_quantity AS m FROM rules WHERE reason IN ('upload_approved','upload_effort') ORDER BY reason`)).rows;
    expect(r).toEqual([
      { reason: 'upload_approved', kind: 'earn', a: 3, m: 1 },
      { reason: 'upload_effort', kind: 'earn', a: 1, m: 1 },
    ]);
  });

  it('content-portal may use both reasons; another client may not; the old amount is not what is paid now', async () => {
    const u = randomUUID();
    expect(await earn(u, 'content-portal', 'upload_approved')).toMatchObject({ amount: 3, balanceAfter: 3 });
    expect(await earn(u, 'content-portal', 'upload_effort')).toMatchObject({ amount: 1, balanceAfter: 4 });
    await expect(earn(u, 'authbahn', 'upload_effort')).rejects.toBeInstanceOf(ForbiddenReasonError);
    await expect(earn(u, 'content-portal', 'upload_effort', 2)).rejects.toThrow(); // max_quantity 1
  });

  it('the planned service client content-portal-ledger has the same two reasons and nothing else', async () => {
    const r = (await pool.query(`SELECT reason FROM client_reasons WHERE client_id = 'content-portal-ledger' ORDER BY reason`)).rows.map((x) => x.reason);
    expect(r).toEqual(['upload_approved', 'upload_effort']);
  });
});
