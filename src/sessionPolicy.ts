/**
 * How long people stay signed in. All of it is SETTINGS (environment), with the operator's current values as defaults, so the numbers can be tightened
 * without a release. Staff = moderators and admins.
 *
 *   STAFF_IDLE_HOURS      24    signed out after this long without activity
 *   STAFF_ABSOLUTE_DAYS   7     FIXED from the sign-in that proved the second factor; activity never extends it. Also the cap of a staff refresh-token
 *                               family and of single sign-on into other apps (they must sign in again, second step included)
 *   STAFF_MAX_BROWSERS    4     places (a browser is one place, a linked AuthBahn device two); at the limit the person chooses what to sign out
 *   USER_IDLE_DAYS        30    students and teachers: signed out after this long without activity
 *   USER_ABSOLUTE_DAYS    90    the longest a student's portal cookie lives
 *   USER_MAX_BROWSERS     4
 *
 * Sign-ins with the role ADMIN have their own, tighter values (they replace the staff ones for admins):
 *   ADMIN_IDLE_MINUTES    30    signed out after this long without activity
 *   ADMIN_ABSOLUTE_HOURS  8     fixed from the sign-in (the second step is asked at every sign-in of an admin); also the cap of refresh tokens and single sign-on
 *   ADMIN_MAX_BROWSERS    1     one place; the cookie has no lifetime (it is gone when the browser closes)
 */
export interface SessionPolicy {
  staffIdleHours: number;
  staffAbsoluteDays: number;
  staffMaxBrowsers: number;
  userIdleDays: number;
  userAbsoluteDays: number;
  userMaxBrowsers: number;
  adminIdleMinutes: number;
  adminAbsoluteHours: number;
  adminMaxBrowsers: number;
}

export const DEFAULT_SESSIONS: SessionPolicy = { staffIdleHours: 24, staffAbsoluteDays: 7, staffMaxBrowsers: 4, userIdleDays: 30, userAbsoluteDays: 90, userMaxBrowsers: 4, adminIdleMinutes: 30, adminAbsoluteHours: 8, adminMaxBrowsers: 1 };

const RANGES: Record<keyof SessionPolicy, [name: string, min: number, max: number]> = {
  staffIdleHours: ['STAFF_IDLE_HOURS', 1, 168],
  staffAbsoluteDays: ['STAFF_ABSOLUTE_DAYS', 1, 30],
  staffMaxBrowsers: ['STAFF_MAX_BROWSERS', 1, 10],
  userIdleDays: ['USER_IDLE_DAYS', 1, 365],
  userAbsoluteDays: ['USER_ABSOLUTE_DAYS', 1, 730],
  userMaxBrowsers: ['USER_MAX_BROWSERS', 1, 20],
  adminIdleMinutes: ['ADMIN_IDLE_MINUTES', 5, 480],
  adminAbsoluteHours: ['ADMIN_ABSOLUTE_HOURS', 1, 24],
  adminMaxBrowsers: ['ADMIN_MAX_BROWSERS', 1, 4],
};

/** Empty or unset = the default (compose passes unset settings as empty strings). A value that is not a whole number in range stops the start: a typo must not silently loosen a limit. */
export function parseSessionPolicy(env: NodeJS.ProcessEnv): SessionPolicy {
  const out = { ...DEFAULT_SESSIONS };
  for (const key of Object.keys(RANGES) as (keyof SessionPolicy)[]) {
    const [name, min, max] = RANGES[key];
    const raw = env[name]?.trim();
    if (!raw) continue;
    const n = Number(raw);
    if (!/^\d+$/.test(raw) || !Number.isSafeInteger(n) || n < min || n > max) throw new Error(`${name} must be a whole number from ${min} to ${max}`);
    out[key] = n;
  }
  if (out.userIdleDays > out.userAbsoluteDays) throw new Error('USER_IDLE_DAYS cannot be longer than USER_ABSOLUTE_DAYS');
  if (out.staffIdleHours > out.staffAbsoluteDays * 24) throw new Error('STAFF_IDLE_HOURS cannot be longer than STAFF_ABSOLUTE_DAYS');
  if (out.adminIdleMinutes > out.adminAbsoluteHours * 60) throw new Error('ADMIN_IDLE_MINUTES cannot be longer than ADMIN_ABSOLUTE_HOURS');
  return out;
}

const HOUR = 3600;
const DAY = 24 * HOUR;
/** Idle and absolute lifetimes in seconds for the portal session of a person. `admin` (a sign-in with the role admin) has its own values. */
export const lifetimesOf = (p: SessionPolicy, staff: boolean, admin = false): { idle: number; abs: number } =>
  admin ? { idle: p.adminIdleMinutes * 60, abs: p.adminAbsoluteHours * HOUR }
  : staff ? { idle: p.staffIdleHours * HOUR, abs: p.staffAbsoluteDays * DAY } : { idle: p.userIdleDays * DAY, abs: p.userAbsoluteDays * DAY };
export const maxSessionsOf = (p: SessionPolicy, staff: boolean, admin = false): number => (admin ? p.adminMaxBrowsers : staff ? p.staffMaxBrowsers : p.userMaxBrowsers);
