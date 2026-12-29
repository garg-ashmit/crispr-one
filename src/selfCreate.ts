/** The laptop switch to let an app create its own broker objects. Refused unless the issuer is a localhost address, so it cannot be left on by mistake at a real address. */
export function selfCreate(env: Record<string, string | undefined>, name: string): boolean {
  const v = (env[name] ?? '').trim();
  if (!v || v === '0') return false;
  if (v !== '1') throw new Error(`${name} must be 1 or unset`);
  const issuer = (env.OIDC_ISSUER ?? '').trim();
  if (!/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?(\/|$)/.test(issuer)) throw new Error(`${name}=1 is for the laptop only: on a real address the platform script makes the queues and exchanges and the app only checks them`);
  return true;
}
