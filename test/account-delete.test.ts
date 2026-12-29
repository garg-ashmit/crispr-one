import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { Redis } from 'ioredis';
import type { Pool } from 'pg';
import { freshDb } from './helpers.js';
import { MemoryStore } from '../src/storage/store.js';
import { setPassword } from '../src/auth/credentials.js';
import { deleteAccount, LastAdminError, NoSuchAccountError, type DeleteDeps } from '../src/auth/account-delete.js';
import { createHold, heldAmount } from '../src/ledger/holds.js';
import { balance, write } from '../src/ledger/ledger.js';

let identity: Pool, ledger: Pool, valkey: Redis, store: MemoryStore, deps: DeleteDeps;
let dropI: () => Promise<void>, dropL: () => Promise<void>;
beforeAll(async () => {
  ({ pool: identity, drop: dropI } = await freshDb('identity'));
  ({ pool: ledger, drop: dropL } = await freshDb('ledger'));
  await ledger.query(`UPDATE settings SET value = 100000 WHERE key = 'daily_earn_cap'`);
  valkey = new Redis(process.env.TEST_VALKEY_URL ?? 'redis://localhost:63799/0');
  store = new MemoryStore();
  deps = { identity, ledger, valkey, store };
});
afterAll(async () => {
  valkey.disconnect();
  await dropI();
  await dropL();
});

/** A person with everything attached: password, authenticator, recovery codes, photo, sessions, grants, tokens and an open hold. */
async function fullPerson(roles = '{student}') {
  const email = `p.${randomUUID().slice(0, 8)}@example.edu`;
  const id = (await identity.query(`INSERT INTO users (display_name, email, roles, avatar_key) VALUES ('Aarav Test', $1, $2, $3) RETURNING id`, [email, roles, `test/crisper-one/${randomUUID()}`])).rows[0].id as string;
  const avatar = (await identity.query('SELECT avatar_key FROM users WHERE id = $1', [id])).rows[0].avatar_key as string;
  await store.put(avatar, Buffer.from('photo'), 'image/webp');
  await setPassword(identity, id, email, 'a long passphrase 2026');
  await identity.query(`INSERT INTO identities (user_id, provider, subject) VALUES ($1, 'google', $2)`, [id, `g-${randomUUID()}`]);
  const m = (await identity.query(`INSERT INTO mfa_credentials (user_id, kind, secret_enc, confirmed_at) VALUES ($1, 'totp', 'v1:x', now()) RETURNING id`, [id])).rows[0].id;
  await identity.query(`INSERT INTO recovery_codes (user_id, hash) VALUES ($1, 'h1'), ($1, 'h2')`, [id]);
  void m;
  const sid = randomUUID();
  await valkey.set(`portal:session:${sid}`, JSON.stringify({ sub: id }), 'EX', 600);
  await valkey.sadd(`portal:user:${id}`, sid);
  const gid = randomUUID();
  await valkey.set(`oidc:Session:${randomUUID()}`, JSON.stringify({ accountId: id }), 'EX', 600);
  await valkey.set(`oidc:Grant:${gid}`, JSON.stringify({ accountId: id }), 'EX', 600);
  await valkey.set(`oidc:RefreshToken:${gid}`, JSON.stringify({ accountId: id, grantId: gid }), 'EX', 600);
  await valkey.rpush(`oidc:grant:${gid}`, `oidc:RefreshToken:${gid}`);
  for (let i = 0; i < 10; i++) await write(ledger, { client: 'content-portal', idempotencyKey: randomUUID(), kind: 'earn', userId: id, reason: 'upload_approved' });
  const hold = await createHold(ledger, { client: 'rental-service', idempotencyKey: randomUUID(), userId: id, reason: 'hosting_rental', quantity: 5, reference: 'r' });
  return { id, email, avatar, sid, gid, holdId: hold.holdId };
}
const exists = async (id: string) => (await identity.query('SELECT 1 FROM users WHERE id = $1', [id])).rowCount === 1;

describe('deleting a person', () => {
  it('a dry run only shows what would go and changes nothing', async () => {
    const p = await fullPerson();
    const r = await deleteAccount(deps, p.email, { dryRun: true });
    expect(r).toMatchObject({ dryRun: true, userId: p.id, hasPhoto: true, identities: 2, secondFactors: 1, recoveryCodes: 2, portalSessions: 1, providerSessions: 1, grants: 1, openHolds: 1, ledgerRowsKept: 10 });
    expect(await exists(p.id)).toBe(true);
    expect(await store.get(p.avatar)).toBeTruthy();
    expect(await valkey.exists(`portal:session:${p.sid}`)).toBe(1);
  });

  it('removes name, address, photo, password, second factors, sessions and grants; the ledger stays under the old id; the other apps are told', async () => {
    const p = await fullPerson();
    const bystander = await fullPerson();
    const r = await deleteAccount(deps, p.email, { dryRun: false });
    expect(r.dryRun).toBe(false);
    // identity: nothing of the person is left
    expect(await exists(p.id)).toBe(false);
    for (const t of ['identities', 'mfa_credentials', 'recovery_codes', 'user_preferences']) expect((await identity.query(`SELECT 1 FROM ${t} WHERE user_id = $1`, [p.id])).rowCount, t).toBe(0);
    expect((await identity.query('SELECT 1 FROM users WHERE email = $1', [p.email])).rowCount).toBe(0);
    expect(await store.get(p.avatar)).toBeUndefined();
    // valkey: portal sessions, provider session, grant and its tokens
    expect(await valkey.exists(`portal:session:${p.sid}`, `portal:user:${p.id}`, `oidc:Grant:${p.gid}`, `oidc:RefreshToken:${p.gid}`, `oidc:grant:${p.gid}`)).toBe(0);
    // the audit log names only the random id
    const a = (await identity.query(`SELECT actor, target, detail::text AS d FROM audit_log WHERE action = 'account.deleted' AND target = $1`, [p.id])).rows;
    expect(a).toHaveLength(1);
    expect(a[0].d).not.toContain(p.email);
    // the ledger keeps every row under the old id (append-only); the open hold is released
    expect(await balance(ledger, p.id)).toBe(30);
    expect((await ledger.query('SELECT count(*) FROM transactions WHERE user_id = $1', [p.id])).rows[0].count).toBe('10');
    expect(await heldAmount(ledger, p.id)).toBe(0);
    expect((await ledger.query('SELECT status FROM holds WHERE id = $1', [p.holdId])).rows[0].status).toBe('released');
    // the event: contract envelope, routing key = type, only the id
    const ev = (await ledger.query(`SELECT type, aggregate_id, payload FROM outbox WHERE type = 'user.deleted' AND aggregate_id = $1`, [p.id])).rows;
    expect(ev).toHaveLength(1);
    expect(ev[0].payload).toMatchObject({ type: 'user.deleted', version: 1, producer: 'crisper-one', data: { user_id: p.id } });
    expect(Object.keys(ev[0].payload.data)).toEqual(['user_id']);
    expect(JSON.stringify(ev[0].payload)).not.toContain(p.email);
    // somebody else is untouched
    expect(await exists(bystander.id)).toBe(true);
    expect(await store.get(bystander.avatar)).toBeTruthy();
    expect(await valkey.exists(`portal:session:${bystander.sid}`, `oidc:Grant:${bystander.gid}`, `oidc:RefreshToken:${bystander.gid}`)).toBe(3);
    expect(await heldAmount(ledger, bystander.id)).toBe(5);
    // and the person cannot be found again
    await expect(deleteAccount(deps, p.email, { dryRun: false })).rejects.toBeInstanceOf(NoSuchAccountError);
  });

  it('protects the last administrator unless told otherwise', async () => {
    const a = await fullPerson('{admin}');
    // any other admins from this test file would make this pass trivially: make sure this one is alone
    await identity.query(`UPDATE users SET roles = '{student}' WHERE id <> $1 AND 'admin' = ANY(roles)`, [a.id]);
    await expect(deleteAccount(deps, a.email, { dryRun: false })).rejects.toBeInstanceOf(LastAdminError);
    expect(await exists(a.id)).toBe(true);
    const b = await fullPerson('{admin}');
    await expect(deleteAccount(deps, b.email, { dryRun: false })).resolves.toBeTruthy(); // there is another administrator
    await expect(deleteAccount(deps, a.email, { dryRun: false, evenLastAdmin: true })).resolves.toBeTruthy();
  });

  it('works without a photo and without anything else attached', async () => {
    const email = `bare.${randomUUID().slice(0, 6)}@example.edu`;
    const id = (await identity.query(`INSERT INTO users (display_name, email) VALUES ('Bare', $1) RETURNING id`, [email])).rows[0].id as string;
    const r = await deleteAccount(deps, email, { dryRun: false });
    expect(r).toMatchObject({ hasPhoto: false, identities: 0, secondFactors: 0, grants: 0, ledgerRowsKept: 0 });
    expect(await exists(id)).toBe(false);
  });
});
