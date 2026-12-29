import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Pool } from 'pg';
import { freshDb } from './helpers.js';

let pool: Pool;
let drop: () => Promise<void>;
beforeAll(async () => ({ pool, drop } = await freshDb('identity')));
afterAll(async () => drop());

describe('identity schema', () => {
  it('keys accounts by provider subject, not e-mail, and allows several identities per user', async () => {
    const { rows } = await pool.query<{ id: string }>(`INSERT INTO users (display_name, email) VALUES ('A','a@example.edu') RETURNING id`);
    const id = rows[0]!.id;
    await pool.query(`INSERT INTO identities (user_id, provider, subject) VALUES ($1,'google','g-123')`, [id]);
    await pool.query(`INSERT INTO identities (user_id, provider, subject, password_hash) VALUES ($1,'password','a@example.edu','$argon2id$x')`, [id]);
    await expect(pool.query(`INSERT INTO identities (user_id, provider, subject) VALUES ($1,'google','g-123')`, [id])).rejects.toThrow();
  });

  it('rejects duplicate e-mail ignoring case, unknown roles and a password identity without a hash', async () => {
    await expect(pool.query(`INSERT INTO users (display_name, email) VALUES ('B','A@EXAMPLE.EDU')`)).rejects.toThrow();
    await expect(pool.query(`INSERT INTO users (display_name, email, roles) VALUES ('C','c@x','{root}')`)).rejects.toThrow();
    const { rows } = await pool.query<{ id: string }>(`INSERT INTO users (display_name, email) VALUES ('D','d@x') RETURNING id`);
    await expect(pool.query(`INSERT INTO identities (user_id, provider, subject) VALUES ($1,'password','d@x')`, [rows[0]!.id])).rejects.toThrow();
  });

  it('audit log is append-only', async () => {
    await pool.query(`INSERT INTO audit_log (action) VALUES ('test')`);
    await expect(pool.query('DELETE FROM audit_log')).rejects.toThrow(/append-only/);
  });
});
