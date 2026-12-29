import { randomInt } from 'node:crypto';
import argon2 from 'argon2';

// Passwords are stored only as argon2id hashes (OWASP parameters), never in a reversible form and never in logs.
const OPTS = { type: argon2.argon2id, memoryCost: 19_456, timeCost: 2, parallelism: 1 } as const;

export const hashPassword = (password: string): Promise<string> => argon2.hash(password, OPTS);

export async function verifyPassword(hash: string, password: string): Promise<boolean> {
  try {
    return await argon2.verify(hash, password);
  } catch {
    return false;
  }
}

let dummyHash: Promise<string> | undefined;
/** Spends the same time as a real check, so an unknown account cannot be told apart from a wrong password by timing. */
export async function burnVerifyTime(password: string): Promise<void> {
  dummyHash ??= hashPassword('not-a-real-account-password');
  await verifyPassword(await dummyHash, password);
}

const SAFE = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789'; // no 0 O 1 l I: it gets read from an e-mail and typed
/** Four groups of four, like Xk7p-Rm4w-9HqT-bN2c: 16 characters from a 56-letter alphabet is about 93 bits. */
export function generatePassword(): string {
  const group = (): string => Array.from({ length: 4 }, () => SAFE[randomInt(SAFE.length)]!).join('');
  return [group(), group(), group(), group()].join('-');
}

// A short list of the most common choices. A breached-password check (haveibeenpwned style) is a later hardening step.
const COMMON = new Set([
  'password', 'password1', 'password12', 'password123', 'password1234', 'passw0rd', 'p@ssw0rd', 'qwerty123', 'qwertyuiop', 'qwerty12345', '1234567890', '123456789',
  '12345678910', '0123456789', '1q2w3e4r5t', 'iloveyou12', 'letmein123', 'welcome123', 'welcome12345', 'admin12345', 'administrator', 'changeme123', 'changeme',
  'abc1234567', 'abcdefghij', 'monkey1234', 'dragon1234', 'football123', 'cricket123', 'india12345', 'india@123', 'college12345', 'college@123', 'college1234', 'crisper123',
  'crisper1234', 'crispr1234', 'crispr@123', 'crisperone', 'student123', 'student1234', 'teacher123', 'moderator123', 'university', 'campus1234',
]);

/** Returns what is wrong with a password the person chose, or undefined if it is acceptable. The messages are safe to show. */
export function checkNewPassword(password: unknown, email: string): string | undefined {
  if (typeof password !== 'string') return 'Enter a password.';
  if (password.length < 10) return 'Use at least 10 characters.';
  if (password.length > 128) return 'Use at most 128 characters.';
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(password)) return 'The password may not contain control characters.';
  if (new Set(password).size < 4) return 'Use a password with more variety.';
  const lower = password.toLowerCase();
  if (COMMON.has(lower)) return 'That password is too common. Choose another.';
  const local = email.split('@')[0]?.toLowerCase() ?? '';
  if (local.length >= 4 && lower.includes(local)) return 'The password may not contain your e-mail name.';
  if (lower === email.toLowerCase()) return 'The password may not be your e-mail address.';
  return undefined;
}
