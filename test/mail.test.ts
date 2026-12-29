import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AddressInfo } from 'node:net';
import { SMTPServer } from 'smtp-server';
import { simpleParser, type ParsedMail } from 'mailparser';
import { MailError, Mailer, mailSettings, resetOtp, testMessage, welcomeCredentials, type MailSettings } from '../src/mail/mailer.js';

const received: ParsedMail[] = [];
let plain: SMTPServer, withTls: SMTPServer, plainPort: number, tlsPort: number;

const onAuth = (auth: { username?: string; password?: string }, _s: unknown, cb: (e: Error | null, r?: { user: string }) => void) =>
  auth.username === 'crisper@example.test' && auth.password === 'right-app-password' ? cb(null, { user: auth.username }) : cb(Object.assign(new Error('535 bad credentials'), { responseCode: 535 }));
const onData = (stream: NodeJS.ReadableStream, _s: unknown, cb: (e?: Error) => void) => {
  const chunks: Buffer[] = [];
  stream.on('data', (c: Buffer) => chunks.push(c));
  stream.on('end', () => void simpleParser(Buffer.concat(chunks)).then((m) => { received.push(m); cb(); }));
};
const listen = (s: SMTPServer): Promise<number> => new Promise((r) => s.listen(0, '127.0.0.1', () => r((s.server.address() as AddressInfo).port)));

beforeAll(async () => {
  // a server that does NOT offer STARTTLS (what a downgrade attack looks like), and one that does with a self-signed certificate
  plain = new SMTPServer({ authOptional: false, allowInsecureAuth: true, disabledCommands: ['STARTTLS'], onAuth: onAuth as never, onData: onData as never });
  withTls = new SMTPServer({ authOptional: false, onAuth: onAuth as never, onData: onData as never });
  [plainPort, tlsPort] = await Promise.all([listen(plain), listen(withTls)]);
});
afterAll(async () => {
  await Promise.all([new Promise((r) => plain.close(() => r(0))), new Promise((r) => withTls.close(() => r(0)))]);
});

const settings = (over: Partial<MailSettings> = {}): MailSettings => ({ host: '127.0.0.1', port: plainPort, user: 'crisper@example.test', password: 'right-app-password', tls: 'none', from: 'CRISPR <crisper@example.test>', ...over });
const link = 'https://one.example.org/';
const PW = 'Xk7p-Rm4w-9HqT-bN2c';

describe('mailer', () => {
  it('sends the welcome message with the username and first password, in plain text and HTML, from the configured sender', async () => {
    received.length = 0;
    const info = await new Mailer(settings()).send(welcomeCredentials('student@example.edu', 'Aarav', 'student@example.edu', PW, 168, link));
    expect(info).toMatchObject({ accepted: ['student@example.edu'], rejected: [] });
    expect(info.messageId).toMatch(/^<.+@.+>$/);
    expect(info.response).toMatch(/^250/);
    expect(received).toHaveLength(1);
    const m = received[0]!;
    expect(m.to).toMatchObject({ text: 'student@example.edu' });
    expect(m.from?.text).toContain('crisper@example.test');
    expect(m.subject).toBe('Welcome to Crispr One');
    expect(m.text).toContain(`Username: student@example.edu`);
    expect(m.text).toContain(`Password: ${PW}`);
    expect(m.text).toContain('7 days');
    expect(m.text).toContain('choose your own');
    expect(m.html).toContain(PW);
    expect(m.html).toContain(`href="${link}"`);
    expect(m.cc).toBeUndefined();
    expect(m.bcc).toBeUndefined();
  });

  it('sends the reset code, and the operator test message', async () => {
    received.length = 0;
    const mailer = new Mailer(settings());
    await mailer.send(resetOtp('a@example.edu', 'A', '042917', 10));
    await mailer.send(testMessage('a@example.edu'));
    expect(received.map((m) => m.subject)).toEqual(['Your Crispr One code', 'Crispr One mail test']);
    expect(received[0]!.text).toContain('042917');
    expect(received[0]!.text).toContain('expires in 10 minutes');
    expect(received[0]!.text).toContain('Never share');
  });

  it('never puts user-controlled text in the subject, and escapes it in the HTML body', async () => {
    const evil = 'Aarav <script>alert(1)</script>\r\nBcc: attacker@evil.test';
    const m = welcomeCredentials('a@example.edu', evil, 'a@example.edu', 'a<b>&c-Zzzz-Yyyy-Xxxx', 168, link);
    expect(m.subject).toBe('Welcome to Crispr One');
    expect(m.html).toContain('a&lt;b&gt;&amp;c-Zzzz'); // even the password is escaped in the HTML part
    expect(m.html).not.toContain('<script>');
    expect(m.html).toContain('&lt;script&gt;');
    expect(m.text).not.toMatch(/\r?\nBcc:/i);
    received.length = 0;
    await new Mailer(settings()).send(m);
    expect(received[0]!.bcc).toBeUndefined();
    expect(JSON.stringify(received[0]!.headers.get('bcc') ?? null)).toBe('null');
  });

  it('refuses anything but one plain recipient address, before any connection is made', async () => {
    received.length = 0;
    const mailer = new Mailer(settings());
    for (const to of ['a@example.edu, b@example.edu', 'a@example.edu\nBcc: x@evil.test', 'a@example.edu\r\nSubject: hi', 'Name <a@example.edu>', '"a b"@example.edu', '', 'a@', '@example.edu', 'a@example', 'x'.repeat(250) + '@example.edu']) {
      await expect(mailer.send({ ...testMessage('a@example.edu'), to }), JSON.stringify(to)).rejects.toBeInstanceOf(MailError);
    }
    await expect(mailer.send({ ...testMessage('a@example.edu'), subject: 'ok\r\nBcc: x@evil.test' })).rejects.toBeInstanceOf(MailError);
    expect(received).toHaveLength(0);
  });

  it('refuses links that are not plain http(s) addresses, and codes that are not exactly six digits', () => {
    for (const bad of ['javascript:alert(1)', 'data:text/html,x', 'ftp://x.test/a', 'https://x.test/a b', 'https://x.test/"onmouseover="x', 'https://x.test/\nBcc:x', '']) {
      expect(() => welcomeCredentials('a@example.edu', 'A', 'a@example.edu', PW, 168, bad), bad).toThrow(MailError);
    }
    for (const bad of ['12345', '1234567', 'abcdef', '12345a', '123456\nBcc: x@evil.test', '', ' 123456']) expect(() => resetOtp('a@example.edu', 'A', bad, 10), JSON.stringify(bad)).toThrow(MailError);
  });

  it('with starttls it refuses to send when the server does not offer encryption (no silent downgrade)', async () => {
    received.length = 0;
    await expect(new Mailer(settings({ tls: 'starttls' })).send(testMessage('a@example.edu'))).rejects.toBeInstanceOf(MailError);
    expect(received).toHaveLength(0);
  });

  it('with starttls it checks the server certificate: a self-signed one is refused', async () => {
    received.length = 0;
    await expect(new Mailer(settings({ port: tlsPort, tls: 'starttls' })).send(testMessage('a@example.edu'))).rejects.toBeInstanceOf(MailError);
    expect(received).toHaveLength(0);
  });

  it('reports a rejected login without leaking the password or the message', async () => {
    const err = await new Mailer(settings({ password: 'wrong-password-123' })).send(testMessage('a@example.edu')).catch((e: Error) => e);
    expect(err).toBeInstanceOf(MailError);
    expect((err as Error).message).toMatch(/\b(535|EAUTH)\b/);
    expect((err as Error).message).not.toContain('wrong-password-123');
    expect((err as Error).message).not.toContain('mail test');
    expect((err as Error).message).toMatch(/bad credentials/); // the server's own explanation is included
  });
});

describe('mail settings', () => {
  const base = { SMTP_HOST: 'smtp.gmail.com', SMTP_FROM: 'CRISPR <club@example.edu>', SMTP_USER: 'club@example.edu', SMTP_PASSWORD: 'abcd efgh ijkl mnop' };
  it('is off without a host, and has Gmail-friendly defaults (starttls on 587)', () => {
    expect(mailSettings({})).toBeUndefined();
    expect(mailSettings({ SMTP_HOST: '' })).toBeUndefined();
    expect(mailSettings(base)).toMatchObject({ host: 'smtp.gmail.com', port: 587, tls: 'starttls', user: 'club@example.edu' });
    expect(mailSettings({ ...base, SMTP_TLS: 'tls' })!.port).toBe(465);
  });
  it('treats empty values (how compose passes unset settings) as not set', () => {
    expect(mailSettings({ SMTP_HOST: 'smtp.gmail.com', SMTP_FROM: 'x@y.test', SMTP_PORT: '', SMTP_TLS: '', SMTP_USER: '', SMTP_PASSWORD: '' })).toMatchObject({ port: 587, tls: 'starttls', user: undefined });
  });
  it('refuses cleartext to anything but a local catcher, bad ports, a missing sender and half a login', () => {
    expect(() => mailSettings({ ...base, SMTP_TLS: 'none' })).toThrow(/local mail catcher/);
    expect(mailSettings({ SMTP_HOST: 'mailpit', SMTP_FROM: 'x@y.test', SMTP_TLS: 'none', SMTP_PORT: '1025' })).toMatchObject({ tls: 'none', port: 1025 });
    expect(() => mailSettings({ ...base, SMTP_TLS: 'ssl' })).toThrow(/SMTP_TLS/);
    expect(() => mailSettings({ ...base, SMTP_PORT: '99999' })).toThrow(/SMTP_PORT/);
    expect(() => mailSettings({ ...base, SMTP_FROM: '' })).toThrow(/SMTP_FROM/);
    expect(() => mailSettings({ ...base, SMTP_PASSWORD: '' })).toThrow(/together/);
  });
});

describe('trial notice', () => {
  it('appears in the welcome mail only while TRIAL_MODE=1', () => {
    const was = process.env.TRIAL_MODE;
    try {
      process.env.TRIAL_MODE = '1';
      const on = welcomeCredentials('a@example.edu', 'Aarav', 'a@example.edu', 'Xk7p-Rm4w-9HqT-bN2c', 168, 'https://one.example.org/');
      expect(on.text).toContain('your data will be deleted before the official start');
      expect(on.html).toContain('your data will be deleted before the official start');
      process.env.TRIAL_MODE = '0';
      const off = welcomeCredentials('a@example.edu', 'Aarav', 'a@example.edu', 'Xk7p-Rm4w-9HqT-bN2c', 168, 'https://one.example.org/');
      expect(off.text).not.toContain('deleted before');
    } finally {
      if (was === undefined) delete process.env.TRIAL_MODE;
      else process.env.TRIAL_MODE = was;
    }
  });
});
