import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Redis } from 'ioredis';
import { checkNewPassword, generatePassword, hashPassword, verifyPassword, burnVerifyTime } from '../src/auth/password.js';
import { normalizeEmail } from '../src/auth/email.js';
import { checkOtp, issueOtp } from '../src/auth/otp.js';
import { hit, keyOf, once } from '../src/auth/limits.js';

let valkey: Redis;
beforeAll(() => {
  valkey = new Redis(process.env.TEST_VALKEY_URL ?? 'redis://localhost:63799/0');
});
afterAll(() => valkey.disconnect());
const addr = () => `t${Math.random().toString(36).slice(2, 10)}@example.edu`;

describe('passwords', () => {
  it('hashes with argon2id, verifies, and never stores or accepts anything reversible', async () => {
    const h = await hashPassword('correct horse battery staple');
    expect(h).toMatch(/^\$argon2id\$v=19\$m=19456,t=2,p=1\$/);
    expect(h).not.toContain('horse');
    expect(await verifyPassword(h, 'correct horse battery staple')).toBe(true);
    expect(await verifyPassword(h, 'correct horse battery stapler')).toBe(false);
    expect(await verifyPassword('not a hash', 'x')).toBe(false);
    expect(await verifyPassword(h, '')).toBe(false);
    expect(await hashPassword('same')).not.toBe(await hashPassword('same')); // salted
    await burnVerifyTime('anything'); // runs without throwing
  });

  it('generates strong, typeable first passwords from an unambiguous alphabet', () => {
    const seen = new Set<string>();
    for (let i = 0; i < 200; i++) {
      const p = generatePassword();
      expect(p).toMatch(/^[A-HJ-NP-Za-km-z2-9]{4}(-[A-HJ-NP-Za-km-z2-9]{4}){3}$/); // no 0 O 1 l I
      seen.add(p);
    }
    expect(seen.size).toBe(200);
  });

  it('accepts reasonable passwords and explains what is wrong with the rest', () => {
    const e = 'student.name@example.edu';
    expect(checkNewPassword('a long passphrase 2026', e)).toBeUndefined();
    expect(checkNewPassword('Xk7p-Rm4w-9HqT-bN2c', e)).toBeUndefined(); // the generated style is acceptable
    for (const [pw, why] of [
      ['short1', /at least 10/], ['x'.repeat(129), /at most 128/], ['aaaaaaaaaaaa', /variety/], ['Password123', /too common/], ['college@1', /at least 10/], ['college@1', /at least 10/],
      ['qwertyuiop', /too common/], ['student.name!', /e-mail name/], ['mystudent.name99', /e-mail name/], ['abc\u0007defghijk', /control/], [42, /Enter a password/], [undefined, /Enter a password/],
    ] as const) expect(checkNewPassword(pw, e), String(pw)).toMatch(why);
    expect(checkNewPassword(e, e)).toMatch(/e-mail/);
  });
});

describe('e-mail normalization', () => {
  it('lower-cases and trims well-formed addresses only', () => {
    expect(normalizeEmail('  A.B@example.edu ')).toBe('a.b@example.edu');
    for (const bad of ['a@b@c.in', 'a b@c.in', 'nobody', '@c.in', 'a@', '', 'a@b.in\nBcc:x', 'a@b.in\u0000', 'x'.repeat(250) + '@b.in', undefined, null, 5, {}]) expect(normalizeEmail(bad), String(bad)).toBeUndefined();
  });
});

describe('one-time codes', () => {
  it('works once: right code accepted, then gone', async () => {
    const e = addr();
    const code = await issueOtp(valkey, e);
    expect(code).toMatch(/^\d{6}$/);
    expect(await checkOtp(valkey, e, ` ${code.slice(0, 3)} ${code.slice(3)} `)).toBe('ok'); // spaces are forgiven
    expect(await checkOtp(valkey, e, code)).toBe('expired'); // single use
  });

  it('wrong guesses are counted, and the fifth failure kills the code even for the right answer afterwards', async () => {
    const e = addr();
    const code = await issueOtp(valkey, e);
    const wrong = code === '000000' ? '111111' : '000000';
    for (let i = 0; i < 5; i++) expect(await checkOtp(valkey, e, wrong)).toBe('wrong');
    expect(await checkOtp(valkey, e, wrong)).toBe('locked');
    expect(await checkOtp(valkey, e, code)).toBe('expired');
  });

  it('parallel guessing cannot get more than five tries', async () => {
    const e = addr();
    const code = await issueOtp(valkey, e);
    const wrong = code === '000000' ? '111111' : '000000';
    const results = await Promise.all(Array.from({ length: 40 }, () => checkOtp(valkey, e, wrong)));
    expect(results.filter((r) => r === 'wrong')).toHaveLength(5);
    expect(await checkOtp(valkey, e, code)).toBe('expired');
  });

  it('a new code replaces the old one; codes are per address; malformed input never matches; nothing readable is stored', async () => {
    const e = addr();
    const first = await issueOtp(valkey, e);
    let second = await issueOtp(valkey, e);
    while (second === first) second = await issueOtp(valkey, e);
    expect(await checkOtp(valkey, e, first)).toBe('wrong'); // the old code is dead
    expect(await checkOtp(valkey, addr(), second)).toBe('expired'); // and a code only works for its own address
    for (const bad of ['', '12345', '1234567', 'abcdef', undefined, null, 123456, ['123456']]) {
      const f = addr();
      await issueOtp(valkey, f);
      expect(await checkOtp(valkey, f, bad), String(bad)).toBe('wrong'); // never matches, never throws
    }
    const stored = JSON.stringify(await valkey.hgetall(`otp:${keyOf(e)}`));
    expect(stored).not.toContain(second);
    expect(stored).not.toContain(e);
  });

  it('expires', async () => {
    const e = addr();
    await issueOtp(valkey, e);
    expect(await valkey.ttl(`otp:${keyOf(e)}`)).toBeLessThanOrEqual(600);
    expect(await valkey.ttl(`otp:${keyOf(e)}`)).toBeGreaterThan(590);
    await valkey.del(`otp:${keyOf(e)}`); // what expiry does
    expect(await checkOtp(valkey, e, '123456')).toBe('expired');
  });
});

describe('rate limit helpers', () => {
  it('counts hits inside a window and allows exactly the limit', async () => {
    const k = `rl:test:${Math.random()}`;
    const results = [];
    for (let i = 0; i < 6; i++) results.push(await hit(valkey, k, 5, 60));
    expect(results).toEqual([true, true, true, true, true, false]);
    expect(await valkey.ttl(k)).toBeGreaterThan(0);
  });
  it('once() is true only the first time inside the window', async () => {
    const k = `rl:once:${Math.random()}`;
    expect([await once(valkey, k, 60), await once(valkey, k, 60)]).toEqual([true, false]);
  });
  it('keys are hashes, never raw addresses', () => {
    expect(keyOf('a@example.edu')).toMatch(/^[0-9a-f]{32}$/);
    expect(keyOf('a@example.edu')).not.toContain('example');
  });
});
