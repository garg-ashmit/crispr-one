import pg from 'pg';
import { randomUUID } from 'node:crypto';
import { migrate } from '../src/migrate.js';

const admin = process.env.TEST_PG_URL ?? 'postgres://postgres:test@localhost:54329/postgres';

/** Create a fresh, migrated database so tests never share state. */
export async function freshDb(which: 'ledger' | 'identity'): Promise<{ pool: pg.Pool; drop: () => Promise<void> }> {
  const name = `t_${which}_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
  const a = new pg.Client({ connectionString: admin });
  await a.connect();
  await a.query(`CREATE DATABASE ${name}`);
  await a.end();
  const url = admin.replace(/\/[^/]+$/, `/${name}`);
  await migrate(url, which);
  const pool = new pg.Pool({ connectionString: url, max: 12 }); // several test files run in parallel against one Postgres (limit 100 connections)
  // DROP DATABASE ... WITH (FORCE) kills idle connections of other pools of this database; without a listener that is an uncaught exception
  pool.on('error', () => undefined);
  return {
    pool,
    drop: async () => {
      await pool.end();
      const b = new pg.Client({ connectionString: admin });
      await b.connect();
      await b.query(`DROP DATABASE ${name} WITH (FORCE)`);
      await b.end();
    },
  };
}

/**
 * The ledger tests were written with upload_approved = 5. Production's value is whatever the migrations say (3 since migration 004), so those tests pin the old
 * number on their own throwaway database; test/ledger-rules.test.ts checks the real migrated values.
 */
export async function pinTestRules(pool: pg.Pool): Promise<void> {
  await pool.query(`UPDATE rules SET amount_per_unit = 5 WHERE reason = 'upload_approved'`);
}
