import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import formbody from '@fastify/formbody';
import multipart from '@fastify/multipart';
import cookie from '@fastify/cookie';
import { createLocalJWKSet, jwtVerify } from 'jose';
import type { Redis } from 'ioredis';
import type { Pool } from 'pg';
import type Provider from 'oidc-provider';
import { activity, balance, totalsByApp } from '../ledger/ledger.js';
import { loadUser, PORTAL_CLIENT } from '../oidc/provider.js';
import { DEV_USERS } from '../seed.js';
import { checkTicket, describeBrowser, DEVICE_LINK_DAYS, endSessions, handleOf, liveSessions, placesOf, TicketError, usedPlaces, type PlaceSession } from './places.js';
import { DEFAULT_SESSIONS, lifetimesOf, maxSessionsOf, type SessionPolicy } from '../sessionPolicy.js';
import { appUrl } from './apps.js';
import { zip } from './dataExport.js';
import { APP_TITLES, collectExports, exportToken } from './exportApps.js';
import { cleanMood } from '../people.js';
import { registerHelp } from './help.js';
import { registerSend } from './send.js';
import { choosePage, inboxPage, accountPage, peoplePage, devicePage, type Profile, docsPage, infoPage, privacyPage, authFormPage, editPage, errorPage, homePage, passwordPage, signInPage, tokensPage, type ActivityRow, type FormField } from './pages.js';
import { getPrefs, PREF_KEYS, setPref, tilesFor, type PrefSlot, type Tile } from './apps.js';
import { isTokenExempt } from '../ledger/exempt.js';
import { ipAllowed, parseAllowList } from './net.js';
import { resolveGoogleAccount } from './accounts.js';
import { announceRegistered, announceRenamed } from '../auth/registered.js';
import { BadCursorError, listNotices, markAllRead, markRead, unreadCount } from '../inbox/store.js';
import { completeFlow, discover, GoogleSignInError, startFlow, type GoogleSettings } from './google.js';
import { normalizeEmail } from '../auth/email.js';
import { checkAllowed } from './allowlist.js';
import { burnVerifyTime, checkNewPassword, verifyPassword } from '../auth/password.js';
import { clear, count, hit, keyOf, once } from '../auth/limits.js';
import { makeAddrKey } from '../auth/addr.js';
import { checkOtp, issueOtp, OTP_MINUTES } from '../auth/otp.js';
import { findPasswordLogin, hasPassword, setPassword, userByEmail } from '../auth/credentials.js';
import { Counter } from 'prom-client';
import { sendWelcome } from '../auth/welcome.js';
import { MFA_ACR, isStaff, registerMfa } from './mfa.js';
import { registerSecurity } from './security.js';
import { hasSecondFactor, looksLikeRecovery, removeSecondFactors, useRecoveryCode, verifyTotp } from '../auth/mfa.js';
import { cleanName } from './accounts.js';
import { resetOtp, type Mailer } from '../mail/mailer.js';
import { MAX_BYTES, AvatarError, processAvatar } from './avatar.js';
import { objectKey, type ObjectStore } from '../storage/store.js';
import { assets } from './render.js';

export interface WebContext {
  /** Who may upload to the Help page now (tests use other numbers). */
  uploadGate?: import('../help/gate.js').UploadGate;
  /** Session lifetimes and browser limits (settings); the defaults are the operator's values. */
  sessions?: SessionPolicy;
  issuer: string;
  /** Apps that add their data to "Download my data", and the key that signs our request to them. */
  exportSources?: import('./exportApps.js').ExportSource[];
  jwks?: { keys: object[] };
  /** Test seam for the calls to the apps. */
  exportFetch?: typeof fetch;
  identity: Pool;
  ledger: Pool;
  valkey: Redis;
  provider: Provider;
  /** Dev-only sign-in as a dummy user (DEV_FAKE_LOGIN). Never on in production. */
  devFakeLogin: boolean;
  /** Source addresses (CIDR) allowed to use the dev sign-in; default loopback only. */
  devLoginAllow?: string[];
  /** Addresses many people share (AuthBahn's tunnel): limited per sign-in attempt and per account, not per address (SHARED_ADDRESSES). */
  sharedAddresses?: string[];
  /** SMTP mailer for the welcome message and the reset code. Unset: e-mail is off (no welcome message, no codes). */
  mailer?: Mailer;
  /** Key that seals second-factor secrets (MFA_ENCRYPTION_KEY). Unset: moderators and admins cannot sign in (fail closed). */
  mfaKey?: Buffer;
  /** Most welcome messages a day (default 300). Test seam; the default is the operator's rule. */
  welcomeDailyCap?: number;
  /** Google sign-in client. Unset: the button explains that Google sign-in is not switched on yet. */
  google?: GoogleSettings;
  /** Roles outside the token system (teachers by default). */
  tokenExemptRoles: string[];
  /** Object storage for profile photos; undefined switches photo upload off. */
  store?: ObjectStore;
  /** First segment of object keys. */
  envName?: string;
}

const SAVED: Record<string, string> = { '1': 'Your profile was saved.', photo: 'Your photo was updated.', removed: 'Your photo was removed.' };
const b64 = (n: number): string => randomBytes(n).toString('base64url');

interface PortalSession extends PlaceSession {
  sub: string;
  name: string;
  email: string;
  method: string;
  /** Epoch ms of the last photo change, null when there is none. */
  avatarV: number | null;
  roles: string[];
  csrf: string;
  /** Fixed at sign-in: accounts outside the token system never see tokens. */
  exempt: boolean;
  idToken: string;
  createdAt: number;
  staff: boolean;
}

// Session lifetimes and browser limits are SETTINGS (src/sessionPolicy.ts): staff 24 h idle and 7 days FIXED from the sign-in that proved the second factor
// (activity never extends the fixed part); students and teachers 30 days idle. Defaults are the operator's values.


export async function registerWeb(app: FastifyInstance, ctx: WebContext): Promise<void> {
  const policy = ctx.sessions ?? DEFAULT_SESSIONS;
  /** A sign-in with the role admin has its own lifetimes and limit (ADMIN_*); the roles are those of the sign-in. */
  const isAdminRoles = (roles: readonly string[] | undefined): boolean => !!roles?.includes('admin');
  const lifetimes = (staff: boolean, roles?: readonly string[]) => lifetimesOf(policy, staff, isAdminRoles(roles));
  const maxSessions = (staff: boolean, roles?: readonly string[]) => maxSessionsOf(policy, staff, isAdminRoles(roles));
  // welcome_mail_total{result="capped"} above 0 means the daily cap was hit: the operator's alert rule watches it
  const welcomes = new Counter({ name: 'welcome_mail_total', help: 'Welcome messages by result', labelNames: ['result'], registers: [app.metricsRegistry] });
  const secure = ctx.issuer.startsWith('https://');
  // Over HTTPS the cookies carry a prefix the browser enforces: __Host- (Secure, Path=/, no Domain: cannot be set by a sibling site or overwritten over http),
  // __Secure- for the ones scoped to one sign-in's path. Over http (setup stage, tests) the plain names are used.
  const SESSION_COOKIE = secure ? '__Host-crisper_session' : 'crisper_session';
  const FLOW_COOKIE = secure ? '__Host-crisper_flow' : 'crisper_flow';
  const PENDING_COOKIE = secure ? '__Host-crisper_pending' : 'crisper_pending';
  const NEXT_COOKIE = secure ? '__Host-crisper_next' : 'crisper_next';
  /** Where a sign-in may send the person back to afterwards (a fixed list, never an address taken from the request). */
  const SAFE_NEXT = ['/device-link', '/account/data', '/account', '/help'];
  const handleKey = randomBytes(32).toString('base64url');
  const devAllow = parseAllowList(ctx.devLoginAllow ?? ['127.0.0.1/32', '::1/128']);
  /** The passwordless dev sign-in exists only when switched on AND the request comes from an allowed address (req.ip is the socket address unless a proxy is trusted). */
  const addrKey = makeAddrKey(ctx.sharedAddresses);
  const devLoginFor = (req: FastifyRequest): boolean => ctx.devFakeLogin && ipAllowed(devAllow, req.ip);
  app.addHook('onSend', async (_req, reply) => {
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header('X-Frame-Options', 'DENY');
    reply.header('Referrer-Policy', 'no-referrer');
    if (!reply.hasHeader('Cache-Control')) reply.header('Cache-Control', 'no-store'); // pages are never cached; fonts, logos and photos set their own
    reply.header('Content-Security-Policy', "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; font-src 'self'; img-src 'self' blob:; base-uri 'none'; frame-ancestors 'none'");
  });

  // ---- the OIDC provider itself: the raw request goes to the library untouched ----
  await app.register(async (oidc) => {
    // Leave the body unread so the provider can parse it.
    oidc.addContentTypeParser(['application/x-www-form-urlencoded', 'application/json'], (_req, _payload, done) => done(null));
    const handler = async (req: FastifyRequest, reply: FastifyReply) => {
      reply.hijack();
      ctx.provider.callback()(req.raw, reply.raw);
    };
    oidc.all('/oidc/*', handler);
    oidc.all('/.well-known/openid-configuration', handler);
  });

  // Everything below runs in its own scope with form and cookie parsing (the provider scope above must not have them).
  await app.register(async (app) => {
  await app.register(formbody);
  await app.register(multipart, { limits: { fileSize: MAX_BYTES, files: 1, fields: 4, parts: 6 } });
  await app.register(cookie);

  // ---- sign-in interaction (the provider redirects the browser here) ----
  const interaction = async (req: FastifyRequest<{ Params: { uid: string } }>, reply: FastifyReply) => {
    try {
      return await ctx.provider.interactionDetails(req.raw, reply.raw);
    } catch {
      reply.code(400).type('text/html').send(errorPage('Sign-in expired', 'Your sign-in session has expired. Start again from the service you came from.'));
      return undefined;
    }
  };

  app.get<{ Params: { uid: string } }>('/interaction/:uid', async (req, reply) => {
    const details = await interaction(req, reply);
    if (!details) return reply;
    if (details.prompt.name === 'login') {
      // The short intro plays once per browser: a plain cookie says it has been seen (no script is needed, none is allowed).
      const intro = !req.cookies.crispr_intro;
      if (intro) void reply.setCookie('crispr_intro', '1', { httpOnly: true, sameSite: 'lax', secure, path: '/', maxAge: 60 * 60 * 24 * 365 });
      return reply.type('text/html').send(signInPage({ uid: details.uid, devUsers: devLoginFor(req) ? DEV_USERS : undefined, intro }));
    }
    if (details.prompt.name === 'consent') {
      // First-party clients only: consent is granted automatically.
      const { prompt, params, session, grantId } = details;
      const grant = grantId ? await ctx.provider.Grant.find(grantId) : new ctx.provider.Grant({ accountId: session!.accountId, clientId: params.client_id as string });
      if (!grant) throw new Error('grant missing');
      const d = prompt.details as { missingOIDCScope?: string[]; missingOIDCClaims?: string[]; missingResourceScopes?: Record<string, string[]> };
      if (d.missingOIDCScope?.length) grant.addOIDCScope(d.missingOIDCScope.join(' '));
      if (d.missingOIDCClaims?.length) grant.addOIDCClaims(d.missingOIDCClaims);
      for (const [indicator, scopes] of Object.entries(d.missingResourceScopes ?? {})) grant.addResourceScope(indicator, scopes.join(' '));
      const id = await grant.save();
      reply.hijack();
      await ctx.provider.interactionFinished(req.raw, reply.raw, { consent: grantId ? {} : { grantId: id } }, { mergeWithLastSubmission: true });
      return reply;
    }
    return reply.code(400).type('text/html').send(errorPage('Unsupported step', 'This sign-in step is not supported.'));
  });

  app.post<{ Params: { uid: string }; Body: { userId?: string } }>('/interaction/:uid/dev-login', async (req, reply) => {
    if (!devLoginFor(req)) return reply.code(404).type('text/html').send(errorPage('Not found', 'Not found.'));
    const details = await interaction(req, reply);
    if (!details) return reply;
    if (details.uid !== req.params.uid || details.prompt.name !== 'login') return reply.code(400).type('text/html').send(errorPage('Sign-in expired', 'Start again.'));
    const user = await loadUser(ctx.identity, String(req.body?.userId ?? ''));
    if (!user) return reply.code(400).type('text/html').send(signInPage({ uid: details.uid, devUsers: DEV_USERS, error: 'Unknown user.' }));
    const staff = user.roles.some((r) => r === 'moderator' || r === 'admin');
    reply.hijack();
    await ctx.provider.interactionFinished(
      req.raw,
      reply.raw,
      // Staff get a simulated second factor in dev; the real one arrives with build step 10.
      { login: { accountId: String(req.body!.userId), ...(staff ? { amr: ['otp'], acr: MFA_ACR } : {}) } },
      { mergeWithLastSubmission: false },
    );
    return reply;
  });

  // ---- portal: our own first-party client of the provider (authorization code + PKCE) ----
  /** ttl undefined = a cookie without a lifetime: the browser drops it when it is closed (admins). */
  const setSession = (reply: FastifyReply, name: string, id: string, ttl?: number): void => {
    void reply.setCookie(name, id, { httpOnly: true, sameSite: 'lax', secure, path: '/', ...(ttl === undefined ? {} : { maxAge: ttl }) });
  };

  app.get('/favicon.ico', async (_req, reply) => reply.header('Cache-Control', 'public, max-age=86400').type('image/png').send(assets.get('logo-on-light.png')!.data));
  app.get('/assets/:file', async (req, reply) => {
    const a = assets.get((req.params as { file: string }).file);
    if (!a) return reply.code(404).type('text/plain').send('not found');
    // Style sheets and scripts change with every release: the browser may keep them but must ask first (a 304 costs nothing). A phone that kept an
    // old style sheet for a day showed a page that was wider than the screen. Fonts and pictures never change under the same name.
    if (/^text\/(css|javascript)/.test(a.type)) {
      const tag = `"${createHash('sha256').update(a.data).digest('base64url').slice(0, 22)}"`;
      reply.header('Cache-Control', 'no-cache').header('ETag', tag);
      if (req.headers['if-none-match'] === tag) return reply.code(304).send();
      return reply.type(a.type).send(a.data);
    }
    return reply.header('Cache-Control', 'public, max-age=86400').type(a.type).send(a.data);
  });

  // ---- Google sign-in (the upstream "who are you"). Needs ctx.google; the allow list decides who may come in. ----
  const GFLOW_COOKIE = secure ? '__Host-crisper_gflow' : 'crisper_gflow';
  const fail = (reply: FastifyReply, status: number, title: string, message: string) => reply.code(status).type('text/html').send(errorPage(title, message));
  const googleAudit = (action: string, actor: string | null, target: string | null, detail: object) =>
    ctx.identity.query('INSERT INTO audit_log (actor, action, target, detail) VALUES ($1, $2, $3, $4)', [actor, action, target, JSON.stringify(detail)]);

  app.get<{ Params: { uid: string } }>('/interaction/:uid/google', async (req, reply) => {
    if (!ctx.google) return fail(reply, 503, 'Google sign-in is not switched on', 'This server has no Google sign-in client configured yet.');
    const details = await interaction(req, reply);
    if (!details) return reply;
    if (details.uid !== req.params.uid || details.prompt.name !== 'login') return fail(reply, 400, 'Sign-in expired', 'Start again from the service you came from.');
    let endpoints;
    try {
      endpoints = await discover(ctx.google.issuer);
    } catch (err) {
      req.log.error({ err }, 'google discovery failed');
      return fail(reply, 502, 'Google is not reachable', 'Try again in a moment.');
    }
    const f = startFlow(ctx.google, endpoints);
    await ctx.valkey.set(`google:flow:${f.state}`, JSON.stringify({ uid: details.uid, nonce: f.nonce, verifier: f.verifier }), 'EX', 600);
    setSession(reply, GFLOW_COOKIE, f.state, 600); // binds this round trip to this browser (login CSRF)
    return reply.redirect(f.url);
  });

  app.get<{ Querystring: { code?: string; state?: string; error?: string } }>('/auth/google/callback', async (req, reply) => {
    if (!ctx.google) return fail(reply, 503, 'Google sign-in is not switched on', 'This server has no Google sign-in client configured yet.');
    const { code, state, error } = req.query;
    const bound = req.cookies[GFLOW_COOKIE];
    if (typeof state !== 'string' || !bound || !safeEqual(bound, state)) return fail(reply, 400, 'Sign-in failed', 'Sign-in could not be verified. Start again.');
    const raw = await ctx.valkey.getdel(`google:flow:${state}`); // single use: a replayed callback finds nothing
    if (!raw) return fail(reply, 400, 'Sign-in expired', 'Sign-in expired. Start again.');
    const flow = JSON.parse(raw) as { uid: string; nonce: string; verifier: string };
    if (error || typeof code !== 'string' || !code) return fail(reply, 400, 'Sign-in cancelled', 'The Google sign-in was cancelled or refused.');

    let who;
    try {
      who = await completeFlow(ctx.google, await discover(ctx.google.issuer), { code, verifier: flow.verifier, nonce: flow.nonce });
    } catch (err) {
      if (err instanceof GoogleSignInError) {
        await googleAudit('signin.google.denied', null, null, { reason: 'rejected' });
        return fail(reply, 400, 'Sign-in failed', err.message);
      }
      req.log.error({ err }, 'google sign-in failed');
      return fail(reply, 502, 'Google is not reachable', 'Try again in a moment.');
    }
    // TWO LAYERS decide who may come in. Layer 1 is Google (the project's test users now, the college organisation later; completeFlow also enforced
    // the optional hosted-domain setting). Layer 2 is OUR sign-in list, checked here whatever Google said: the college domain plus any exceptions.
    const decision = await checkAllowed(ctx.identity, who.email);
    if (!decision.allowed) {
      await googleAudit('signin.google.denied', null, who.email.split('@')[1]?.toLowerCase() ?? null, { reason: 'not_allowed' });
      return fail(reply, 403, "This account can't be used", 'Sign in with your college Google account. Accounts from other providers are not accepted.');
    }
    const r = await resolveGoogleAccount(ctx.identity, who);
    if (!r.ok) {
      await googleAudit('signin.google.denied', null, null, { reason: r.reason });
      return fail(reply, 403, 'Account not active', 'This account is not active. Contact the CRISPR team.');
    }
    await googleAudit('signin.google', r.userId, r.userId, { how: r.how, via: decision.via });
    if (r.how === 'created') {
      // tell the other apps (and the inbox receiver, for the welcome notice); a failure here never stops the sign-in
      await announceRegistered(ctx.identity, ctx.ledger, r.userId).catch((err) => req.log.error({ err }, 'user.registered could not be queued'));
    }
    if (r.how === 'created' && ctx.mailer) {
      // not awaited: the person is signed in without waiting for the mail server
      void sendWelcome({ identity: ctx.identity, valkey: ctx.valkey, mailer: ctx.mailer, signInUrl: `${ctx.issuer}/`, ...(ctx.welcomeDailyCap ? { dailyCap: ctx.welcomeDailyCap } : {}), log: (m) => req.log.error(m) }, { id: r.userId, email: who.email.trim().toLowerCase(), name: cleanName(who.name, who.email) }).then((res) => welcomes.inc({ result: res }));
    }
    // The OIDC interaction cookie only travels on /interaction/<uid>/..., so finish there with a one-time ticket bound to this browser.
    const ticket = b64(32);
    await ctx.valkey.set(`google:ticket:${ticket}`, JSON.stringify({ uid: flow.uid, accountId: r.userId, binding: state }), 'EX', 60);
    return reply.redirect(`/interaction/${encodeURIComponent(flow.uid)}/google-complete?ticket=${ticket}`);
  });

  app.get<{ Params: { uid: string }; Querystring: { ticket?: string } }>('/interaction/:uid/google-complete', async (req, reply) => {
    const details = await interaction(req, reply);
    if (!details) return reply;
    const t = req.query.ticket;
    const bound = req.cookies[GFLOW_COOKIE];
    const raw = typeof t === 'string' && /^[A-Za-z0-9_-]{20,80}$/.test(t) ? await ctx.valkey.getdel(`google:ticket:${t}`) : null; // single use
    if (!raw || !bound) return fail(reply, 400, 'Sign-in expired', 'Start again from the service you came from.');
    const tk = JSON.parse(raw) as { uid: string; accountId: string; binding: string };
    if (tk.uid !== details.uid || tk.uid !== req.params.uid || !safeEqual(bound, tk.binding)) return fail(reply, 400, 'Sign-in failed', 'Sign-in could not be verified. Start again.');
    return afterFirstFactor(req, reply, details.uid, tk.accountId, 'fed');
  });

  // ---- password sign-in, forgot password (a code by e-mail), first-password change, change password ----
  const LOGIN_WINDOW = 900; // 15 minutes
  const LOGIN_FAILS = 5; // wrong passwords per account per window, then it is locked until the window ends
  const LOGIN_PER_IP = 30;
  const enc = (uid: string) => encodeURIComponent(uid);
  const signInAgain = (req: FastifyRequest, reply: FastifyReply, uid: string, status: number, error: string, emailValue = '') =>
    reply.code(status).type('text/html').send(signInPage({ uid, devUsers: devLoginFor(req) ? DEV_USERS : undefined, error, emailValue }));

  /** Ends every portal session of this person except `keep` (used after a password change or reset). */
  const revokeSessions = async (sub: string, keep?: string): Promise<void> => {
    const ids = await ctx.valkey.smembers(`portal:user:${sub}`);
    for (const id of ids) if (id !== keep) await ctx.valkey.multi().del(`portal:session:${id}`).srem(`portal:user:${sub}`, id).exec();
  };
  const audit = (action: string, actor: string | null, detail: Record<string, unknown> = {}): Promise<unknown> =>
    ctx.identity.query(`INSERT INTO audit_log (actor, action, target, detail) VALUES ($1, $2, $3, $4)`, [actor, action, actor, JSON.stringify(detail)]).catch(() => undefined);
  /** Finishes the OIDC interaction. `amr` (RFC 8176) records how the person signed in, for the ID token and the Account page. */
  const finishWith = async (req: FastifyRequest, reply: FastifyReply, accountId: string, amr: string[], acr?: string) => {
    reply.hijack();
    await ctx.provider.interactionFinished(req.raw, reply.raw, { login: { accountId, amr, ...(acr ? { acr } : {}) } }, { mergeWithLastSubmission: false });
    return reply;
  };
  const mfa = registerMfa(app, { identity: ctx.identity, valkey: ctx.valkey, mfaKey: ctx.mfaKey, secure }, { interaction, finish: finishWith, revokeSessions: (sub) => revokeSessions(sub), audit, addrKey });
  /**
   * The ONE place a first factor (Google 'fed' or password 'pwd') turns into a signed-in session. Moderators and admins are not signed in yet:
   * they go on to the second factor, and only that finishes their sign-in (with acr = mfa). Everyone else is finished here.
   */
  const afterFirstFactor = async (req: FastifyRequest, reply: FastifyReply, uid: string, accountId: string, first: 'pwd' | 'fed') =>
    // staff always; anyone else who turned on two-step verification (optional for them). No key configured = fail closed, never a silent skip.
    (await isStaff(ctx.identity, accountId)) || (await hasSecondFactor(ctx.identity, accountId)) ? mfa.begin(req, reply, uid, accountId, first) : finishWith(req, reply, accountId, [first]);
  const passwordFields = (): FormField[] => [
    { name: 'password', label: 'New password', type: 'password', autocomplete: 'new-password' },
    { name: 'confirm', label: 'Confirm new password', type: 'password', autocomplete: 'new-password' },
  ];
  const changeForm = (uid: string, ticket: string, message?: string) =>
    authFormPage({
      title: 'Choose your own password',
      intro: 'The password we e-mailed you is temporary. Choose a password only you know to continue.',
      ...(message ? { message } : {}),
      action: `/interaction/${enc(uid)}/password-change`,
      hidden: [{ name: 'ticket', value: ticket }],
      fields: passwordFields(),
      submit: 'Save and sign in',
    });

  app.post<{ Params: { uid: string }; Body: { email?: string; password?: string } }>('/interaction/:uid/login', async (req, reply) => {
    const details = await interaction(req, reply);
    if (!details) return reply;
    if (details.uid !== req.params.uid || details.prompt.name !== 'login') return fail(reply, 400, 'Sign-in expired', 'Start again from the service you came from.');
    const email = normalizeEmail(req.body?.email);
    const password = typeof req.body?.password === 'string' ? req.body.password.slice(0, 1024) : '';
    const acctKey = `rl:login:acct:${keyOf(email ?? '-')}`;
    const ipKey = addrKey(req.ip, 'login', details.uid);
    // Limits first, and the same for an address that has no account: nothing here reveals whether one exists.
    if (!(await hit(ctx.valkey, ipKey, LOGIN_PER_IP, LOGIN_WINDOW)) || (email && (await count(ctx.valkey, acctKey)) >= LOGIN_FAILS)) {
      return signInAgain(req, reply, details.uid, 429, 'Too many attempts. Wait 15 minutes, or sign in with Google.', email ?? '');
    }
    const rec = email ? await findPasswordLogin(ctx.identity, email) : undefined;
    const ok = rec ? await verifyPassword(rec.hash, password) : (await burnVerifyTime(password), false);
    // the sign-in list applies to every way in: an account whose address is not (or no longer) allowed cannot sign in with a password either
    const listed = email ? (await checkAllowed(ctx.identity, email)).allowed : false;
    if (!email || !rec || !ok || rec.status !== 'active' || !listed) {
      // one failure is counted per attempt; the attempt that reaches the limit locks the account (recorded once)
      if (email && (await hit(ctx.valkey, acctKey, LOGIN_FAILS, LOGIN_WINDOW)) && (await count(ctx.valkey, acctKey)) === LOGIN_FAILS) await audit('signin.password.locked', rec?.userId ?? null);
      return signInAgain(req, reply, details.uid, 401, 'E-mail or password is wrong.', email ?? '');
    }
    await clear(ctx.valkey, acctKey);
    if (rec.expiresAt && rec.expiresAt.getTime() < Date.now()) {
      return signInAgain(req, reply, details.uid, 401, 'This temporary password has expired. Use "Forgot password?" to get a code and choose a new one.', email);
    }
    if (rec.mustChange) {
      const ticket = b64(32);
      await ctx.valkey.set(`pw:change:${ticket}`, JSON.stringify({ uid: details.uid, userId: rec.userId, email }), 'EX', 600);
      setSession(reply, 'crisper_pwchg', ticket, 600);
      return reply.type('text/html').send(changeForm(details.uid, ticket));
    }
    await audit('signin.password', rec.userId);
    return afterFirstFactor(req, reply, details.uid, rec.userId, 'pwd');
  });

  app.post<{ Params: { uid: string }; Body: { ticket?: string; password?: string; confirm?: string } }>('/interaction/:uid/password-change', async (req, reply) => {
    const details = await interaction(req, reply);
    if (!details) return reply;
    const t = req.body?.ticket;
    const raw = typeof t === 'string' && /^[A-Za-z0-9_-]{20,80}$/.test(t) ? await ctx.valkey.get(`pw:change:${t}`) : null;
    const bound = req.cookies['crisper_pwchg'];
    if (!raw || !t || !bound || !safeEqual(bound, t)) return fail(reply, 400, 'Sign-in expired', 'Start again from the service you came from.');
    const tk = JSON.parse(raw) as { uid: string; userId: string; email: string };
    if (tk.uid !== details.uid || tk.uid !== req.params.uid) return fail(reply, 400, 'Sign-in expired', 'Start again from the service you came from.');
    const { password, confirm } = req.body ?? {};
    const bad = password !== confirm ? 'The two passwords do not match.' : checkNewPassword(password, tk.email);
    if (bad) return reply.code(400).type('text/html').send(changeForm(details.uid, t, bad));
    await setPassword(ctx.identity, tk.userId, tk.email, password!);
    await ctx.valkey.del(`pw:change:${t}`);
    await revokeSessions(tk.userId);
    await audit('password.changed', tk.userId);
    return afterFirstFactor(req, reply, details.uid, tk.userId, 'pwd');
  });

  const forgotForm = (uid: string, message?: string, email = '') =>
    authFormPage({
      title: 'Forgot your password?',
      intro: 'Enter your e-mail address and we will send you a 6-digit code.',
      ...(message ? { message } : {}),
      action: `/interaction/${enc(uid)}/forgot`,
      fields: [{ name: 'email', label: 'College e-mail', type: 'email', value: email, autocomplete: 'email' }],
      submit: 'Send me a code',
      links: [{ href: `/interaction/${enc(uid)}`, label: 'Back to sign in' }],
    });
  const codeForm = (uid: string, email: string, message: string, ok: boolean) =>
    authFormPage({
      title: 'Enter your code',
      intro: `If ${email} has an account, we sent a 6-digit code to it. It works once and for ${OTP_MINUTES} minutes. If you asked a moment ago, use that code.`,
      message,
      ok,
      action: `/interaction/${enc(uid)}/forgot/verify`,
      fields: [
        { name: 'email', label: 'College e-mail', type: 'email', value: email, autocomplete: 'email' },
        { name: 'code', label: '6-digit code', type: 'text', autocomplete: 'one-time-code', numeric: true },
      ],
      submit: 'Continue',
      links: [{ href: `/interaction/${enc(uid)}/forgot`, label: 'Send a new code' }, { href: `/interaction/${enc(uid)}`, label: 'Back to sign in' }],
    });
  const newPasswordPage = (uid: string, message?: string, intro = 'Your code was right. Choose a new password: it replaces the old one.') =>
    authFormPage({ title: 'Choose a new password', intro, ...(message ? { message } : {}), action: `/interaction/${enc(uid)}/forgot/password`, fields: passwordFields(), submit: 'Set my new password' });
  const secondPage = (uid: string, message?: string) =>
    authFormPage({
      title: 'One more step',
      intro: 'You turned on two-step verification, so the code from your e-mail is not enough. Enter the 6-digit code from your authenticator app. Lost your phone? Enter a recovery code instead: it turns two-step verification off and you choose a new password.',
      ...(message ? { message } : {}),
      action: `/interaction/${enc(uid)}/forgot/second`,
      fields: [{ name: 'code', label: 'Code or recovery code', type: 'text', autocomplete: 'one-time-code', code: true }],
      submit: 'Verify',
    });
  /** Both proofs are in: sign in, with the choice to set a new password first (a second small form under the main one). */
  const offerPage = (uid: string, message?: string) =>
    authFormPage({
      title: 'You are verified',
      intro: 'You can sign in as you are, or choose a new password first.',
      ...(message ? { message } : {}),
      action: `/interaction/${enc(uid)}/forgot/password`,
      fields: passwordFields(),
      submit: 'Set a new password and sign in',
      body: `<form method="post" action="/interaction/${enc(uid)}/forgot/continue" style="margin:0"><button type="submit" style="font-family:inherit;font-weight:600;font-size:14px;border-radius:8px;cursor:pointer;min-height:44px;padding:0 20px;background:#FFFFFF;color:#4A4A4A;border:1.5px solid #4A4A4A">Sign in without changing my password</button></form>`,
    });

  app.get<{ Params: { uid: string } }>('/interaction/:uid/forgot', async (req, reply) => {
    const details = await interaction(req, reply);
    if (!details) return reply;
    return reply.type('text/html').send(forgotForm(details.uid));
  });

  app.post<{ Params: { uid: string }; Body: { email?: string } }>('/interaction/:uid/forgot', async (req, reply) => {
    const details = await interaction(req, reply);
    if (!details) return reply;
    const email = normalizeEmail(req.body?.email);
    if (!email) return reply.code(400).type('text/html').send(forgotForm(details.uid, 'Enter a valid e-mail address.'));
    const h = keyOf(email);
    // Same page whatever happens below, and the mail is sent AFTER the reply, so timing does not reveal whether the account exists either.
    const within =
      (await hit(ctx.valkey, addrKey(req.ip, 'otp', details.uid), 10, 3600)) && (await hit(ctx.valkey, `rl:otp:acct:${h}`, 3, 3600)) && (await once(ctx.valkey, `rl:otp:cool:${h}`, 60));
    if (within && ctx.mailer) {
      const mailer = ctx.mailer;
      void (async () => {
        const u = await userByEmail(ctx.identity, email);
        if (!u || u.status !== 'active' || !(await checkAllowed(ctx.identity, email)).allowed) return;
        const code = await issueOtp(ctx.valkey, email);
        await mailer.send(resetOtp(email, u.name, code, OTP_MINUTES));
        await audit('password.code.sent', u.id);
      })().catch((err) => req.log.error({ err: (err as Error).message }, 'reset code failed'));
    }
    return reply.type('text/html').send(codeForm(details.uid, email, '', true));
  });

  // The e-mailed code proves the mailbox. Only then a short-lived ticket (bound to this browser and this sign-in) lets the person go on: students
  // without two-step verification must choose a new password; students WITH it also need the authenticator, and then may sign in as they are or
  // set a new password. Moderators and admins always take the first way: "forgot password" never signs them in and never touches their second factor.
  const RESET_COOKIE = secure ? '__Secure-crisper_reset' : 'crisper_reset';
  type ResetMode = 'password' | 'mfa' | 'offer';
  interface ResetTicket { uid: string; userId: string; email: string; mode: ResetMode }
  const resetKey = (id: string) => `pw:reset:${id}`;
  const saveTicket = (id: string, t: ResetTicket) => ctx.valkey.set(resetKey(id), JSON.stringify(t), 'EX', 600);
  const ticketOf = async (req: FastifyRequest<{ Params: { uid: string } }>, reply: FastifyReply): Promise<{ id: string; t: ResetTicket } | undefined> => {
    const details = await interaction(req, reply);
    if (!details) return undefined;
    const id = req.cookies[RESET_COOKIE];
    const raw = id && /^[A-Za-z0-9_-]{20,80}$/.test(id) ? await ctx.valkey.get(resetKey(id)) : null;
    const t = raw ? (JSON.parse(raw) as ResetTicket) : undefined;
    if (!id || !t || t.uid !== details.uid || t.uid !== req.params.uid || details.prompt.name !== 'login') {
      fail(reply, 400, 'Sign-in expired', 'Start again from the service you came from.');
      return undefined;
    }
    reply.header('Cache-Control', 'no-store');
    return { id, t };
  };
  const MFA_FAILS = 5;
  const MFA_WINDOW = 900;

  app.post<{ Params: { uid: string }; Body: { email?: string; code?: string } }>('/interaction/:uid/forgot/verify', async (req, reply) => {
    const details = await interaction(req, reply);
    if (!details) return reply;
    if (!(await hit(ctx.valkey, addrKey(req.ip, 'otpv', details.uid), 20, 3600))) return reply.code(429).type('text/html').send(forgotForm(details.uid, 'Too many attempts. Try again later.'));
    const email = normalizeEmail(req.body?.email);
    if (!email) return reply.code(400).type('text/html').send(forgotForm(details.uid, 'Enter a valid e-mail address.'));
    const result = await checkOtp(ctx.valkey, email, req.body?.code);
    const u = result === 'ok' ? await userByEmail(ctx.identity, email) : undefined;
    if (result !== 'ok' || !u || u.status !== 'active') {
      const why = result === 'locked' ? 'Too many wrong codes. Ask for a new code.' : 'That code is wrong or has expired. Check it, or ask for a new code.';
      return reply.code(400).type('text/html').send(codeForm(details.uid, email, why, false));
    }
    const second = !!ctx.mfaKey && !(await isStaff(ctx.identity, u.id)) && (await hasSecondFactor(ctx.identity, u.id));
    const id = b64(32);
    await saveTicket(id, { uid: details.uid, userId: u.id, email, mode: second ? 'mfa' : 'password' });
    void reply.setCookie(RESET_COOKIE, id, { httpOnly: true, sameSite: 'strict', secure, path: `/interaction/${enc(details.uid)}`, maxAge: 600 });
    reply.header('Cache-Control', 'no-store');
    return reply.type('text/html').send(second ? secondPage(details.uid) : newPasswordPage(details.uid));
  });

  app.post<{ Params: { uid: string }; Body: { code?: string } }>('/interaction/:uid/forgot/second', async (req, reply) => {
    const r = await ticketOf(req, reply);
    if (!r || !ctx.mfaKey) return reply;
    if (r.t.mode !== 'mfa') return fail(reply, 400, 'Sign-in expired', 'Start again from the service you came from.');
    const raw = typeof req.body?.code === 'string' ? req.body.code.slice(0, 40) : '';
    const digits = raw.replace(/\s/g, '');
    const userKey = `rl:mfa:user:${keyOf(r.t.userId)}`;
    if (!(await hit(ctx.valkey, userKey, MFA_FAILS, MFA_WINDOW)) || !(await hit(ctx.valkey, addrKey(req.ip, 'mfa', r.id), 30, MFA_WINDOW))) {
      if (await once(ctx.valkey, `rl:mfa:lockaudit:${keyOf(r.t.userId)}`, MFA_WINDOW)) await audit('mfa.locked', r.t.userId);
      return fail(reply, 429, 'Too many attempts', 'Too many wrong codes. Wait 15 minutes and start again.');
    }
    if (/^\d{6}$/.test(digits) && (await verifyTotp(ctx.identity, ctx.mfaKey, r.t.userId, digits, { confirmed: true }))) {
      await clear(ctx.valkey, userKey);
      await saveTicket(r.id, { ...r.t, mode: 'offer' });
      return reply.type('text/html').send(offerPage(r.t.uid));
    }
    if (looksLikeRecovery(raw) && (await useRecoveryCode(ctx.identity, ctx.mfaKey, r.t.userId, raw))) {
      // the code proves the person once; their two-step verification is gone, and a new password is required as for everyone without it
      await removeSecondFactors(ctx.identity, r.t.userId);
      await audit('mfa.recovery_used', r.t.userId);
      await revokeSessions(r.t.userId);
      await clear(ctx.valkey, userKey);
      await saveTicket(r.id, { ...r.t, mode: 'password' });
      return reply.type('text/html').send(newPasswordPage(r.t.uid, undefined, 'Two-step verification is now off for your account (you can turn it on again in Account). Choose a new password.'));
    }
    return reply.code(401).type('text/html').send(secondPage(r.t.uid, 'That code is wrong or has already been used.'));
  });

  app.post<{ Params: { uid: string }; Body: { password?: string; confirm?: string } }>('/interaction/:uid/forgot/password', async (req, reply) => {
    const r = await ticketOf(req, reply);
    if (!r) return reply;
    if (r.t.mode === 'mfa') return fail(reply, 400, 'Sign-in expired', 'Start again from the service you came from.');
    const { password, confirm } = req.body ?? {};
    const bad = password !== confirm ? 'The two passwords do not match.' : checkNewPassword(password, r.t.email);
    if (bad) return reply.code(400).type('text/html').send(r.t.mode === 'offer' ? offerPage(r.t.uid, bad) : newPasswordPage(r.t.uid, bad));
    if ((await ctx.valkey.del(resetKey(r.id))) !== 1) return fail(reply, 400, 'Sign-in expired', 'Start again from the service you came from.');
    await setPassword(ctx.identity, r.t.userId, r.t.email, password!);
    await revokeSessions(r.t.userId);
    await audit('password.reset', r.t.userId);
    if (r.t.mode === 'offer') {
      await audit('signin.mfa', r.t.userId);
      return finishWith(req, reply, r.t.userId, ['otp'], MFA_ACR);
    }
    return reply.type('text/html').send(
      authFormPage({ title: 'Password changed', intro: 'You can now sign in with your e-mail address and the new password.', message: 'Your password was changed.', ok: true, links: [{ href: `/interaction/${enc(r.t.uid)}`, label: 'Sign in' }] }),
    );
  });

  app.post<{ Params: { uid: string } }>('/interaction/:uid/forgot/continue', async (req, reply) => {
    const r = await ticketOf(req, reply);
    if (!r) return reply;
    if (r.t.mode !== 'offer' || (await ctx.valkey.del(resetKey(r.id))) !== 1) return fail(reply, 400, 'Sign-in expired', 'Start again from the service you came from.');
    await audit('signin.mfa', r.t.userId);
    return finishWith(req, reply, r.t.userId, ['otp'], MFA_ACR);
  });

  app.get('/account/password', async (req, reply) => {
    const s = await session(req, reply);
    if (!s) return reply;
    return reply.type('text/html').send(passwordPage(s, { hasPassword: await hasPassword(ctx.identity, s.sub) }));
  });

  app.post<{ Body: { csrf?: string; current?: string; password?: string; confirm?: string } }>('/account/password', async (req, reply) => {
    const s = await session(req, reply);
    if (!s) return reply;
    if (!csrfOk(s, req.body?.csrf)) return reply.code(403).type('text/html').send(errorPage('Forbidden', 'The request could not be verified.'));
    const has = await hasPassword(ctx.identity, s.sub);
    const page = (status: number, message: string, ok = false) => reply.code(status).type('text/html').send(passwordPage(s, { hasPassword: has || ok, message, ok }));
    const email = s.email.trim().toLowerCase();
    const acctKey = `rl:login:acct:${keyOf(email)}`;
    const { current, password, confirm } = req.body ?? {};
    if (has) {
      if ((await count(ctx.valkey, acctKey)) >= LOGIN_FAILS) return page(429, 'Too many wrong attempts. Wait 15 minutes.');
      const rec = await findPasswordLogin(ctx.identity, email);
      if (!rec || typeof current !== 'string' || !(await verifyPassword(rec.hash, current))) {
        await hit(ctx.valkey, acctKey, LOGIN_FAILS, LOGIN_WINDOW);
        return page(400, 'Your current password is wrong.');
      }
      if (current === password) return page(400, 'Choose a password different from the current one.');
    }
    if (password !== confirm) return page(400, 'The two passwords do not match.');
    const bad = checkNewPassword(password, email);
    if (bad) return page(400, bad);
    await setPassword(ctx.identity, s.sub, email, password!);
    await clear(ctx.valkey, acctKey);
    await revokeSessions(s.sub, s.id); // every other browser is signed out, this one stays
    await audit('password.changed', s.sub);
    return page(200, has ? 'Your password was changed. Your other browsers were signed out.' : 'Your password was set. You can now also sign in with it.', true);
  });

  app.get<{ Querystring: { fresh?: string; next?: string } }>('/auth/start', async (req, reply) => {
    if (req.query.next && SAFE_NEXT.includes(req.query.next)) setSession(reply, NEXT_COOKIE, req.query.next, 1800);
    const state = b64(24);
    const nonce = b64(24);
    const verifier = b64(48);
    await ctx.valkey.set(`portal:flow:${state}`, JSON.stringify({ nonce, verifier }), 'EX', 600);
    setSession(reply, FLOW_COOKIE, state, 600); // binds the flow to this browser (login CSRF)
    const q = new URLSearchParams({
      client_id: PORTAL_CLIENT,
      response_type: 'code',
      scope: 'openid profile email roles',
      redirect_uri: `${ctx.issuer}/auth/callback`,
      state,
      nonce,
      code_challenge: createHash('sha256').update(verifier).digest('base64url'),
      code_challenge_method: 'S256',
      // An expired portal session must not be quietly renewed by the still-valid provider session: ask for the sign-in again.
      ...(req.query.fresh ? { prompt: 'login' } : {}),
    });
    return reply.redirect(`/oidc/auth?${q}`);
  });

  app.get<{ Querystring: { code?: string; state?: string; error?: string } }>('/auth/callback', async (req, reply) => {
    const { code, state, error } = req.query;
    const fail = (msg: string) => reply.code(400).type('text/html').send(errorPage('Sign-in failed', msg));
    if (error) return fail('The sign-in was cancelled or refused.');
    const bound = req.cookies[FLOW_COOKIE];
    if (!code || !state || !bound || !safeEqual(bound, state)) return fail('Sign-in could not be verified. Start again.');
    const raw = await ctx.valkey.getdel(`portal:flow:${state}`);
    if (!raw) return fail('Sign-in expired. Start again.');
    const flow = JSON.parse(raw) as { nonce: string; verifier: string };

    // Back-channel code exchange, in-process (no network hop).
    const tok = await app.inject({
      method: 'POST',
      url: '/oidc/token',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      payload: new URLSearchParams({ grant_type: 'authorization_code', code, redirect_uri: `${ctx.issuer}/auth/callback`, client_id: PORTAL_CLIENT, code_verifier: flow.verifier }).toString(),
    });
    if (tok.statusCode !== 200) return fail('The sign-in server refused the code.');
    const { id_token: idToken } = tok.json() as { id_token: string };
    const jwks = (await app.inject('/oidc/jwks')).json() as Parameters<typeof createLocalJWKSet>[0];
    let claims;
    try {
      ({ payload: claims } = await jwtVerify(idToken, createLocalJWKSet(jwks), { issuer: ctx.issuer, audience: PORTAL_CLIENT }));
    } catch {
      return fail('The sign-in token could not be verified.');
    }
    if (claims.nonce !== flow.nonce) return fail('Sign-in could not be verified. Start again.');

    const roles = Array.isArray(claims.roles) ? (claims.roles as string[]) : [];
    const staff = roles.some((r) => r === 'moderator' || r === 'admin');
    // Staff must have used a second factor, whatever the sign-in method.
    if (staff && claims.acr !== MFA_ACR) return fail('Moderators and admins must sign in with a second factor.');
    const av = await ctx.identity.query<{ v: string | null }>('SELECT (EXTRACT(EPOCH FROM avatar_updated_at) * 1000)::bigint AS v FROM users WHERE id = $1 AND avatar_key IS NOT NULL', [String(claims.sub)]);
    const viaGoogle = await ctx.identity.query(`SELECT 1 FROM identities WHERE user_id = $1 AND provider = 'google'`, [String(claims.sub)]);
    const s: PortalSession = { sub: String(claims.sub), avatarV: av.rows[0]?.v ? Number(av.rows[0].v) : null, name: String(claims.name ?? ''), email: String(claims.email ?? ''), method: Array.isArray(claims.amr) && claims.amr.includes('pwd') ? 'Crispr password' : viaGoogle.rowCount ? 'Google account' : ctx.devFakeLogin ? 'Dev sign-in' : 'Crispr One account', roles, csrf: b64(24), exempt: isTokenExempt(roles, ctx.tokenExemptRoles), idToken, createdAt: Date.now(), staff };
    s.ua = describeBrowser(req.headers['user-agent']);
    // Signing in again in the same browser (for example to prove who you are again) replaces that browser's old sign-in instead of taking a second place.
    const mine = req.cookies[SESSION_COOKIE];
    if (mine) {
      const old = await ctx.valkey.get(`portal:session:${mine}`);
      if (old && (JSON.parse(old) as PortalSession).sub === s.sub) await endSessions(ctx.valkey, s.sub, [mine]);
    }
    // At the limit nothing is ended silently: the person sees the list and chooses.
    const places = placesOf(await liveSessions(ctx.valkey, s.sub), handleKey);
    if (usedPlaces(places) + 1 > maxSessions(staff, roles)) {
      const token = b64(32);
      await ctx.valkey.set(`portal:pending:${token}`, JSON.stringify({ s, csrf: b64(24), next: req.cookies[NEXT_COOKIE] ?? '' }), 'EX', 600);
      setSession(reply, PENDING_COOKIE, token, 600);
      void reply.clearCookie(FLOW_COOKIE, { path: '/', secure });
      return reply.redirect('/auth/choose');
    }
    return startSession(req, reply, s);
  });

  const startSession = async (req: FastifyRequest, reply: FastifyReply, s: PortalSession) => {
    const id = b64(32);
    await ctx.valkey.multi().set(`portal:session:${id}`, JSON.stringify(s), 'EX', lifetimes(s.staff, s.roles).idle).sadd(`portal:user:${s.sub}`, id).expire(`portal:user:${s.sub}`, 366 * 24 * 3600).exec();
    setSession(reply, SESSION_COOKIE, id, isAdminRoles(s.roles) ? undefined : lifetimes(s.staff, s.roles).abs);
    void reply.clearCookie(FLOW_COOKIE, { path: '/', secure });
    void reply.clearCookie(PENDING_COOKIE, { path: '/', secure });
    const next = SAFE_NEXT.includes(req.cookies[NEXT_COOKIE] ?? '') ? req.cookies[NEXT_COOKIE]! : '/';
    void reply.clearCookie(NEXT_COOKIE, { path: '/', secure });
    return reply.redirect(next);
  };

  // ---- the list at the browser limit ----
  const pending = async (req: FastifyRequest) => {
    const t = req.cookies[PENDING_COOKIE];
    const raw = t ? await ctx.valkey.get(`portal:pending:${t}`) : null;
    return raw && t ? { token: t, ...(JSON.parse(raw) as { s: PortalSession; csrf: string; next: string }) } : null;
  };
  const chooserPage = async (p: NonNullable<Awaited<ReturnType<typeof pending>>>, message = '') => {
    const places = placesOf(await liveSessions(ctx.valkey, p.s.sub), handleKey, undefined);
    return choosePage({ csrf: p.csrf, places, limit: maxSessions(p.s.staff, p.s.roles), installUrl: appUrl(process.env, 'AUTHBAHN_INSTALL_URL'), message });
  };
  app.get('/auth/choose', async (req, reply) => {
    const p = await pending(req);
    if (!p) return reply.redirect('/auth/start');
    return reply.type('text/html').send(await chooserPage(p));
  });
  app.post<{ Body: { csrf?: string; handle?: string } }>('/auth/choose', async (req, reply) => {
    const p = await pending(req);
    if (!p) return reply.redirect('/auth/start');
    if (!csrfOk({ csrf: p.csrf }, req.body?.csrf)) return reply.code(403).type('text/html').send(errorPage('Forbidden', 'The request could not be verified.'));
    const places = placesOf(await liveSessions(ctx.valkey, p.s.sub), handleKey, undefined);
    const hit = places.find((x) => x.handle === req.body?.handle);
    if (!hit) return reply.code(400).type('text/html').send(await chooserPage(p, 'That sign-in is already gone. Choose another.'));
    await endSessions(ctx.valkey, p.s.sub, hit.ids);
    await audit('session.ended_by_choice', p.s.sub);
    const left = placesOf(await liveSessions(ctx.valkey, p.s.sub), handleKey, undefined);
    if (usedPlaces(left) + 1 > maxSessions(p.s.staff, p.s.roles)) return reply.type('text/html').send(await chooserPage(p, 'Signed out. You need to free one more place.'));
    await ctx.valkey.del(`portal:pending:${p.token}`);
    return startSession(req, reply, p.s);
  });

  /** Load the portal session, enforcing the absolute lifetime and sliding the idle one. */
  async function session(req: FastifyRequest, reply: FastifyReply): Promise<(PortalSession & { id: string; showTokens: boolean; tiles: Tile[]; unread: number | null }) | undefined> {
    const id = req.cookies[SESSION_COOKIE];
    if (id) {
      const raw = await ctx.valkey.get(`portal:session:${id}`);
      if (raw) {
        const s = JSON.parse(raw) as PortalSession;
        const l = lifetimes(s.staff, s.roles);
        if (Date.now() - s.createdAt < l.abs * 1000) {
          await ctx.valkey.expire(`portal:session:${id}`, l.idle);
          return { ...s, id, showTokens: !s.exempt, tiles: await tilesFor(ctx.identity, s.roles), unread: await unreadCount(ctx.identity, s.sub).catch(() => null) };
        }
        await ctx.valkey.del(`portal:session:${id}`);
      }
    }
    void reply.redirect(id ? '/auth/start?fresh=1' : '/auth/start');
    return undefined;
  }

  app.get('/', async (req, reply) => {
    const s = await session(req, reply);
    if (!s) return reply;
    const [bal, recent] = await Promise.all([
      s.showTokens ? balance(ctx.ledger, s.sub) : 0,
      s.showTokens ? activity(ctx.ledger, s.sub, 4) : { items: [], next: null },
    ]);
    const waiting = (await ctx.identity.query<{ approval: string }>('SELECT approval FROM users WHERE id = $1', [s.sub])).rows[0]?.approval === 'waiting';
    return reply.type('text/html').send(homePage(s, bal, recent.items.map(toRow), s.tiles, waiting));
  });

  app.get<{ Querystring: { cursor?: string; sent?: string } }>('/tokens', async (req, reply) => {
    const s = await session(req, reply);
    if (!s) return reply;
    if (!s.showTokens) return reply.redirect('/'); // teachers are outside the token system
    let page;
    try {
      page = await activity(ctx.ledger, s.sub, 20, req.query.cursor);
    } catch {
      return reply.code(400).type('text/html').send(errorPage('Bad request', 'That page link is not valid.'));
    }
    const [bal, totals] = await Promise.all([balance(ctx.ledger, s.sub), totalsByApp(ctx.ledger, s.sub)]);
    return reply.type('text/html').send(tokensPage(s, bal, page.items.map(toRow), totals, page.next, req.query.sent === '1' ? 'Sent. This cannot be undone. You both see it in your history and inbox.' : ''));
  });

  const loadProfile = async (sub: string): Promise<Profile> => {
    const r = await ctx.identity.query<{ display_name: string; real_name: string | null; roll_no: string | null; roll_year: number | null; roll_branch: string | null; bio: string | null; github_url: string | null; mood_emoji: string | null; mood_text: string | null }>(
      'SELECT display_name, real_name, roll_no, roll_year, roll_branch, bio, github_url, mood_emoji, mood_text FROM users WHERE id = $1',
      [sub],
    );
    const u = r.rows[0];
    return { displayName: u?.display_name ?? '', realName: u?.real_name ?? u?.display_name ?? '', rollNo: u?.roll_no ?? null, year: u?.roll_year ?? null, branch: u?.roll_branch ?? null, bio: u?.bio ?? null, github: u?.github_url ?? null, moodEmoji: u?.mood_emoji ?? null, moodText: u?.mood_text ?? null };
  };
  const placesFor = async (s: { sub: string; id: string; staff: boolean }) => placesOf(await liveSessions(ctx.valkey, s.sub), handleKey, s.id);
  /** The other apps that hold data about the person: a setting, "Name|https://address" separated by commas. */
  const otherApps = (): { name: string; href: string }[] =>
    (process.env.DATA_EXPORT_APPS ?? '').split(',').map((x) => x.trim().split('|')).flatMap(([name, href]) => {
      const u = name && href ? appUrl({ X: href }, 'X') : null;
      return u ? [{ name: name!.slice(0, 40), href: u }] : [];
    });

  app.get<{ Querystring: { msg?: string } }>('/account', async (req, reply) => {
    const s = await session(req, reply);
    if (!s) return reply;
    const [prefs, profile, places] = await Promise.all([getPrefs(ctx.identity, s.sub), loadProfile(s.sub), placesFor(s)]);
    const msg = ({ ended: 'Signed out there.', mood: 'Your mood was saved.' } as Record<string, string>)[req.query.msg ?? ''];
    return reply.type('text/html').send(
      accountPage(s, { prefs, hasPassword: await hasPassword(ctx.identity, s.sub), hasMfa: await hasSecondFactor(ctx.identity, s.sub), profile, places, limit: maxSessions(s.staff, s.roles), installUrl: appUrl(process.env, 'AUTHBAHN_INSTALL_URL'), otherApps: otherApps(), ...(msg ? { message: msg } : {}) }),
    );
  });

  app.get<{ Querystring: { saved?: string } }>('/account/edit', async (req, reply) => {
    const s = await session(req, reply);
    if (!s) return reply;
    return reply.type('text/html').send(editPage(s, { ...(SAVED[req.query.saved ?? ''] ? { message: SAVED[req.query.saved!], ok: true } : {}), photoEnabled: !!ctx.store, profile: await loadProfile(s.sub) }));
  });

  // Public profile: only for signed-in people. Name, photo, year, branch, bio and link. Never e-mail, tokens or sessions.
  app.get<{ Params: { roll: string } }>('/people/:roll', async (req, reply) => {
    const s = await session(req, reply);
    if (!s) return reply;
    const r = await ctx.identity.query<{ id: string; display_name: string; real_name: string | null; roll_no: string; roll_year: number | null; roll_branch: string | null; bio: string | null; github_url: string | null; mood_emoji: string | null; mood_text: string | null; v: string | null }>(
      `SELECT id, display_name, real_name, roll_no, roll_year, roll_branch, bio, github_url, mood_emoji, mood_text, (EXTRACT(EPOCH FROM avatar_updated_at) * 1000)::bigint AS v FROM users WHERE roll_no = $1 AND status = 'active'`,
      [req.params.roll.toLowerCase()],
    );
    const u = r.rows[0];
    if (!u) return reply.code(404).type('text/html').send(errorPage('Not found', 'There is no profile with that roll number.'));
    return reply.type('text/html').send(peoplePage(s, { sub: u.id, avatarV: u.v ? Number(u.v) : null, displayName: u.display_name, realName: u.real_name ?? u.display_name, rollNo: u.roll_no, year: u.roll_year, branch: u.roll_branch, bio: u.bio, github: u.github_url, moodEmoji: u.mood_emoji, moodText: u.mood_text }));
  });

  // ---- "Download my data": a ZIP with JSON and the photo. Needs a fresh sign-in (10 minutes) and works once an hour. Only Crispr One's own data. ----
  app.get('/account/data', async (req, reply) => {
    const s = await session(req, reply);
    if (!s) return reply;
    if (Date.now() - s.createdAt > 10 * 60_000) return reply.redirect('/auth/start?fresh=1&next=/account/data');
    if ((await ctx.valkey.set(`export:${s.sub}`, '1', 'EX', 3600, 'NX')) !== 'OK') {
      return reply.code(429).type('text/html').send(errorPage('Try again later', 'You can download your data once an hour. Try again later.'));
    }
    try {
      const u = await ctx.identity.query(
        `SELECT id, display_name, real_name, email, roles, status, roll_no, roll_program, roll_year, roll_branch, roll_number, bio, github_url, avatar_key, created_at FROM users WHERE id = $1`,
        [s.sub],
      );
      const row = u.rows[0] as { avatar_key: string | null } & Record<string, unknown>;
      const { avatar_key: avatarKey, ...profile } = row;
      const [ids, prefs, audits, notices] = await Promise.all([
        ctx.identity.query(`SELECT provider, created_at FROM identities WHERE user_id = $1`, [s.sub]),
        getPrefs(ctx.identity, s.sub),
        ctx.identity.query(`SELECT at, action FROM audit_log WHERE actor = $1::uuid OR target = $1::text ORDER BY id DESC LIMIT 1000`, [s.sub]),
        listNotices(ctx.identity, s.sub, { limit: 100 }),
      ]);
      const rows: unknown[] = [];
      let cursor: string | undefined;
      for (let i = 0; i < 50; i++) {
        const page = await activity(ctx.ledger, s.sub, 100, cursor);
        rows.push(...page.items.map(({ id: _id, ...r }) => r));
        if (!page.next) break;
        cursor = page.next;
      }
      const json = (v: unknown) => Buffer.from(JSON.stringify(v, null, 2), 'utf8');
      const files: Array<{ name: string; data: Buffer }> = [
        { name: 'profile.json', data: json({ ...profile, sign_in_methods: ids.rows, notification_settings: prefs }) },
        { name: 'tokens.json', data: json({ balance: await balance(ctx.ledger, s.sub), history: rows }) },
        { name: 'inbox.json', data: json(notices.items) },
        { name: 'security-log.json', data: json(audits.rows) },
      ];
      const srcs = ctx.exportSources ?? [];
      const answers = srcs.length && ctx.jwks ? await collectExports(srcs, s.sub, await exportToken(ctx.jwks, ctx.issuer), ctx.exportFetch) : [];
      const title = (a: string): string => APP_TITLES[a] ?? a;
      for (const a of answers) if (a.ok && a.data) files.push({ name: `${a.app}/data.json`, data: a.data });
      const failed = answers.filter((a) => !a.ok);
      files.push({ name: 'README.txt', data: Buffer.from(
        `Everything Crispr One holds about you, made ${new Date().toISOString()}.\n\ncrispr-one/ ... this app (profile, tokens, inbox, security log, photo).\n` +
        answers.filter((a) => a.ok).map((a) => `${a.app}/data.json ... ${title(a.app)}\n`).join('') +
        (failed.length ? `\nDid not answer:\n${failed.map((a) => `${title(a.app)} did not answer. Try again later.\n`).join('')}` : '') +
        `\nGame Lobbies and TechPulse keep nothing here or are added later.\n`) });
      for (const f of files) if (!f.name.includes('/') && f.name !== 'README.txt') f.name = `crispr-one/${f.name}`;
      if (avatarKey && ctx.store) {
        const obj = await ctx.store.get(avatarKey);
        if (obj) files.push({ name: 'crispr-one/photo.webp', data: Buffer.from(obj.body as Buffer) });
      }
      await audit('data.exported', s.sub, { apps_failed: failed.map((a) => a.app) });
      if (failed.length) await ctx.valkey.del(`export:${s.sub}`); // the hour counts only after a complete download
      return reply.header('Content-Disposition', 'attachment; filename="crispr-one-my-data.zip"').type('application/zip').send(zip(files));
    } catch (e) {
      await ctx.valkey.del(`export:${s.sub}`); // a failed attempt does not use up the hour
      throw e;
    }
  });

  app.post<{ Body: { csrf?: string; emoji?: string; text?: string; act?: string } }>('/account/mood', async (req, reply) => {
    const s = await session(req, reply);
    if (!s) return reply;
    if (!csrfOk(s, req.body?.csrf)) return reply.code(403).type('text/html').send(errorPage('Forbidden', 'The request could not be verified.'));
    const m = req.body?.act === 'clear' ? { emoji: null, text: null } : cleanMood(req.body?.emoji, req.body?.text);
    if (!m) return reply.code(400).type('text/html').send(errorPage('Bad request', 'Choose an emoji from the list and use at most 40 characters.'));
    await ctx.identity.query('UPDATE users SET mood_emoji = $2, mood_text = $3, updated_at = now() WHERE id = $1', [s.sub, m.emoji, m.text]);
    return reply.redirect('/account?msg=mood');
  });

  app.post<{ Body: { csrf?: string; handle?: string } }>('/account/places/end', async (req, reply) => {
    const s = await session(req, reply);
    if (!s) return reply;
    if (!csrfOk(s, req.body?.csrf)) return reply.code(403).type('text/html').send(errorPage('Forbidden', 'The request could not be verified.'));
    const hit = (await placesFor(s)).find((p) => p.handle === req.body?.handle && !p.current);
    if (hit) {
      await endSessions(ctx.valkey, s.sub, hit.ids);
      await audit('session.ended_by_user', s.sub);
    }
    return reply.redirect('/account?msg=ended');
  });

  // ---- AuthBahn device link: AuthBahn opens /device-link#<ticket>. Without the public key setting the whole function is off. ----
  const devicePem = (): string => (process.env.AUTHBAHN_DEVICE_PUBLIC_KEY ?? '').trim();
  app.get('/device-link', async (_req, reply) => (devicePem() ? reply.type('text/html').send(devicePage()) : reply.code(404).type('text/html').send(errorPage('Not found', 'Not found.'))));
  app.post<{ Body: { ticket?: string } }>('/device-link/confirm', async (req, reply) => {
    const pem = devicePem();
    if (!pem) return reply.code(404).send({ message: 'Not found.' });
    const id = req.cookies[SESSION_COOKIE];
    const raw = id ? await ctx.valkey.get(`portal:session:${id}`) : null;
    if (!id || !raw) return reply.code(401).send({ message: 'Sign in first.' });
    const sess = JSON.parse(raw) as PortalSession;
    let t;
    try {
      t = await checkTicket(ctx.valkey, pem, ctx.issuer, String(req.body?.ticket ?? ''));
    } catch (e) {
      if (e instanceof TicketError) return reply.code(400).send({ message: e.message });
      throw e;
    }
    // An admin sign-in stays one browser with its own short lifetimes: a device link changes nothing there.
    if (isAdminRoles(sess.roles)) return reply.code(403).send({ message: 'Admin sign-ins are not linked to a device. This one stays a single browser and ends after a short time.' });
    // The ticket must be for the person who is signed in here.
    if (t.sub !== sess.sub) {
      await audit('device.refused', sess.sub);
      return reply.code(403).send({ message: 'This link is for a different account. Sign in with the account you use in AuthBahn.' });
    }
    await ctx.valkey.set(`portal:session:${id}`, JSON.stringify({ ...sess, deviceId: t.deviceId, deviceName: t.deviceName, deviceUntil: Date.now() + DEVICE_LINK_DAYS * 86400_000 }), 'KEEPTTL');
    await audit('device.linked', sess.sub);
    return reply.send({ message: `${t.deviceName} is linked for ${DEVICE_LINK_DAYS} days. All browsers on it count as 2 places. Open the link again from AuthBahn to renew it.` });
  });

  const csrfOk = (s: { csrf: string }, given: unknown): boolean => typeof given === 'string' && safeEqual(given, s.csrf);
  registerSend(app, { identity: ctx.identity, ledger: ctx.ledger, valkey: ctx.valkey }, { session, csrfOk, audit });
  registerHelp(app, { identity: ctx.identity, valkey: ctx.valkey, ...(ctx.store ? { store: ctx.store } : {}), ...(ctx.envName ? { envName: ctx.envName } : {}), ...(ctx.uploadGate ? { gate: ctx.uploadGate } : {}) }, { session, csrfOk, audit });
  registerSecurity(app, { identity: ctx.identity, valkey: ctx.valkey, mfaKey: ctx.mfaKey }, { session, csrfOk, audit, revokeSessions, addrKey });

  app.post<{ Body: { csrf?: string; displayName?: string; bio?: string; github?: string } }>('/account/edit', async (req, reply) => {
    const s = await session(req, reply);
    if (!s) return reply;
    if (!csrfOk(s, req.body?.csrf)) return reply.code(403).type('text/html').send(errorPage('Forbidden', 'The request could not be verified.'));
    const name = String(req.body?.displayName ?? '').replace(/\s+/g, ' ').trim();
    // eslint-disable-next-line no-control-regex
    if (name.length < 1 || name.length > 80 || /[\u0000-\u001f\u007f]/.test(name)) {
      return reply.code(400).type('text/html').send(editPage(s, { message: 'Enter a name between 1 and 80 characters.', photoEnabled: !!ctx.store, profile: await loadProfile(s.sub) }));
    }
    const bio = String(req.body?.bio ?? '').replace(/\r\n/g, '\n').replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '').trim();
    const ghRaw = String(req.body?.github ?? '').trim();
    const github = ghRaw ? /^(?:https:\/\/)?(?:www\.)?github\.com\/([A-Za-z0-9-]{1,39})\/?$/.exec(ghRaw)?.[1] : null;
    if (bio.length > 280 || github === undefined) {
      return reply.code(400).type('text/html').send(editPage(s, { message: bio.length > 280 ? 'The bio can have at most 280 characters.' : 'Use a link like https://github.com/your-name.', photoEnabled: !!ctx.store, profile: { ...(await loadProfile(s.sub)), bio, github: ghRaw } }));
    }
    const before = (await ctx.identity.query<{ display_name: string }>('SELECT display_name FROM users WHERE id = $1', [s.sub])).rows[0]?.display_name;
    const renamed = before !== undefined && before !== name;
    // A stage name belongs to one person: not another stage name, not anyone's real name (case does not matter).
    if (renamed && (await ctx.identity.query('SELECT 1 FROM users WHERE id <> $1 AND (lower(display_name) = lower($2) OR lower(real_name) = lower($2)) LIMIT 1', [s.sub, name])).rowCount) {
      return reply.code(409).type('text/html').send(editPage(s, { message: 'Someone already uses that name. Choose another stage name.', photoEnabled: !!ctx.store, profile: await loadProfile(s.sub) }));
    }
    try {
      await ctx.identity.query('UPDATE users SET display_name = $2, bio = $3, github_url = $4, updated_at = now() WHERE id = $1', [s.sub, name, bio || null, github ? `https://github.com/${github}` : null]);
    } catch (e) {
      if ((e as { code?: string }).code === '23505') return reply.code(409).type('text/html').send(editPage(s, { message: 'Someone already uses that name. Choose another stage name.', photoEnabled: !!ctx.store, profile: await loadProfile(s.sub) }));
      throw e;
    }
    if (renamed) await announceRenamed(ctx.ledger, s.sub, name).catch((err) => req.log.error({ err }, 'user.renamed could not be queued'));
    await ctx.identity.query(`INSERT INTO audit_log (actor, action, target, detail) VALUES ($1, 'profile.update', $2, '{}')`, [s.sub, s.sub]);
    await ctx.valkey.set(`portal:session:${s.id}`, JSON.stringify({ ...stripView(s), name }), 'KEEPTTL');
    return reply.redirect('/account/edit?saved=1');
  });

  const photoPage = async (s: PortalSession & { showTokens: boolean; tiles: Tile[]; unread?: number | null }, message: string) => editPage(s, { message, photoEnabled: !!ctx.store, profile: await loadProfile(s.sub) });

  app.post('/account/photo', async (req, reply) => {
    const s = await session(req, reply);
    if (!s) return reply;
    if (!ctx.store) return reply.code(503).type('text/html').send(await photoPage(s, 'Photo upload is not switched on for this server yet.'));
    let csrf: string | undefined;
    let file: Buffer | undefined;
    try {
      for await (const part of req.parts()) {
        if (part.type === 'file') {
          const data = await part.toBuffer(); // throws when over the size limit
          if (part.fieldname === 'photo' && !file) file = data;
        } else if (part.fieldname === 'csrf') csrf = String(part.value);
      }
    } catch (e) {
      if ((e as { code?: string }).code === 'FST_REQ_FILE_TOO_LARGE') return reply.code(413).type('text/html').send(await photoPage(s, 'That file is too large. The limit is 2 MB.'));
      return reply.code(400).type('text/html').send(await photoPage(s, 'The upload could not be read. Try again.'));
    }
    if (!csrfOk(s, csrf)) return reply.code(403).type('text/html').send(errorPage('Forbidden', 'The request could not be verified.'));
    if (!file?.length) return reply.code(400).type('text/html').send(await photoPage(s, 'Choose a picture first.'));
    let webp: Buffer;
    try {
      webp = await processAvatar(file);
    } catch (e) {
      if (e instanceof AvatarError) return reply.code(400).type('text/html').send(await photoPage(s, e.message));
      throw e;
    }
    const key = objectKey(ctx.envName ?? 'dev');
    await ctx.store.put(key, webp, 'image/webp');
    const old = await ctx.identity.query<{ avatar_key: string | null }>('SELECT avatar_key FROM users WHERE id = $1', [s.sub]);
    const upd = await ctx.identity.query<{ v: string }>('UPDATE users SET avatar_key = $2, avatar_updated_at = now(), updated_at = now() WHERE id = $1 RETURNING (EXTRACT(EPOCH FROM avatar_updated_at) * 1000)::bigint AS v', [s.sub, key]);
    await ctx.identity.query(`INSERT INTO audit_log (actor, action, target, detail) VALUES ($1, 'profile.photo', $2, '{}')`, [s.sub, s.sub]);
    await ctx.valkey.set(`portal:session:${s.id}`, JSON.stringify({ ...stripView(s), avatarV: Number(upd.rows[0]!.v) }), 'KEEPTTL');
    if (old.rows[0]?.avatar_key) await ctx.store.delete(old.rows[0].avatar_key).catch(() => undefined); // best effort: the old object is unreachable anyway
    return reply.redirect('/account/edit?saved=photo');
  });

  app.post<{ Body: { csrf?: string } }>('/account/photo/remove', async (req, reply) => {
    const s = await session(req, reply);
    if (!s) return reply;
    if (!csrfOk(s, req.body?.csrf)) return reply.code(403).type('text/html').send(errorPage('Forbidden', 'The request could not be verified.'));
    const old = await ctx.identity.query<{ avatar_key: string | null }>('SELECT avatar_key FROM users WHERE id = $1', [s.sub]);
    await ctx.identity.query('UPDATE users SET avatar_key = NULL, avatar_updated_at = NULL, updated_at = now() WHERE id = $1', [s.sub]);
    await ctx.identity.query(`INSERT INTO audit_log (actor, action, target, detail) VALUES ($1, 'profile.photo.remove', $2, '{}')`, [s.sub, s.sub]);
    await ctx.valkey.set(`portal:session:${s.id}`, JSON.stringify({ ...stripView(s), avatarV: null }), 'KEEPTTL');
    if (old.rows[0]?.avatar_key && ctx.store) await ctx.store.delete(old.rows[0].avatar_key).catch(() => undefined);
    return reply.redirect('/account/edit?saved=removed');
  });

  // Photos are visible to signed-in members only (never public), served through the app so the bucket stays private.
  app.get<{ Params: { userId: string } }>('/photo/:userId', async (req, reply) => {
    const s = await session(req, reply);
    if (!s) return reply;
    const id = req.params.userId;
    if (!ctx.store || !/^[0-9a-f-]{36}$/i.test(id)) return reply.code(404).type('text/plain').send('not found');
    const row = await ctx.identity.query<{ avatar_key: string | null }>('SELECT avatar_key FROM users WHERE id = $1', [id]);
    const key = row.rows[0]?.avatar_key;
    const obj = key ? await ctx.store.get(key) : undefined;
    if (!obj) return reply.code(404).type('text/plain').send('not found');
    return reply.header('Cache-Control', 'private, max-age=86400').type('image/webp').send(obj.body);
  });

  app.post<{ Body: { csrf?: string; key?: string } }>('/account/prefs', async (req, reply) => {
    const s = await session(req, reply);
    if (!s) return reply;
    if (!csrfOk(s, req.body?.csrf)) return reply.code(403).type('text/html').send(errorPage('Forbidden', 'The request could not be verified.'));
    const slot = req.body?.key as PrefSlot;
    if (!(slot in PREF_KEYS)) return reply.code(400).type('text/html').send(errorPage('Bad request', 'Unknown setting.'));
    await setPref(ctx.identity, s.sub, slot, !(await getPrefs(ctx.identity, s.sub))[slot]);
    return reply.redirect('/account');
  });

  // The inbox: the person's own notices (written by the notice receiver, a separate process). Never cached (every page here is no-store).
  app.get<{ Querystring: { cursor?: string; filter?: string } }>('/inbox', async (req, reply) => {
    const s = await session(req, reply);
    if (!s) return reply;
    const unreadOnly = req.query.filter === 'unread';
    try {
      const [page, unread] = await Promise.all([
        listNotices(ctx.identity, s.sub, { unreadOnly, ...(req.query.cursor ? { cursor: req.query.cursor } : {}) }),
        unreadCount(ctx.identity, s.sub),
      ]);
      return reply.type('text/html').send(inboxPage(s, page.items, { unreadOnly, next: page.next, unread }));
    } catch (e) {
      if (e instanceof BadCursorError) return reply.code(400).type('text/html').send(errorPage('Bad request', 'That page link is not valid.'));
      throw e;
    }
  });

  app.post<{ Body: { csrf?: string; id?: string } }>('/inbox/read', async (req, reply) => {
    const s = await session(req, reply);
    if (!s) return reply;
    if (!csrfOk(s, req.body?.csrf)) return reply.code(403).type('text/html').send(errorPage('Forbidden', 'The request could not be verified.'));
    await markRead(ctx.identity, s.sub, String(req.body?.id ?? ''));
    return reply.redirect('/inbox');
  });

  app.post<{ Body: { csrf?: string } }>('/inbox/read-all', async (req, reply) => {
    const s = await session(req, reply);
    if (!s) return reply;
    if (!csrfOk(s, req.body?.csrf)) return reply.code(403).type('text/html').send(errorPage('Forbidden', 'The request could not be verified.'));
    await markAllRead(ctx.identity, s.sub);
    return reply.redirect('/inbox');
  });

  // Public pages: no session needed (Google's consent screen links to them).
  app.get('/info', async (_req, reply) => reply.type('text/html').send(infoPage()));
  app.get('/privacy', async (_req, reply) => reply.type('text/html').send(privacyPage()));

  app.get('/about', async (_req, reply) => reply.redirect('/docs'));
  app.get('/docs', async (req, reply) => {
    const s = await session(req, reply);
    if (!s) return reply;
    return reply.type('text/html').send(docsPage(s));
  });

  app.post<{ Body: { csrf?: string } }>('/logout', async (req, reply) => {
    const id = req.cookies[SESSION_COOKIE];
    const raw = id ? await ctx.valkey.get(`portal:session:${id}`) : null;
    if (!id || !raw) return reply.redirect('/');
    const s = JSON.parse(raw) as PortalSession;
    if (!req.body?.csrf || !safeEqual(req.body.csrf, s.csrf)) return reply.code(403).type('text/html').send(errorPage('Forbidden', 'Sign-out request could not be verified.'));
    await ctx.valkey.del(`portal:session:${id}`);
    void reply.clearCookie(SESSION_COOKIE, { path: '/', secure });
    // Also end the sign-in session at the provider, so the next visit asks for a login again.
    const q = new URLSearchParams({ id_token_hint: s.idToken, post_logout_redirect_uri: `${ctx.issuer}/` });
    return reply.redirect(`/oidc/session/end?${q}`);
  });
  });
}

/** The stored session without the fields added when it is loaded. */
function stripView(s: PortalSession & { id: string; showTokens: boolean; tiles?: Tile[]; unread?: number | null }): PortalSession {
  const { id: _id, showTokens: _show, tiles: _tiles, unread: _unread, ...rest } = s;
  return rest;
}

function toRow(a: { reason: string; app: string; at: Date; amount: number; balanceAfter: number }): ActivityRow {
  return { reason: a.reason, app: a.app, at: a.at, amount: a.amount, balanceAfter: a.balanceAfter };
}

function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}
