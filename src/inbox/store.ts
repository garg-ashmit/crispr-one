import type { Pool } from 'pg';

export interface Notice {
  id: string;
  kind: string;
  title: string;
  body: string;
  link: string | null;
  read: boolean;
  createdAt: Date;
}

interface Cursor { t: string; id: string }
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const encodeCursor = (c: Cursor): string => Buffer.from(JSON.stringify(c)).toString('base64url');
export class BadCursorError extends Error {}
export function decodeCursor(s: string | undefined): Cursor | undefined {
  if (!s) return undefined;
  try {
    const c = JSON.parse(Buffer.from(s, 'base64url').toString('utf8')) as Cursor;
    if (typeof c.t !== 'string' || typeof c.id !== 'string' || Number.isNaN(Date.parse(c.t)) || !UUID.test(c.id)) throw new Error();
    return c;
  } catch {
    throw new BadCursorError('bad cursor');
  }
}

/** One person's notices, newest first, 20 per page by default. Every query is bound to the user id, so nobody can reach another person's notices. */
export async function listNotices(db: Pool, userId: string, opts: { limit?: number; cursor?: string; unreadOnly?: boolean } = {}): Promise<{ items: Notice[]; next: string | null }> {
  const limit = Math.min(Math.max(Math.trunc(opts.limit ?? 20) || 20, 1), 100);
  const c = decodeCursor(opts.cursor);
  const params: unknown[] = [userId, limit + 1];
  let where = 'user_id = $1';
  if (opts.unreadOnly) where += ' AND read_at IS NULL';
  if (c) {
    params.push(c.t, c.id);
    where += ' AND (created_at, id) < ($3::timestamptz, $4::uuid)';
  }
  const { rows } = await db.query<{ id: string; kind: string; title: string; body: string; link: string | null; read_at: Date | null; created_at: Date }>(
    `SELECT id, kind, title, body, link, read_at, created_at FROM notices WHERE ${where} ORDER BY created_at DESC, id DESC LIMIT $2`, params);
  const page = rows.slice(0, limit);
  const last = page[page.length - 1];
  return {
    items: page.map((r) => ({ id: r.id, kind: r.kind, title: r.title, body: r.body, link: r.link, read: r.read_at !== null, createdAt: r.created_at })),
    next: rows.length > limit && last ? encodeCursor({ t: last.created_at.toISOString(), id: last.id }) : null,
  };
}

export async function unreadCount(db: Pool, userId: string): Promise<number> {
  const { rows } = await db.query<{ n: number }>('SELECT count(*)::int AS n FROM notices WHERE user_id = $1 AND read_at IS NULL', [userId]);
  return rows[0]?.n ?? 0;
}

/** False when the notice does not exist or belongs to someone else (the same answer for both). */
export async function markRead(db: Pool, userId: string, id: string): Promise<boolean> {
  if (!UUID.test(id)) return false;
  const r = await db.query('UPDATE notices SET read_at = COALESCE(read_at, now()), updated_at = now() WHERE id = $1 AND user_id = $2', [id, userId]);
  return (r.rowCount ?? 0) > 0;
}

export async function markAllRead(db: Pool, userId: string): Promise<number> {
  const r = await db.query('UPDATE notices SET read_at = now(), updated_at = now() WHERE user_id = $1 AND read_at IS NULL', [userId]);
  return r.rowCount ?? 0;
}
