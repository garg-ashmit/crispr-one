import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomBytes, randomUUID } from 'node:crypto';
import { Redis } from 'ioredis';
import { importJWK, SignJWT } from 'jose';
import type { FastifyInstance } from 'fastify';
import type { Pool } from 'pg';
import { freshDb } from './helpers.js';
import { Browser } from './browser.js';
import { MockGoogle } from './mock-google.js';
import { buildApp } from '../src/app.js';
import { createProvider, RESOURCE } from '../src/oidc/provider.js';
import { registerWeb } from '../src/web/portal.js';
import { registerInboxApi } from '../src/inbox/api.js';
import { generateSecrets } from '../src/keygen.js';
import { announceRegistered } from '../src/auth/registered.js';
import { loadReceiverConfig } from '../src/inbox/config.js';
import { handleMessage, parseEnvelope } from '../src/inbox/receiver.js';
import { LEDGER_AUDIENCE } from '../src/ledger/api.js';
import { deleteAccount } from '../src/auth/account-delete.js';

const ISSUER = 'http://localhost:18080';
let identity: Pool, ledger: Pool, valkey: Redis, app: FastifyInstance, google: MockGoogle, jwks: { keys: Record<string, unknown>[] };
let dropI: () => Promise<void>, dropL: () => Promise<void>;
const cfg = loadReceiverConfig({ INBOX_DATABASE_URL: 'p', INBOX_AMQP_URL: 'a', OIDC_ISSUER: ISSUER, CONTENT_PORTAL_URL: 'https://content.example' });
let ipn = 10;
const ip = () => `127.0.${(ipn += 1) % 250}.${(ipn % 200) + 1}`;
const email = () => `inbox.${randomUUID().slice(0, 8)}@example.edu`;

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
    web: (x) => registerWeb(x, { mfaKey: randomBytes(32), issuer: ISSUER, identity, ledger, valkey, provider, devFakeLogin: false, tokenExemptRoles: ['teacher'], google: { clientId: google.clientId, clientSecret: google.clientSecret, redirectUri: `${ISSUER}/auth/google/callback`, issuer: google.base } }),
    publicApi: (x) => registerInboxApi(x, { identity, jwks: s.jwks, issuer: ISSUER }),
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

/** A person signs in with Google (the mock) for the first time and is left signed in. */
async function newPerson(e = email()) {
  const b = new Browser(app, ip());
  const page = await b.follow(await b.req('GET', '/auth/start'));
  const uid = /\/interaction\/([^/"?]+)\/google"/.exec(page.res.body)![1]!;
  const authUrl = (await b.req('GET', `/interaction/${uid}/google`)).headers.location as string;
  await b.follow(await b.req('GET', google.grant(authUrl, { sub: 'g-' + randomUUID(), email: e, hd: 'example.edu', name: 'Ina Box' })));
  const id = (await identity.query('SELECT id FROM users WHERE email = $1', [e])).rows[0].id as string;
  return { b, id, email: e };
}
const put = (user: string, title: string, body = 'body', opts: { read?: boolean; minsAgo?: number; link?: string | null } = {}) =>
  identity.query(
    `INSERT INTO notices (user_id, kind, title, body, link, source_event_id, read_at, created_at) VALUES ($1,'welcome',$2,$3,$4,$5, ${opts.read ? 'now()' : 'NULL'}, now() - make_interval(mins => $6))`,
    [user, title, body, opts.link ?? null, randomUUID(), opts.minsAgo ?? 0]);
const csrfOf = (html: string) => /name="csrf" value="([^"]+)"/.exec(html)![1]!;
const bellOf = (html: string) => /<a href="\/inbox" aria-label="([^"]*)"/.exec(html)?.[1];

describe('the bell', () => {
  it('is on every page, with no number at zero and the unread number otherwise ("99+" at most)', async () => {
    const p = await newPerson();
    expect(bellOf((await p.b.req('GET', '/')).body)).toBe('Inbox');
    for (let i = 0; i < 3; i++) await put(p.id, `n${i}`);
    expect(bellOf((await p.b.req('GET', '/')).body)).toBe('Inbox, 3 unread');
    expect((await p.b.req('GET', '/account')).body).toContain('Inbox, 3 unread');
    expect((await p.b.req('GET', '/')).body).toMatch(/>3<\/span><\/a>/);
    for (let i = 0; i < 120; i++) await put(p.id, `m${i}`);
    expect((await p.b.req('GET', '/')).body).toContain('99+</span>');
  });
  it('shows no number when the inbox cannot be read (the page still works)', async () => {
    const p = await newPerson();
    await put(p.id, 'x');
    await identity.query('ALTER TABLE notices RENAME TO notices_away');
    try {
      const res = await p.b.req('GET', '/');
      expect(res.statusCode).toBe(200);
      expect(bellOf(res.body)).toBe('Inbox');
    } finally {
      await identity.query('ALTER TABLE notices_away RENAME TO notices');
    }
  });
});

describe('the Inbox page', () => {
  it('lists the person\'s own notices, newest first, unread marked, never cached', async () => {
    const p = await newPerson();
    const other = await newPerson();
    await put(p.id, 'Older one', 'first body', { minsAgo: 30, read: true });
    await put(p.id, 'Newest one', 'second body', { minsAgo: 1, link: 'https://content.example' });
    await put(other.id, 'Somebody else', 'secret');
    const res = await p.b.req('GET', '/inbox');
    expect(res.statusCode).toBe(200);
    expect(res.headers['cache-control']).toMatch(/no-store/);
    expect(res.body).toContain('Inbox');
    expect(res.body.indexOf('Newest one')).toBeGreaterThan(-1);
    expect(res.body.indexOf('Newest one')).toBeLessThan(res.body.indexOf('Older one'));
    expect(res.body).not.toContain('Somebody else');
    expect(res.body).toContain('href="https://content.example"');
    expect(res.body).toContain('Mark all read');
    expect(res.body).toContain('Unread (1)');
  });
  it('needs a sign-in', async () => {
    const res = await new Browser(app, ip()).req('GET', '/inbox');
    expect(res.statusCode).toBe(302);
    expect(String(res.headers.location)).toContain('/auth/start');
  });
  it('shows text as text: markup in a notice is escaped, and only http(s) links become links', async () => {
    const p = await newPerson();
    await put(p.id, '<script>alert(1)</script>', '<img src=x onerror=alert(2)>', { link: null });
    await identity.query(`UPDATE notices SET link = NULL WHERE user_id = $1`, [p.id]);
    const body = (await p.b.req('GET', '/inbox')).body;
    expect(body).not.toContain('<script>alert(1)');
    expect(body).not.toContain('<img src=x');
    expect(body).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    await expect(identity.query(`INSERT INTO notices (user_id, kind, title, body, link, source_event_id) VALUES ($1,'welcome','t','b','javascript:alert(1)',$2)`, [p.id, randomUUID()])).rejects.toThrow();
  });
  it('the empty inbox says so, and the unread filter and paging work', async () => {
    const p = await newPerson();
    expect((await p.b.req('GET', '/inbox')).body).toContain('Nothing here yet');
    for (let i = 0; i < 23; i++) await put(p.id, `note ${String(i).padStart(2, '0')}`, 'b', { minsAgo: i, read: i % 2 === 0 });
    const first = (await p.b.req('GET', '/inbox')).body;
    expect(first).toContain('note 00');
    expect(first).not.toContain('note 22');
    const next = /href="(\/inbox\?cursor=[^"]+)"/.exec(first)![1]!.replace(/&amp;/g, '&');
    expect((await p.b.req('GET', next)).body).toContain('note 22');
    const unread = (await p.b.req('GET', '/inbox?filter=unread')).body;
    expect(unread).toContain('note 01');
    expect(unread).not.toContain('note 00');
    expect((await p.b.req('GET', '/inbox?cursor=garbage')).statusCode).toBe(400);
  });
  it('mark read and mark all read need the CSRF token, only touch the person\'s own notices, and redirect back', async () => {
    const p = await newPerson();
    const other = await newPerson();
    await put(p.id, 'mine one'); await put(p.id, 'mine two'); await put(other.id, 'theirs');
    const page = (await p.b.req('GET', '/inbox')).body;
    const csrf = csrfOf(page);
    const id = (await identity.query(`SELECT id FROM notices WHERE user_id = $1 ORDER BY title LIMIT 1`, [p.id])).rows[0].id as string;
    const theirs = (await identity.query(`SELECT id FROM notices WHERE user_id = $1`, [other.id])).rows[0].id as string;
    expect((await p.b.req('POST', '/inbox/read', { id })).statusCode).toBe(403);
    expect((await p.b.req('POST', '/inbox/read', { id, csrf: 'wrong' })).statusCode).toBe(403);
    expect((await p.b.req('POST', '/inbox/read-all', {})).statusCode).toBe(403);
    expect((await identity.query('SELECT count(*)::int AS n FROM notices WHERE user_id = $1 AND read_at IS NULL', [p.id])).rows[0].n).toBe(2);
    const r = await p.b.req('POST', '/inbox/read', { id, csrf });
    expect(r.statusCode).toBe(302);
    expect(r.headers.location).toBe('/inbox');
    expect((await identity.query('SELECT count(*)::int AS n FROM notices WHERE user_id = $1 AND read_at IS NULL', [p.id])).rows[0].n).toBe(1);
    await p.b.req('POST', '/inbox/read', { id: theirs, csrf }); // not theirs to touch
    expect((await identity.query('SELECT read_at FROM notices WHERE id = $1', [theirs])).rows[0].read_at).toBeNull();
    await p.b.req('POST', '/inbox/read-all', { csrf });
    expect((await identity.query('SELECT count(*)::int AS n FROM notices WHERE user_id = $1 AND read_at IS NULL', [p.id])).rows[0].n).toBe(0);
    expect((await identity.query('SELECT count(*)::int AS n FROM notices WHERE user_id = $1 AND read_at IS NULL', [other.id])).rows[0].n).toBe(1);
  });
});

describe('the existing notification switches work end to end', () => {
  it('"token changes" off in the account page stops token notices; on again brings them back; "upload reviews" likewise', async () => {
    const p = await newPerson();
    const earned = () => Buffer.from(JSON.stringify({ id: randomUUID(), type: 'token.earned', version: 1, occurred_at: new Date().toISOString(), producer: 'crisper-one', data: { txn_id: randomUUID(), user_id: p.id, amount: 1, reason: 'x', balance_after: 1, app: 'a' } }));
    const approved = () => Buffer.from(JSON.stringify({ id: randomUUID(), type: 'upload.approved', version: 1, occurred_at: new Date().toISOString(), producer: 'content-portal', data: { upload_id: randomUUID(), user_id: p.id, moderator_id: randomUUID() } }));
    const toggle = async (key: string) => p.b.req('POST', '/account/prefs', { csrf: csrfOf((await p.b.req('GET', '/account')).body), key });
    expect((await handleMessage({ db: identity, cfg }, earned())).outcome).toBe('created');
    await toggle('n1');
    expect((await handleMessage({ db: identity, cfg }, earned())).outcome).toBe('switched_off');
    expect((await handleMessage({ db: identity, cfg }, approved())).outcome).toBe('created'); // another switch
    await toggle('n2');
    expect((await handleMessage({ db: identity, cfg }, approved())).outcome).toBe('switched_off');
    await toggle('n1');
    expect((await handleMessage({ db: identity, cfg }, earned())).outcome).toBe('created');
  });
  it('the "New sign-ins" switch is hidden (nothing stands behind it)', async () => {
    const p = await newPerson();
    const body = (await p.b.req('GET', '/account')).body;
    expect(body).not.toContain('New sign-ins');
    expect(body).toContain('Token changes');
  });
});

describe('the welcome notice', () => {
  it('a first Google sign-in queues user.registered once; the receiver turns it into the welcome notice; a second sign-in queues nothing more', async () => {
    const e = email();
    const p = await newPerson(e);
    const rows = (await ledger.query(`SELECT payload FROM outbox WHERE type = 'user.registered' AND aggregate_id = $1`, [p.id])).rows;
    expect(rows).toHaveLength(1);
    const payload = rows[0].payload as { producer: string; data: { user_id: string; roles: string[]; email_domain: string } };
    expect(payload.producer).toBe('crisper-one');
    expect(payload.data).toMatchObject({ user_id: p.id, email_domain: 'example.edu' });
    expect(JSON.stringify(payload)).not.toContain(e); // the address itself never travels, only its domain
    const ev = parseEnvelope(JSON.stringify(payload)); // valid against the contract schema, and the sender is the right one
    expect((await handleMessage({ db: identity, cfg }, JSON.stringify(payload))).outcome).toBe('created');
    expect((await handleMessage({ db: identity, cfg }, JSON.stringify(payload))).outcome).toBe('duplicate');
    expect(ev.type).toBe('user.registered');
    expect((await p.b.req('GET', '/inbox')).body).toContain('Welcome to Crispr One');
    expect(await announceRegistered(identity, ledger, p.id)).toBe(false); // the same person can never be announced twice
    expect((await ledger.query(`SELECT count(*)::int AS n FROM outbox WHERE type = 'user.registered' AND aggregate_id = $1`, [p.id])).rows[0].n).toBe(1);
  });
  it('a person already known is not announced again at the next sign-in', async () => {
    const e = email();
    const first = await newPerson(e);
    await newPerson(e); // a new Google subject with the same address links to the same account
    expect((await ledger.query(`SELECT count(*)::int AS n FROM outbox WHERE type = 'user.registered' AND aggregate_id = $1`, [first.id])).rows[0].n).toBe(1);
  });
});

describe('deleting a person deletes their inbox', () => {
  it('account deletion removes the notices with the account', async () => {
    const p = await newPerson();
    await put(p.id, 'to be gone');
    await put(p.id, 'also gone');
    await deleteAccount({ identity, ledger, valkey }, p.email, { dryRun: false });
    expect((await identity.query('SELECT count(*)::int AS n FROM notices WHERE user_id = $1', [p.id])).rows[0].n).toBe(0);
  });
});

describe('GET /v1/inbox/unread-count (for other apps\' servers)', () => {
  const sign = async (claims: Record<string, unknown>, opts: { aud?: string; iss?: string; exp?: string; key?: Record<string, unknown> } = {}) => {
    const jwk = opts.key ?? jwks.keys.find((k) => k.alg === 'ES256' || k.crv === 'P-256')!;
    return new SignJWT(claims).setProtectedHeader({ alg: 'ES256', kid: String(jwk.kid) }).setIssuer(opts.iss ?? ISSUER).setAudience(opts.aud ?? RESOURCE)
      .setIssuedAt().setExpirationTime(opts.exp ?? '5m').sign(await importJWK(jwk as never, 'ES256'));
  };
  const call = (token?: string, extra = '') => app.inject({ method: 'GET', url: `/v1/inbox/unread-count${extra}`, ...(token ? { headers: { authorization: `Bearer ${token}` } } : {}) });

  it('answers with the signed-in person\'s unread number and nothing else, and is never cached', async () => {
    const a = await newPerson(); const b = await newPerson();
    for (let i = 0; i < 4; i++) await put(a.id, `a${i}`);
    await put(b.id, 'b0');
    const res = await call(await sign({ sub: a.id }));
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ unread: 4 });
    expect(res.headers['cache-control']).toBe('no-store');
    expect((await call(await sign({ sub: b.id }))).json()).toEqual({ unread: 1 });
    // there is no way to ask for somebody else
    expect((await call(await sign({ sub: a.id }), `?user_id=${b.id}&sub=${b.id}`)).json()).toEqual({ unread: 4 });
    expect((await call(await sign({ sub: randomUUID() }))).json()).toEqual({ unread: 0 });
  });
  it('refuses no token, a bad token, an expired one, a wrong issuer, and tokens meant for other APIs', async () => {
    const a = await newPerson();
    expect((await call()).statusCode).toBe(401);
    expect((await call('garbage')).statusCode).toBe(401);
    expect((await call(await sign({ sub: a.id }, { exp: '-1m' }))).statusCode).toBe(401);
    expect((await call(await sign({ sub: a.id }, { iss: 'https://evil.example' }))).statusCode).toBe(401);
    expect((await call(await sign({ sub: a.id }, { aud: LEDGER_AUDIENCE }))).statusCode).toBe(401); // a service token for the ledger
    expect((await call(await sign({ sub: a.id }, { aud: 'urn:crisper:rental' }))).statusCode).toBe(401);
    expect((await call(await sign({ sub: 'not-a-uuid' }))).statusCode).toBe(401);
    const res = await call(await sign({ sub: a.id }, { exp: '-1m' }));
    expect(res.headers['content-type']).toContain('application/problem+json');
    expect(res.json().code).toBe('invalid_token');
  });
  it('a token signed by somebody else\'s key is refused', async () => {
    const other = ((await generateSecrets()).jwks.keys as Record<string, unknown>[]).find((k) => k.crv === 'P-256')!;
    const a = await newPerson();
    expect((await call(await sign({ sub: a.id }, { key: { ...other, kid: String(jwks.keys.find((k) => k.crv === 'P-256')!.kid) } }))).statusCode).toBe(401);
  });
  it('sends no CORS headers (it is for servers, never for a browser)', async () => {
    const a = await newPerson();
    const res = await app.inject({ method: 'GET', url: '/v1/inbox/unread-count', headers: { authorization: `Bearer ${await sign({ sub: a.id })}`, origin: 'https://evil.example' } });
    expect(res.headers['access-control-allow-origin']).toBeUndefined();
  });
});
