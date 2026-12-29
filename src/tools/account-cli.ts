import pg from 'pg';
import { Redis } from 'ioredis';
import { loadConfig } from '../config.js';
import { S3Store } from '../storage/store.js';
import { announceDeleted, deleteAccount, EventNotQueuedError, LastAdminError, NoSuchAccountError } from '../auth/account-delete.js';

// Operator command, run inside the app image (deploy/account.sh):
//   node dist/tools/account-cli.js delete <email> [--yes] [--even-last-admin]    without --yes it only SHOWS what would be removed
//   node dist/tools/account-cli.js announce <user id>                           queue the user.deleted event again (only if the account is really gone)
const [cmd, who, ...flags] = process.argv.slice(2);
const cfg = loadConfig();
const identity = new pg.Pool({ connectionString: cfg.databaseUrl, max: 1 });
const ledger = new pg.Pool({ connectionString: cfg.ledgerDatabaseUrl, max: 1 });
identity.on('error', () => undefined);
ledger.on('error', () => undefined);
const valkey = new Redis(cfg.valkeyUrl);
valkey.on('error', () => undefined);
let code = 0;
try {
  if (cmd === 'delete' && who) {
    const yes = flags.includes('--yes');
    const r = await deleteAccount({ identity, ledger, valkey, store: cfg.s3 ? new S3Store(cfg.s3) : undefined }, who, { dryRun: !yes, evenLastAdmin: flags.includes('--even-last-admin') });
    console.log(yes ? 'DELETED' : 'DRY RUN: nothing was changed. This would remove:');
    console.log(`  account ${r.userId} (roles: ${r.roles.join(', ')}); sign-in methods ${r.identities}; authenticator ${r.secondFactors}, recovery codes ${r.recoveryCodes}; photo ${r.hasPhoto ? 'yes' : 'no'}`);
    console.log(`  portal sessions ${r.portalSessions}; provider sessions ${r.providerSessions}; grants (with their tokens) ${r.grants}; open holds released ${r.openHolds}`);
    console.log(`  KEPT: ${r.ledgerRowsKept} ledger transaction(s) under the id ${r.userId}, which then leads to nobody; the audit log (ids only).`);
    console.log(yes ? '  The user.deleted event is queued: the other apps delete theirs.' : '  Run again with --yes to do it.');
  } else if (cmd === 'announce' && who) {
    if (!/^[0-9a-f-]{36}$/i.test(who)) throw new Error('a user id (uuid) is required');
    if ((await identity.query('SELECT 1 FROM users WHERE id = $1', [who])).rows[0]) throw new Error('that account still exists: refusing to announce its deletion');
    await announceDeleted(ledger, who, true);
    console.log('user.deleted queued');
  } else {
    console.error('usage: account-cli delete <email> [--yes] [--even-last-admin] | announce <user id>');
    code = 2;
  }
} catch (e) {
  console.error(`${e instanceof NoSuchAccountError || e instanceof LastAdminError || e instanceof EventNotQueuedError ? 'REFUSED/INCOMPLETE' : 'failed'}: ${(e as Error).message}`);
  code = 1;
} finally {
  await Promise.all([identity.end(), ledger.end()]);
  valkey.disconnect();
}
process.exit(code);
