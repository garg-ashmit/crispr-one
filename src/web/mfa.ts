import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Pool } from 'pg';
import type { Redis } from 'ioredis';
import { authFormPage, errorPage } from './pages.js';
import { clear, hit, keyOf, once } from '../auth/limits.js';
import type { AddrKey } from '../auth/addr.js';
import { getOrStartEnrolment, hasSecondFactor, looksLikeRecovery, newRecoveryCodes, removeSecondFactors, randomId, useRecoveryCode, verifyTotp } from '../auth/mfa.js';

// The staff second factor (slice 1: an authenticator app and recovery codes). A moderator or admin who passes the first factor (Google or password) is NOT
// signed in: they are sent here, and only after a valid code is the sign-in finished with acr = urn:crisper:mfa and amr [first, "otp"].
// The pending state is in Valkey, tied to a cookie that only travels on this one interaction, and lives 15 minutes.

export const MFA_ACR = 'urn:crisper:mfa';
const WINDOW = 900; // 15 minutes: the enrolment window, the pending sign-in, and the lock window
const FAILS = 5; // wrong codes per person per window, then locked until the window ends
const PER_IP = 30;

type Stage = 'verify' | 'enrol' | 'enrolled';
interface Pending {
  uid: string;
  userId: string;
  email: string;
  first: 'pwd' | 'fed';
  stage: Stage;
  /** Moderators and admins must have a second factor; anyone else only checks the one they chose to turn on. */
  staff: boolean;
}

export interface MfaContext {
  identity: Pool;
  valkey: Redis;
  /** Unset: second factors are not configured on this server, and staff cannot sign in. */
  mfaKey: Buffer | undefined;
  secure: boolean;
}
export interface MfaHelpers {
  interaction: (req: FastifyRequest<{ Params: { uid: string } }>, reply: FastifyReply) => Promise<{ uid: string; prompt: { name: string } } | undefined>;
  finish: (req: FastifyRequest, reply: FastifyReply, accountId: string, amr: string[], acr?: string) => Promise<FastifyReply>;
  revokeSessions: (sub: string) => Promise<void>;
  audit: (action: string, actor: string | null, detail?: Record<string, unknown>) => Promise<unknown>;
  addrKey: AddrKey;
}

const enc = encodeURIComponent;
/** What the history of a staff sign-in records besides the time: the browser and the address. */
const whoIs = (req: FastifyRequest): Record<string, unknown> => ({ ua: String(req.headers['user-agent'] ?? '').slice(0, 200), ip: req.ip });
const fail = (reply: FastifyReply, status: number, title: string, message: string) => reply.code(status).type('text/html').send(errorPage(title, message));
const cookiePath = (uid: string) => `/interaction/${enc(uid)}`;

export async function isStaff(identity: Pool, userId: string): Promise<boolean> {
  const r = await identity.query<{ roles: string[] }>('SELECT roles FROM users WHERE id = $1', [userId]);
  return !!r.rows[0]?.roles.some((x) => x === 'moderator' || x === 'admin');
}

export function registerMfa(app: FastifyInstance, ctx: MfaContext, h: MfaHelpers) {
  const COOKIE = ctx.secure ? '__Secure-crisper_mfa' : 'crisper_mfa'; // path-scoped to one sign-in, so __Secure- (not __Host-) over HTTPS
  const stateKey = (id: string) => `mfa:pending:${id}`;

  /** After the first factor, for staff: park the sign-in and send the browser to the second-factor page. */
  async function begin(req: FastifyRequest, reply: FastifyReply, uid: string, userId: string, first: 'pwd' | 'fed'): Promise<FastifyReply> {
    if (!ctx.mfaKey) return fail(reply, 503, 'Second factor not set up', 'Moderator and admin sign-in needs the second factor, which is not configured on this server yet. Ask the operator.');
    const user = (await ctx.identity.query<{ email: string }>('SELECT email FROM users WHERE id = $1', [userId])).rows[0];
    if (!user) return fail(reply, 400, 'Sign-in failed', 'Start again.');
    const id = randomId();
    const staff = await isStaff(ctx.identity, userId);
    const has = await hasSecondFactor(ctx.identity, userId);
    if (!staff && !has) return fail(reply, 400, 'Sign-in failed', 'Start again.'); // not a staff sign-in and nothing to check: never parked here
    const state: Pending = { uid, userId, email: user.email, first, stage: has ? 'verify' : 'enrol', staff };
    await ctx.valkey.set(stateKey(id), JSON.stringify(state), 'EX', WINDOW);
    // Lax, not Strict: after Google the whole redirect chain starts on another site, and a browser withholds Strict cookies on it (: "Sign-in expired").
    void reply.setCookie(COOKIE, id, { httpOnly: true, sameSite: 'lax', secure: ctx.secure, path: cookiePath(uid), maxAge: WINDOW });
    return reply.redirect(`${cookiePath(uid)}/mfa`, 303);
  }

  /** The parked sign-in of THIS browser and THIS interaction, or an error page. */
  async function pending(req: FastifyRequest<{ Params: { uid: string } }>, reply: FastifyReply): Promise<{ id: string; st: Pending } | undefined> {
    const details = await h.interaction(req, reply);
    if (!details) return undefined;
    const id = req.cookies[COOKIE];
    const raw = id && /^[A-Za-z0-9_-]{20,80}$/.test(id) ? await ctx.valkey.get(stateKey(id)) : null;
    const st = raw ? (JSON.parse(raw) as Pending) : undefined;
    if (!id || !st || !ctx.mfaKey || details.uid !== req.params.uid || st.uid !== details.uid || details.prompt.name !== 'login') {
      fail(reply, 400, 'Sign-in expired', 'This step was already completed or took too long. If you are already signed in, open the home page; otherwise start again from the service you came from.');
      return undefined;
    }
    return { id, st };
  }

  const page = async (reply: FastifyReply, st: Pending, message?: string, status = 200) => {
    const action = `${cookiePath(st.uid)}/mfa`;
    if (st.stage === 'verify') {
      return reply.code(status).type('text/html').send(authFormPage({
        title: 'Second step',
        intro: 'Enter the 6-digit code from your authenticator app. Lost your phone? Enter one of your recovery codes instead.',
        ...(message ? { message } : {}), action,
        fields: [{ name: 'code', label: 'Code or recovery code', type: 'text', autocomplete: 'one-time-code', code: true }],
        submit: 'Verify and sign in',
      }));
    }
    if (st.stage === 'enrolled') {
      return reply.code(status).type('text/html').send(authFormPage({ title: 'You are set up', intro: 'Your recovery codes were shown once. If you did not save them, ask an admin to reset your second step.', action: `${action}/done`, submit: 'Continue' }));
    }
    const e = await getOrStartEnrolment(ctx.identity, ctx.mfaKey!, st.userId, st.email);
    if (!e) return fail(reply, 400, 'Sign-in expired', 'This step was already completed or took too long. If you are already signed in, open the home page; otherwise start again from the service you came from.');
    const body =
      `<div style="display:flex;flex-direction:column;gap:12px;align-items:flex-start"><div aria-label="QR code for your authenticator app" style="width:200px;height:200px;background:#fff;border:1px solid #E3E6E6;border-radius:8px;padding:8px;box-sizing:border-box">${e.qrSvg}</div>` +
      `<div style="font-size:12px;line-height:18px;color:#5B6363">Cannot scan it? Enter this key in your app (time-based, 6 digits):</div>` +
      `<code style="font-family:Consolas,Menlo,monospace;font-size:14px;letter-spacing:0.08em;word-break:break-all;background:#F6F8F8;border:1px solid #E3E6E6;border-radius:8px;padding:8px 12px">${e.secret.replace(/(.{4})/g, '$1 ').trim()}</code></div>`;
    return reply.code(status).type('text/html').send(authFormPage({
      title: 'Set up your second step',
      intro: 'Moderators and admins sign in with a second step. Scan the code with an authenticator app (Google Authenticator, Aegis, 1Password, Authy, ...), then enter the 6-digit code it shows.',
      body, ...(message ? { message } : {}), action,
      fields: [{ name: 'code', label: '6-digit code from the app', type: 'text', autocomplete: 'one-time-code', numeric: true }],
      submit: 'Confirm',
    }));
  };

  app.get<{ Params: { uid: string } }>('/interaction/:uid/mfa', async (req, reply) => {
    const p = await pending(req, reply);
    if (!p) return reply;
    reply.header('Cache-Control', 'no-store');
    return page(reply, p.st);
  });

  app.post<{ Params: { uid: string }; Body: { code?: string } }>('/interaction/:uid/mfa', async (req, reply) => {
    const p = await pending(req, reply);
    if (!p) return reply;
    const { st } = p;
    reply.header('Cache-Control', 'no-store');
    if (st.stage === 'enrolled') return fail(reply, 400, 'Sign-in expired', 'This step was already completed or took too long. If you are already signed in, open the home page; otherwise start again from the service you came from.');
    const key = ctx.mfaKey!;
    const raw = typeof req.body?.code === 'string' ? req.body.code.slice(0, 40) : '';
    const digits = raw.replace(/\s/g, '');

    // Every attempt is counted BEFORE the check (atomically), so parallel guesses cannot beat the limit; a success clears it.
    const userKey = `rl:mfa:user:${keyOf(st.userId)}`;
    const okUser = await hit(ctx.valkey, userKey, FAILS, WINDOW);
    const okIp = await hit(ctx.valkey, h.addrKey(req.ip, 'mfa', req.params.uid), PER_IP, WINDOW);
    if (!okUser || !okIp) {
      if (await once(ctx.valkey, `rl:mfa:lockaudit:${keyOf(st.userId)}`, WINDOW)) await h.audit('mfa.locked', st.userId, whoIs(req));
      return fail(reply, 429, 'Too many attempts', 'Too many wrong codes. Wait 15 minutes and sign in again.');
    }

    if (st.stage === 'enrol') {
      if (await verifyTotp(ctx.identity, key, st.userId, digits, { confirmed: false })) {
        const codes = await newRecoveryCodes(ctx.identity, key, st.userId);
        await h.audit('mfa.enrolled', st.userId);
        await h.revokeSessions(st.userId); // a changed factor ends the person's other portal sessions
        await clear(ctx.valkey, userKey);
        await ctx.valkey.set(stateKey(p.id), JSON.stringify({ ...st, stage: 'enrolled' } satisfies Pending), 'EX', WINDOW);
        reply.header('Cache-Control', 'no-store');
        const list = codes.map((c) => `<code style="font-family:Consolas,Menlo,monospace;font-size:15px;letter-spacing:0.06em">${c}</code>`).join('<br>');
        return reply.type('text/html').send(authFormPage({
          title: 'Save your recovery codes',
          intro: 'If you lose your phone, each of these codes lets you in once, and then you set the app up again. They are shown only now: save them somewhere safe and offline (a password manager or a printout), never in a chat or e-mail.',
          body: `<div style="background:#F6F8F8;border:1px solid #E3E6E6;border-radius:8px;padding:16px;line-height:28px">${list}</div>`,
          action: `${cookiePath(st.uid)}/mfa/done`,
          submit: 'I have saved them, continue',
        }));
      }
      if (st.staff) await h.audit('mfa.failed', st.userId, whoIs(req));
      return page(reply, st, 'That code is wrong or has expired. Check the time on your phone and try the next code.', 401);
    }

    // stage 'verify': an authenticator code, or one recovery code
    if (/^\d{6}$/.test(digits)) {
      if (await verifyTotp(ctx.identity, key, st.userId, digits, { confirmed: true })) {
        await clear(ctx.valkey, userKey);
        return done(req, reply, p);
      }
    } else if (looksLikeRecovery(raw) && (await useRecoveryCode(ctx.identity, key, st.userId, raw))) {
      // A recovery code proves the person; the old authenticator and codes are gone. Staff then set up a new one (below).
      await removeSecondFactors(ctx.identity, st.userId);
      await h.audit('mfa.recovery_used', st.userId, whoIs(req));
      await h.revokeSessions(st.userId);
      await clear(ctx.valkey, userKey);
      // Anyone who chose their own two-step verification is signed in now with it OFF (they can turn it on again in Account). Staff must enrol anew first.
      if (!st.staff) return done(req, reply, p);
      await ctx.valkey.set(stateKey(p.id), JSON.stringify({ ...st, stage: 'enrol' } satisfies Pending), 'EX', WINDOW);
      return reply.redirect(`${cookiePath(st.uid)}/mfa`, 303);
    }
    if (st.staff) await h.audit('mfa.failed', st.userId, whoIs(req));
    return page(reply, st, 'That code is wrong or has already been used.', 401);
  });

  app.post<{ Params: { uid: string } }>('/interaction/:uid/mfa/done', async (req, reply) => {
    const p = await pending(req, reply);
    if (!p) return reply;
    if (p.st.stage !== 'enrolled') return fail(reply, 400, 'Sign-in expired', 'This step was already completed or took too long. If you are already signed in, open the home page; otherwise start again from the service you came from.');
    return done(req, reply, p);
  });

  /** The second factor is proven: finish the OIDC sign-in with acr = mfa. The parked state is single use. */
  async function done(req: FastifyRequest, reply: FastifyReply, p: { id: string; st: Pending }): Promise<FastifyReply> {
    if ((await ctx.valkey.del(stateKey(p.id))) !== 1) return fail(reply, 400, 'Sign-in expired', 'This step was already completed or took too long. If you are already signed in, open the home page; otherwise start again from the service you came from.');
    await h.audit('signin.mfa', p.st.userId, { ...whoIs(req), staff: p.st.staff });
    return h.finish(req, reply, p.st.userId, [p.st.first, 'otp'], MFA_ACR);
  }

  return { begin };
}
