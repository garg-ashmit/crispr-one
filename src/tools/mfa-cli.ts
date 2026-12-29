import pg from 'pg';
import { Redis } from 'ioredis';
import { hasSecondFactor, resetSecondFactors } from '../auth/mfa.js';

// Break-glass for the staff second factor. Runs with the migrate role (DATABASE_MIGRATE_URL), on the server, by the operator.
//   node dist/tools/mfa-cli.js status <email>     does the person have a second factor?
//   node dist/tools/mfa-cli.js reset <email>      remove their second factor and recovery codes (audited); they enrol anew at next sign-in
// With VALKEY_URL set (the compose file sets it), the person's portal sessions are ended too.
const [cmd, email] = process.argv.slice(2);
const url = process.env.DATABASE_MIGRATE_URL;
if (!url) {
  console.error('DATABASE_MIGRATE_URL is required');
  process.exit(2);
}
const pool = new pg.Pool({ connectionString: url, max: 1 });
pool.on('error', () => undefined);
try {
  if (cmd === 'status' && email) {
    const id = (await pool.query<{ id: string }>('SELECT id FROM users WHERE email = $1', [email.trim().toLowerCase()])).rows[0]?.id;
    console.log(id ? ((await hasSecondFactor(pool, id)) ? 'has a second factor' : 'no second factor') : 'no such account');
  } else if (cmd === 'reset' && email) {
    const id = await resetSecondFactors(pool, email, 'mfa-cli');
    if (!id) console.log('no such account');
    else {
      if (process.env.VALKEY_URL) {
        const v = new Redis(process.env.VALKEY_URL);
        v.on('error', () => undefined);
        for (const sid of await v.smembers(`portal:user:${id}`)) await v.del(`portal:session:${sid}`);
        await v.del(`portal:user:${id}`);
        v.disconnect();
      }
      console.log('second factor removed; the person enrols anew at their next sign-in');
    }
  } else {
    console.error('usage: mfa-cli status <email> | reset <email>');
    process.exitCode = 2;
  }
} catch (e) {
  console.error(`failed: ${(e as Error).message}`);
  process.exitCode = 1;
} finally {
  await pool.end();
}
