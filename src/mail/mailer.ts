import nodemailer, { type Transporter } from 'nodemailer';

// Transactional e-mail only. The platform sends exactly two kinds of message: the welcome message with the first password (owner decision,
// a decision of the club) and the password-reset code, through ONE configured SMTP server (any SMTP server, by settings alone).

export interface MailSettings {
  host: string;
  port: number;
  user: string | undefined;
  password: string | undefined;
  /** starttls: upgrade on port 587 and REFUSE to send if the server will not (no silent downgrade). tls: implicit TLS (port 465). none: local catcher only. */
  tls: 'starttls' | 'tls' | 'none';
  /** The visible sender, e.g. "CRISPR <club@example.edu>". Gmail rewrites it to the authenticated account. */
  from: string;
}

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1', 'mailpit', 'mailhog']);

/** SMTP_HOST, SMTP_PORT (587), SMTP_USER, SMTP_PASSWORD, SMTP_TLS (starttls), SMTP_FROM. Unset SMTP_HOST means mail is switched off. */
export function mailSettings(env: NodeJS.ProcessEnv): MailSettings | undefined {
  if (!env.SMTP_HOST) return undefined;
  // compose passes unset optional settings as empty strings: empty means "not set"
  const tls = (env.SMTP_TLS || 'starttls') as MailSettings['tls'];
  if (!['starttls', 'tls', 'none'].includes(tls)) throw new Error('SMTP_TLS must be starttls, tls or none');
  if (tls === 'none' && !LOCAL_HOSTS.has(env.SMTP_HOST)) throw new Error('SMTP_TLS=none is only allowed for a local mail catcher (localhost, mailpit): passwords and links must not cross a network unencrypted');
  if (!env.SMTP_FROM) throw new Error('SMTP_FROM is required when SMTP_HOST is set');
  if ((env.SMTP_USER && !env.SMTP_PASSWORD) || (!env.SMTP_USER && env.SMTP_PASSWORD)) throw new Error('SMTP_USER and SMTP_PASSWORD must be set together');
  const port = Number(env.SMTP_PORT || (tls === 'tls' ? 465 : 587));
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('SMTP_PORT is not a valid port');
  return { host: env.SMTP_HOST, port, user: env.SMTP_USER || undefined, password: env.SMTP_PASSWORD || undefined, tls, from: env.SMTP_FROM };
}

export interface Message {
  to: string;
  subject: string;
  text: string;
  html: string;
}

export class MailError extends Error {}

/** What the SMTP server answered for an accepted message (useful for finding it later). */
export interface SentInfo {
  accepted: string[];
  rejected: string[];
  /** The server's confirmation line, e.g. Gmail's "250 2.0.0 OK <queue id> - gsmtp". */
  response: string;
  messageId: string;
}

/** One plain address only: no display name, no list, no line breaks. Anything else could smuggle extra recipients or headers. */
const ADDRESS = /^[A-Za-z0-9._%+-]+@[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?(\.[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?)+$/;

export class Mailer {
  private readonly transport: Transporter;
  constructor(private readonly s: MailSettings, transport?: Transporter) {
    this.transport =
      transport ??
      nodemailer.createTransport({
        host: s.host,
        port: s.port,
        secure: s.tls === 'tls',
        requireTLS: s.tls === 'starttls', // fail rather than send in clear
        ignoreTLS: s.tls === 'none',
        ...(s.user ? { auth: { user: s.user, pass: s.password } } : {}),
        connectionTimeout: 10_000,
        greetingTimeout: 10_000,
        socketTimeout: 20_000,
        disableFileAccess: true,
        disableUrlAccess: true,
      });
  }

  async send(m: Message): Promise<SentInfo> {
    if (!ADDRESS.test(m.to) || m.to.length > 254) throw new MailError('invalid recipient address');
    if (/[\r\n]/.test(m.subject)) throw new MailError('invalid subject');
    try {
      const info = (await this.transport.sendMail({ from: this.s.from, to: m.to, subject: m.subject, text: m.text, html: m.html })) as {
        accepted?: unknown[];
        rejected?: unknown[];
        response?: string;
        messageId?: string;
      };
      const out: SentInfo = {
        accepted: (info.accepted ?? []).map(String),
        rejected: (info.rejected ?? []).map(String),
        response: String(info.response ?? '').replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, 200),
        messageId: String(info.messageId ?? ''),
      };
      if (out.rejected.length || !out.accepted.length) throw new MailError(`the server did not accept the recipient (${out.response || 'no reply'})`);
      return out;
    } catch (e) {
      if (e instanceof MailError) throw e;
      // Report the SMTP code and the server's own explanation (Gmail says exactly what is wrong). Never the password or the message: the
      // server's reply does not contain them, and it is shortened and stripped of line breaks.
      const err = e as { responseCode?: number; code?: string; response?: string };
      const code = err.responseCode ?? err.code ?? 'unknown';
      const why = typeof err.response === 'string' ? err.response.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, 240) : '';
      throw new MailError(`sending failed (${code})${why ? `: ${why}` : ''}`);
    }
  }
}

// ---- the two templates, and the operator's test message ----

const esc = (v: string): string => v.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
const oneLine = (v: string): string => v.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, 80);

function checkedLink(link: string): string {
  if (!/^https?:\/\/[^\s<>"']+$/.test(link)) throw new MailError('invalid link');
  return link;
}

const wrap = (title: string, bodyHtml: string): string =>
  `<!doctype html><html><body style="margin:0;padding:24px;background:#f6f8f8;font-family:Montserrat,Helvetica,Arial,sans-serif;color:#2b2b2b">` +
  `<div style="max-width:520px;margin:0 auto;background:#fff;border:1px solid #e3e6e6;border-radius:12px;padding:32px">` +
  `<div style="font-weight:700;letter-spacing:.08em;color:#0d1b1d;margin-bottom:16px">Crispr One</div>` +
  `<h1 style="font-size:22px;line-height:30px;margin:0 0 16px;color:#4a4a4a">${esc(title)}</h1>${bodyHtml}` +
  `<p style="font-size:12px;line-height:18px;color:#5b6363;margin:24px 0 0">CRISPR, the Central Research Initiative and Student Public Relations. You received this because of a request made for this address.</p>` +
  `</div></body></html>`;

const button = (link: string, label: string): string =>
  `<p style="margin:24px 0"><a href="${esc(link)}" style="display:inline-block;background:#1fae98;color:#0d1b1d;text-decoration:none;font-weight:600;padding:12px 24px;border-radius:8px">${esc(label)}</a></p>` +
  `<p style="font-size:12px;line-height:18px;color:#5b6363;word-break:break-all">If the button does not work, copy this address into your browser:<br>${esc(link)}</p>`;

/**
 * welcome_credentials: sent once, when an account is created by a first Google sign-in. Carries the username and a generated first password.
 * The password is temporary: it expires and must be replaced the first time it is used, and it is never needed if the person signs in with Google.
 */
const TRIAL = (): string => (process.env.TRIAL_MODE === '1' ? 'Trial: your data will be deleted before the official start.' : '');

export function welcomeCredentials(to: string, name: string, username: string, password: string, hours: number, signInUrl: string): Message {
  const url = checkedLink(signInUrl);
  const n = oneLine(name) || 'there';
  const days = hours % 24 === 0 ? `${hours / 24} days` : `${hours} hours`;
  const mono = 'font-family:Consolas,Menlo,monospace;font-size:16px;background:#f6f8f8;border:1px solid #e3e6e6;border-radius:8px;padding:10px 14px;display:inline-block';
  return {
    to,
    subject: 'Welcome to Crispr One',
    text: `Hello ${n},\n\nYour Crispr One account is ready. You created it by signing in with Google, and you can keep doing that.\n\nIf you also want to sign in with a password:\n\n  Username: ${username}\n  Password: ${password}\n\nThis first password is temporary: it works for ${days} and you will be asked to choose your own the first time you use it. Sign in at ${url}\n\nIf you did not create this account, ignore this message.\n\nOnce you have chosen your own password, delete this message: it contains your first password.\n${TRIAL() ? `\n${TRIAL()}\n` : ''}`,
    html: wrap('Welcome to Crispr One', `<p style="font-size:14px;line-height:22px">Hello ${esc(n)},</p><p style="font-size:14px;line-height:22px">Your account is ready. You created it by signing in with Google, and you can keep doing that.</p><p style="font-size:14px;line-height:22px">If you also want to sign in with a password:</p><p style="font-size:14px;line-height:26px;margin:8px 0">Username<br><span style="${mono}">${esc(username)}</span></p><p style="font-size:14px;line-height:26px;margin:8px 0">Password<br><span style="${mono}">${esc(password)}</span></p><p style="font-size:12px;line-height:18px;color:#5b6363">This first password is temporary: it works for ${days} and you will be asked to choose your own the first time you use it.</p>${button(url, 'Open Crispr One')}<p style="font-size:12px;color:#5b6363">If you did not create this account, ignore this message. Once you have chosen your own password, delete this message: it contains your first password.</p>${TRIAL() ? `<p style="font-size:12px;font-weight:600;color:#5b6363">${esc(TRIAL())}</p>` : ''}`),
  };
}

/** reset_otp: the 6-digit code for "forgot password". */
export function resetOtp(to: string, name: string, code: string, minutes: number): Message {
  if (!/^\d{6}$/.test(code)) throw new MailError('invalid code');
  const n = oneLine(name) || 'there';
  const mono = 'font-family:Consolas,Menlo,monospace;font-size:28px;letter-spacing:6px;background:#f6f8f8;border:1px solid #e3e6e6;border-radius:8px;padding:12px 20px;display:inline-block';
  return {
    to,
    subject: 'Your Crispr One code',
    text: `Hello ${n},\n\nYour Crispr One password reset code is:\n\n  ${code}\n\nIt works once and expires in ${minutes} minutes. If you did not ask for it, ignore this message: your password has not changed. Never share this code with anyone.\n`,
    html: wrap('Your reset code', `<p style="font-size:14px;line-height:22px">Hello ${esc(n)},</p><p style="font-size:14px;line-height:22px">Use this code to reset your Crispr One password. It works once and expires in ${minutes} minutes.</p><p style="margin:20px 0"><span style="${mono}">${esc(code)}</span></p><p style="font-size:12px;line-height:18px;color:#5b6363">If you did not ask for it, ignore this message: your password has not changed. Never share this code with anyone.</p>`),
  };
}

/** Operator-only (deploy/mail-test.sh): proves the SMTP settings work. Never sent to users. */
export function testMessage(to: string): Message {
  return {
    to,
    subject: 'Crispr One mail test',
    text: 'This is a test message sent by the Crispr One server operator to check the mail settings. Nothing else is needed; you can delete it.\n',
    html: wrap('Mail test', '<p style="font-size:14px;line-height:22px">This is a test message sent by the Crispr One server operator to check the mail settings. Nothing else is needed; you can delete it.</p>'),
  };
}
