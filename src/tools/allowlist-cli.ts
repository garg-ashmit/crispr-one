import pg from 'pg';
import { addEntry, listAllowlist, removeEntry } from '../web/allowlist.js';

// Edit who may sign in. Runs with the migrate role (DATABASE_MIGRATE_URL), because the running app cannot change the list.
//   node dist/tools/allowlist-cli.js list
//   node dist/tools/allowlist-cli.js add-email someone@example.org [note ...]
//   node dist/tools/allowlist-cli.js add-domain example.org [note ...]
//   node dist/tools/allowlist-cli.js remove <email-or-domain>
const [cmd, arg, ...note] = process.argv.slice(2);
const url = process.env.DATABASE_MIGRATE_URL;
if (!url) {
  console.error('DATABASE_MIGRATE_URL is required');
  process.exit(2);
}
const pool = new pg.Pool({ connectionString: url, max: 1 });
pool.on('error', () => undefined);
const audit = (action: string, target: string) => pool.query(`INSERT INTO audit_log (action, target, detail) VALUES ($1, $2, '{"via":"allowlist-cli"}')`, [action, target]);
try {
  if (cmd === 'list') {
    for (const e of await listAllowlist(pool)) console.log(`${e.kind.padEnd(7)} ${e.value}${e.note ? `   # ${e.note}` : ''}`);
  } else if ((cmd === 'add-email' || cmd === 'add-domain') && arg) {
    const added = await addEntry(pool, cmd === 'add-email' ? 'email' : 'domain', arg, note.join(' ') || undefined);
    if (added) await audit('allowlist.add', arg.toLowerCase());
    console.log(added ? `added ${arg.toLowerCase()}` : `${arg.toLowerCase()} was already listed`);
  } else if (cmd === 'remove' && arg) {
    const n = await removeEntry(pool, arg);
    if (n) await audit('allowlist.remove', arg.toLowerCase());
    console.log(n ? `removed ${arg.toLowerCase()}` : `${arg.toLowerCase()} was not listed`);
  } else {
    console.error('usage: allowlist-cli list | add-email <address> [note] | add-domain <domain> [note] | remove <value>');
    process.exitCode = 2;
  }
} catch (e) {
  console.error(`failed: ${(e as Error).message.includes('allowlist_value_shape') ? 'that is not a valid lower-case address or domain' : (e as Error).message}`);
  process.exitCode = 1;
} finally {
  await pool.end();
}
