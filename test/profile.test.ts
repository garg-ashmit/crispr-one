import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto';
import { Redis } from 'ioredis';
import { exportPKCS8, exportSPKI, generateKeyPair, SignJWT } from 'jose';
import type { FastifyInstance } from 'fastify';
import type { Pool } from 'pg';
import { freshDb } from './helpers.js';
import { Browser, chooseOldest } from './browser.js';
import { MockGoogle } from './mock-google.js';
import { buildApp } from '../src/app.js';
import { createProvider } from '../src/oidc/provider.js';
import { registerWeb } from '../src/web/portal.js';
import { generateSecrets } from '../src/keygen.js';
import { MemoryStore } from '../src/storage/store.js';
import { parseRoll, studyYear } from '../src/people.js';
import { zip } from '../src/web/dataExport.js';

const ISSUER = 'http://localhost:18080';
let identity: Pool, ledger: Pool, valkey: Redis, app: FastifyInstance, google: MockGoogle;
let dropI: () => Promise<void>, dropL: () => Promise<void>;
let ipn = 30;
const ip = () => `127.1.${(ipn += 1) % 250}.${(ipn % 200) + 1}`;
const store = new MemoryStore();
const abKeys = await generateKeyPair('ES256', { extractable: true });
const abPublic = await exportSPKI(abKeys.publicKey);

beforeAll(async () => {
  ({ pool: identity, drop: dropI } = await freshDb('identity'));
  ({ pool: ledger, drop: dropL } = await freshDb('ledger'));
  valkey = new Redis(process.env.TEST_VALKEY_URL ?? 'redis://localhost:63799/0');
  google = await new MockGoogle().start();
  const s = await generateSecrets();
  const provider = createProvider({ issuer: ISSUER, jwks: s.jwks, cookieKeys: s.cookieKeys, valkey, identity, portalBase: ISSUER, devClients: false });
  app = buildApp('public', {
    logLevel: 'silent', checks: {},
    web: (x) => registerWeb(x, { mfaKey: randomBytes(32), issuer: ISSUER, identity, ledger, valkey, provider, devFakeLogin: false, tokenExemptRoles: ['teacher'], store, envName: 'dev', google: { clientId: google.clientId, clientSecret: google.clientSecret, redirectUri: `${ISSUER}/auth/google/callback`, issuer: google.base } }),
  });
  await app.ready();
  process.env.AUTHBAHN_DEVICE_PUBLIC_KEY = abPublic;
});
afterAll(async () => {
  delete process.env.AUTHBAHN_DEVICE_PUBLIC_KEY;
  await app.close();
  await google.stop();
  valkey.disconnect();
  await dropI();
  await dropL();
});

/** A person signs in with Google (the mock). Returns the browser and the page it ended on. */
async function signIn(email: string, name = 'Ina Real', sub = 'g-' + randomUUID(), b = new Browser(app, ip())) {
  const page = await b.follow(await b.req('GET', b.jar.size ? '/auth/start?fresh=1' : '/auth/start'));
  const uid = /\/interaction\/([^/"?]+)\/google"/.exec(page.res.body)![1]!;
  const authUrl = (await b.req('GET', `/interaction/${uid}/google`)).headers.location as string;
  const end = await b.follow(await b.req('GET', google.grant(authUrl, { sub, email, hd: 'example.edu', name })));
  return { b, sub, end: end.res };
}
const csrfOf = (html: string) => /name="csrf" value="([^"]+)"/.exec(html)![1]!;
const userOf = async (email: string) => (await identity.query('SELECT * FROM users WHERE email = $1', [email])).rows[0];

describe('roll numbers', () => {
  it('reads programme, year, branch and number from the e-mail; anything else is name-style', () => {
    expect(parseRoll('bt25cse063@example.edu')).toEqual({ rollNo: 'bt25cse063', program: 'bt', year: 2025, branch: 'cse', number: 63 });
    expect(parseRoll('BT24ECE7@example.edu')).toMatchObject({ rollNo: 'bt24ece7', year: 2024, branch: 'ece', number: 7 });
    for (const bad of ['ashmit.garg@example.edu', 'b25cse063@example.edu', 'bt2cse063@example.edu', 'bt25cse@example.edu', 'bt25063@example.edu', '25cse063@example.edu']) expect(parseRoll(bad), bad).toBeNull();
  });
  it('counts the study year from July', () => {
    expect(studyYear(2025, new Date('2026-01-10'))).toBe(1);
    expect(studyYear(2025, new Date('2026-08-01'))).toBe(2);
    expect(studyYear(2030, new Date('2026-08-01'))).toBe(1);
  });
});

describe('real name and public profile', () => {
  it('fills real_name and the roll number at sign-in, and replaces the real name at the next sign-in; display_name stays the person\'s own', async () => {
    const e = `bt25cse${String(Math.floor(Math.random() * 900) + 100)}@example.edu`;
    const first = await signIn(e, 'Ina Real', 'g-fixed-' + e);
    let u = await userOf(e);
    expect(u).toMatchObject({ real_name: 'Ina Real', display_name: 'Ina Real', roll_no: e.split('@')[0], roll_program: 'bt', roll_year: 2025, roll_branch: 'cse' });
    const form = (await first.b.req('GET', '/account/edit')).body;
    await first.b.req('POST', '/account/edit', { csrf: csrfOf(form), displayName: 'Inaa', bio: 'Hello there', github: 'github.com/ina-dev' });
    await signIn(e, 'Ina Renamed', first.sub);
    u = await userOf(e);
    expect(u).toMatchObject({ real_name: 'Ina Renamed', display_name: 'Inaa', bio: 'Hello there', github_url: 'https://github.com/ina-dev' });
  });

  it('a stage name belongs to one person (case ignored, real names count too) and a change queues user.renamed', async () => {
    const tag = randomUUID().slice(0, 6);
    const e1 = `bt25cse${Math.floor(Math.random() * 900) + 100}@example.edu`;
    const one = await signIn(e1, `Real One ${tag}`);
    const two = await signIn(`bt25ece${Math.floor(Math.random() * 900) + 100}@example.edu`, `Real Two ${tag}`);
    const send = async (x: typeof one, name: string) => x.b.req('POST', '/account/edit', { csrf: csrfOf((await x.b.req('GET', '/account/edit')).body), displayName: name, bio: '', github: '' });
    expect((await send(one, `Star ${tag}`)).statusCode).toBe(302);
    const dup = await send(two, `star ${tag}`);
    expect(dup.statusCode).toBe(409);
    expect(dup.body).toContain('Someone already uses that name');
    expect((await send(two, `REAL one ${tag}`)).statusCode).toBe(409); // another person's real name is taken too
    const ev = await ledger.query(`SELECT payload FROM outbox WHERE type = 'user.renamed' AND aggregate_id = $1`, [(await userOf(e1)).id]);
    expect(ev.rows.map((r) => r.payload.data.display_name)).toEqual([`Star ${tag}`]);
  });

  it('shows /people/<roll> to signed-in people only, without e-mail, tokens or sessions; name-style accounts have none', async () => {
    const e = `bt25ece${String(Math.floor(Math.random() * 900) + 100)}@example.edu`;
    const a = await signIn(e, 'Pat Person');
    const csrf = csrfOf((await a.b.req('GET', '/account/edit')).body);
    await a.b.req('POST', '/account/edit', { csrf, displayName: 'Pat', bio: 'I like <b>robots</b>', github: '' });
    const roll = e.split('@')[0]!;
    const viewer = await signIn(`viewer${randomUUID().slice(0, 5)}@example.edu`);
    const page = (await viewer.b.req('GET', `/people/${roll}`)).body;
    expect(page).toContain('Pat');
    expect(page).toContain('Pat Person');
    expect(page).toContain('I like &lt;b&gt;robots&lt;/b&gt;'); // text, not markup
    expect(page).toContain('ECE');
    expect(page).not.toContain(e);
    expect(page).not.toMatch(/balance|signed in on/i); // no token figures or sessions on it
    expect((await new Browser(app, ip()).req('GET', `/people/${roll}`)).statusCode).toBe(302); // not signed in
    expect((await viewer.b.req('GET', '/people/nobody')).statusCode).toBe(404);
  });

  it('refuses a bad GitHub link and an over-long bio', async () => {
    const a = await signIn(`bt25mec${Math.floor(Math.random() * 900) + 100}@example.edu`);
    const csrf = csrfOf((await a.b.req('GET', '/account/edit')).body);
    expect((await a.b.req('POST', '/account/edit', { csrf, displayName: 'X', bio: '', github: 'https://evil.example/ina' })).statusCode).toBe(400);
    expect((await a.b.req('POST', '/account/edit', { csrf, displayName: 'X', bio: 'a'.repeat(281), github: '' })).statusCode).toBe(400);
  });
});

describe('places', () => {
  it('lists the sign-ins on the account page and lets the person end another one (not this one)', async () => {
    const e = `places${randomUUID().slice(0, 6)}@example.edu`;
    const one = await signIn(e, 'Pl One', 'g-places-' + e);
    const two = await signIn(e, 'Pl One', 'g-places-' + e);
    const acc = (await one.b.req('GET', '/account')).body;
    const handles = [...acc.matchAll(/name="handle" value="([^"]+)"/g)].map((m) => m[1]);
    expect(handles).toHaveLength(1); // only the other one can be ended
    expect((await one.b.req('POST', '/account/places/end', { csrf: 'x', handle: handles[0]! })).statusCode).toBe(403);
    await one.b.req('POST', '/account/places/end', { csrf: csrfOf(acc), handle: handles[0]! });
    expect((await two.b.req('GET', '/account')).statusCode).toBe(302);
    expect((await one.b.req('GET', '/account')).statusCode).toBe(200);
  });

  it('a second sign-in in the SAME browser replaces the old one instead of taking another place', async () => {
    const e = `same${randomUUID().slice(0, 6)}@example.edu`;
    const a = await signIn(e, 'Same', 'g-same-' + e);
    for (let i = 0; i < 5; i++) await signIn(e, 'Same', 'g-same-' + e, a.b);
    expect((await a.b.req('GET', '/account')).statusCode).toBe(200);
    expect((await valkey.smembers(`portal:user:${(await userOf(e)).id}`)).length).toBe(1);
  });

  it('at the limit the list appears with the AuthBahn text, and a wrong or foreign handle ends nothing', async () => {
    process.env.AUTHBAHN_INSTALL_URL = 'https://authbahn.example.org/install';
    try {
      const e = `limit${randomUUID().slice(0, 6)}@example.edu`;
      const sub = 'g-limit-' + e;
      const bs = [];
      for (let i = 0; i < 4; i++) bs.push((await signIn(e, 'Lim', sub)).b);
      const fifth = await signIn(e, 'Lim', sub);
      expect(fifth.end.body).toContain('4 places already');
      expect(fifth.end.body).toContain('Install AuthBahn');
      const csrf = csrfOf(fifth.end.body);
      expect((await fifth.b.req('POST', '/auth/choose', { csrf, handle: 'nope' })).statusCode).toBe(400);
      expect((await fifth.b.req('POST', '/auth/choose', { csrf: 'bad', handle: 'nope' })).statusCode).toBe(403);
      for (const b of bs) expect((await b.req('GET', '/account')).statusCode).toBe(200);
      await chooseOldest(fifth.b, fifth.end.body);
      expect((await fifth.b.req('GET', '/account')).statusCode).toBe(200);
    } finally {
      delete process.env.AUTHBAHN_INSTALL_URL;
    }
  });
});

describe('the AuthBahn device link', () => {
  const ticket = async (o: { sub: string; id?: string; name?: string; jti?: string; iat?: number; exp?: number; aud?: string; key?: CryptoKey }) => {
    const iat = o.iat ?? Math.floor(Date.now() / 1000);
    return new SignJWT({ device_id: o.id ?? 'dev-1', device_name: o.name ?? 'Ina laptop' })
      .setProtectedHeader({ alg: 'ES256' }).setIssuer('authbahn').setAudience(o.aud ?? ISSUER).setSubject(o.sub).setJti(o.jti ?? randomUUID()).setIssuedAt(iat).setExpirationTime(o.exp ?? iat + 120)
      .sign(o.key ?? abKeys.privateKey);
  };
  const confirm = (b: Browser, t: string) => b.postJson('/device-link/confirm', { ticket: t });

  it('links a device for the person who is signed in; the ticket works once, for the right person, within 2 minutes, signed by AuthBahn', async () => {
    const e = `dev${randomUUID().slice(0, 6)}@example.edu`;
    const a = await signIn(e, 'Dev Ice');
    const id = (await userOf(e)).id as string;
    expect((await a.b.req('GET', '/device-link')).statusCode).toBe(200);
    const good = await ticket({ sub: id });
    const r = await confirm(a.b, good);
    expect(r.statusCode).toBe(200);
    expect(r.json().message).toContain('Ina laptop');
    expect((await confirm(a.b, good)).statusCode).toBe(400); // once only
    expect((await confirm(a.b, await ticket({ sub: randomUUID() }))).statusCode).toBe(403); // someone else's
    const other = (await generateKeyPair('ES256')).privateKey;
    expect((await confirm(a.b, await ticket({ sub: id, key: other }))).statusCode).toBe(400); // not AuthBahn's key
    const old = Math.floor(Date.now() / 1000) - 600;
    expect((await confirm(a.b, await ticket({ sub: id, iat: old, exp: old + 120 }))).statusCode).toBe(400); // expired
    expect((await confirm(a.b, await ticket({ sub: id, exp: Math.floor(Date.now() / 1000) + 3600 }))).statusCode).toBe(400); // longer than 2 minutes
    expect((await confirm(a.b, await ticket({ sub: id, aud: 'https://other.example' }))).statusCode).toBe(400);
    const acc = (await a.b.req('GET', '/account')).body;
    expect(acc).toContain('Ina laptop');
    expect(acc).toContain('Device (2 places)');
  });

  it('a device takes 2 places and covers every browser on it', async () => {
    const e = `dev2${randomUUID().slice(0, 5)}@example.edu`;
    const sub = 'g-dev2-' + e;
    const a = await signIn(e, 'Dev Two', sub);
    const id = (await userOf(e)).id as string;
    const b2 = await signIn(e, 'Dev Two', sub);
    await confirm(a.b, await ticket({ sub: id, id: 'laptop' }));
    await confirm(b2.b, await ticket({ sub: id, id: 'laptop' })); // a second browser on the same device
    const acc = (await a.b.req('GET', '/account')).body;
    expect(acc).toContain('2 of 4 places used');
    // two more plain browsers fit (2 + 2), a fifth place does not
    await signIn(e, 'Dev Two', sub);
    await signIn(e, 'Dev Two', sub);
    const over = await signIn(e, 'Dev Two', sub);
    expect(over.end.body).toContain('4 places already');
  });

  it('is off without the key setting: no page, no endpoint', async () => {
    const saved = process.env.AUTHBAHN_DEVICE_PUBLIC_KEY;
    delete process.env.AUTHBAHN_DEVICE_PUBLIC_KEY;
    try {
      const a = await signIn(`off${randomUUID().slice(0, 6)}@example.edu`);
      expect((await a.b.req('GET', '/device-link')).statusCode).toBe(404);
      expect((await confirm(a.b, 'x')).statusCode).toBe(404);
    } finally {
      process.env.AUTHBAHN_DEVICE_PUBLIC_KEY = saved;
    }
  });
});

describe('download my data', () => {
  it('asks for a fresh sign-in, gives a ZIP once an hour, and holds only the person\'s own data', async () => {
    const e = `bt25cse${Math.floor(Math.random() * 900) + 100}@example.edu`;
    const a = await signIn(e, 'Dat Aman');
    const id = (await userOf(e)).id as string;
    // an old session is sent to sign in again
    const sid = a.b.jar.get('crisper_session')!.value;
    const raw = JSON.parse((await valkey.get(`portal:session:${sid}`))!);
    await valkey.set(`portal:session:${sid}`, JSON.stringify({ ...raw, createdAt: Date.now() - 3600_000 }), 'KEEPTTL');
    const old = await a.b.req('GET', '/account/data');
    expect(old.statusCode).toBe(302);
    expect(String(old.headers.location)).toContain('/auth/start?fresh=1&next=/account/data');
    await valkey.set(`portal:session:${sid}`, JSON.stringify({ ...raw, createdAt: Date.now() }), 'KEEPTTL');
    const res = await a.b.req('GET', '/account/data');
    expect(res.statusCode, res.body).toBe(200);
    expect(res.headers['content-type']).toBe('application/zip');
    const body = res.rawPayload;
    expect(body.subarray(0, 2).toString()).toBe('PK');
    const text = body.toString('latin1');
    for (const name of ['profile.json', 'tokens.json', 'inbox.json', 'security-log.json']) expect(text).toContain(name);
    expect(text).toContain(e);
    expect(text).not.toContain('password_hash');
    expect((await a.b.req('GET', '/account/data')).statusCode).toBe(429); // once an hour
    await valkey.del(`export:${id}`);
  });

  it('zip() makes a valid archive (checked with the unzip tool when it exists)', async () => {
    const z = zip([{ name: 'a.json', data: Buffer.from('{"a":1}') }, { name: 'b.txt', data: Buffer.from('hello') }]);
    const { writeFileSync, mkdtempSync } = await import('node:fs');
    const { execFileSync } = await import('node:child_process');
    const { tmpdir } = await import('node:os');
    const dir = mkdtempSync(`${tmpdir()}/zip-`);
    writeFileSync(`${dir}/t.zip`, z);
    try {
      const out = execFileSync('python3', ['-c', 'import zipfile,sys;z=zipfile.ZipFile(sys.argv[1]);print(z.testzip());print(z.read("b.txt").decode())', `${dir}/t.zip`]).toString();
      expect(out).toBe('None\nhello\n');
    } catch (e) {
      if ((e as { code?: string }).code !== 'ENOENT') throw e;
    }
  });
});
