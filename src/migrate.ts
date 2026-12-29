import { runner } from 'node-pg-migrate';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { readFile } from 'node:fs/promises';
import pg from 'pg';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'migrations');

export async function migrate(databaseUrl: string, which: 'identity' | 'ledger'): Promise<void> {
  await runner({
    databaseUrl,
    dir: path.join(root, which),
    direction: 'up',
    migrationsTable: 'pgmigrations',
    log: (m) => console.log(JSON.stringify({ ts: new Date().toISOString(), level: 'info', service: 'crisper-one', msg: m })),
  });
  // Least-privilege grants for the app role (it does not exist in unit tests, so only when asked).
  if (process.env.APPLY_GRANTS === '1') {
    const sql = await readFile(path.join(root, '..', 'db', `grants-${which}.sql`), 'utf8');
    const c = new pg.Client({ connectionString: databaseUrl });
    await c.connect();
    try {
      await c.query(sql);
    } finally {
      await c.end();
    }
  }
}

// Run as a job: migrate.js [identity|ledger|all]. Uses the *_MIGRATE_URL (the database's migrate role), never the app role.
if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const target = process.argv[2] ?? 'all';
  const need = (n: string): string => {
    const v = process.env[n];
    if (!v) throw new Error(`${n} is required`);
    return v;
  };
  if (target === 'identity' || target === 'all') await migrate(need('DATABASE_MIGRATE_URL'), 'identity');
  if (target === 'ledger' || target === 'all') await migrate(need('LEDGER_DATABASE_MIGRATE_URL'), 'ledger');
}
