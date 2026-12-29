import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { Pool } from 'pg';
import type { ObjectStore } from '../storage/store.js';

// Backup and restore of profile photos. The database dump only holds the KEYS of the photos; the pictures live in object storage, so
// they need their own copy. Source of truth for "which objects exist" is the database (users.avatar_key), not a bucket listing.

export interface ManifestEntry {
  user_id: string;
  key: string;
  sha256: string;
  bytes: number;
}
export interface BackupResult {
  saved: number;
  missing: string[];
}

const sha = (b: Buffer): string => createHash('sha256').update(b).digest('hex');
const safe = (dir: string, key: string): string => {
  const p = path.resolve(dir, 'objects', key);
  if (!p.startsWith(path.resolve(dir, 'objects') + path.sep)) throw new Error(`unsafe key ${key}`);
  return p;
};

/** Copies every referenced photo to `dir` and writes manifest.json (user id, key, sha-256, size). Reads each file back to verify it. */
export async function backupPhotos(identity: Pool, store: ObjectStore, dir: string): Promise<BackupResult> {
  const { rows } = await identity.query<{ id: string; avatar_key: string }>('SELECT id, avatar_key FROM users WHERE avatar_key IS NOT NULL ORDER BY id');
  const manifest: ManifestEntry[] = [];
  const missing: string[] = [];
  for (const r of rows) {
    const obj = await store.get(r.avatar_key);
    if (!obj) {
      missing.push(r.avatar_key);
      continue;
    }
    const file = safe(dir, r.avatar_key);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, obj.body, { mode: 0o600 });
    if (sha(await readFile(file)) !== sha(obj.body)) throw new Error(`verification failed for ${r.avatar_key}`);
    manifest.push({ user_id: r.id, key: r.avatar_key, sha256: sha(obj.body), bytes: obj.body.length });
  }
  await writeFile(path.join(dir, 'manifest.json'), JSON.stringify({ created_at: new Date().toISOString(), entries: manifest }, null, 1), { mode: 0o600 });
  return { saved: manifest.length, missing };
}

/** Checks every file against the manifest. Returns the problems found (empty = good). */
export async function verifyBackup(dir: string): Promise<string[]> {
  const problems: string[] = [];
  const { entries } = JSON.parse(await readFile(path.join(dir, 'manifest.json'), 'utf8')) as { entries: ManifestEntry[] };
  for (const e of entries) {
    try {
      const b = await readFile(safe(dir, e.key));
      if (b.length !== e.bytes || sha(b) !== e.sha256) problems.push(`checksum mismatch: ${e.key}`);
    } catch {
      problems.push(`missing file: ${e.key}`);
    }
  }
  return problems;
}

/** Puts the backed-up photos back under their original keys (the database already points at them). Refuses a damaged backup. */
export async function restorePhotos(store: ObjectStore, dir: string): Promise<number> {
  const problems = await verifyBackup(dir);
  if (problems.length) throw new Error(`backup is damaged: ${problems.slice(0, 3).join('; ')}`);
  const { entries } = JSON.parse(await readFile(path.join(dir, 'manifest.json'), 'utf8')) as { entries: ManifestEntry[] };
  for (const e of entries) await store.put(e.key, await readFile(safe(dir, e.key)), 'image/webp');
  return entries.length;
}
