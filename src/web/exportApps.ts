import { randomUUID } from 'node:crypto';
import { importJWK, SignJWT } from 'jose';

// "Download my data", our side of DATA_EXPORT D2: ask every app in EXPORT_SOURCES at the same time and put each answer into the ZIP.
export const EXPORT_AUDIENCE = 'urn:crisper:export';
export const EXPORT_SCOPE = 'export:read';
export const EXPORT_CLIENT = 'crisper-one';
export const EXPORT_MAX_BYTES = 5 * 1024 * 1024;
export const EXPORT_TIMEOUT_MS = 10_000;

export interface ExportSource { app: string; url: string }
export interface ExportResult { app: string; ok: boolean; data?: Buffer; why?: string }

/** EXPORT_SOURCES = "library=http://10.0.0.1:18100,rentals=http://..." (internal addresses only; an app without an address is not asked). */
export function parseExportSources(raw: string | undefined): ExportSource[] {
  const out: ExportSource[] = [];
  for (const part of (raw ?? '').split(',').map((x) => x.trim()).filter(Boolean)) {
    const i = part.indexOf('=');
    const app = part.slice(0, i).trim();
    const url = part.slice(i + 1).trim().replace(/\/$/, '');
    if (i < 1 || !/^[a-z0-9-]{1,40}$/.test(app) || !/^https?:\/\/[^\s/]+/.test(url)) throw new Error(`EXPORT_SOURCES: "${part}" must look like app=http://localhost:1`);
    if (out.some((s) => s.app === app)) throw new Error(`EXPORT_SOURCES: "${app}" is listed twice`);
    out.push({ app, url });
  }
  return out;
}

/** The service token for the apps: signed with our own key, valid for two minutes, never sent anywhere but the internal address. */
export async function exportToken(jwks: { keys: object[] }, issuer: string): Promise<string> {
  const jwk = jwks.keys[0] as { kid?: string; alg?: string };
  const key = await importJWK(jwk as Parameters<typeof importJWK>[0], 'ES256');
  return new SignJWT({ scope: EXPORT_SCOPE, client_id: EXPORT_CLIENT })
    .setProtectedHeader({ alg: 'ES256', typ: 'at+jwt', ...(jwk.kid ? { kid: jwk.kid } : {}) })
    .setIssuer(issuer).setAudience(EXPORT_AUDIENCE).setSubject(EXPORT_CLIENT).setJti(randomUUID())
    .setIssuedAt().setExpirationTime('2m').sign(key);
}

async function ask(s: ExportSource, sub: string, token: string, f: typeof fetch): Promise<ExportResult> {
  try {
    // only the bearer token goes out: never the visitor's cookie or session
    const r = await f(`${s.url}/internal/v1/export/${encodeURIComponent(sub)}`, { headers: { authorization: `Bearer ${token}`, accept: 'application/json' }, redirect: 'error', signal: AbortSignal.timeout(EXPORT_TIMEOUT_MS) });
    if (r.status !== 200) return { app: s.app, ok: false, why: `status ${r.status}` };
    const chunks: Buffer[] = [];
    let n = 0;
    for await (const c of r.body as unknown as AsyncIterable<Uint8Array>) {
      n += c.length;
      if (n > EXPORT_MAX_BYTES) return { app: s.app, ok: false, why: 'answer too large' };
      chunks.push(Buffer.from(c));
    }
    const data = Buffer.concat(chunks);
    JSON.parse(data.toString('utf8'));
    return { app: s.app, ok: true, data };
  } catch (e) {
    return { app: s.app, ok: false, why: e instanceof SyntaxError ? 'not JSON' : 'no answer' };
  }
}

export async function collectExports(sources: ExportSource[], sub: string, token: string, f: typeof fetch = fetch): Promise<ExportResult[]> {
  return Promise.all(sources.map((s) => ask(s, sub, token, f)));
}

export const APP_TITLES: Record<string, string> = { library: 'Library', 'campus-drop': 'Campus Drop', drop: 'Campus Drop', rentals: 'Rentals', authbahn: 'AuthBahn' };
