import { describe, expect, it } from 'vitest';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';

// Every setting the code reads from the environment must be handed to the app in deploy/docker-compose.yml, or it never arrives on the server
// (x-app-env is a list: a name that is not in it does not exist for the app).
const ROOT = path.resolve(import.meta.dirname, '..');
const files = (dir: string): string[] => readdirSync(dir).flatMap((f) => { const p = path.join(dir, f); return statSync(p).isDirectory() ? files(p) : p.endsWith('.ts') ? [p] : []; });

// Fixed names with a working default that only the operator changes: not part of the app's own list on purpose.
const ON_PURPOSE = new Set(['AMQP_DLX', 'AMQP_EXCHANGE', 'OUTBOX_RETENTION_DAYS', 'APPLY_GRANTS', 'DATABASE_MIGRATE_URL', 'NODE_ENV', 'TEST_AMQP_URL', 'TEST_VALKEY_URL', 'HOME', 'PATH']);

describe('deploy/docker-compose.yml', () => {
  it('lists every setting the code reads', () => {
    const names = new Set<string>();
    for (const f of files(path.join(ROOT, 'src')).filter((x) => !x.includes(`${path.sep}tools${path.sep}`))) {
      const t = readFileSync(f, 'utf8');
      for (const m of t.matchAll(/\benv(?:\.|\[')([A-Z][A-Z0-9_]+)/g)) names.add(m[1]!);
      for (const m of t.matchAll(/env: '([A-Z][A-Z0-9_]+)'/g)) names.add(m[1]!); // the app list in web/apps.ts
    }
    const compose = readFileSync(path.join(ROOT, 'deploy', 'docker-compose.yml'), 'utf8');
    const given = new Set([...compose.matchAll(/^\s+([A-Z][A-Z0-9_]+):/gm)].map((m) => m[1]!));
    const missing = [...names].filter((n) => !ON_PURPOSE.has(n) && !given.has(n)).sort();
    expect(missing).toEqual([]);
    for (const n of ['CONTENT_PORTAL_URL', 'RENTAL_URL', 'VANIKA_URL', 'AUTHBAHN_DEVICE_PUBLIC_KEY', 'CLAMAV_HOST', 'CLAMAV_PORT', 'DATA_EXPORT_APPS']) expect(names.has(n), `${n} is read by the code`).toBe(true);
  });
  it('set-env.sh accepts these names (any capital-letter name; the value is typed hidden)', () => {
    const s = readFileSync(path.join(ROOT, 'deploy', 'set-env.sh'), 'utf8');
    expect(s).toContain('^[A-Z][A-Z0-9_]*$');
  });
});
