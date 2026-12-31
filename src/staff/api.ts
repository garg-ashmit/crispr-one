import { randomBytes, randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { hit } from '../auth/limits.js';
import { hasSecondFactor } from '../auth/mfa.js';
import { HELP_APPS, helpAppName, serveHeaders } from '../help/files.js';
import type { ObjectStore } from '../storage/store.js';
import { APP_META, appSwitches, appUrl } from '../web/apps.js';
import { describeBrowser } from '../web/places.js';
import { ICON_NAMES } from '../web/render.js';
import { adminBook } from '../ledger/transfer.js';
import { checkCode, decodeCursor, encodeCursor, person, problem, makeAuth, topRole, withIdempotency, UUID, type StaffDeps } from './common.js';
import { audit, notify } from './notify.js';
import { createJob, parseTarget, resolveTarget, runJob, tokensAffected } from './tokens.js';

// THE STAFF API (infra/contracts/STAFF_API.txt v1.1). Server to server only: the moderator portal calls it with the token of the person who clicked.
// Every call: token, then role (read again from the database), then the rest. POSTs carry an Idempotency-Key. Answers are never cached.

export interface StaffApiDeps extends StaffDeps {
  store?: ObjectStore;
}

const PAGE = 20;
const refuse = (_sent: unknown): { refused: true } => ({ refused: true });
const CATEGORIES = ['student', 'teacher', 'club'] as const;
const PERSON_COLS = `u.id, u.roll_no, u.real_name, u.display_name, u.email`;

export async function registerStaffApi(app: FastifyInstance, d: StaffApiDeps): Promise<void> {
  const auth = makeAuth(d);
  const body = (req: { body?: unknown }): Record<string, unknown> => (req.body && typeof req.body === 'object' ? (req.body as Record<string, unknown>) : {});
  const limit = (v: unknown): number => Math.min(Math.max(Math.trunc(Number(v) || PAGE), 1), 50);

  // ---- the usual numbers for the staff portal (MODERATION_API.txt): only numbers, never anything about one person ----
  app.get('/v1/moderation/summary', async (req, reply) => {
    const s = await auth(req, reply, 'staff');
    if (!s) return reply;
    if (!(await hit(d.valkey, `rl:staffsummary:${s.id}`, 60, 60))) return problem(reply, req, 429, 'rate_limited', 'Too many requests. Try again in a minute.');
    const acc = (await d.identity.query<{ n: string; oldest: Date | null }>(`SELECT count(*) AS n, min(created_at) AS oldest FROM users WHERE approval = 'waiting' AND status = 'active'`)).rows[0]!;
    const help = (await d.identity.query<{ n: string; oldest: Date | null }>(`SELECT count(*) AS n, min(created_at) AS oldest FROM help_requests WHERE status <> 'done' AND ($1 OR NOT admins_only)`, [s.admin])).rows[0]!;
    const items = [
      { kind: 'accounts', label: 'Accounts waiting', waiting: Number(acc.n), oldest_at: acc.oldest?.toISOString() ?? null, path: '/' },
      { kind: 'help', label: 'Help requests', waiting: Number(help.n), oldest_at: help.oldest?.toISOString() ?? null, path: '/' },
    ];
    if (s.admin) {
      const clubs = (await d.identity.query<{ n: string; oldest: Date | null }>(`SELECT count(*) AS n, min(created_at) AS oldest FROM club_requests WHERE status = 'open'`)).rows[0]!;
      items.push({ kind: 'clubs', label: 'Club requests', waiting: Number(clubs.n), oldest_at: clubs.oldest?.toISOString() ?? null, path: '/' });
    }
    return reply.send({ app: 'crisper-one', items });
  });

  // ---- accounts that wait for a decision (name-style e-mail) ----
  const accountsList = async (req: import('fastify').FastifyRequest<{ Querystring: Record<string, string> }>, reply: import('fastify').FastifyReply) => {
    const s = await auth(req, reply, 'staff');
    if (!s) return reply;
    const state = req.query.state === 'decided' ? 'decided' : req.query.state === undefined || req.query.state === 'waiting' ? 'waiting' : null;
    const cur = decodeCursor(req.query.cursor);
    if (!state || cur === 'bad') return problem(reply, req, 400, 'invalid_request', 'The request is not valid.');
    const n = limit(req.query.limit);
    const sql =
      state === 'waiting'
        ? `SELECT ${PERSON_COLS}, u.created_at, u.created_at AS sort FROM users u WHERE u.approval = 'waiting' AND u.status = 'active' AND ($1::timestamptz IS NULL OR (u.created_at, u.id) > ($1, $2::uuid)) ORDER BY u.created_at, u.id LIMIT $3`
        : `SELECT ${PERSON_COLS}, u.created_at, u.roles, u.decided_at, u.decided_at AS sort, b.display_name AS decided_by FROM users u LEFT JOIN users b ON b.id = u.decided_by
            WHERE u.roll_no IS NULL AND u.decided_at > now() - interval '30 days' AND ($1::timestamptz IS NULL OR (u.decided_at, u.id) < ($1, $2::uuid)) ORDER BY u.decided_at DESC, u.id DESC LIMIT $3`;
    const { rows } = await d.identity.query(sql, [cur?.t ?? null, cur?.id ?? randomUUID(), n + 1]);
    const page = rows.slice(0, n);
    const items = page.map((r) => ({
      ...person(r), created_at: (r.created_at as Date).toISOString(),
      ...(state === 'decided' ? { category: topRole(r.roles), decided_at: (r.decided_at as Date).toISOString(), decided_by: r.decided_by ?? null } : {}),
    }));
    const last = page[page.length - 1];
    return reply.send({ items, next_cursor: rows.length > n && last ? encodeCursor({ t: (last.sort as Date).toISOString(), id: last.id }) : null });
  };
  app.get<{ Querystring: Record<string, string> }>('/v1/staff/accounts/waiting', accountsList);
  app.get<{ Querystring: Record<string, string> }>('/v1/staff/accounts', accountsList);

  app.post<{ Params: { id: string }; Body: { category?: string } }>('/v1/staff/accounts/:id/category', async (req, reply) => {
    const s = await auth(req, reply, 'staff');
    if (!s) return reply;
    return withIdempotency(d, req, reply, s, body(req), async () => {
      const category = body(req).category;
      if (!UUID.test(req.params.id) || !(CATEGORIES as readonly unknown[]).includes(category)) return refuse(problem(reply, req, 400, 'invalid_request', 'Choose student, teacher or club.'));
      const u = (await d.identity.query<{ id: string; roles: string[]; roll_no: string | null; approval: string; status: string; real_name: string | null; display_name: string; email: string }>(
        `SELECT u.id, u.roles, u.roll_no, u.approval, u.status, u.real_name, u.display_name, u.email FROM users u WHERE u.id = $1`, [req.params.id])).rows[0];
      if (!u || u.status !== 'active') return refuse(problem(reply, req, 404, 'not_found_person', 'There is no such person.'));
      if (u.roles.includes('moderator') || u.roles.includes('admin')) return refuse(problem(reply, req, 409, 'staff_account', 'The role of a moderator or an admin cannot be set here.'));
      if (u.roll_no) return refuse(problem(reply, req, 409, 'already_decided', 'This account has a roll number, so its category is already clear.'));
      const same = u.approval === 'approved' && topRole(u.roles) === category;
      if (!same) {
        await d.identity.query(`UPDATE users SET roles = ARRAY[$2]::text[], approval = 'approved', decided_at = now(), decided_by = $3, updated_at = now() WHERE id = $1`, [u.id, category, s.id]);
        await audit(d.identity, s.id, 'account.categorised', u.id, { category });
        await notify(d.identity, u.id, 'account_decided', 'Your account was approved', `The team set your account up as: ${category}. Sign in again to see the change everywhere.`);
      }
      return { status: 200, body: { ...person(u), category } };
    });
  });

  // ---- help requests ----
  const helpCols = `r.id AS rid, r.type, r.app, r.status, r.admins_only, r.created_at, r.body, u.id AS uid, u.roll_no, u.real_name, u.display_name, u.email, (SELECT count(*) FROM help_files f WHERE f.request_id = r.id) AS files`;
  const helpItem = (r: Record<string, unknown>) => ({
    id: r.rid, type: r.type, app: r.app, app_name: helpAppName(String(r.app)), status: r.status, admins_only: r.admins_only, created_at: (r.created_at as Date).toISOString(),
    from: person({ ...(r as Parameters<typeof person>[0]), id: String(r.uid) }), excerpt: String(r.body).slice(0, 200), files: Number(r.files),
  });
  app.get<{ Querystring: Record<string, string> }>('/v1/staff/help', async (req, reply) => {
    const s = await auth(req, reply, 'staff');
    if (!s) return reply;
    const cur = decodeCursor(req.query.cursor);
    const st = req.query.status;
    const ty = req.query.type;
    if (cur === 'bad' || (st && !['open', 'working', 'done'].includes(st)) || (ty && !['bug', 'feature', 'feedback'].includes(ty))) return problem(reply, req, 400, 'invalid_request', 'The request is not valid.');
    const n = limit(req.query.limit);
    const { rows } = await d.identity.query(
      `SELECT ${helpCols} FROM help_requests r JOIN users u ON u.id = r.user_id
        WHERE ($1 OR NOT r.admins_only) AND ($2::text IS NULL OR r.status = $2) AND ($3::text IS NULL OR r.type = $3) AND ($7::text IS NULL OR r.app = $7)
          AND ($4::timestamptz IS NULL OR (r.created_at, r.id) < ($4, $5::uuid)) ORDER BY r.created_at DESC, r.id DESC LIMIT $6`,
      [s.admin, st ?? null, ty ?? null, cur?.t ?? null, cur?.id ?? randomUUID(), n + 1, req.query.app || null],
    );
    const page = rows.slice(0, n);
    const last = page[page.length - 1];
    return reply.send({ items: page.map(helpItem), apps: HELP_APPS.map((a) => ({ id: a.id, name: a.name })), next_cursor: rows.length > n && last ? encodeCursor({ t: (last.created_at as Date).toISOString(), id: last.rid }) : null });
  });

  /** One request, or undefined (and the 404 is sent). An "only for admins" one does not exist for a moderator. */
  const oneHelp = async (req: import('fastify').FastifyRequest, reply: import('fastify').FastifyReply, id: string, admin: boolean) => {
    const r = UUID.test(id)
      ? (await d.identity.query(`SELECT ${helpCols} FROM help_requests r JOIN users u ON u.id = r.user_id WHERE r.id = $1 AND ($2 OR NOT r.admins_only)`, [id, admin])).rows[0]
      : undefined;
    if (!r) void problem(reply, req, 404, 'not_found', 'There is no such request.');
    return r;
  };

  app.get<{ Params: { id: string } }>('/v1/staff/help/:id', async (req, reply) => {
    const s = await auth(req, reply, 'staff');
    if (!s) return reply;
    const r = await oneHelp(req, reply, req.params.id, s.admin);
    if (!r) return reply;
    const files = (await d.identity.query(`SELECT id, name, size, content_type, state FROM help_files WHERE request_id = $1 ORDER BY created_at, id`, [r.rid])).rows;
    const replies = (await d.identity.query(`SELECT h.at, h.body, COALESCE(b.display_name, 'Team') AS by FROM help_replies h LEFT JOIN users b ON b.id = h.by_user WHERE h.request_id = $1 ORDER BY h.at, h.id`, [r.rid])).rows;
    const { excerpt: _e, files: _f, ...item } = helpItem(r);
    return reply.send({
      ...item, text: r.body,
      files: files.map((f) => ({ id: f.id, name: f.name, size: Number(f.size), content_type: f.content_type, state: f.state })),
      replies: replies.map((x) => ({ at: (x.at as Date).toISOString(), by: x.by, text: x.body })),
    });
  });

  app.get<{ Params: { id: string; fileId: string } }>('/v1/staff/help/:id/files/:fileId', async (req, reply) => {
    const s = await auth(req, reply, 'staff');
    if (!s) return reply;
    const r = await oneHelp(req, reply, req.params.id, s.admin);
    if (!r) return reply;
    const f = UUID.test(req.params.fileId) ? (await d.identity.query<{ name: string; object_key: string; state: string }>(`SELECT name, object_key, state FROM help_files WHERE id = $1 AND request_id = $2`, [req.params.fileId, r.rid])).rows[0] : undefined;
    if (!f || f.state === 'refused') return problem(reply, req, 404, 'not_found', 'There is no such file.');
    if (f.state !== 'ok') return problem(reply, req, 409, 'file_not_ready', 'The file has not been checked for viruses yet. Try again in a few minutes.');
    const obj = d.store ? await d.store.getStream(f.object_key) : undefined;
    if (!obj) return problem(reply, req, 404, 'not_found', 'There is no such file.');
    const h = serveHeaders(f.name);
    return reply.header('Content-Disposition', h.disposition).header('X-Content-Type-Options', 'nosniff').header('Content-Security-Policy', "default-src 'none'; sandbox").type(h.type).send(obj.stream);
  });

  app.post<{ Params: { id: string }; Body: { text?: string } }>('/v1/staff/help/:id/reply', async (req, reply) => {
    const s = await auth(req, reply, 'staff');
    if (!s) return reply;
    return withIdempotency(d, req, reply, s, body(req), async () => {
      const r = await oneHelp(req, reply, req.params.id, s.admin);
      if (!r) return { refused: true };
      const text = String(body(req).text ?? '').replace(/\r\n/g, '\n').trim();
      if (!text || text.length > 2000) return refuse(problem(reply, req, 422, 'invalid_request', 'Write a reply of 1 to 2000 characters.'));
      await d.identity.query('INSERT INTO help_replies (request_id, by_user, body) VALUES ($1, $2, $3)', [r.rid, s.id, text]);
      await d.identity.query(`UPDATE help_requests SET updated_at = now() WHERE id = $1`, [r.rid]);
      await audit(d.identity, s.id, 'help.reply', String(r.rid));
      await notify(d.identity, String(r.uid), 'help_reply', 'The team answered your request', text.slice(0, 900));
      return { status: 201, body: { ok: true } };
    });
  });

  app.post<{ Params: { id: string }; Body: { status?: string } }>('/v1/staff/help/:id/status', async (req, reply) => {
    const s = await auth(req, reply, 'staff');
    if (!s) return reply;
    return withIdempotency(d, req, reply, s, body(req), async () => {
      const r = await oneHelp(req, reply, req.params.id, s.admin);
      if (!r) return { refused: true };
      const status = body(req).status;
      if (status !== 'open' && status !== 'working' && status !== 'done') return refuse(problem(reply, req, 422, 'invalid_request', 'The status is open, working or done.'));
      await d.identity.query(`UPDATE help_requests SET status = $2, done_at = CASE WHEN $2 = 'done' THEN COALESCE(done_at, now()) ELSE NULL END, updated_at = now() WHERE id = $1`, [r.rid, status]);
      await audit(d.identity, s.id, 'help.status', String(r.rid), { status });
      return { status: 200, body: { id: r.rid, status } };
    });
  });

  // ---- people and moderators (admins) ----
  const withRole = (r: { roles: string[] } & Parameters<typeof person>[0], factor: boolean) => ({ ...person(r), role: topRole(r.roles), second_factor: factor });

  app.get<{ Querystring: { q?: string } }>('/v1/staff/people', async (req, reply) => {
    const s = await auth(req, reply, 'admin');
    if (!s) return reply;
    const q = String(req.query.q ?? '').trim().toLowerCase();
    if (q.length < 2 || q.length > 100) return problem(reply, req, 400, 'invalid_request', 'Type at least 2 characters.');
    const like = `%${q.replace(/[\\%_]/g, '\\$&')}%`;
    const { rows } = await d.identity.query(
      `SELECT ${PERSON_COLS}, u.roles, EXISTS (SELECT 1 FROM mfa_credentials m WHERE m.user_id = u.id AND m.confirmed_at IS NOT NULL) AS factor
         FROM users u WHERE u.status = 'active' AND (u.roll_no LIKE $1 OR lower(u.real_name) LIKE $2 OR lower(u.display_name) LIKE $2 OR u.email::text LIKE $2) ORDER BY u.roll_no NULLS LAST, u.id LIMIT 20`,
      [`${q.replace(/[\\%_]/g, '\\$&')}%`, like],
    );
    return reply.send({ items: rows.map((r) => withRole(r, r.factor)), next_cursor: null });
  });

  app.post<{ Params: { id: string }; Body: { on?: boolean; code?: string } }>('/v1/staff/people/:id/moderator', async (req, reply) => {
    const s = await auth(req, reply, 'admin');
    if (!s) return reply;
    return withIdempotency(d, req, reply, s, body(req), async () => {
      const on = body(req).on;
      if (!UUID.test(req.params.id) || typeof on !== 'boolean') return refuse(problem(reply, req, 400, 'invalid_request', 'Say whether the person should be a moderator (on: true or false).'));
      if (!(await checkCode(d, req, reply, s, body(req).code))) return { refused: true };
      if (req.params.id === s.id) return refuse(problem(reply, req, 409, 'own_account', 'You cannot change your own role.'));
      const u = (await d.identity.query<{ id: string; roles: string[]; roll_no: string | null; real_name: string | null; display_name: string; email: string; status: string }>(`SELECT ${PERSON_COLS}, u.roles, u.status FROM users u WHERE u.id = $1`, [req.params.id])).rows[0];
      if (!u || u.status !== 'active') return refuse(problem(reply, req, 404, 'not_found_person', 'There is no such person.'));
      if (u.roles.includes('admin')) {
        const admins = Number((await d.identity.query<{ n: string }>(`SELECT count(*) AS n FROM users WHERE 'admin' = ANY(roles) AND status = 'active'`)).rows[0]!.n);
        return refuse(problem(reply, req, 409, 'last_admin', admins <= 1 ? 'This is the last admin and cannot be changed.' : 'Admins are only made and changed on the server.'));
      }
      const isMod = u.roles.includes('moderator');
      if (on && !isMod) {
        await d.identity.query(`UPDATE users SET roles = ARRAY['moderator']::text[], updated_at = now() WHERE id = $1`, [u.id]);
        await audit(d.identity, s.id, 'role.moderator_on', u.id, { before: u.roles });
      } else if (!on && isMod) {
        // After a demotion the person is again what they were before (student, teacher or club).
        const prev = (await d.identity.query<{ detail: { before?: string[] } }>(`SELECT detail FROM audit_log WHERE action = 'role.moderator_on' AND target = $1 ORDER BY id DESC LIMIT 1`, [u.id])).rows[0]?.detail.before;
        const back = (prev ?? []).filter((r) => r === 'student' || r === 'teacher' || r === 'club');
        await d.identity.query(`UPDATE users SET roles = $2::text[], updated_at = now() WHERE id = $1`, [u.id, back.length ? back : ['student']]);
        await audit(d.identity, s.id, 'role.moderator_off', u.id, { restored: back.length ? back : ['student'] });
        await d.endEverything(u.id); // every sign-in and refresh token ends at once
      }
      const now = (await d.identity.query<{ roles: string[] }>('SELECT roles FROM users WHERE id = $1', [u.id])).rows[0]!;
      return { status: 200, body: withRole({ ...u, roles: now.roles }, await hasSecondFactor(d.identity, u.id)) };
    });
  });

  // ---- tokens for many people (admins): a preview, then apply with a code ----
  type Preview = { admin: string; action: 'give' | 'take' | 'freeze' | 'unfreeze'; amount?: number; ids: string[] };
  app.post<{ Body: { target?: unknown; action?: string; amount?: number } }>('/v1/staff/tokens/preview', async (req, reply) => {
    const s = await auth(req, reply, 'admin');
    if (!s) return reply;
    return withIdempotency(d, req, reply, s, body(req), async () => {
      const b = body(req);
      const action = b.action;
      const target = parseTarget(b.target);
      const needsAmount = action === 'give' || action === 'take';
      const amountOk = typeof b.amount === 'number' && Number.isInteger(b.amount) && b.amount >= 1 && b.amount <= 99;
      if (!target || !(['give', 'take', 'freeze', 'unfreeze'] as unknown[]).includes(action) || (needsAmount && !amountOk) || (!needsAmount && b.amount !== undefined)) {
        return refuse(problem(reply, req, 422, 'invalid_request', needsAmount && !amountOk ? 'The amount is a whole number from 1 to 99 per person.' : 'The target or the action is not valid.'));
      }
      const people = await resolveTarget(d.identity, target);
      if (target.kind === 'person' && !people.length) return refuse(problem(reply, req, 404, 'not_found_person', 'There is no such person (teachers have no tokens).'));
      const ids = people.map((p) => p.id);
      const total = await tokensAffected(d.ledger, action as Preview['action'], needsAmount ? (b.amount as number) : undefined, ids);
      const id = randomUUID();
      const stored: Preview = { admin: s.id, action: action as Preview['action'], ...(needsAmount ? { amount: b.amount as number } : {}), ids };
      await d.valkey.set(`staff:preview:${id}`, JSON.stringify(stored), 'EX', 600);
      return { status: 200, body: { preview_id: id, people: ids.length, total, sample: people.slice(0, 5).map((p) => ({ real_name: p.real_name, roll_no: p.roll_no })), expires_at: new Date(Date.now() + 600_000).toISOString() } };
    });
  });

  app.post<{ Body: { preview_id?: string; reason?: string; code?: string } }>('/v1/staff/tokens/apply', async (req, reply) => {
    const s = await auth(req, reply, 'admin');
    if (!s) return reply;
    return withIdempotency(d, req, reply, s, body(req), async () => {
      const b = body(req);
      const reason = String(b.reason ?? '').trim();
      if (typeof b.preview_id !== 'string' || !UUID.test(b.preview_id) || !reason || reason.length > 300) return refuse(problem(reply, req, 422, 'invalid_request', 'A preview and a reason of 1 to 300 characters are needed.'));
      const raw = await d.valkey.get(`staff:preview:${b.preview_id}`);
      const pv = raw ? (JSON.parse(raw) as Preview) : undefined;
      if (!pv || pv.admin !== s.id) return refuse(problem(reply, req, 409, 'preview_expired', 'This preview has expired or was already used. Make a new one.'));
      if (!(await checkCode(d, req, reply, s, b.code))) return { refused: true };
      if ((await d.valkey.getdel(`staff:preview:${b.preview_id}`)) === null) return refuse(problem(reply, req, 409, 'preview_expired', 'This preview has expired or was already used. Make a new one.'));
      if (!pv.ids.length) return refuse(problem(reply, req, 422, 'no_people', 'The preview names nobody.'));
      const jobId = await createJob(d.ledger, { admin: s.id, action: pv.action, ...(pv.amount ? { amount: pv.amount } : {}), reason, ids: pv.ids });
      await audit(d.identity, s.id, `tokens.${pv.action}`, null, { job: jobId, people: pv.ids.length, amount: pv.amount ?? null, reason });
      void runJob(d.ledger, jobId).catch((e) => req.log.error({ err: (e as Error).message, job: jobId }, 'token job failed'));
      return { status: 202, body: { job_id: jobId } };
    });
  });

  app.get<{ Params: { id: string } }>('/v1/staff/tokens/jobs/:id', async (req, reply) => {
    const s = await auth(req, reply, 'admin');
    if (!s) return reply;
    const j = UUID.test(req.params.id) ? (await d.ledger.query(`SELECT state, done, people, tokens, skipped FROM token_jobs WHERE id = $1`, [req.params.id])).rows[0] : undefined;
    if (!j) return problem(reply, req, 404, 'not_found', 'There is no such job.');
    return reply.send({ state: j.state, done: j.done, people: j.people, tokens: Number(j.tokens), skipped: j.skipped });
  });

  // ---- requests of clubs (admins) ----
  app.get<{ Querystring: Record<string, string> }>('/v1/staff/clubs/requests', async (req, reply) => {
    const s = await auth(req, reply, 'admin');
    if (!s) return reply;
    const cur = decodeCursor(req.query.cursor);
    if (cur === 'bad') return problem(reply, req, 400, 'invalid_request', 'The request is not valid.');
    const n = limit(req.query.limit);
    const { rows } = await d.identity.query(
      `SELECT r.id AS rid, r.kind, r.amount, r.cpu, r.memory_gb, r.disk_gb, r.why, r.created_at, u.id AS uid, u.roll_no, u.real_name, u.display_name, u.email FROM club_requests r JOIN users u ON u.id = r.user_id
        WHERE r.status = 'open' AND ($1::timestamptz IS NULL OR (r.created_at, r.id) > ($1, $2::uuid)) ORDER BY r.created_at, r.id LIMIT $3`,
      [cur?.t ?? null, cur?.id ?? randomUUID(), n + 1],
    );
    const page = rows.slice(0, n);
    const last = page[page.length - 1];
    return reply.send({
      items: page.map((r) => ({ id: r.rid, kind: r.kind, club: person({ ...r, id: r.uid }), amount: r.amount, cpu: r.cpu, memory_gb: r.memory_gb, disk_gb: r.disk_gb, why: r.why, created_at: (r.created_at as Date).toISOString() })),
      next_cursor: rows.length > n && last ? encodeCursor({ t: (last.created_at as Date).toISOString(), id: last.rid }) : null,
    });
  });

  app.post<{ Params: { id: string }; Body: { decision?: string; text?: string; code?: string } }>('/v1/staff/clubs/requests/:id/decision', async (req, reply) => {
    const s = await auth(req, reply, 'admin');
    if (!s) return reply;
    return withIdempotency(d, req, reply, s, body(req), async () => {
      const b = body(req);
      const text = String(b.text ?? '').trim();
      if (!UUID.test(req.params.id) || (b.decision !== 'yes' && b.decision !== 'no') || text.length > 1000) return refuse(problem(reply, req, 422, 'invalid_request', 'The decision is yes or no, with a text of at most 1000 characters.'));
      const r = (await d.identity.query<{ id: string; user_id: string; kind: string; amount: number | null; status: string }>(`SELECT id, user_id, kind, amount, status FROM club_requests WHERE id = $1`, [req.params.id])).rows[0];
      if (!r) return refuse(problem(reply, req, 404, 'not_found', 'There is no such request.'));
      if (r.status !== 'open') return refuse(problem(reply, req, 409, 'already_decided', 'This request was already decided.'));
      const tokens = b.decision === 'yes' && r.kind === 'tokens';
      if (tokens && !(await checkCode(d, req, reply, s, b.code))) return { refused: true };
      const upd = await d.identity.query(`UPDATE club_requests SET status = $2, decided_by = $3, decided_at = now(), decision_text = $4 WHERE id = $1 AND status = 'open'`, [r.id, b.decision, s.id, text || null]);
      if (!upd.rowCount) return refuse(problem(reply, req, 409, 'already_decided', 'This request was already decided.'));
      if (tokens) {
        // Yes to tokens books them at once, under a key made from the request, so a repeat can never pay twice.
        await adminBook(d.ledger, { action: 'give', amount: r.amount!, reason: `Club request approved${text ? `: ${text}` : ''}`.slice(0, 300), userId: r.user_id, key: `club:${r.id}` });
      }
      await audit(d.identity, s.id, 'club.decision', r.id, { decision: b.decision, kind: r.kind });
      const what = r.kind === 'tokens' ? 'tokens' : r.kind === 'machine' ? 'a permanent Linux machine' : 'hosting';
      await notify(d.identity, r.user_id, 'club_decision', b.decision === 'yes' ? `Your request for ${what} was approved` : `Your request for ${what} was not approved`, text || (b.decision === 'yes' ? (tokens ? `${r.amount} tokens were added to your balance.` : 'The team will set it up by hand and write to you.') : 'The team did not approve it this time.'));
      return { status: 200, body: { id: r.id, decision: b.decision } };
    });
  });

  // ---- S14: sign-ins of staff (admin only). Read from the append-only audit log: 90 days, nobody can delete a line. ----
  app.get<{ Querystring: Record<string, string> }>('/v1/staff/sign-ins', async (req, reply) => {
    const s = await auth(req, reply, 'admin');
    if (!s) return reply;
    // the cursor is the number of the last line seen (the audit log numbers its lines)
    const raw = req.query.cursor;
    const after = raw ? Buffer.from(String(raw), 'base64url').toString('utf8') : null;
    if (after !== null && !/^\d{1,18}$/.test(after)) return problem(reply, req, 400, 'invalid_request', 'The request is not valid.');
    const n = limit(req.query.limit);
    const { rows } = await d.identity.query(
      `SELECT a.id, a.at, a.action, a.detail, u.real_name, u.display_name, u.roles
         FROM audit_log a JOIN users u ON u.id = a.actor
        WHERE a.at > now() - interval '90 days'
          AND ((a.action = 'signin.mfa' AND a.detail->>'staff' = 'true') OR (a.action IN ('mfa.failed', 'mfa.locked') AND u.roles && ARRAY['moderator','admin']))
          AND ($1::bigint IS NULL OR a.id < $1::bigint)
        ORDER BY a.id DESC LIMIT $2`,
      [after, n + 1],
    );
    const page = rows.slice(0, n);
    const last = page[page.length - 1];
    const items = page.map((r) => ({
      at: (r.at as Date).toISOString(),
      person: { real_name: r.real_name ?? r.display_name, role: topRole(r.roles as string[]) },
      result: r.action === 'signin.mfa' ? 'ok' : r.action === 'mfa.failed' ? 'code_wrong' : 'locked',
      browser: describeBrowser(String((r.detail as { ua?: string }).ua ?? '')), address: String((r.detail as { ip?: string }).ip ?? ''),
    }));
    return reply.send({ items, next_cursor: rows.length > n && last ? Buffer.from(String(last.id)).toString('base64url') : null });
  });

  // ---- the app buttons (S12): on, or "Coming soon" (not a link). Only the button changes; the app keeps running. ----
  const appRows = async () => {
    const sw = await appSwitches(d.identity);
    return Object.entries(APP_META).map(([id, m]) => {
      const has = !!appUrl(process.env, m.env);
      return { id, name: m.name, state: (sw.get(id) ?? (has ? 'on' : 'soon')) as 'on' | 'soon', has_address: has };
    });
  };
  const ownRow = (r: { slug: string; name: string; description: string; icon: string; url: string | null; status: string }) =>
    ({ id: r.slug, name: r.name, state: r.status === 'live' ? 'on' : 'soon', has_address: !!r.url, text: r.description, link: r.url, icon: r.icon, own: true });
  const OWN_COLS = 'slug, name, description, icon, url, status';
  app.get('/v1/staff/apps', async (req, reply) => {
    const s = await auth(req, reply, 'admin');
    if (!s) return reply;
    const own = (await d.identity.query(`SELECT ${OWN_COLS} FROM service_tiles WHERE own ORDER BY created_at`)).rows;
    const known = (await appRows()).map((a) => ({ ...a, text: APP_META[a.id]!.description, link: appUrl(process.env, APP_META[a.id]!.env), icon: APP_META[a.id]!.icon ?? a.id, own: false }));
    return reply.send({ items: [...known, ...own.map(ownRow)] });
  });
  // S13: admins add, change and remove their own buttons. Every call needs the authenticator code and is logged with before and after.
  const readApp = (b: Record<string, unknown>, partial: boolean) => {
    const out: { name?: string; text?: string; link?: string; icon?: string; state?: 'on' | 'soon' } = {};
    const str = (v: unknown, max: number) => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim() : '').slice(0, max + 1);
    // eslint-disable-next-line no-control-regex
    const bad = (v: string, max: number) => !v || v.length > max || /[\u0000-\u001f\u007f]/.test(v);
    if (!partial || b.name !== undefined) { const v = str(b.name, 40); if (bad(v, 40)) return 'The name needs 1 to 40 characters.'; out.name = v; }
    if (!partial || b.text !== undefined) { const v = str(b.text, 140); if (bad(v, 140)) return 'The text needs 1 to 140 characters.'; out.text = v; }
    if (!partial || b.link !== undefined) {
      const v = typeof b.link === 'string' ? b.link.trim() : '';
      let ok = false;
      try { const u = new URL(v); ok = u.protocol === 'https:' && !!u.hostname && v.length <= 300; } catch { /* not an address */ }
      if (!ok) return 'The link must be an https address.';
      out.link = v;
    }
    if (!partial || b.icon !== undefined) { const v = typeof b.icon === 'string' ? b.icon : ''; if (!ICON_NAMES.includes(v)) return 'Choose an icon from our set.'; out.icon = v; }
    if (b.state !== undefined || !partial) { const v = b.state ?? 'on'; if (v !== 'on' && v !== 'soon') return 'The state is "on" or "soon".'; out.state = v; }
    return out;
  };
  app.post<{ Body: Record<string, unknown> }>('/v1/staff/apps', async (req, reply) => {
    const s = await auth(req, reply, 'admin');
    if (!s) return reply;
    return withIdempotency(d, req, reply, s, body(req), async () => {
      if (!(await checkCode(d, req, reply, s, body(req).code))) return { refused: true };
      const v = readApp(body(req), false);
      if (typeof v === 'string') return refuse(problem(reply, req, 422, 'invalid_request', v));
      if (Number((await d.identity.query('SELECT count(*) AS n FROM service_tiles WHERE own')).rows[0].n) >= 30) return refuse(problem(reply, req, 409, 'too_many', 'There are already 30 own buttons. Remove one first.'));
      const id = `app-${randomBytes(4).toString('hex')}`;
      const status = v.state === 'soon' ? 'coming_soon' : 'live';
      const r = await d.identity.query(`INSERT INTO service_tiles (slug, name, description, icon, url, status, own, sort_order) VALUES ($1,$2,$3,$4,$5,$6,true,200) RETURNING ${OWN_COLS}`, [id, v.name, v.text, v.icon, v.link, status]);
      await audit(d.identity, s.id, 'app.add', id, { before: null, after: ownRow(r.rows[0]) });
      return { status: 201, body: ownRow(r.rows[0]) };
    });
  });
  app.patch<{ Params: { id: string }; Body: Record<string, unknown> }>('/v1/staff/apps/:id', async (req, reply) => {
    const s = await auth(req, reply, 'admin');
    if (!s) return reply;
    return withIdempotency(d, req, reply, s, body(req), async () => {
      if (!(await checkCode(d, req, reply, s, body(req).code))) return { refused: true };
      const cur = (await d.identity.query(`SELECT ${OWN_COLS}, own FROM service_tiles WHERE slug = $1`, [req.params.id])).rows[0];
      if (!cur && !Object.hasOwn(APP_META, req.params.id)) return refuse(problem(reply, req, 404, 'not_found', 'There is no such app.'));
      if (!cur?.own) return refuse(problem(reply, req, 409, 'not_own', 'This button belongs to the platform. Only buttons you added can be changed.'));
      const v = readApp(body(req), true);
      if (typeof v === 'string') return refuse(problem(reply, req, 422, 'invalid_request', v));
      const status = v.state ? (v.state === 'soon' ? 'coming_soon' : 'live') : cur.status;
      const r = await d.identity.query(`UPDATE service_tiles SET name = $2, description = $3, icon = $4, url = $5, status = $6, updated_at = now() WHERE slug = $1 AND own RETURNING ${OWN_COLS}`,
        [req.params.id, v.name ?? cur.name, v.text ?? cur.description, v.icon ?? cur.icon, v.link ?? cur.url, status]);
      await audit(d.identity, s.id, 'app.change', req.params.id, { before: ownRow(cur), after: ownRow(r.rows[0]) });
      return { status: 200, body: ownRow(r.rows[0]) };
    });
  });
  app.delete<{ Params: { id: string }; Body: Record<string, unknown> }>('/v1/staff/apps/:id', async (req, reply) => {
    const s = await auth(req, reply, 'admin');
    if (!s) return reply;
    return withIdempotency(d, req, reply, s, body(req), async () => {
      if (!(await checkCode(d, req, reply, s, body(req).code))) return { refused: true };
      const cur = (await d.identity.query(`SELECT ${OWN_COLS}, own FROM service_tiles WHERE slug = $1`, [req.params.id])).rows[0];
      if (!cur && !Object.hasOwn(APP_META, req.params.id)) return refuse(problem(reply, req, 404, 'not_found', 'There is no such app.'));
      if (!cur?.own) return refuse(problem(reply, req, 409, 'not_own', 'This button belongs to the platform. Only buttons you added can be removed.'));
      await d.identity.query('DELETE FROM service_tiles WHERE slug = $1 AND own', [req.params.id]);
      await audit(d.identity, s.id, 'app.remove', req.params.id, { before: ownRow(cur), after: null });
      return { status: 200, body: { id: req.params.id, deleted: true } };
    });
  });
  app.post<{ Params: { id: string }; Body: { state?: string } }>('/v1/staff/apps/:id', async (req, reply) => {
    const s = await auth(req, reply, 'admin');
    if (!s) return reply;
    return withIdempotency(d, req, reply, s, body(req), async () => {
      const m = Object.hasOwn(APP_META, req.params.id) ? APP_META[req.params.id] : undefined;
      const state = body(req).state;
      if (!m) return refuse(problem(reply, req, 404, 'not_found', 'There is no such app.'));
      if (state !== 'on' && state !== 'soon') return refuse(problem(reply, req, 422, 'invalid_request', 'The state is "on" or "soon".'));
      if (state === 'on' && !appUrl(process.env, m.env)) return refuse(problem(reply, req, 409, 'no_address', 'This app has no address in the settings yet.'));
      await d.identity.query(`INSERT INTO app_switches (app_id, state, changed_by) VALUES ($1,$2,$3) ON CONFLICT (app_id) DO UPDATE SET state = EXCLUDED.state, changed_by = EXCLUDED.changed_by, changed_at = now()`, [req.params.id, state, s.id]);
      await audit(d.identity, s.id, 'app.switch', req.params.id, { state });
      return { status: 200, body: { id: req.params.id, name: m.name, state, has_address: !!appUrl(process.env, m.env) } };
    });
  });
}
