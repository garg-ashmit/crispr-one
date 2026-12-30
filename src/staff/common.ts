import { createHash } from 'node:crypto';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { createLocalJWKSet, jwtVerify } from 'jose';
import type { Redis } from 'ioredis';
import type { Pool } from 'pg';
import { clear, hit } from '../auth/limits.js';
import { verifyTotpResult } from '../auth/mfa.js';
import { publicJwks } from '../ledger/api.js';
import { MFA_ACR } from '../web/mfa.js';
import { RESOURCE } from '../oidc/provider.js';

export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const ROLE_ORDER = ['admin', 'moderator', 'teacher', 'club', 'student'] as const;
export type Role = (typeof ROLE_ORDER)[number];
/** The highest role. After a demotion the person is again what they were before (teacher, club or student). */
export const topRole = (roles: readonly string[]): Role => ROLE_ORDER.find((r) => roles.includes(r)) ?? 'student';

export interface StaffDeps {
  identity: Pool;
  ledger: Pool;
  valkey: Redis;
  jwks: { keys: object[] };
  issuer: string;
  mfaKey?: Buffer;
  /** Called after a demotion to end every sign-in of the person. */
  endEverything: (userId: string) => Promise<void>;
  exemptRoles: string[];
}

export interface Staff { id: string; roles: string[]; admin: boolean }

/** Problem+json. `code` is for programs (S8), `detail` is plain text a person can read. */
export function problem(reply: FastifyReply, req: FastifyRequest, status: number, code: string, detail: string, extra: Record<string, unknown> = {}): FastifyReply {
  return reply.status(status).type('application/problem+json').send({ type: `urn:crisper:problem:${code}`, title: detail.slice(0, 80), status, code, detail, instance: req.id, ...extra });
}

/**
 * Token, then role, never the other way round: 401 = no valid token; 403 = ONLY a missing right (not staff, not admin, or the token was made without a second factor).
 * The role is read from the database on every call, never only from the token, so a demoted person is refused at once.
 */
export function makeAuth(d: StaffDeps) {
  const keys = createLocalJWKSet(publicJwks(d.jwks) as Parameters<typeof createLocalJWKSet>[0]);
  return async (req: FastifyRequest, reply: FastifyReply, need: 'staff' | 'admin'): Promise<Staff | undefined> => {
    reply.header('Cache-Control', 'no-store');
    const h = req.headers.authorization;
    if (!h?.startsWith('Bearer ')) {
      void problem(reply.header('WWW-Authenticate', 'Bearer'), req, 401, 'unauthorized', 'Sign in again.');
      return undefined;
    }
    let sub: string;
    let acr: unknown;
    try {
      const { payload } = await jwtVerify(h.slice(7), keys, { issuer: d.issuer, audience: RESOURCE });
      sub = String(payload.sub ?? '');
      acr = payload.acr;
      if (!UUID.test(sub)) throw new Error('no sub');
    } catch {
      void problem(reply.header('WWW-Authenticate', 'Bearer error="invalid_token"'), req, 401, 'invalid_token', 'Sign in again.');
      return undefined;
    }
    const u = (await d.identity.query<{ roles: string[]; status: string }>('SELECT roles, status FROM users WHERE id = $1', [sub])).rows[0];
    const staff = !!u && u.status === 'active' && (u.roles.includes('moderator') || u.roles.includes('admin'));
    if (!staff || acr !== MFA_ACR || (need === 'admin' && !u!.roles.includes('admin'))) {
      void problem(reply, req, 403, 'missing_right', 'You do not have the right to do this.');
      return undefined;
    }
    return { id: sub, roles: u!.roles, admin: u!.roles.includes('admin') };
  };
}

const sha = (v: unknown): string => createHash('sha256').update(JSON.stringify(v)).digest('hex');
const KEEP = 24 * 3600;

/**
 * Repeats (S9). The first answer is given again BEFORE the authenticator code is checked, but only after token and role, and only for the same person,
 * path and content (without "code"). The same key with other content is 422. Refusals are not remembered. Keys are kept for 24 hours.
 */
export async function withIdempotency(
  d: StaffDeps, req: FastifyRequest, reply: FastifyReply, staff: Staff,
  body: Record<string, unknown>,
  run: () => Promise<{ status: number; body: unknown } | { refused: true }>,
): Promise<FastifyReply> {
  const key = String(req.headers['idempotency-key'] ?? '');
  if (!key || key.length > 200) return problem(reply, req, 400, 'idempotency_key_required', 'The request needs an Idempotency-Key.');
  const { code: _code, ...content } = body;
  const h = sha([req.method, req.url.split('?')[0], content]);
  const k = `staff:idem:${staff.id}:${createHash('sha256').update(key).digest('hex')}`;
  const stored = await d.valkey.get(k);
  if (stored) {
    const s = JSON.parse(stored) as { hash: string; status: number; body: unknown };
    if (s.hash !== h) return problem(reply, req, 422, 'idempotency_conflict', 'That Idempotency-Key was already used for something else.');
    return reply.status(s.status).header('Idempotent-Replay', 'true').send(s.body);
  }
  const r = await run();
  if ('refused' in r) return reply;
  await d.valkey.set(k, JSON.stringify({ hash: h, status: r.status, body: r.body }), 'EX', KEEP);
  return reply.status(r.status).send(r.body);
}

/**
 * A fresh authenticator code of the person who clicked. Five wrong tries = 15 minutes pause (429 + Retry-After). A code of a time step that was
 * already spent is "code_used". Returns true when the code is good; otherwise the reply is already sent.
 */
export async function checkCode(d: StaffDeps, req: FastifyRequest, reply: FastifyReply, staff: Staff, code: unknown): Promise<boolean> {
  const lock = `staff:code:${staff.id}`;
  const n = Number((await d.valkey.get(lock)) ?? 0);
  if (n >= 5) {
    const ttl = Math.max(1, await d.valkey.ttl(lock));
    void problem(reply.header('Retry-After', String(ttl)), req, 429, 'code_locked', 'Too many wrong codes. Wait 15 minutes.');
    return false;
  }
  if (!d.mfaKey) {
    void problem(reply, req, 503, 'unavailable', 'Codes cannot be checked on this server yet.');
    return false;
  }
  const r = await verifyTotpResult(d.identity, d.mfaKey, staff.id, String(code ?? ''), { confirmed: true });
  if (r === 'ok') {
    await clear(d.valkey, lock);
    return true;
  }
  if (r === 'wrong') {
    await hit(d.valkey, lock, 5, 900);
    void problem(reply, req, 422, 'code_wrong', 'The code is not right. Try the next one.');
  } else void problem(reply, req, 409, 'code_used', 'That code was already used. Wait for the next one.');
  return false;
}

export const person = (r: { id: string; roll_no: string | null; real_name: string | null; display_name: string; email: string }) => ({
  id: r.id, roll_no: r.roll_no, real_name: r.real_name ?? r.display_name, display_name: r.display_name, email: String(r.email),
});

export interface Cursor { t: string; id: string }
export const encodeCursor = (c: Cursor): string => Buffer.from(JSON.stringify(c)).toString('base64url');
export function decodeCursor(s: unknown): Cursor | undefined | 'bad' {
  if (s === undefined || s === '') return undefined;
  try {
    const c = JSON.parse(Buffer.from(String(s), 'base64url').toString('utf8')) as Cursor;
    if (typeof c.t !== 'string' || Number.isNaN(Date.parse(c.t)) || !UUID.test(c.id)) return 'bad';
    return c;
  } catch {
    return 'bad';
  }
}
