import pg from 'pg';
import { loadConfig } from '../config.js';
import { S3Store } from '../storage/store.js';
import { backupPhotos, restorePhotos, verifyBackup } from './photos.js';

// Run inside the app image:  node dist/tools/photos-cli.js backup|verify|restore <dir>
const [cmd, dir] = process.argv.slice(2);
if (!cmd || !dir) {
  console.error('usage: photos-cli backup|verify|restore <dir>');
  process.exit(2);
}
if (cmd === 'verify') {
  const problems = await verifyBackup(dir);
  console.log(JSON.stringify({ ok: problems.length === 0, problems }));
  process.exit(problems.length ? 1 : 0);
}
const cfg = loadConfig();
if (!cfg.s3) {
  console.error('object storage is not configured (S3_ENDPOINT)');
  process.exit(2);
}
const store = new S3Store(cfg.s3);
if (cmd === 'backup') {
  const identity = new pg.Pool({ connectionString: cfg.databaseReadUrl, max: 1 });
  identity.on('error', (e) => console.error(`database pool: ${e.message}`));
  const r = await backupPhotos(identity, store, dir);
  await identity.end();
  console.log(JSON.stringify(r));
  process.exit(r.missing.length ? 1 : 0); // a photo the database points at but storage lacks is a problem worth a non-zero exit
}
if (cmd === 'restore') {
  console.log(JSON.stringify({ restored: await restorePhotos(store, dir) }));
  process.exit(0);
}
console.error(`unknown command ${cmd}`);
process.exit(2);
