import { randomUUID } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Pool } from 'pg';
import { count, hit } from '../auth/limits.js';
import type { Redis } from 'ioredis';
import { HELP_APPS, checkHead, cleanFileName, DAILY_HELP_LIMIT, HEAD_BYTES, HELP_TYPES, MAX_BODY, MAX_BYTES, MAX_FILES, UPLOADS_AT_ONCE, UPLOAD_WAIT_MS } from '../help/files.js';
import { UploadGate } from '../help/gate.js';
import { TooLargeError, type ObjectStore } from '../storage/store.js';
import { scannerUp } from '../help/scan.js';
import { errorPage, helpPage, type Viewer } from './pages.js';

// The Help page: a form for the team (bug, feature, feedback) with attachments, the person's own requests, and, for club accounts, club requests.
// Files go to the private bucket under help/ and nobody can open one until the virus scan says ok. No scanner reachable = the files wait, the text arrives at once.

interface Session extends Viewer { id: string }
export interface HelpHelpers {
  session: (req: FastifyRequest, reply: FastifyReply) => Promise<Session | undefined>;
  csrfOk: (s: { csrf: string }, given: unknown) => boolean;
  audit: (action: string, actor: string | null) => Promise<unknown>;
}
export interface HelpCtx { identity: Pool; valkey: Redis; store?: ObjectStore; envName?: string; /** Tests may use a gate with other numbers. */ gate?: UploadGate }

const TOKEN = new Set(['tokens', 'machine', 'hosting']);
const whole = (v: unknown, min: number, max: number): number | null => {
  const s = String(v ?? '').trim();
  if (!s) return null;
  const n = Number(s);
  return Number.isInteger(n) && n >= min && n <= max ? n : NaN;
};

export function registerHelp(app: FastifyInstance, ctx: HelpCtx, h: HelpHelpers): void {
  const gate = ctx.gate ?? new UploadGate(UPLOADS_AT_ONCE, UPLOAD_WAIT_MS);
  const today = async (userId: string): Promise<number> =>
    Number((await ctx.identity.query<{ n: string }>(`SELECT count(*) AS n FROM help_requests WHERE user_id = $1 AND created_at >= date_trunc('day', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'`, [userId])).rows[0]!.n);

  /** The role is read from the database: the sign-in may be older than the decision of the team. */
  const isClubNow = async (userId: string): Promise<boolean> => !!(await ctx.identity.query(`SELECT 1 FROM users WHERE id = $1 AND 'club' = ANY(roles)`, [userId])).rowCount;

  const show = async (s: Session, o: { message?: string; ok?: boolean; form?: { type?: string; app?: string; text?: string; adminsOnly?: boolean } } = {}) => {
    const own = (await ctx.identity.query(`SELECT id, type, app, body, status, admins_only, created_at FROM help_requests WHERE user_id = $1 ORDER BY created_at DESC, id DESC LIMIT 20`, [s.sub])).rows;
    const ids = own.map((r) => r.id as string);
    const files = ids.length ? (await ctx.identity.query(`SELECT request_id, name, state FROM help_files WHERE request_id = ANY($1::uuid[]) ORDER BY created_at`, [ids])).rows : [];
    const replies = ids.length ? (await ctx.identity.query(`SELECT r.request_id, r.body, r.at, COALESCE(u.display_name, 'Team') AS by FROM help_replies r LEFT JOIN users u ON u.id = r.by_user WHERE r.request_id = ANY($1::uuid[]) ORDER BY r.at`, [ids])).rows : [];
    const isClub = await isClubNow(s.sub);
    const club = isClub ? (await ctx.identity.query(`SELECT kind, amount, status, decision_text, created_at FROM club_requests WHERE user_id = $1 ORDER BY created_at DESC LIMIT 20`, [s.sub])).rows : [];
    return helpPage(s, { ...o, scannerDown: !(await scannerUp()), own, files, replies, isClub, club, sentToday: await today(s.sub) });
  };

  app.get('/help', async (req, reply) => {
    const s = await h.session(req, reply);
    if (!s) return reply;
    // /help?category=feature (or bug, feedback) opens the form with that kind already chosen; anything else changes nothing.
    const cat = String((req.query as { category?: string } | undefined)?.category ?? '');
    return reply.type('text/html').send(await show(s, Object.hasOwn(HELP_TYPES, cat) ? { form: { type: cat } } : {}));
  });

  // Up to 5 files of up to 50 MB: this route (only) takes a large body, and reads it as a stream: each file goes to the bucket while it arrives, so a file
  // is never whole in memory. Order of work: the person, the daily limit and the size of the body are looked at BEFORE a byte of the body is read; then the
  // turn (two uploads at a time, one per person; others wait up to two minutes); the form field csrf must come before the first file.
  // The reverse proxy must allow the same body on /help (260m) and wait long enough (proxy_read_timeout).
  type Form = { type?: string; app?: string; text?: string; adminsOnly?: boolean };
  app.post('/help', { bodyLimit: MAX_BODY }, async (req, reply) => {
    const s = await h.session(req, reply);
    if (!s) return reply;
    const day = `rl:help:${s.sub}:${new Date().toISOString().slice(0, 10)}`;
    const fail = async (status: number, message: string, form?: Form) => reply.code(status).type('text/html').send(await show(s, { message, ...(form ? { form } : {}) }));
    const cl = Number(req.headers['content-length']);
    if (!Number.isFinite(cl) || cl <= 0) return reply.code(411).type('text/html').send(errorPage('Not accepted', 'The request has no length.'));
    if (cl > MAX_BODY) return fail(413, 'That is too much at once (5 files, 50 MB each).');
    if ((await count(ctx.valkey, day)) >= DAILY_HELP_LIMIT) return fail(429, `You can send ${DAILY_HELP_LIMIT} requests a day. Try again tomorrow.`);

    // wait for a turn; leaving the page while waiting gives the place up
    let aborted = false;
    const onClose = new Set<() => void>();
    req.socket.once('close', () => { aborted = true; for (const f of onClose) f(); });
    const turn = await gate.enter(s.sub, { get aborted() { return aborted; }, onAbort: (f) => { onClose.add(f); } });
    if (turn === 'busy') return fail(429, 'You are already sending something. Try again in a minute.');
    if (turn === 'timeout') return fail(429, 'Many people are uploading right now. Try again in a minute.');
    if (turn === 'gone') return reply;
    try {
      return await receive(req, reply, s, day, fail);
    } finally {
      gate.leave(s.sub);
    }
  });

  async function receive(req: FastifyRequest, reply: FastifyReply, s: Session, day: string, fail: (status: number, message: string, form?: Form) => Promise<FastifyReply>): Promise<FastifyReply> {
    const f: Record<string, string> = {};
    const saved: { id: string; name: string; size: number; type: string; key: string }[] = [];
    const requestId = randomUUID();
    const form = (): Form => ({ type: f.type, app: f.app, text: f.text, adminsOnly: f.admins_only === '1' });
    const abandon = async () => { if (ctx.store) for (const x of saved) await ctx.store.delete(x.key).catch(() => undefined); };
    let csrfChecked = false;
    try {
      for await (const part of req.parts({ limits: { fileSize: MAX_BYTES, files: MAX_FILES + 1, fields: 12, parts: 24 } })) {
        if (part.type === 'file') {
          if (!csrfChecked) { part.file.resume(); await abandon(); return reply.code(403).type('text/html').send(errorPage('Forbidden', 'The request could not be verified.')); }
          if (part.fieldname !== 'files' || (!part.filename && !ctx.store)) { part.file.resume(); continue; }
          // the first bytes decide the kind; the rest is passed on without being kept
          const it = part.file[Symbol.asyncIterator]() as AsyncIterator<Buffer>;
          const first: Buffer[] = [];
          let have = 0;
          let ended = false;
          while (have < HEAD_BYTES && !ended) {
            const n = await it.next();
            if (n.done) ended = true;
            else { first.push(n.value); have += n.value.length; }
          }
          const head = Buffer.concat(first);
          if (!part.filename && head.length === 0) continue; // an empty file box
          if (saved.length >= MAX_FILES) { part.file.resume(); await abandon(); return await fail(400, `At most ${MAX_FILES} files.`, form()); }
          const name = cleanFileName(part.filename);
          const c = checkHead(name, head);
          if (!c.ok) { part.file.resume(); await abandon(); return await fail(400, c.why, form()); }
          if (!ctx.store) { part.file.resume(); continue; } // no storage on this server: the text still goes through
          const id = randomUUID();
          const key = `${ctx.envName ?? 'dev'}/help/${requestId}/${id}`;
          async function* whole(): AsyncGenerator<Buffer> { yield head; if (!ended) for (;;) { const n = await it.next(); if (n.done) return; yield n.value; } }
          let size: number;
          try {
            size = await ctx.store.putStream(key, whole(), 'application/octet-stream', MAX_BYTES);
          } catch (e) {
            await ctx.store.delete(key).catch(() => undefined);
            throw e;
          }
          if (part.file.truncated) { await ctx.store.delete(key).catch(() => undefined); await abandon(); return await fail(413, `${name} is too large (50 MB at most).`, form()); }
          saved.push({ id, name, size, type: c.type, key });
        } else {
          f[part.fieldname] = String(part.value ?? '');
          if (part.fieldname === 'csrf') {
            if (!h.csrfOk(s, f.csrf)) { await abandon(); return reply.code(403).type('text/html').send(errorPage('Forbidden', 'The request could not be verified.')); }
            csrfChecked = true;
          }
        }
      }
    } catch (e) {
      await abandon();
      const code = (e as { code?: string }).code;
      if (e instanceof TooLargeError || code === 'FST_REQ_FILE_TOO_LARGE') return fail(413, 'A file is too large (50 MB at most).');
      return fail(400, 'The upload could not be read. Try again.');
    }
    if (!csrfChecked) { await abandon(); return reply.code(403).type('text/html').send(errorPage('Forbidden', 'The request could not be verified.')); }
    const text = String(f.text ?? '').replace(/\r\n/g, '\n').trim();
    if (!(f.type! in HELP_TYPES) || !HELP_APPS.some((a) => a.id === String(f.app)) || !text || text.length > 4000) {
      await abandon();
      return fail(400, !text ? 'Write what happened or what you would like.' : text.length > 4000 ? 'The text can have at most 4000 characters.' : 'Choose what it is about and which app.', form());
    }
    // 5 a day: counted here, once the request is good (nothing runs in parallel for one person: the gate lets one upload per person through)
    if (!(await hit(ctx.valkey, day, DAILY_HELP_LIMIT, 86400))) {
      await abandon();
      return fail(429, `You can send ${DAILY_HELP_LIMIT} requests a day. Try again tomorrow.`, form());
    }
    const c = await ctx.identity.connect();
    try {
      await c.query('BEGIN');
      await c.query(`INSERT INTO help_requests (id, user_id, type, app, body, admins_only) VALUES ($1,$2,$3,$4,$5,$6)`, [requestId, s.sub, f.type, f.app, text, f.admins_only === '1']);
      for (const x of saved) await c.query(`INSERT INTO help_files (id, request_id, name, size, content_type, object_key) VALUES ($1,$2,$3,$4,$5,$6)`, [x.id, requestId, x.name, x.size, x.type, x.key]);
      await c.query('COMMIT');
    } catch (e) {
      await c.query('ROLLBACK').catch(() => undefined);
      await abandon();
      throw e;
    } finally {
      c.release();
    }
    await h.audit('help.request', s.sub);
    return reply.type('text/html').send(await show(s, { ok: true, message: saved.length ? 'Sent. Your files are checked for viruses first; the team can open them after that.' : 'Sent. The team will answer here and in your inbox.' }));
  }

  // Club requests: only club accounts.
  app.post<{ Body: Record<string, string> }>('/help/club', async (req, reply) => {
    const s = await h.session(req, reply);
    if (!s) return reply;
    if (!h.csrfOk(s, req.body?.csrf)) return reply.code(403).type('text/html').send(errorPage('Forbidden', 'The request could not be verified.'));
    if (!(await isClubNow(s.sub))) return reply.code(403).type('text/html').send(errorPage('Forbidden', 'Only club accounts can make club requests.'));
    const b = req.body ?? {};
    const why = String(b.why ?? '').trim();
    const amount = whole(b.amount, 1, 100000);
    const cpu = whole(b.cpu, 1, 256);
    const mem = whole(b.memory_gb, 1, 4096);
    const disk = whole(b.disk_gb, 1, 100000);
    const kind = String(b.kind ?? '');
    if (!TOKEN.has(kind) || !why || why.length > 2000 || [amount, cpu, mem, disk].some((n) => Number.isNaN(n)) || (kind === 'tokens' && amount === null)) {
      return reply.code(400).type('text/html').send(await show(s, { message: kind === 'tokens' && amount === null ? 'Say how many tokens you need.' : 'Check the form: say what you need and why, with whole numbers.' }));
    }
    if (!(await hit(ctx.valkey, `rl:clubreq:${s.sub}:${new Date().toISOString().slice(0, 10)}`, DAILY_HELP_LIMIT, 86400))) return reply.code(429).type('text/html').send(await show(s, { message: 'Too many requests today.' }));
    await ctx.identity.query(`INSERT INTO club_requests (user_id, kind, amount, cpu, memory_gb, disk_gb, why) VALUES ($1,$2,$3,$4,$5,$6,$7)`, [s.sub, kind, kind === 'tokens' ? amount : null, cpu, mem, disk, why]);
    await h.audit('club.request', s.sub);
    return reply.type('text/html').send(await show(s, { ok: true, message: 'Sent. An admin will decide, and you get the answer in your inbox.' }));
  });
}
