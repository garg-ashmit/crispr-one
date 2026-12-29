import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Pool } from 'pg';
import type { Redis } from 'ioredis';
import { authFormPage, errorPage } from './pages.js';
import { clear, hit, keyOf } from '../auth/limits.js';
import type { AddrKey } from '../auth/addr.js';
import { getOrStartEnrolment, hasSecondFactor, newRecoveryCodes, removeSecondFactors, verifyTotp } from '../auth/mfa.js';

// The Security page (signed in): turn two-step verification on (anyone), get new recovery codes, turn it off (everyone except moderators and admins,
// for whom it is mandatory). Every change asks for a current authenticator code, and every form carries the session's CSRF token.

const FAILS = 5;
const WINDOW = 900;

interface SessionLike {
  id: string;
  sub: string;
  email: string;
  csrf: string;
  staff: boolean;
}
export interface SecurityHelpers {
  session: (req: FastifyRequest, reply: FastifyReply) => Promise<SessionLike | undefined>;
  csrfOk: (s: { csrf: string }, given: unknown) => boolean;
  audit: (action: string, actor: string | null) => Promise<unknown>;
  /** Ends every portal session of the person except `keep`. */
  revokeSessions: (sub: string, keep?: string) => Promise<void>;
  addrKey: AddrKey;
}

const back = [{ href: '/account', label: 'Back to your account' }];
const forbidden = (reply: FastifyReply) => reply.code(403).type('text/html').send(errorPage('Forbidden', 'The request could not be verified.'));

export function registerSecurity(app: FastifyInstance, ctx: { identity: Pool; valkey: Redis; mfaKey: Buffer | undefined }, h: SecurityHelpers): void {
  const hiddenCsrf = (s: SessionLike) => [{ name: 'csrf', value: s.csrf }];
  const noKey = (reply: FastifyReply) =>
    reply.code(503).type('text/html').send(authFormPage({ title: 'Two-step verification', intro: 'This server is not set up for two-step verification yet. Ask the operator.', links: back }));
  const codeField = [{ name: 'code', label: '6-digit code from your app', type: 'text' as const, autocomplete: 'one-time-code', numeric: true }];
  /** A wrong code is counted BEFORE the check (atomically), and a right one clears the count. Returns false when the person is locked out. */
  const allowed = async (s: SessionLike, req: FastifyRequest): Promise<boolean> =>
    (await hit(ctx.valkey, `rl:mfa:user:${keyOf(s.sub)}`, FAILS, WINDOW)) && (await hit(ctx.valkey, h.addrKey(req.ip, 'mfa', s.sub), 30, WINDOW));
  const codesPage = (codes: string[], title: string) => {
    const list = codes.map((c) => `<code style="font-family:Consolas,Menlo,monospace;font-size:15px;letter-spacing:0.06em">${c}</code>`).join('<br>');
    return authFormPage({
      title,
      intro: 'Each code lets you in once if you lose your phone. They are shown only now: save them somewhere safe and offline, never in a chat or e-mail.',
      body: `<div style="background:#F6F8F8;border:1px solid #E3E6E6;border-radius:8px;padding:16px;line-height:28px">${list}</div>`,
      links: back,
    });
  };

  app.get('/account/security', async (req, reply) => {
    const s = await h.session(req, reply);
    if (!s) return reply;
    if (!ctx.mfaKey) return noKey(reply);
    const on = await hasSecondFactor(ctx.identity, s.sub);
    if (!on) {
      return reply.type('text/html').send(authFormPage({
        title: 'Two-step verification',
        intro: 'Off. When you turn it on, signing in also needs a 6-digit code from an authenticator app on your phone, so a stolen password alone is not enough.',
        links: [{ href: '/account/security/setup', label: 'Turn it on' }, ...back],
      }));
    }
    return reply.type('text/html').send(authFormPage({
      title: 'Two-step verification',
      intro: s.staff ? 'On. It is required for moderators and admins and cannot be turned off here.' : 'On. Signing in asks for a code from your authenticator app.',
      links: [{ href: '/account/security/codes', label: 'Get new recovery codes' }, ...(s.staff ? [] : [{ href: '/account/security/off', label: 'Turn it off' }]), ...back],
    }));
  });

  app.get('/account/security/setup', async (req, reply) => {
    const s = await h.session(req, reply);
    if (!s) return reply;
    if (!ctx.mfaKey) return noKey(reply);
    const e = await getOrStartEnrolment(ctx.identity, ctx.mfaKey, s.sub, s.email);
    if (!e) return reply.redirect('/account/security');
    const body =
      `<div style="display:flex;flex-direction:column;gap:12px;align-items:flex-start"><div aria-label="QR code for your authenticator app" style="width:200px;height:200px;background:#fff;border:1px solid #E3E6E6;border-radius:8px;padding:8px;box-sizing:border-box">${e.qrSvg}</div>` +
      `<div style="font-size:12px;line-height:18px;color:#5B6363">Cannot scan it? Enter this key in your app (time-based, 6 digits):</div>` +
      `<code style="font-family:Consolas,Menlo,monospace;font-size:14px;letter-spacing:0.08em;word-break:break-all;background:#F6F8F8;border:1px solid #E3E6E6;border-radius:8px;padding:8px 12px">${e.secret.replace(/(.{4})/g, '$1 ').trim()}</code></div>`;
    return reply.type('text/html').send(authFormPage({
      title: 'Turn on two-step verification',
      intro: 'Scan the code with an authenticator app (Google Authenticator, Aegis, 1Password, Authy, ...), then enter the 6-digit code it shows. You have 15 minutes.',
      body, action: '/account/security/confirm', hidden: hiddenCsrf(s), fields: codeField, submit: 'Confirm', links: back,
    }));
  });

  app.post<{ Body: { csrf?: string; code?: string } }>('/account/security/confirm', async (req, reply) => {
    const s = await h.session(req, reply);
    if (!s) return reply;
    if (!h.csrfOk(s, req.body?.csrf)) return forbidden(reply);
    if (!ctx.mfaKey) return noKey(reply);
    if (!(await allowed(s, req))) return reply.code(429).type('text/html').send(errorPage('Too many attempts', 'Too many wrong codes. Wait 15 minutes.'));
    const digits = typeof req.body?.code === 'string' ? req.body.code.replace(/\s/g, '').slice(0, 12) : '';
    if (!(await verifyTotp(ctx.identity, ctx.mfaKey, s.sub, digits, { confirmed: false }))) {
      return reply.code(401).type('text/html').send(authFormPage({ title: 'Turn on two-step verification', message: 'That code is wrong or has expired. Check the time on your phone and try the next code, or go back and start again.', links: [{ href: '/account/security/setup', label: 'Show the QR code again' }, ...back] }));
    }
    await clear(ctx.valkey, `rl:mfa:user:${keyOf(s.sub)}`);
    const codes = await newRecoveryCodes(ctx.identity, ctx.mfaKey, s.sub);
    await h.audit('mfa.enrolled', s.sub);
    await h.revokeSessions(s.sub, s.id); // a changed factor ends the person's other browsers
    return reply.type('text/html').send(codesPage(codes, 'Save your recovery codes'));
  });

  const askCode = (s: SessionLike, action: string, title: string, intro: string, submit: string, message?: string) =>
    authFormPage({ title, intro, ...(message ? { message } : {}), action, hidden: hiddenCsrf(s), fields: codeField, submit, links: back });

  app.get('/account/security/codes', async (req, reply) => {
    const s = await h.session(req, reply);
    if (!s) return reply;
    if (!ctx.mfaKey) return noKey(reply);
    if (!(await hasSecondFactor(ctx.identity, s.sub))) return reply.redirect('/account/security');
    return reply.type('text/html').send(askCode(s, '/account/security/codes', 'New recovery codes', 'Enter a code from your app. Your old recovery codes stop working.', 'Show new codes'));
  });

  app.post<{ Body: { csrf?: string; code?: string } }>('/account/security/codes', async (req, reply) => {
    const s = await h.session(req, reply);
    if (!s) return reply;
    if (!h.csrfOk(s, req.body?.csrf)) return forbidden(reply);
    if (!ctx.mfaKey) return noKey(reply);
    if (!(await allowed(s, req))) return reply.code(429).type('text/html').send(errorPage('Too many attempts', 'Too many wrong codes. Wait 15 minutes.'));
    const digits = typeof req.body?.code === 'string' ? req.body.code.replace(/\s/g, '').slice(0, 12) : '';
    if (!(await verifyTotp(ctx.identity, ctx.mfaKey, s.sub, digits, { confirmed: true }))) {
      return reply.code(401).type('text/html').send(askCode(s, '/account/security/codes', 'New recovery codes', 'Enter a code from your app. Your old recovery codes stop working.', 'Show new codes', 'That code is wrong or has already been used.'));
    }
    await clear(ctx.valkey, `rl:mfa:user:${keyOf(s.sub)}`);
    const codes = await newRecoveryCodes(ctx.identity, ctx.mfaKey, s.sub);
    await h.audit('mfa.codes_renewed', s.sub);
    return reply.type('text/html').send(codesPage(codes, 'Your new recovery codes'));
  });

  app.get('/account/security/off', async (req, reply) => {
    const s = await h.session(req, reply);
    if (!s) return reply;
    if (s.staff || !(await hasSecondFactor(ctx.identity, s.sub))) return reply.redirect('/account/security');
    return reply.type('text/html').send(askCode(s, '/account/security/off', 'Turn off two-step verification', 'Enter a code from your app to confirm it is you.', 'Turn it off'));
  });

  app.post<{ Body: { csrf?: string; code?: string } }>('/account/security/off', async (req, reply) => {
    const s = await h.session(req, reply);
    if (!s) return reply;
    if (!h.csrfOk(s, req.body?.csrf)) return forbidden(reply);
    if (!ctx.mfaKey) return noKey(reply);
    if (s.staff) return reply.code(403).type('text/html').send(errorPage('Not allowed', 'Moderators and admins cannot turn two-step verification off.'));
    if (!(await allowed(s, req))) return reply.code(429).type('text/html').send(errorPage('Too many attempts', 'Too many wrong codes. Wait 15 minutes.'));
    const digits = typeof req.body?.code === 'string' ? req.body.code.replace(/\s/g, '').slice(0, 12) : '';
    if (!(await verifyTotp(ctx.identity, ctx.mfaKey, s.sub, digits, { confirmed: true }))) {
      return reply.code(401).type('text/html').send(askCode(s, '/account/security/off', 'Turn off two-step verification', 'Enter a code from your app to confirm it is you.', 'Turn it off', 'That code is wrong or has already been used.'));
    }
    await clear(ctx.valkey, `rl:mfa:user:${keyOf(s.sub)}`);
    await removeSecondFactors(ctx.identity, s.sub);
    await h.audit('mfa.removed', s.sub);
    await h.revokeSessions(s.sub, s.id);
    return reply.type('text/html').send(authFormPage({ title: 'Two-step verification is off', message: 'Your other browsers were signed out.', ok: true, links: back }));
  });
}
