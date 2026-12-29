import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Pool } from 'pg';
import { freshDb } from './helpers.js';
import { addEntry, checkAllowed, listAllowlist, parseEmail, removeEntry } from '../src/web/allowlist.js';

let pool: Pool, drop: () => Promise<void>;
beforeAll(async () => ({ pool, drop } = await freshDb('identity')));
afterAll(async () => drop());

describe('sign-in list (the second layer)', () => {
  it('ships with the college domain only', async () => {
    expect(await listAllowlist(pool)).toEqual([{ kind: 'domain', value: 'example.edu', note: 'college domain (default)' }]);
  });

  it('accepts college addresses (any case, with spaces) and refuses everything else, including look-alikes', async () => {
    for (const ok of ['a@example.edu', 'A.B@EXAMPLE.EDU', '  student@example.edu ', 'first.last+tag@example.edu']) expect(await checkAllowed(pool, ok), ok).toEqual({ allowed: true, via: 'domain' });
    for (const no of [
      'someone@example.org', 'someone@other.example.org', 'x@evil-example.edu', 'x@example.edu.evil.com', 'x@sub.example.edu', 'x@example.edu.', 'x@xexample.edu',
      'example.edu', '@example.edu', 'a@b@example.edu', 'a@example.edu@evil.com', 'x@example.edu\n@evil.com', 'x@іexample.edu', // Cyrillic i
      '', '   ', undefined, null, 42, {}, ['a@example.edu'],
    ]) expect(await checkAllowed(pool, no), String(no)).toEqual({ allowed: false });
  });

  it('single addresses are exact exceptions: case-insensitive, no other address at the same provider', async () => {
    expect(await addEntry(pool, 'email', 'Owner.Test@Example.org', 'owner test')).toBe(true);
    expect(await addEntry(pool, 'email', 'owner.test@example.org')).toBe(false); // already there
    expect(await checkAllowed(pool, 'owner.test@example.org')).toEqual({ allowed: true, via: 'email' });
    expect(await checkAllowed(pool, 'OWNER.TEST@Example.org')).toEqual({ allowed: true, via: 'email' });
    expect(await checkAllowed(pool, 'someone.else@example.org')).toEqual({ allowed: false });
    expect(await checkAllowed(pool, 'owner.test+x@example.org')).toEqual({ allowed: false });
    expect(await removeEntry(pool, 'OWNER.TEST@example.org')).toBe(1);
    expect(await checkAllowed(pool, 'owner.test@example.org')).toEqual({ allowed: false });
    expect(await removeEntry(pool, 'owner.test@example.org')).toBe(0);
  });

  it('an extra domain is exact too, and the college domain can be removed on purpose', async () => {
    await addEntry(pool, 'domain', 'Example.ORG');
    expect(await checkAllowed(pool, 'a@example.org')).toEqual({ allowed: true, via: 'domain' });
    expect(await checkAllowed(pool, 'a@mail.example.org')).toEqual({ allowed: false });
    expect(await removeEntry(pool, 'example.org')).toBe(1);
    expect(await removeEntry(pool, 'example.edu')).toBe(1);
    expect(await checkAllowed(pool, 'a@example.edu')).toEqual({ allowed: false });
    await addEntry(pool, 'domain', 'example.edu', 'college domain (default)');
  });

  it('the table refuses entries that could be mistaken for something else', async () => {
    for (const [k, v] of [['domain', 'EVIL.com'], ['domain', 'example.edu.'], ['domain', '.example.edu'], ['domain', 'x@y.com'], ['domain', 'іexample.edu'], ['domain', 'localhost'],
      ['email', 'nobody'], ['email', 'a@b@c.com'], ['email', '@x.com'], ['email', 'a@x.com '], ['email', 'A@x.com']] as const) {
      await expect(pool.query('INSERT INTO sign_in_allowlist (kind, value) VALUES ($1, $2)', [k, v]), `${k} ${v}`).rejects.toThrow();
    }
    await expect(pool.query(`INSERT INTO sign_in_allowlist (kind, value) VALUES ('wildcard', '*')`)).rejects.toThrow();
  });

  it('parses only well-formed addresses', () => {
    expect(parseEmail(' A@B.co ')).toEqual({ email: 'a@b.co', domain: 'b.co' });
    expect(parseEmail('a@b@c')).toBeUndefined();
    expect(parseEmail('a b@c.co')).toBeUndefined();
  });
});
