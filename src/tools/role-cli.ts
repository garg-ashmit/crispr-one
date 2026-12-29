import pg from 'pg';
import { Redis } from 'ioredis';

// Who is a moderator or administrator. Runs with the migrate role (DATABASE_MIGRATE_URL), on the server, by the operator. Nothing in the web app can do this.
//   node dist/tools/role-cli.js show <email>              the person's roles
//   node dist/tools/role-cli.js set <email> <role,...>    roles: student, teacher, moderator, admin (replaces the list; audited as role.changed)
// The person must have signed in once (the account exists). Staff must enrol an authenticator at their next sign-in: with VALKEY_URL set (the compose
// file sets it) their portal sessions are ended now, so the new roles apply at once.
const ROLES = ['student', 'teacher', 'moderator', 'admin'];
const [cmd, email, list] = process.argv.slice(2);
const url = process.env.DATABASE_MIGRATE_URL;
if (!url) {
  console.error('DATABASE_MIGRATE_URL is required');
  process.exit(2);
}
const pool = new pg.Pool({ connectionString: url, max: 1 });
pool.on('error', () => undefined);
try {
  const row = email ? (await pool.query<{ id: string; roles: string[] }>('SELECT id, roles FROM users WHERE email = $1', [email.trim().toLowerCase()])).rows[0] : undefined;
  if (cmd === 'show' && email) {
    console.log(row ? row.roles.join(',') : 'no such account (the person must sign in once first)');
  } else if (cmd === 'set' && email && list) {
    const roles = [...new Set(list.split(',').map((r) => r.trim()).filter(Boolean))];
    if (roles.length === 0 || roles.some((r) => !ROLES.includes(r))) {
      console.error(`roles must be a comma-separated list of: ${ROLES.join(', ')}`);
      process.exitCode = 2;
    } else if (!row) {
      console.log('no such account (the person must sign in once first)');
      process.exitCode = 1;
    } else {
      await pool.query('UPDATE users SET roles = $2 WHERE id = $1', [row.id, roles]);
      await pool.query(`INSERT INTO audit_log (actor, action, target, detail) VALUES (NULL, 'role.changed', $1, $2)`, [row.id, JSON.stringify({ from: row.roles, to: roles, via: 'role-cli' })]);
      if (process.env.VALKEY_URL) {
        const v = new Redis(process.env.VALKEY_URL);
        v.on('error', () => undefined);
        for (const sid of await v.smembers(`portal:user:${row.id}`)) await v.del(`portal:session:${sid}`);
        await v.del(`portal:user:${row.id}`);
        v.disconnect();
      }
      console.log(`roles are now: ${roles.join(',')}. The person is signed out; ${roles.some((r) => r === 'moderator' || r === 'admin') ? 'at the next sign-in they set up an authenticator app' : 'they sign in again'}.`);
    }
  } else {
    console.error('usage: role-cli show <email> | set <email> <student,teacher,moderator,admin>');
    process.exitCode = 2;
  }
} catch (e) {
  console.error(`failed: ${(e as Error).message}`);
  process.exitCode = 1;
} finally {
  await pool.end();
}
