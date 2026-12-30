import { randomBytes } from 'node:crypto';
import type { FastifyInstance } from 'fastify';

export const ISSUER = 'http://localhost:18080';

// ---- a tiny browser: cookie jar with paths, manual redirect following ----
export class Browser {
  jar = new Map<string, { value: string; path: string; maxAge?: string }>();
  constructor(readonly a: FastifyInstance, private readonly remote?: string, private readonly issuer: string = ISSUER) {}
  private get https(): boolean { return this.issuer.startsWith('https://'); }
  private store(setCookie: string[] | string | undefined): void {
    for (const c of ([] as string[]).concat(setCookie ?? [])) {
      const [pair, ...attrs] = c.split(';').map((s) => s.trim());
      const [name, ...v] = pair!.split('=');
      const value = v.join('=');
      const path = attrs.find((x) => /^path=/i.test(x))?.slice(5) ?? '/';
      const maxAge = attrs.find((x) => /^max-age=/i.test(x))?.slice(8);
      if (value === '' || maxAge === '0' || attrs.some((x) => /^expires=Thu, 01 Jan 1970/i.test(x))) this.jar.delete(name!);
      else this.jar.set(name!, { value, path, ...(maxAge !== undefined ? { maxAge } : {}) });
    }
  }
  cookieHeader(url = '/'): string {
    return this.cookieFor(url);
  }
  private cookieFor(url: string): string {
    const p = new URL(url, this.issuer).pathname;
    return [...this.jar].filter(([, c]) => p.startsWith(c.path)).map(([n, c]) => `${n}=${c.value}`).join('; ');
  }
  async req(method: 'GET' | 'POST', url: string, form?: Record<string, string>, headers: Record<string, string> = {}) {
    const res = await this.a.inject({
      method, url: url.replace(this.issuer, ''), ...(this.remote ? { remoteAddress: this.remote } : {}),
      headers: { host: new URL(this.issuer).host, ...(this.https ? { 'x-forwarded-proto': 'https' } : {}), cookie: this.cookieFor(url), ...(form ? { 'content-type': 'application/x-www-form-urlencoded' } : {}), ...headers },
      payload: form ? new URLSearchParams(form).toString() : undefined,
    });
    this.store(res.headers['set-cookie']);
    return res;
  }
  async postJson(url: string, body: unknown) {
    const res = await this.a.inject({ method: 'POST', url, ...(this.remote ? { remoteAddress: this.remote } : {}), headers: { host: new URL(this.issuer).host, cookie: this.cookieFor(url), 'content-type': 'application/json' }, payload: JSON.stringify(body) });
    this.store(res.headers['set-cookie']);
    return res;
  }
  async upload(url: string, fields: Record<string, string>, file?: { name: string; type: string; data: Buffer }) {
    const boundary = '----t' + randomBytes(8).toString('hex');
    const parts: Buffer[] = [];
    for (const [k, v] of Object.entries(fields)) parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`));
    if (file) parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="photo"; filename="${file.name}"\r\nContent-Type: ${file.type}\r\n\r\n`), file.data, Buffer.from('\r\n'));
    parts.push(Buffer.from(`--${boundary}--\r\n`));
    const res = await this.a.inject({ method: 'POST', url, ...(this.remote ? { remoteAddress: this.remote } : {}), headers: { host: 'localhost:18080', cookie: this.cookieFor(url), 'content-type': `multipart/form-data; boundary=${boundary}` }, payload: Buffer.concat(parts) });
    this.store(res.headers['set-cookie']);
    return res;
  }
  /** Follow redirects; stop (and return the location) when it leaves for `stopAt`. */
  async follow(res: Awaited<ReturnType<Browser['req']>>, stopAt?: string): Promise<{ res: typeof res; location?: string }> {
    for (let i = 0; i < 20; i++) {
      const loc = res.headers.location as string | undefined;
      if (res.statusCode < 300 || res.statusCode >= 400 || !loc) return { res };
      if (stopAt && loc.startsWith(stopAt)) return { res, location: loc };
      res = await this.req('GET', loc);
    }
    throw new Error('too many redirects');
  }
  async go(url: string, stopAt?: string) {
    return this.follow(await this.req('GET', url), stopAt);
  }
}


/** At the browser limit the sign-in stops at a list. Picks the LAST (oldest) entry on it and continues; returns the response that follows. */
export async function chooseOldest(b: Browser, html: string) {
  const handles = [...html.matchAll(/name="handle" value="([^"]+)"/g)].map((m) => m[1]!);
  const csrf = /name="csrf" value="([^"]+)"/.exec(html)![1]!;
  return b.follow(await b.req('POST', '/auth/choose', { csrf, handle: handles[handles.length - 1]! }));
}
