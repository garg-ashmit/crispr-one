import { describe, expect, it } from 'vitest';
import { exportJWK, generateKeyPair, createLocalJWKSet, jwtVerify } from 'jose';
import { collectExports, exportToken, parseExportSources } from '../src/web/exportApps.js';

const answer = (status: number, body: string): Response => new Response(body, { status });

describe('Download my data: the other apps', () => {
  it('reads EXPORT_SOURCES and refuses a typo', () => {
    expect(parseExportSources('library=http://10.0.0.1:18100/, rentals=http://10.0.0.2:18400')).toEqual([{ app: 'library', url: 'http://10.0.0.1:18100' }, { app: 'rentals', url: 'http://10.0.0.2:18400' }]);
    expect(parseExportSources(undefined)).toEqual([]);
    expect(() => parseExportSources('library')).toThrow(/EXPORT_SOURCES/);
    expect(() => parseExportSources('a=http://localhost:1,a=http://localhost:2')).toThrow(/twice/);
  });

  it('signs a short token for urn:crisper:export, scope export:read, client crisper-one', async () => {
    const { privateKey, publicKey } = await generateKeyPair('ES256', { extractable: true });
    const jwks = { keys: [{ ...(await exportJWK(privateKey)), kid: 'k1', alg: 'ES256' }] };
    const tok = await exportToken(jwks, 'https://one.example.test');
    const { payload } = await jwtVerify(tok, createLocalJWKSet({ keys: [{ ...(await exportJWK(publicKey)), kid: 'k1', alg: 'ES256' }] }), { issuer: 'https://one.example.test', audience: 'urn:crisper:export' });
    expect(payload).toMatchObject({ scope: 'export:read', client_id: 'crisper-one', sub: 'crisper-one' });
    expect(payload.exp! - payload.iat!).toBeLessThanOrEqual(120);
  });

  it('asks every app with only the token, and one that fails never breaks the others', async () => {
    const seen: Array<{ url: string; headers: Record<string, string> }> = [];
    const f = (async (url: string, init: RequestInit) => {
      seen.push({ url, headers: init.headers as Record<string, string> });
      if (url.includes(':1/')) return answer(200, '{"app":"library","data":{}}');
      if (url.includes(':2/')) return answer(500, 'x');
      if (url.includes(':3/')) return answer(200, 'not json');
      return answer(200, 'x'.repeat(5 * 1024 * 1024 + 1));
    }) as unknown as typeof fetch;
    const r = await collectExports([{ app: 'library', url: 'http://localhost:1' }, { app: 'drop', url: 'http://localhost:2' }, { app: 'rentals', url: 'http://localhost:3' }, { app: 'big', url: 'http://localhost:4' }], 'u 1', 'T', f);
    expect(r.map((x) => [x.app, x.ok])).toEqual([['library', true], ['drop', false], ['rentals', false], ['big', false]]);
    expect(r[2]!.why).toBe('not JSON');
    expect(r[3]!.why).toBe('answer too large');
    expect(seen[0]!.url).toBe('http://localhost:1/internal/v1/export/u%201');
    for (const s of seen) expect(Object.keys(s.headers).sort()).toEqual(['accept', 'authorization']);
  });
});
