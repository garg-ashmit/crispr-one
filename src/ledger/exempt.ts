import type { Pool } from 'pg';

/**
 * Some roles stand outside the token system: teachers do not earn, spend or hold tokens and are never limited by them.
 * A user is exempt when EVERY one of their roles is exempt (a teacher who is also a student still takes part).
 * The role list comes from configuration (TOKEN_EXEMPT_ROLES, default "teacher").
 */
export const isTokenExempt = (roles: readonly string[], exemptRoles: readonly string[]): boolean =>
  roles.length > 0 && roles.every((r) => exemptRoles.includes(r));

/** In-process guard for the ledger module: it asks identity through this function and never reads identity tables itself. */
export function exemptGuard(identity: Pool, exemptRoles: readonly string[]): (userId: string) => Promise<boolean> {
  return async (userId) => {
    if (!/^[0-9a-f-]{36}$/i.test(userId)) return false;
    const { rows } = await identity.query<{ roles: string[] }>('SELECT roles FROM users WHERE id = $1', [userId]);
    return rows[0] ? isTokenExempt(rows[0].roles, exemptRoles) : false;
  };
}
