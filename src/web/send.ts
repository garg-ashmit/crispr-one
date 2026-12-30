import { randomUUID } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Redis } from 'ioredis';
import type { Pool } from 'pg';
import { hit } from '../auth/limits.js';
import { alreadySent, send, sentToday, TransferRefused, WARN_DAY, WARN_ONE } from '../ledger/transfer.js';
import { IdempotencyConflictError } from '../ledger/ledger.js';
import { errorPage, sendPage, type Viewer } from './pages.js';

// "Send to a friend": type a roll number, check the photo and the real name, an amount, confirm. One transaction in the ledger; no undo.
// No upper limit except the own balance (tokens held for rentals cannot be sent). A warning above 10 in one send and another above 20 in a day: both can be confirmed.
// A frozen account, a teacher and a club cannot send; nobody sends to their own account. At most 60 look-ups an hour.

interface Session extends Viewer { id: string }
export interface SendHelpers {
  session: (req: FastifyRequest, reply: FastifyReply) => Promise<Session | undefined>;
  csrfOk: (s: { csrf: string }, given: unknown) => boolean;
  audit: (action: string, actor: string | null) => Promise<unknown>;
}

const ROLL = /^[a-z]{2,}\d{2}[a-z]+\d+$/;
const LOOKUPS_PER_HOUR = 60;

export function registerSend(app: FastifyInstance, ctx: { identity: Pool; ledger: Pool; valkey: Redis }, h: SendHelpers): void {
  async function account(userId: string): Promise<{ available: number; frozen: boolean }> {
    const r = (await ctx.ledger.query<{ balance: string; held: string; frozen: boolean }>('SELECT balance, held, frozen FROM accounts WHERE user_id = $1', [userId])).rows[0];
    return r ? { available: Math.max(0, Number(r.balance) - Number(r.held)), frozen: r.frozen } : { available: 0, frozen: false };
  }
  /** Who may send: the roles are read from the database now, not taken from the sign-in. */
  async function mayOwnSend(userId: string): Promise<boolean> {
    const r = (await ctx.identity.query<{ roles: string[]; status: string }>('SELECT roles, status FROM users WHERE id = $1', [userId])).rows[0];
    return !!r && r.status === 'active' && !r.roles.includes('teacher') && !r.roles.includes('club');
  }
  /** "Stage name (Real name)": the real name is always there, so nobody can pass as somebody else with a made-up stage name. Just the real name when both are the same. */
  const full = (stage: string, real: string): string => (stage.trim() && stage.trim().toLowerCase() !== real.trim().toLowerCase() ? `${stage.trim()} (${real.trim()})` : real.trim());
  /** The name in history and notices is the real one from the database, never the free display name (somebody could call themselves "Crispr Team"). */
  async function realName(userId: string): Promise<string> {
    const r = (await ctx.identity.query<{ real_name: string | null; display_name: string }>('SELECT real_name, display_name FROM users WHERE id = $1', [userId])).rows[0];
    return full(r?.display_name ?? '', r?.real_name?.trim() || r?.display_name || 'A student');
  }
  async function findPerson(roll: string) {
    const r = (await ctx.identity.query<{ id: string; real_name: string | null; display_name: string; roll_no: string; roles: string[]; v: string | null }>(
      `SELECT id, real_name, display_name, roll_no, roles, (EXTRACT(EPOCH FROM avatar_updated_at) * 1000)::bigint AS v FROM users WHERE roll_no = $1 AND status = 'active'`, [roll])).rows[0];
    return r ? { sub: r.id, avatarV: r.v ? Number(r.v) : null, realName: r.real_name ?? r.display_name, displayName: r.display_name, rollNo: r.roll_no, canReceive: !r.roles.includes('teacher') && !r.roles.includes('club') } : undefined;
  }
  const page = async (s: Session, reply: FastifyReply, status: number, o: Parameters<typeof sendPage>[1] extends infer T ? Omit<T & object, 'available'> : never) =>
    reply.code(status).type('text/html').send(sendPage(s, { ...o, available: (await account(s.sub)).available }));

  app.get('/tokens/send', async (req, reply) => {
    const s = await h.session(req, reply);
    if (!s) return reply;
    if (!s.showTokens || !(await mayOwnSend(s.sub))) return reply.code(403).type('text/html').send(errorPage('Not available', 'This account cannot send tokens.'));
    return page(s, reply, 200, {});
  });

  app.post<{ Body: { csrf?: string; roll?: string } }>('/tokens/send/find', async (req, reply) => {
    const s = await h.session(req, reply);
    if (!s) return reply;
    if (!h.csrfOk(s, req.body?.csrf)) return reply.code(403).type('text/html').send(errorPage('Forbidden', 'The request could not be verified.'));
    if (!s.showTokens || !(await mayOwnSend(s.sub))) return reply.code(403).type('text/html').send(errorPage('Not available', 'This account cannot send tokens.'));
    if (!(await hit(ctx.valkey, `rl:lookup:${s.sub}`, LOOKUPS_PER_HOUR, 3600))) return page(s, reply, 429, { message: 'Too many look-ups. Try again in an hour.' });
    const roll = String(req.body?.roll ?? '').trim().toLowerCase();
    if (!ROLL.test(roll)) return page(s, reply, 400, { message: 'Type a roll number like bt25cse063.', roll });
    const to = await findPerson(roll);
    if (!to) return page(s, reply, 404, { message: `${roll} has not signed in to Crispr One yet.`, roll });
    if (to.sub === s.sub) return page(s, reply, 400, { message: 'You cannot send tokens to your own account.', roll });
    if (!to.canReceive) return page(s, reply, 400, { message: 'This account cannot receive tokens.', roll });
    return page(s, reply, 200, { to, roll: to.rollNo, key: randomUUID() });
  });

  app.post<{ Body: { csrf?: string; roll?: string; amount?: string; key?: string; confirm_large?: string; confirm_day?: string } }>('/tokens/send/confirm', async (req, reply) => {
    const s = await h.session(req, reply);
    if (!s) return reply;
    const b = req.body ?? {};
    if (!h.csrfOk(s, b.csrf)) return reply.code(403).type('text/html').send(errorPage('Forbidden', 'The request could not be verified.'));
    if (!s.showTokens || !(await mayOwnSend(s.sub))) return reply.code(403).type('text/html').send(errorPage('Not available', 'This account cannot send tokens.'));
    const roll = String(b.roll ?? '').trim().toLowerCase();
    const key = /^[0-9a-f-]{36}$/i.test(String(b.key ?? '')) ? String(b.key) : '';
    const to = ROLL.test(roll) ? await findPerson(roll) : undefined;
    if (!to || !key) return page(s, reply, 404, { message: `${roll || 'That person'} has not signed in to Crispr One yet.`, roll });
    if (to.sub === s.sub) return page(s, reply, 400, { message: 'You cannot send tokens to your own account.', roll });
    if (!to.canReceive) return page(s, reply, 400, { message: 'This account cannot receive tokens.', roll });
    if (await alreadySent(ctx.ledger, s.sub, key)) return reply.redirect('/tokens?sent=1'); // a double click: it is done
    const amountRaw = String(b.amount ?? '').trim();
    const amount = Number(amountRaw);
    const again = (message: string, flags: { warnLarge?: boolean; warnDay?: boolean } = {}) => page(s, reply, 400, { to, roll, key, amount: amountRaw, message, ...flags });
    if (!/^\d{1,9}$/.test(amountRaw) || !Number.isSafeInteger(amount) || amount < 1) return again('Type a whole number of tokens, 1 or more.');
    const acct = await account(s.sub);
    if (acct.frozen) return again('Your tokens are frozen, so you cannot send them now. Ask the team.');
    if (amount > acct.available) return again(`You can send at most ${acct.available} tokens (tokens held for a rental cannot be sent).`);
    const day = await sentToday(ctx.ledger, s.sub);
    const warnLarge = amount > WARN_ONE;
    const warnDay = day + amount > WARN_DAY;
    if ((warnLarge && b.confirm_large !== '1') || (warnDay && b.confirm_day !== '1')) {
      return again('Please confirm.', { warnLarge: warnLarge && b.confirm_large !== '1', warnDay: warnDay && b.confirm_day !== '1' });
    }
    try {
      await send(ctx.ledger, { from: s.sub, to: to.sub, amount, idempotencyKey: key, fromName: await realName(s.sub), toName: full(to.displayName, to.realName) });
    } catch (e) {
      if (e instanceof TransferRefused) return again(e.code === 'frozen' ? 'Your tokens are frozen, so you cannot send them now. Ask the team.' : 'You cannot send tokens to your own account.');
      if (e instanceof IdempotencyConflictError) return again('That send was already made with other numbers. Start again.');
      if ((e as Error).message === 'insufficient funds') return again('You do not have enough tokens for that.');
      throw e;
    }
    await h.audit('tokens.sent', s.sub);
    return reply.redirect('/tokens?sent=1');
  });
}
