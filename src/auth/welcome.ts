import type { Pool } from 'pg';
import type { Redis } from 'ioredis';
import { welcomeCredentials, type Mailer } from '../mail/mailer.js';
import { createTemporaryPassword } from './credentials.js';

export const TEMP_PASSWORD_HOURS = 168; // seven days
export const WELCOME_DAILY_CAP = 300;

export type WelcomeResult = 'sent' | 'skipped' | 'failed' | 'capped' | 'not_student';

/**
 * When an account is created by a first Google sign-in: give it a temporary password and e-mail the username and password to the verified address.
 * The account exists and works with Google whatever happens here. A failed e-mail is recorded; the person can still set a password with
 * "Forgot password" (a code by e-mail).
 *
 * Rules (operator, Q26): only accounts whose ONLY role is student get a temporary password (staff need a second factor first); at most `dailyCap`
 * welcome messages a day in total, so a bug cannot mail the whole campus; the password goes straight to SMTP and is never logged or audited.
 */
export async function sendWelcome(
  d: { identity: Pool; valkey: Redis; mailer: Mailer; signInUrl: string; dailyCap?: number; log?: (msg: string) => void },
  user: { id: string; email: string; name: string },
): Promise<WelcomeResult> {
  const audit = (action: string): Promise<unknown> => d.identity.query(`INSERT INTO audit_log (actor, action, target, detail) VALUES ($1, $2, $3, '{}')`, [user.id, action, user.id]).catch(() => undefined);
  try {
    const roles = (await d.identity.query<{ roles: string[] }>('SELECT roles FROM users WHERE id = $1', [user.id])).rows[0]?.roles;
    if (!roles || roles.length !== 1 || roles[0] !== 'student') return 'not_student';
    const key = `welcome:day:${new Date().toISOString().slice(0, 10)}`;
    const n = await d.valkey.incr(key);
    if (n === 1) await d.valkey.expire(key, 2 * 24 * 3600);
    if (n > (d.dailyCap ?? WELCOME_DAILY_CAP)) {
      await audit('welcome.capped');
      return 'capped';
    }
    const password = await createTemporaryPassword(d.identity, user.id, user.email, TEMP_PASSWORD_HOURS);
    if (!password) return 'skipped';
    await d.mailer.send(welcomeCredentials(user.email, user.name, user.email, password, TEMP_PASSWORD_HOURS, d.signInUrl));
    await audit('welcome.sent');
    return 'sent';
  } catch (e) {
    d.log?.(`welcome message failed: ${(e as Error).message}`); // the message of the error, never the password (it is not part of any error)
    await audit('welcome.failed');
    return 'failed';
  }
}
