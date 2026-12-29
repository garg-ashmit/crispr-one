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
}

/**
 * The apps on the home page come from the service_tiles table, so adding one never touches the design or the code:
 *   UPDATE service_tiles SET status = 'live', url = 'https://...' WHERE slug = 'authbahn';
 *   INSERT INTO service_tiles (slug, name, description, icon, url, status) VALUES (...);
 * A tile is shown if it is not hidden and the user has one of its required roles (admins see them all).
 */
export async function tilesFor(pool: Pool, roles: readonly string[]): Promise<Tile[]> {
  const { rows } = await pool.query<Tile & { required_roles: string[] }>(
    `SELECT slug, name, description, icon, url, status, required_roles, show_in_nav AS "showInNav", data_label AS "dataLabel", data_url AS "dataUrl"
       FROM service_tiles WHERE status <> 'hidden' ORDER BY sort_order, name`,
  );
  const isAdmin = roles.includes('admin');
  return rows.filter((t) => !t.required_roles.length || isAdmin || t.required_roles.some((r) => roles.includes(r)));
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
