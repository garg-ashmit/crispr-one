import { randomBytes } from 'node:crypto';
import { exportJWK, generateKeyPair } from 'jose';

/** Generate fresh signing keys and cookie keys. Output is KEY=value lines for the server-only .env. */
export async function generateSecrets(): Promise<{ jwks: { keys: object[] }; cookieKeys: string[] }> {
  const { privateKey } = await generateKeyPair('ES256', { extractable: true });
  const jwk = await exportJWK(privateKey);
  const kid = randomBytes(8).toString('hex');
  return { jwks: { keys: [{ ...jwk, kid, use: 'sig', alg: 'ES256' }] }, cookieKeys: [randomBytes(32).toString('hex')] };
}

if (process.argv[1]?.endsWith('keygen.js')) {
  const s = await generateSecrets();
  console.log(`OIDC_JWKS='${JSON.stringify(s.jwks)}'`);
  console.log(`OIDC_COOKIE_KEYS=${s.cookieKeys.join(',')}`);
}
