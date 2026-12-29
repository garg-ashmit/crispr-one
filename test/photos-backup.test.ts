import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { Pool } from 'pg';
import { freshDb } from './helpers.js';
import { MemoryStore, objectKey } from '../src/storage/store.js';
import { backupPhotos, restorePhotos, verifyBackup } from '../src/tools/photos.js';

let identity: Pool, drop: () => Promise<void>;
beforeAll(async () => ({ pool: identity, drop } = await freshDb('identity')));
afterAll(async () => drop());

async function userWithPhoto(store: MemoryStore, bytes: Buffer): Promise<{ id: string; key: string }> {
  const key = objectKey('dev');
  await store.put(key, bytes, 'image/webp');
  const id = (await identity.query(`INSERT INTO users (display_name, email, avatar_key, avatar_updated_at) VALUES ('P', $1, $2, now()) RETURNING id`, [`${randomUUID()}@x.test`, key])).rows[0].id;
  return { id, key };
}

describe('profile photo backup and restore', () => {
  it('backs up every referenced photo with checksums, and a restore brings back exactly those objects', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'photos-'));
    const store = new MemoryStore();
    const a = await userWithPhoto(store, Buffer.from('photo-a'));
    const b = await userWithPhoto(store, Buffer.from('photo-b'));
    await identity.query(`INSERT INTO users (display_name, email) VALUES ('NoPhoto', $1)`, [`${randomUUID()}@x.test`]); // no photo: not part of the backup
    const r = await backupPhotos(identity, store, dir);
    expect(r).toEqual({ saved: 2, missing: [] });
    const manifest = JSON.parse(await readFile(path.join(dir, 'manifest.json'), 'utf8'));
    expect(manifest.entries.map((e: { key: string }) => e.key).sort()).toEqual([a.key, b.key].sort());
    expect(manifest.entries[0].sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(await verifyBackup(dir)).toEqual([]);
    // disaster: the storage loses everything, then restore
    const fresh = new MemoryStore();
    expect(await restorePhotos(fresh, dir)).toBe(2);
    expect((await fresh.get(a.key))?.body.toString()).toBe('photo-a');
    expect((await fresh.get(b.key))?.body.toString()).toBe('photo-b');
    await rm(dir, { recursive: true });
  });

  it('reports photos the database points at but storage no longer has', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'photos-'));
    const store = new MemoryStore();
    await identity.query('UPDATE users SET avatar_key = NULL, avatar_updated_at = NULL');
    const keep = await userWithPhoto(store, Buffer.from('kept'));
    const lost = await userWithPhoto(store, Buffer.from('lost'));
    store.objects.delete(lost.key);
    const r = await backupPhotos(identity, store, dir);
    expect(r.saved).toBe(1);
    expect(r.missing).toEqual([lost.key]);
    expect(keep.key).toBeTruthy();
    await rm(dir, { recursive: true });
  });

  it('refuses to restore a damaged or tampered backup and does not write anything', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'photos-'));
    const store = new MemoryStore();
    await identity.query('UPDATE users SET avatar_key = NULL, avatar_updated_at = NULL');
    const u = await userWithPhoto(store, Buffer.from('original'));
    await backupPhotos(identity, store, dir);
    await writeFile(path.join(dir, 'objects', u.key), 'tampered');
    expect((await verifyBackup(dir))[0]).toMatch(/checksum mismatch/);
    const target = new MemoryStore();
    await expect(restorePhotos(target, dir)).rejects.toThrow(/damaged/);
    expect(target.objects.size).toBe(0);
    await rm(path.join(dir, 'objects', u.key));
    expect((await verifyBackup(dir))[0]).toMatch(/missing file/);
    await rm(dir, { recursive: true });
  });

  it('a malicious key in a manifest cannot write outside the backup folder', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'photos-'));
    await writeFile(path.join(dir, 'manifest.json'), JSON.stringify({ entries: [{ user_id: 'x', key: '../../../etc/evil', sha256: 'a'.repeat(64), bytes: 1 }] }));
    expect((await verifyBackup(dir))[0]).toMatch(/missing file|unsafe/);
    await expect(restorePhotos(new MemoryStore(), dir)).rejects.toThrow();
    await rm(dir, { recursive: true });
  });
});
