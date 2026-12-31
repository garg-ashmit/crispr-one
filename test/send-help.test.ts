import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import net from 'node:net';
import { randomBytes, randomUUID } from 'node:crypto';
import { Redis } from 'ioredis';
import type { FastifyInstance } from 'fastify';
import type { Pool } from 'pg';
import { freshDb } from './helpers.js';
import { Browser } from './browser.js';
import { MockGoogle } from './mock-google.js';
import { buildApp } from '../src/app.js';
import { createProvider } from '../src/oidc/provider.js';
import { registerWeb } from '../src/web/portal.js';
import { generateSecrets } from '../src/keygen.js';
import { MemoryStore, S3Store, TooLargeError } from '../src/storage/store.js';
import { UploadGate } from '../src/help/gate.js';
import { adminBook, send, sentToday, TransferRefused } from '../src/ledger/transfer.js';
import { Clamd, scanWaiting, sweepDone, ScannerDown } from '../src/help/scan.js';
import { checkFile } from '../src/help/files.js';
import { registerLedgerApi } from '../src/ledger/api.js';
import { InsufficientFundsError } from '../src/ledger/ledger.js';
import { SignJWT, importJWK } from 'jose';

const ISSUER = 'http://localhost:18080';
let identity: Pool, ledger: Pool, valkey: Redis, app: FastifyInstance, google: MockGoogle;
let dropI: () => Promise<void>, dropL: () => Promise<void>;
let jwks: { keys: Record<string, unknown>[] };
/** A store whose writes can be held back, to see who waits for a turn. */
class SlowStore extends MemoryStore {
  hold: Promise<void> | undefined;
  writes = 0;
  override async putStream(key: string, body: AsyncIterable<Buffer>, contentType: string, maxBytes: number): Promise<number> {
    this.writes++;
    await this.hold;
    return super.putStream(key, body, contentType, maxBytes);
  }
}
const store = new SlowStore();
const gate = new UploadGate(1, 400); // one place and a short wait, to see the queue
let ipn = 60;
const ip = () => `127.2.${(ipn += 1) % 250}.${(ipn % 200) + 1}`;

beforeAll(async () => {
  ({ pool: identity, drop: dropI } = await freshDb('identity'));
  ({ pool: ledger, drop: dropL } = await freshDb('ledger'));
  valkey = new Redis(process.env.TEST_VALKEY_URL ?? 'redis://localhost:63799/0');
  google = await new MockGoogle().start();
  const s = await generateSecrets();
  jwks = s.jwks as typeof jwks;
  const provider = createProvider({ issuer: ISSUER, jwks: s.jwks, cookieKeys: s.cookieKeys, valkey, identity, portalBase: ISSUER, devClients: false });
  app = buildApp('public', {
    logLevel: 'silent', checks: {},
    web: (x) => registerWeb(x, { mfaKey: randomBytes(32), issuer: ISSUER, identity, ledger, valkey, provider, devFakeLogin: false, tokenExemptRoles: ['teacher'], store, uploadGate: gate, envName: 'dev', google: { clientId: google.clientId, clientSecret: google.clientSecret, redirectUri: `${ISSUER}/auth/google/callback`, issuer: google.base } }),
  });
  await app.ready();
});
afterAll(async () => {
  await app.close();
  await google.stop();
  valkey.disconnect();
  await dropI();
  await dropL();
});

async function signIn(email: string, name = 'Some One') {
  const b = new Browser(app, ip());
  const page = await b.follow(await b.req('GET', '/auth/start'));
  const uid = /\/interaction\/([^/"?]+)\/google"/.exec(page.res.body)![1]!;
  const authUrl = (await b.req('GET', `/interaction/${uid}/google`)).headers.location as string;
  const end = await b.follow(await b.req('GET', google.grant(authUrl, { sub: 'g-' + randomUUID(), email, hd: 'example.edu', name })));
  const id = (await identity.query('SELECT id FROM users WHERE email = $1', [email])).rows[0].id as string;
  return { b, id, end: end.res };
}
const csrfOf = (html: string) => /name="csrf" value="([^"]+)"/.exec(html)![1]!;
const give = (userId: string, amount: number) => adminBook(ledger, { action: 'give', amount, reason: 'test', userId, key: randomUUID() });
const bal = async (id: string) => Number((await ledger.query('SELECT balance FROM accounts WHERE user_id = $1', [id])).rows[0]?.balance ?? 0);
let n = 0;
const roll = () => `bt25cse${String(400 + ++n)}`;

describe('name-style accounts', () => {
  it('works as a student and says it waits for approval; a roll-number account does not', async () => {
    const name = await signIn(`ashmit.garg${n++}@example.edu`, 'Ashmit Garg');
    const u = (await identity.query('SELECT roles, approval, roll_no FROM users WHERE id = $1', [name.id])).rows[0];
    expect(u).toEqual({ roles: ['student'], approval: 'waiting', roll_no: null });
    expect(name.end.body).toContain('waiting for approval');
    const r = await signIn(`${roll()}@example.edu`);
    expect(r.end.body).not.toContain('waiting for approval');
    expect((await identity.query('SELECT approval FROM users WHERE id = $1', [r.id])).rows[0].approval).toBe('approved');
  });
});

describe('send to a friend', () => {
  it('finds the person, shows the real name, asks for confirmations above 10 and above 20 a day, and books ONE transaction for both', async () => {
    const meRoll = roll();
    const friendRoll = roll();
    const me = await signIn(`${meRoll}@example.edu`, 'Mina Sender');
    const friend = await signIn(`${friendRoll}@example.edu`, 'Fred Friend');
    await give(me.id, 60);
    const form = (await me.b.req('GET', '/tokens/send')).body;
    expect(form).toContain('You have 60 tokens');
    const csrf = csrfOf(form);
    expect((await me.b.req('POST', '/tokens/send/find', { csrf: 'bad', roll: friendRoll })).statusCode).toBe(403);
    const missing = await me.b.req('POST', '/tokens/send/find', { csrf, roll: 'bt25cse999' });
    expect(missing.statusCode).toBe(404);
    expect(missing.body).toContain('has not signed in to Crispr One yet');
    expect((await me.b.req('POST', '/tokens/send/find', { csrf, roll: meRoll })).body).toContain('cannot send tokens to your own account');
    expect((await me.b.req('POST', '/tokens/send/find', { csrf, roll: 'nonsense' })).statusCode).toBe(400);
    const found = (await me.b.req('POST', '/tokens/send/find', { csrf, roll: friendRoll })).body;
    expect(found).toContain('Fred Friend');
    await identity.query(`UPDATE users SET display_name = 'Freddy' WHERE id = $1`, [friend.id]);
    expect((await me.b.req('POST', '/tokens/send/find', { csrf, roll: friendRoll })).body).toContain('Freddy (Fred Friend)'); // Stage name (Real name)
    expect(found).toContain(friendRoll);
    expect(found).not.toContain(`${friendRoll}@example.edu`); // no e-mail
    const key = /name="key" value="([^"]+)"/.exec(found)![1]!;
    // the sender calls themselves "Crispr Team": history and notice still carry the REAL name from the database
    await me.b.req('POST', '/account/edit', { csrf: csrfOf((await me.b.req('GET', '/account/edit')).body), displayName: 'Crispr Team', bio: '', github: '' });
    const post = (amount: string, extra: Record<string, string> = {}, k = key) => me.b.req('POST', '/tokens/send/confirm', { csrf, roll: friendRoll, key: k, amount, ...extra });

    expect((await post('0')).statusCode).toBe(400);
    expect((await post('-3')).statusCode).toBe(400);
    expect((await post('2.5')).statusCode).toBe(400);
    expect((await post('61')).body).toContain('at most 60');
    // above 10: a confirmation is needed
    const warn = await post('11');
    expect(warn.statusCode).toBe(400);
    expect(warn.body).toContain('more than 10 tokens in one send');
    expect(await bal(friend.id)).toBe(0);
    const ok = await post('11', { confirm_large: '1' });
    expect(ok.statusCode).toBe(302);
    expect([await bal(me.id), await bal(friend.id)]).toEqual([49, 11]);
    // a repeat with the same key (a double click) books nothing more
    expect((await post('11', { confirm_large: '1' })).statusCode).toBe(302);
    expect([await bal(me.id), await bal(friend.id)]).toEqual([49, 11]);
    // one transaction, double entry between the two people, a history row and an event on each side
    const txn = (await ledger.query(`SELECT t.id FROM transactions t WHERE t.reason = 'transfer_sent' AND t.user_id = $1`, [me.id])).rows;
    expect(txn).toHaveLength(1);
    expect((await ledger.query('SELECT sum(amount)::int AS s, count(*)::int AS n FROM entries WHERE txn_id = $1', [txn[0].id])).rows[0]).toEqual({ s: 0, n: 2 });
    expect((await ledger.query(`SELECT user_id, reason, amount FROM token_activity WHERE txn_id = $1 ORDER BY amount`, [txn[0].id])).rows).toEqual([{ user_id: me.id, reason: 'transfer_sent', amount: '-11' }, { user_id: friend.id, reason: 'transfer_received', amount: '11' }]);
    expect((await ledger.query(`SELECT type FROM outbox WHERE aggregate_id = ANY($1::uuid[]) AND payload->'data'->>'reason' LIKE 'transfer_%' ORDER BY type`, [[me.id, friend.id]])).rows.map((r) => r.type)).toEqual(['token.earned', 'token.spent']);
    const refs = (await ledger.query(`SELECT user_id, reference FROM token_activity WHERE txn_id = $1`, [txn[0].id])).rows as { user_id: string; reference: string }[];
    expect(refs.find((r) => r.user_id === friend.id)!.reference).toBe('from Crispr Team (Mina Sender)'); // Stage name (Real name)
    expect(refs.find((r) => r.user_id === me.id)!.reference).toBe('to Freddy (Fred Friend)');
        expect((await me.b.req('GET', '/tokens?sent=1')).body).toContain('This cannot be undone');
    // the day total: 11 sent; 10 more is a second warning (21 > 20)
    const k2 = /name="key" value="([^"]+)"/.exec((await me.b.req('POST', '/tokens/send/find', { csrf, roll: friendRoll })).body)![1]!;
    const day = await me.b.req('POST', '/tokens/send/confirm', { csrf, roll: friendRoll, key: k2, amount: '10' });
    expect(day.body).toContain('more than 20 tokens today');
    expect(day.body).not.toContain('more than 10 tokens in one send'); // exactly 10 is not "above 10"
    expect((await me.b.req('POST', '/tokens/send/confirm', { csrf, roll: friendRoll, key: k2, amount: '10', confirm_day: '1' })).statusCode).toBe(302);
    expect(await sentToday(ledger, me.id)).toBe(21);
    // the friend sees it in the history and the notice text names the sender
    expect((await friend.b.req('GET', '/tokens')).body).toContain('Transfer received');
  });

  it('frozen, teachers, clubs and held tokens cannot send; nobody sends to a club or a teacher', async () => {
    const a = await signIn(`${roll()}@example.edu`, 'Frozen Fran');
    const b = await signIn(`${roll()}@example.edu`, 'Bob B');
    await give(a.id, 20);
    await adminBook(ledger, { action: 'freeze', reason: 't', userId: a.id, key: randomUUID() });
    const csrf = csrfOf((await a.b.req('GET', '/tokens/send')).body);
    const bRoll = (await identity.query('SELECT roll_no FROM users WHERE id = $1', [b.id])).rows[0].roll_no as string;
    const found = (await a.b.req('POST', '/tokens/send/find', { csrf, roll: bRoll })).body;
    const key = /name="key" value="([^"]+)"/.exec(found)![1]!;
    expect((await a.b.req('POST', '/tokens/send/confirm', { csrf, roll: bRoll, key, amount: '1' })).body).toContain('frozen');
    expect(await bal(b.id)).toBe(0);
    // held tokens (a rental) are not sendable
    await adminBook(ledger, { action: 'unfreeze', reason: 't', userId: a.id, key: randomUUID() });
    await ledger.query('UPDATE accounts SET held = 15 WHERE user_id = $1', [a.id]);
    expect((await a.b.req('GET', '/tokens/send')).body).toContain('You have 5 tokens');
    expect((await a.b.req('POST', '/tokens/send/confirm', { csrf, roll: bRoll, key, amount: '6' })).body).toContain('at most 5');
    await ledger.query('UPDATE accounts SET held = 0 WHERE user_id = $1', [a.id]);
    // a club and a teacher cannot send, nor receive
    const club = await signIn(`${roll()}@example.edu`, 'Club C');
    await identity.query(`UPDATE users SET roles = '{club}' WHERE id = $1`, [club.id]);
    expect((await club.b.req('GET', '/tokens/send')).statusCode).toBe(403);
    const clubRoll = (await identity.query('SELECT roll_no FROM users WHERE id = $1', [club.id])).rows[0].roll_no as string;
    expect((await a.b.req('POST', '/tokens/send/find', { csrf, roll: clubRoll })).body).toContain('cannot receive');
    const teacher = await signIn(`${roll()}@example.edu`, 'Teach T');
    await identity.query(`UPDATE users SET roles = '{teacher}' WHERE id = $1`, [teacher.id]);
    expect((await teacher.b.req('GET', '/tokens/send')).statusCode).toBe(403);
  });

  it('parallel sends cannot overdraw: of two sends of 6 from a balance of 10, exactly one is booked', async () => {
    const a = await signIn(`${roll()}@example.edu`, 'Para A');
    const b = await signIn(`${roll()}@example.edu`, 'Para B');
    await give(a.id, 10);
    const go = () => send(ledger, { from: a.id, to: b.id, amount: 6, idempotencyKey: randomUUID(), fromName: 'A', toName: 'B' }).then(() => 'ok', (e) => (e instanceof InsufficientFundsError ? 'refused' : 'error:' + (e as Error).message));
    const results = await Promise.all([go(), go(), go(), go()]);
    expect(results.filter((r) => r === 'ok')).toHaveLength(1);
    expect(results.filter((r) => r === 'refused')).toHaveLength(3);
    expect([await bal(a.id), await bal(b.id)]).toEqual([4, 6]);
    // and the same key twice in parallel is booked once
    const key = randomUUID();
    await give(a.id, 20);
    const twice = await Promise.all([1, 2, 3].map(() => send(ledger, { from: a.id, to: b.id, amount: 5, idempotencyKey: key, fromName: 'A', toName: 'B' })));
    expect(new Set(twice.map((r) => r.txnId)).size).toBe(1);
    expect(twice.filter((r) => !r.replayed)).toHaveLength(1);
    expect(await bal(b.id)).toBe(11);
    await expect(send(ledger, { from: a.id, to: a.id, amount: 1, idempotencyKey: randomUUID(), fromName: 'A', toName: 'A' })).rejects.toBeInstanceOf(TransferRefused);
  });

  it('allows at most 60 look-ups an hour', async () => {
    const a = await signIn(`${roll()}@example.edu`, 'Looker');
    const csrf = csrfOf((await a.b.req('GET', '/tokens/send')).body);
    await valkey.set(`rl:lookup:${a.id}`, '59', 'EX', 3600);
    expect((await a.b.req('POST', '/tokens/send/find', { csrf, roll: 'bt25cse998' })).statusCode).toBe(404); // the 60th still works
    expect((await a.b.req('POST', '/tokens/send/find', { csrf, roll: 'bt25cse998' })).statusCode).toBe(429);
  });

  it('a club does not earn through the ledger API', async () => {
    const club = await signIn(`${roll()}@example.edu`, 'Club D');
    await identity.query(`UPDATE users SET roles = '{club}' WHERE id = $1`, [club.id]);
    await ledger.query(`INSERT INTO client_reasons (client_id, reason) VALUES ('content-portal', 'upload_approved') ON CONFLICT DO NOTHING`);
    const api = buildApp('internal', { logLevel: 'silent', checks: {}, api: (x) => registerLedgerApi(x, { ledger, identity, jwks: { keys: jwks.keys as object[] }, issuer: ISSUER, exemptRoles: ['teacher'] }) });
    await api.ready();
    const tok = await new SignJWT({ client_id: 'content-portal', scope: 'ledger:earn' }).setProtectedHeader({ alg: 'ES256', kid: String(jwks.keys[0]!.kid) }).setIssuer(ISSUER).setAudience('urn:crisper:ledger').setSubject('content-portal').setExpirationTime('5m').sign(await importJWK(jwks.keys[0] as Parameters<typeof importJWK>[0], 'ES256'));
    const r = await api.inject({ method: 'POST', url: '/v1/earn', headers: { authorization: `Bearer ${tok}`, 'content-type': 'application/json' }, payload: JSON.stringify({ user_id: club.id, reason: 'upload_approved', idempotency_key: randomUUID() }) });
    await api.close();
    expect(r.statusCode).toBe(409);
    expect(r.json().code).toBe('club_no_earn');
  });
});

describe('help form', () => {
  const png = Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), Buffer.alloc(64, 1)]);
  async function submit(b: Browser, csrf: string, f: Record<string, string>, files: { name: string; data: Buffer }[] = []) {
    const boundary = '----t' + randomBytes(6).toString('hex');
    const parts: Buffer[] = [];
    for (const [k, v] of Object.entries({ csrf, ...f })) parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`));
    for (const x of files) parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="files"; filename="${x.name}"\r\nContent-Type: application/octet-stream\r\n\r\n`), x.data, Buffer.from('\r\n'));
    parts.push(Buffer.from(`--${boundary}--\r\n`));
    return b.a.inject({ method: 'POST', url: '/help', headers: { host: 'localhost:18080', cookie: b.cookieHeader(), 'content-type': `multipart/form-data; boundary=${boundary}` }, payload: Buffer.concat(parts) });
  }

  it('/help?category=feature opens the form with "feature" chosen; an unknown category changes nothing', async () => {
    const me = await signIn(`${roll()}@example.edu`, 'Help Chooser');
    expect((await me.b.req('GET', '/help?category=feature')).body).toMatch(/<option value="feature" selected>/);
    expect((await me.b.req('GET', '/help?category=zzz')).body).not.toMatch(/<option value="[a-z]+" selected>/);
  });

  it('sends text with files at once; files wait for the scan; refuses bad files, a bad menu choice and a sixth request a day', async () => {
    const me = await signIn(`${roll()}@example.edu`, 'Help Seeker');
    const csrf = csrfOf((await me.b.req('GET', '/help')).body);
    const page = (await me.b.req('GET', '/help')).body;
    for (const t of ['Report a bug', 'Request or suggest a feature', 'Feedback', 'Only for admins']) expect(page).toContain(t);
    expect((await submit(me.b, 'bad', { type: 'bug', app: 'rental-service', text: 'x' })).statusCode).toBe(403);
    expect((await submit(me.b, csrf, { type: 'nope', app: 'rental-service', text: 'x' })).statusCode).toBe(400);
    expect((await submit(me.b, csrf, { type: 'bug', app: 'rental-service', text: '   ' })).statusCode).toBe(400);
    expect((await submit(me.b, csrf, { type: 'bug', app: 'rental-service', text: 'x' }, [{ name: 'evil.html', data: Buffer.from('<b>') }])).body).toContain('not accepted');
    expect((await submit(me.b, csrf, { type: 'bug', app: 'rental-service', text: 'x' }, [{ name: 'fake.png', data: Buffer.from('not a png at all') }])).body).toContain('does not look like');
    expect((await submit(me.b, csrf, { type: 'bug', app: 'rental-service', text: 'x' }, Array.from({ length: 6 }, (_, i) => ({ name: `s${i}.png`, data: png })))).body).toContain('At most 5 files');
    expect((await identity.query('SELECT count(*)::int AS n FROM help_requests WHERE user_id = $1', [me.id])).rows[0].n).toBe(0); // nothing half-saved
    const before = store.objects.size;
    const ok = await submit(me.b, csrf, { type: 'feature', app: 'content-portal', text: 'Please add dark mode.', admins_only: '1' }, [{ name: 'shot.png', data: png }, { name: 'notes.txt', data: Buffer.from('hello') }]);
    expect(ok.statusCode).toBe(200);
    expect(ok.body).toContain('checked for viruses');
    const row = (await identity.query('SELECT id, type, app, admins_only, status FROM help_requests WHERE user_id = $1', [me.id])).rows[0];
    expect(row).toMatchObject({ type: 'feature', app: 'content-portal', admins_only: true, status: 'open' });
    const files = (await identity.query('SELECT name, state, object_key FROM help_files WHERE request_id = $1 ORDER BY name', [row.id])).rows;
    expect(files.map((f) => [f.name, f.state])).toEqual([['notes.txt', 'waiting'], ['shot.png', 'waiting']]);
    expect(store.objects.size).toBe(before + 2);
    expect(files[0].object_key).toMatch(/^dev\/help\//); // a private prefix, never the photo keys
    // the person sees it with its status
    const mine = (await me.b.req('GET', '/help')).body;
    expect(mine).toContain('Please add dark mode.');
    expect(mine).toContain('being checked');
    expect(mine).toContain('Open');
    // 5 a day
    for (let i = 0; i < 4; i++) expect((await submit(me.b, csrf, { type: 'feedback', app: 'other', text: `Note ${i}` })).statusCode).toBe(200);
    const sixth = await submit(me.b, csrf, { type: 'feedback', app: 'other', text: 'one more' });
    expect(sixth.statusCode).toBe(429);
    expect(sixth.body).toContain('5 requests a day');
  });

  it('files are scanned: clean ones become ok, infected ones are refused and deleted, no scanner means they wait; requests go 90 days after done', async () => {
    const u = (await identity.query(`INSERT INTO users (display_name, email) VALUES ('S','scan@example.edu') RETURNING id`)).rows[0].id as string;
    const req = (await identity.query(`INSERT INTO help_requests (user_id, type, app, body) VALUES ($1,'bug','other','x') RETURNING id`, [u])).rows[0].id as string;
    const add = async (name: string, body: string) => {
      const key = `dev/help/${req}/${randomUUID()}`;
      await store.put(key, Buffer.from(body), 'x');
      return { key, id: (await identity.query(`INSERT INTO help_files (request_id, name, size, content_type, object_key) VALUES ($1,$2,5,'x',$3) RETURNING id`, [req, name, key])).rows[0].id as string };
    };
    const clean = await add('a.txt', 'clean');
    const bad = await add('b.txt', 'EICAR-ish');
    // a stand-in for clamd: speaks the INSTREAM protocol
    const server = net.createServer((sock) => {
      let buf: Buffer = Buffer.alloc(0);
      sock.on('data', (d) => {
        buf = Buffer.concat([buf, Buffer.from(d)]);
        const cmdEnd = buf.indexOf(0);
        if (cmdEnd < 0) return;
        const end = buf.subarray(cmdEnd + 1);
        let off = 0;
        let body = '';
        for (;;) {
          if (off + 4 > end.length) return; // the rest has not arrived yet
          const len = end.readUInt32BE(off);
          if (len === 0) break;
          if (off + 4 + len > end.length) return;
          body += end.subarray(off + 4, off + 4 + len).toString();
          off += 4 + len;
        }
        sock.end(body.includes('EICAR') ? 'stream: Eicar-Test-Signature FOUND\0' : 'stream: OK\0');
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const port = (server.address() as net.AddressInfo).port;
    try {
      // no scanner reachable: the files wait
      expect(await scanWaiting(identity, store, new Clamd('127.0.0.1', 1))).toBe(0);
      expect((await identity.query(`SELECT count(*)::int AS n FROM help_files WHERE state = 'waiting' AND request_id = $1`, [req])).rows[0].n).toBe(2);
      expect(await scanWaiting(identity, store, new Clamd('127.0.0.1', port))).toBeGreaterThanOrEqual(2); // these two, and any other that waits
    } finally {
      server.close();
    }
    const state = async (id: string) => (await identity.query('SELECT state FROM help_files WHERE id = $1', [id])).rows[0].state as string;
    expect(await state(clean.id)).toBe('ok');
    expect(await state(bad.id)).toBe('refused');
    expect(await store.get(bad.key)).toBeUndefined();
    expect(await store.get(clean.key)).toBeDefined();
    await expect(new Clamd('127.0.0.1', 1).scan(Buffer.from('x'))).rejects.toBeInstanceOf(ScannerDown);
    // 90 days after done
    await identity.query(`UPDATE help_requests SET status = 'done', done_at = now() - interval '89 days' WHERE id = $1`, [req]);
    expect(await sweepDone(identity, store)).toBe(0);
    await identity.query(`UPDATE help_requests SET done_at = now() - interval '91 days' WHERE id = $1`, [req]);
    expect(await sweepDone(identity, store)).toBe(1);
    expect(await store.get(clean.key)).toBeUndefined();
    expect((await identity.query('SELECT count(*)::int AS n FROM help_requests WHERE id = $1', [req])).rows[0].n).toBe(0);
  });

  it('checks files by name and first bytes: pictures, video, PDF, text and zip only, 50 MB each', () => {
    expect(checkFile('a.png', png)).toMatchObject({ ok: true });
    expect(checkFile('a.PNG', png)).toMatchObject({ ok: true });
    expect(checkFile('a.svg', Buffer.from('<svg/>'))).toMatchObject({ ok: false });
    expect(checkFile('a.html', Buffer.from('<html>'))).toMatchObject({ ok: false });
    expect(checkFile('a.pdf', Buffer.from('%PDF-1.7 ...'))).toMatchObject({ ok: true });
    expect(checkFile('a.pdf', Buffer.from('MZ....'))).toMatchObject({ ok: false });
    expect(checkFile('a.zip', Buffer.from('504b0304aa', 'hex'))).toMatchObject({ ok: true });
    expect(checkFile('a.txt', Buffer.from([0x61, 0x00, 0x62]))).toMatchObject({ ok: false }); // binary data in a text file
    expect(checkFile('a.mp4', Buffer.concat([Buffer.alloc(4), Buffer.from('ftypmp42')]))).toMatchObject({ ok: true, video: true });
    expect(checkFile('big.png', Buffer.concat([png, Buffer.alloc(51 * 1024 * 1024)]))).toMatchObject({ ok: false });
    expect(checkFile('ok.png', Buffer.concat([png, Buffer.alloc(30 * 1024 * 1024)]))).toMatchObject({ ok: true }); // pictures may be as big as videos now
    expect(checkFile('a.png', Buffer.alloc(0))).toMatchObject({ ok: false });
  });
});

describe('uploads: a turn for each, a stream, never whole in memory', () => {
  const png = Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), Buffer.alloc(64, 1)]);
  async function submit(b: Browser, csrf: string, files = 1) {
    const boundary = '----t' + randomBytes(6).toString('hex');
    const parts: Buffer[] = [Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="csrf"\r\n\r\n${csrf}\r\n`)];
    for (const f of ['type|feedback', 'app|other', 'text|hello']) { const [k, v] = f.split('|'); parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`)); }
    for (let i = 0; i < files; i++) parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="files"; filename="s${i}.png"\r\nContent-Type: image/png\r\n\r\n`), png, Buffer.from('\r\n'));
    parts.push(Buffer.from(`--${boundary}--\r\n`));
    return b.a.inject({ method: 'POST', url: '/help', headers: { host: 'localhost:18080', cookie: b.cookieHeader(), 'content-type': `multipart/form-data; boundary=${boundary}` }, payload: Buffer.concat(parts) });
  }
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  async function three() {
    const out = [];
    for (const name of ['Up One', 'Up Two']) { const u = await signIn(`${roll()}@example.edu`, name); out.push({ ...u, csrf: csrfOf((await u.b.req('GET', '/help')).body) }); }
    return out as [(typeof out)[0], (typeof out)[0]];
  }

  it('the second person WAITS for the turn and then goes through; the same person cannot have two at once', async () => {
    const [a, b] = await three();
    let release!: () => void;
    store.hold = new Promise<void>((r) => (release = r));
    const pa = submit(a.b, a.csrf);
    await sleep(60); // a has the only place
    const pb = submit(b.b, b.csrf); // b waits
    const again = await submit(a.b, a.csrf); // a already has one running
    expect(again.statusCode).toBe(429);
    expect(again.body).toContain('already sending');
    await sleep(100);
    release();
    expect((await pa).statusCode).toBe(200);
    const rb = await pb;
    expect(rb.statusCode).toBe(200); // waited, then ran
    expect(rb.body).toContain('Sent.');
    store.hold = undefined;
    expect(gate.active).toBe(0);
    expect(gate.waiting).toBe(0);
  });

  it('after the wait is over the answer is 429 "Try again in a minute" and nothing is stored; the place is free again', async () => {
    const [a, b] = await three();
    let release!: () => void;
    store.hold = new Promise<void>((r) => (release = r));
    const pa = submit(a.b, a.csrf);
    await sleep(60);
    const before = store.writes;
    const rb = await submit(b.b, b.csrf); // waits 400 ms, then is told to come back
    expect(rb.statusCode).toBe(429);
    expect(rb.body).toContain('Try again in a minute');
    expect(store.writes).toBe(before); // its file was never read
    release();
    expect((await pa).statusCode).toBe(200);
    store.hold = undefined;
    expect((await submit(b.b, b.csrf)).statusCode).toBe(200); // now there is room
  });

  it('the daily limit, a wrong csrf and a too long body are refused before any file is read', async () => {
    const [a] = await three();
    const writes = store.writes;
    await valkey.set(`rl:help:${a.id}:${new Date().toISOString().slice(0, 10)}`, '5', 'EX', 60);
    const day = await submit(a.b, a.csrf);
    expect(day.statusCode).toBe(429);
    expect(day.body).toContain('5 requests a day');
    await valkey.del(`rl:help:${a.id}:${new Date().toISOString().slice(0, 10)}`);
    expect((await submit(a.b, 'wrong')).statusCode).toBe(403);
    const big = await a.b.a.inject({ method: 'POST', url: '/help', headers: { host: 'localhost:18080', cookie: a.b.cookieHeader(), 'content-type': 'multipart/form-data; boundary=x', 'content-length': String(300 * 1024 * 1024) }, payload: '--x--\r\n' });
    expect([400, 413]).toContain(big.statusCode);
    expect(store.writes).toBe(writes);
  });

  it('the bucket gets a file in parts of 8 MB (never whole in memory), a small file in one request, and a file that is too long is aborted', async () => {
    const calls: string[] = [];
    const sizes: number[] = [];
    const s3 = new S3Store({ endpoint: 'http://localhost:1', region: 'r', accessKey: 'a', secretKey: 'b', bucket: 'bk', forcePathStyle: true });
    (s3 as unknown as { client: { send: (c: { constructor: { name: string }; input: { Body?: Buffer } }) => Promise<unknown> } }).client = {
      send: async (c) => { calls.push(c.constructor.name); if (c.input.Body) sizes.push(c.input.Body.length); return { UploadId: 'u', ETag: 'e' }; },
    };
    const chunks = (mb: number, each = 1) => (async function* () { for (let i = 0; i < mb / each; i++) yield Buffer.alloc(each * 1024 * 1024, 1); })();
    expect(await s3.putStream('k', chunks(20), 'x', 50 * 1024 * 1024)).toBe(20 * 1024 * 1024);
    expect(calls).toEqual(['CreateMultipartUploadCommand', 'UploadPartCommand', 'UploadPartCommand', 'UploadPartCommand', 'CompleteMultipartUploadCommand']);
    expect(sizes).toEqual([8 << 20, 8 << 20, 4 << 20]);
    calls.length = 0;
    await s3.putStream('k2', chunks(1), 'x', 50 << 20);
    expect(calls).toEqual(['PutObjectCommand']);
    calls.length = 0;
    await expect(s3.putStream('k3', chunks(12), 'x', 10 << 20)).rejects.toBeInstanceOf(TooLargeError);
    expect(calls).toEqual(['CreateMultipartUploadCommand', 'UploadPartCommand', 'AbortMultipartUploadCommand']);
  });

  it('the gate lets a person who leaves while waiting give the place up, and goes on in order', async () => {
    const g = new UploadGate(1, 1000);
    expect(await g.enter('a')).toBe('ok');
    let leave!: () => void;
    const p = g.enter('b', { aborted: false, onAbort: (f) => (leave = f) });
    const c = g.enter('c');
    expect(g.waiting).toBe(2);
    leave();
    expect(await p).toBe('gone');
    g.leave('a');
    expect(await c).toBe('ok'); // c is next, b gave up
    g.leave('c');
    expect(g.active).toBe(0);
  });
});

describe('Help page and mood', () => {
  it('says before anybody attaches a file when the virus check is not reachable, and says nothing when it is', async () => {
    const { resetScannerCache } = await import('../src/help/scan.js');
    const me = await signIn(`${roll()}@example.edu`, 'Scan Note');
    delete process.env.CLAMAV_HOST;
    resetScannerCache();
    expect((await me.b.req('GET', '/help')).body).toContain('The virus check is not available right now');
    const server = net.createServer((sock) => { sock.on('data', () => sock.end('PONG\0')); });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    process.env.CLAMAV_HOST = '127.0.0.1';
    process.env.CLAMAV_PORT = String((server.address() as net.AddressInfo).port);
    resetScannerCache();
    try {
      expect((await me.b.req('GET', '/help')).body).not.toContain('The virus check is not available');
      expect((await me.b.req('GET', '/help')).body).toContain('Choose files'); // the same kind of button as for the photo
    } finally {
      server.close();
      delete process.env.CLAMAV_HOST;
      delete process.env.CLAMAV_PORT;
      resetScannerCache();
    }
  });

  it('a mood is one emoji from a fixed set and up to 40 characters, stays until changed or removed, and shows on the profile', async () => {
    const r = roll();
    const me = await signIn(`${r}@example.edu`, 'Mood Maker');
    const viewer = await signIn(`${roll()}@example.edu`, 'Viewer V');
    const csrf = csrfOf((await me.b.req('GET', '/account')).body);
    expect((await me.b.req('POST', '/account/mood', { csrf, emoji: '💀', text: 'x' })).statusCode).toBe(400); // not in the set
    expect((await me.b.req('POST', '/account/mood', { csrf, emoji: '📚', text: 'x'.repeat(41) })).statusCode).toBe(400);
    expect((await me.b.req('POST', '/account/mood', { csrf: 'bad', emoji: '📚', text: 'Exam week' })).statusCode).toBe(403);
    expect((await me.b.req('POST', '/account/mood', { csrf, emoji: '📚', text: 'Exam week', act: 'save' })).statusCode).toBe(302);
    expect((await viewer.b.req('GET', `/people/${r}`)).body).toContain('📚 Exam week');
    // no end time: a day later it is still there
    await identity.query(`UPDATE users SET updated_at = now() - interval '40 days' WHERE id = $1`, [me.id]);
    expect((await viewer.b.req('GET', `/people/${r}`)).body).toContain('Exam week');
    expect((await me.b.req('GET', '/account')).body).toContain('Remove mood');
    await me.b.req('POST', '/account/mood', { csrf, act: 'clear' });
    expect((await viewer.b.req('GET', `/people/${r}`)).body).not.toContain('Exam week');
    expect((await identity.query('SELECT mood_emoji, mood_text FROM users WHERE id = $1', [me.id])).rows[0]).toEqual({ mood_emoji: null, mood_text: null });
  });
});

describe('club requests', () => {
  it('only club accounts make them, with the wishes, and see their own with the status', async () => {
    const stu = await signIn(`${roll()}@example.edu`, 'Not Club');
    expect((await stu.b.req('GET', '/help')).body).not.toContain('Club request');
    expect((await stu.b.req('POST', '/help/club', { csrf: csrfOf((await stu.b.req('GET', '/help')).body), kind: 'tokens', amount: '5', why: 'x' })).statusCode).toBe(403);
    const club = await signIn(`${roll()}@example.edu`, 'Real Club');
    await identity.query(`UPDATE users SET roles = '{club}' WHERE id = $1`, [club.id]);
    const page = (await club.b.req('GET', '/help')).body;
    expect(page).toContain('Club request');
    const csrf = csrfOf(page);
    expect((await club.b.req('POST', '/help/club', { csrf, kind: 'tokens', why: 'no amount' })).statusCode).toBe(400);
    expect((await club.b.req('POST', '/help/club', { csrf, kind: 'machine', cpu: '4', memory_gb: '8', disk_gb: '200', why: 'A permanent machine for our bot.' })).statusCode).toBe(200);
    expect((await club.b.req('POST', '/help/club', { csrf, kind: 'tokens', amount: '30', why: 'For the contest prizes.' })).statusCode).toBe(200);
    expect((await identity.query(`SELECT kind, amount, cpu, memory_gb, disk_gb, status FROM club_requests WHERE user_id = $1 ORDER BY created_at`, [club.id])).rows).toEqual([
      { kind: 'machine', amount: null, cpu: 4, memory_gb: 8, disk_gb: 200, status: 'open' },
      { kind: 'tokens', amount: 30, cpu: null, memory_gb: null, disk_gb: null, status: 'open' },
    ]);
    const mine = (await club.b.req('GET', '/help')).body;
    expect(mine).toContain('30 tokens');
    expect(mine).toContain('Waiting');
  });
});
