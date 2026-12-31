import type { Pool } from 'pg';

export interface Tile {
  slug: string;
  name: string;
  description: string;
  icon: string;
  url: string | null;
  status: 'coming_soon' | 'live' | 'hidden';
  /** Also shown as a link in the top bar once live. */
  showInNav: boolean;
  /** "My <app> data" row on the Account page (link only once the tile is live). */
  dataLabel: string | null;
  dataUrl: string | null;
  /** Accent colour of the tile (a #rrggbb value). */
  accent: string;
  /** "Coming soon": the tile is shown but is not a link (no address yet, or an admin switched it). */
  soon: boolean;
}

/**
 * The known apps: the address comes from a SETTING (an https address, or http on localhost), the name and colour from here.
 * An app without an address is not shown at all: no tile without a link.
 */
export const APP_META: Record<string, { env: string; name: string; description: string; accent: string; icon?: string }> = {
  'content-portal': { env: 'CONTENT_PORTAL_URL', name: 'Course portal', description: 'Upload, browse and download study material.', accent: '#5B84A6' },
  rentals: { env: 'RENTAL_URL', name: 'Rentals', description: 'Rent hosting for your app with tokens.', accent: '#A9854F', icon: 'hosting' },
  'campus-drop': { env: 'CAMPUS_DROP_URL', name: 'Campus Drop', description: 'Share files with people on campus.', accent: '#8274A8', icon: 'files' },
  techpulse: { env: 'TECHPULSE_URL', name: 'TechPulse', description: 'Tech news and posts from the club.', accent: '#A9687C', icon: 'techpulse' },
  authbahn: { env: 'AUTHBAHN_WEB_URL', name: 'AuthBahn', description: 'Campus access sessions. Spend tokens for time and speed.', accent: '#2E9C8B' },
  moderation: { env: 'MODERATOR_PORTAL_URL', name: 'Moderator portal', description: 'Review uploads, people and help requests.', accent: '#66706F' },
  // The only tile that is shown before it has an address: then it says "Coming soon".
  vanika: { env: 'VANIKA_URL', name: 'Vanika', description: 'Animals, trees and plants of our campus.', accent: '#6E9A5B', icon: 'vanika' },
};
/** Apps that show a "Coming soon" tile while they have no address. All others stay hidden until they have one. */
export const SHOWN_WITHOUT_ADDRESS = new Set(['vanika']);

/** What an admin switched (STAFF_API S12): app id -> 'on' | 'soon'. */
export async function appSwitches(pool: Pool): Promise<Map<string, 'on' | 'soon'>> {
  try {
    const { rows } = await pool.query<{ app_id: string; state: 'on' | 'soon' }>('SELECT app_id, state FROM app_switches');
    return new Map(rows.map((r) => [r.app_id, r.state]));
  } catch {
    return new Map(); // the table is new: an older database simply has no switches
  }
}
const DEFAULT_ACCENT = '#2E9C8B';

/** An address from a setting; anything else (not https, or http outside localhost) counts as not set. */
export function appUrl(env: NodeJS.ProcessEnv, name: string): string | null {
  const raw = (env[name] ?? '').trim();
  if (!raw) return null;
  try {
    const u = new URL(raw);
    if (u.protocol === 'https:' || (u.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(u.hostname))) return u.toString().replace(/\/$/, '');
  } catch { /* not an address */ }
  return null;
}

/**
 * The apps on the home page come from the service_tiles table, so adding one never touches the design or the code:
 *   UPDATE service_tiles SET status = 'live', url = 'https://...' WHERE slug = 'authbahn';
 *   INSERT INTO service_tiles (slug, name, description, icon, url, status) VALUES (...);
 * A tile is shown if it is not hidden and the user has one of its required roles (admins see them all).
 */
export async function tilesFor(pool: Pool, roles: readonly string[]): Promise<Tile[]> {
  const { rows } = await pool.query<Omit<Tile, 'accent' | 'soon'> & { required_roles: string[]; own: boolean }>(
    `SELECT slug, name, description, icon, url, status, own, required_roles, show_in_nav AS "showInNav", data_label AS "dataLabel", data_url AS "dataUrl"
       FROM service_tiles WHERE status <> 'hidden' ORDER BY sort_order, name`,
  );
  const isAdmin = roles.includes('admin');
  const switches = await appSwitches(pool);
  const all = rows.map((r) => ({ ...r }));
  const have = new Set(all.map((r) => r.slug));
  // Known apps that have no row yet come after the others.
  for (const [slug, m] of Object.entries(APP_META)) {
    if (!have.has(slug)) all.push({ slug, name: m.name, description: m.description, icon: m.icon ?? slug, url: null, status: 'coming_soon', own: false, required_roles: slug === 'moderation' ? ['moderator'] : [], showInNav: false, dataLabel: null, dataUrl: null });
  }
  const out: Tile[] = [];
  for (const r of all) {
    if (r.own) { // a button an admin made (S13): its own address, shown also as "Coming soon"
      const soon = r.status !== 'live' || !r.url;
      out.push({ ...r, accent: DEFAULT_ACCENT, url: soon ? null : r.url, status: soon ? 'coming_soon' : 'live', soon });
      continue;
    }
    const m = APP_META[r.slug];
    const fromSetting = m ? appUrl(process.env, m.env) : null;
    const address = fromSetting ?? (r.status === 'live' ? r.url : null);
    const soon = !address || switches.get(r.slug) === 'soon';
    const t: Tile & { required_roles: string[] } = { ...r, accent: m?.accent ?? DEFAULT_ACCENT, ...(m ? { name: m.name, description: m.description } : {}), url: soon ? null : address, status: soon ? 'coming_soon' : 'live', soon };
    if (!address && !SHOWN_WITHOUT_ADDRESS.has(r.slug)) continue; // no tile without a link, except Vanika
    if (t.required_roles.length && !isAdmin && !t.required_roles.some((x) => roles.includes(x))) continue;
    out.push(t);
  }
  return out;
}

export const PREF_KEYS = { n1: 'token_changes', n2: 'upload_reviews', n3: 'new_signins' } as const;
export type PrefSlot = keyof typeof PREF_KEYS;

/** Notification switches; everything defaults to on until the user turns it off. */
export async function getPrefs(pool: Pool, userId: string): Promise<Record<PrefSlot, boolean>> {
  const { rows } = await pool.query<{ key: string; enabled: boolean }>('SELECT key, enabled FROM user_preferences WHERE user_id = $1', [userId]);
  const stored = new Map(rows.map((r) => [r.key, r.enabled]));
  return { n1: stored.get('token_changes') ?? true, n2: stored.get('upload_reviews') ?? true, n3: stored.get('new_signins') ?? true };
}

export async function setPref(pool: Pool, userId: string, slot: PrefSlot, enabled: boolean): Promise<void> {
  await pool.query(
    `INSERT INTO user_preferences (user_id, key, enabled) VALUES ($1, $2, $3)
     ON CONFLICT (user_id, key) DO UPDATE SET enabled = EXCLUDED.enabled, updated_at = now()`,
    [userId, PREF_KEYS[slot], enabled],
  );
}
