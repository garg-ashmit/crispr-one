// Local dev server for looking at the UI: npx tsx tools/dev-server.ts   (needs the test Postgres and Valkey from RUNBOOK.txt)
// Creates (or reuses) two scratch databases, migrates, seeds the dummy users and listens on http://localhost:18082
import pg from 'pg';
import { Redis } from 'ioredis';
import { migrate } from '../src/migrate.js';
import { buildApp } from '../src/app.js';
import { createProvider } from '../src/oidc/provider.js';
import { registerWeb } from '../src/web/portal.js';
import { generateSecrets } from '../src/keygen.js';
import { seedDevData } from '../src/seed.js';
import { MemoryStore } from '../src/storage/store.js';

const admin = process.env.TEST_PG_URL ?? 'postgres://postgres:test@localhost:54329/postgres';
const PORT = Number(process.env.PORT ?? 18082);
const issuer = `http://localhost:${PORT}`;
const a = new pg.Client({ connectionString: admin });
await a.connect();
for (const db of ['c1_dev_identity', 'c1_dev_ledger']) {
  if (!(await a.query('SELECT 1 FROM pg_database WHERE datname = $1', [db])).rowCount) await a.query(`CREATE DATABASE ${db}`);
}
await a.end();
const url = (db: string): string => admin.replace(/\/[^/]+$/, `/${db}`);
await migrate(url('c1_dev_identity'), 'identity');
await migrate(url('c1_dev_ledger'), 'ledger');
const identity = new pg.Pool({ connectionString: url('c1_dev_identity') });
const ledger = new pg.Pool({ connectionString: url('c1_dev_ledger') });
const valkey = new Redis(process.env.TEST_VALKEY_URL ?? 'redis://localhost:63799/0');
await seedDevData(identity, ledger);
const s = await generateSecrets();
const provider = createProvider({ issuer, jwks: s.jwks, cookieKeys: s.cookieKeys, valkey, identity, portalBase: issuer, devClients: true });
const app = buildApp('public', { logLevel: 'warn', checks: { identity, ledger }, outbox: ledger, web: (x) => registerWeb(x, { issuer, identity, ledger, valkey, provider, devFakeLogin: true, tokenExemptRoles: ['teacher'], store: new MemoryStore(), envName: 'dev' }) });
await app.listen({ port: PORT, host: '127.0.0.1' });
console.log('listening on', issuer);
