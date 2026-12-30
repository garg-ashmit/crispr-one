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
}

/**
 * The known apps: the address comes from a SETTING (an https address, or http on localhost), the name and colour from here.
 * An app without an address is not shown at all: no tile without a link.
 */
export const APP_META: Record<string, { env: string; name: string; description: string; accent: string; icon?: string }> = {
  'content-portal': { env: 'CONTENT_PORTAL_URL', name: 'Course portal', description: 'Upload, browse and download study material.', accent: '#2F7BC0' },
  rentals: { env: 'RENTAL_URL', name: 'Rentals', description: 'Rent hosting for your app with tokens.', accent: '#C77D1A', icon: 'hosting' },
  'campus-drop': { env: 'CAMPUS_DROP_URL', name: 'Campus Drop', description: 'Share files with people on campus.', accent: '#7A5BC7', icon: 'files' },
  techpulse: { env: 'TECHPULSE_URL', name: 'TechPulse', description: 'Tech news and posts from the club.', accent: '#C74B6B', icon: 'content-portal' },
  git: { env: 'CAMPUS_GIT_URL', name: 'Git', description: 'College git for your projects.', accent: '#D1562B' },
  authbahn: { env: 'AUTHBAHN_WEB_URL', name: 'AuthBahn', description: 'Campus access sessions. Spend tokens for time and speed.', accent: '#1FAE98' },
  moderation: { env: 'MODERATOR_PORTAL_URL', name: 'Moderator portal', description: 'Review uploads, people and help requests.', accent: '#4A4A4A' },
};
const DEFAULT_ACCENT = '#1FAE98';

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
  const { rows } = await pool.query<Omit<Tile, 'accent'> & { required_roles: string[] }>(
    `SELECT slug, name, description, icon, url, status, required_roles, show_in_nav AS "showInNav", data_label AS "dataLabel", data_url AS "dataUrl"
       FROM service_tiles WHERE status <> 'hidden' ORDER BY sort_order, name`,
  );
  const isAdmin = roles.includes('admin');
  const all = rows.map((r) => ({ ...r }));
  const have = new Set(all.map((r) => r.slug));
  // Known apps that have no row yet come after the others.
  for (const [slug, m] of Object.entries(APP_META)) {
    if (!have.has(slug)) all.push({ slug, name: m.name, description: m.description, icon: m.icon ?? slug, url: null, status: 'coming_soon', required_roles: slug === 'moderation' ? ['moderator'] : [], showInNav: false, dataLabel: null, dataUrl: null });
  }
  const out: Tile[] = [];
  for (const r of all) {
    const m = APP_META[r.slug];
    const fromSetting = m ? appUrl(process.env, m.env) : null;
    const t: Tile & { required_roles: string[] } = { ...r, accent: m?.accent ?? DEFAULT_ACCENT, ...(m ? { name: m.name, description: m.description } : {}), ...(fromSetting ? { url: fromSetting, status: 'live' as const } : {}) };
    if (t.status !== 'live' || !t.url) continue; // no tile without a link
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
