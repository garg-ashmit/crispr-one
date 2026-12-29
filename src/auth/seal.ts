import { createCipheriv, createDecipheriv, createHmac, hkdfSync, randomBytes } from 'node:crypto';

// Second-factor secrets are sealed (AES-256-GCM) with a key that lives only in the server's environment, never in the database or the repository.
// The format is versioned ("v1:") so the key can be rotated later. The credential id is bound as additional data, so a sealed secret cannot be
// copied onto another person's row.

/** Parses MFA_ENCRYPTION_KEY: base64 of exactly 32 random bytes. */
export function parseKey(raw: string): Buffer {
  const k = Buffer.from(raw.trim(), 'base64');
  if (k.length !== 32 || k.toString('base64').replace(/=+$/, '') !== raw.trim().replace(/=+$/, '')) throw new Error('MFA_ENCRYPTION_KEY must be base64 of exactly 32 random bytes (openssl rand -base64 32)');
  return k;
}

export function seal(key: Buffer, plain: string, aad: string): string {
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', key, iv);
  c.setAAD(Buffer.from(aad));
  const ct = Buffer.concat([c.update(plain, 'utf8'), c.final()]);
  return `v1:${Buffer.concat([iv, c.getAuthTag(), ct]).toString('base64url')}`;
}

/** Returns undefined (never throws) when the value was tampered with, belongs to another row, or the key is wrong. */
export function open(key: Buffer, sealed: string, aad: string): string | undefined {
  try {
    if (!sealed.startsWith('v1:')) return undefined;
    const b = Buffer.from(sealed.slice(3), 'base64url');
    if (b.length < 29) return undefined;
    const d = createDecipheriv('aes-256-gcm', key, b.subarray(0, 12));
    d.setAAD(Buffer.from(aad));
    d.setAuthTag(b.subarray(12, 28));
    return Buffer.concat([d.update(b.subarray(28)), d.final()]).toString('utf8');
  } catch {
    return undefined;
  }
}

/** Hash of a recovery code: HMAC with a key derived from the environment key (so a database copy alone cannot be used to test guesses). */
export function recoveryHash(key: Buffer, normalizedCode: string): string {
  const k = Buffer.from(hkdfSync('sha256', key, Buffer.alloc(0), 'crisper-one recovery codes v1', 32));
  return createHmac('sha256', k).update(normalizedCode).digest('hex');
}
