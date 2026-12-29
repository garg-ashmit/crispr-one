import { createServer, type Server } from 'node:http';
import { createHash, randomBytes } from 'node:crypto';
import { exportJWK, generateKeyPair, SignJWT, type CryptoKey } from 'jose';

// A local stand-in for Google: discovery, signing keys, and a token endpoint that enforces the client secret, the one-time code, the redirect
// address and PKCE. Tests choose what the ID token says, and can sign with a different key or break individual claims.
export interface Claims {
  sub?: string;
  email?: string | undefined;
  email_verified?: boolean | string;
  name?: string;
  aud?: string;
  iss?: string;
  exp?: number;
  nonce?: string;
  /** Hosted domain (Workspace accounts only; a Gmail account has none). */
  hd?: string;
}

export class MockGoogle {
  readonly clientId = 'test-client.apps.googleusercontent.com';
  readonly clientSecret = 'test-secret-' + 'x'.repeat(30);
  base = '';
  private server!: Server;
  private key!: CryptoKey;
  private otherKey!: CryptoKey;
  private jwk!: object;
  private codes = new Map<string, { claims: Claims; challenge: string; nonce: string; redirect: string; signWithOther: boolean }>();
  tokenRequests = 0;

  async start(): Promise<this> {
    const pair = await generateKeyPair('RS256');
    this.key = pair.privateKey;
    this.otherKey = (await generateKeyPair('RS256')).privateKey;
    this.jwk = { ...(await exportJWK(pair.publicKey)), kid: 'k1', alg: 'RS256', use: 'sig' };
    this.server = createServer((req, res) => {
      const url = new URL(req.url ?? '/', this.base);
      const json = (code: number, body: unknown) => {
        res.writeHead(code, { 'content-type': 'application/json' }).end(JSON.stringify(body));
      };
      if (url.pathname === '/.well-known/openid-configuration') {
        return json(200, { issuer: this.base, authorization_endpoint: `${this.base}/o/oauth2/v2/auth`, token_endpoint: `${this.base}/token`, jwks_uri: `${this.base}/certs` });
      }
      if (url.pathname === '/certs') return json(200, { keys: [this.jwk] });
      if (url.pathname === '/token' && req.method === 'POST') {
        const chunks: Buffer[] = [];
        req.on('data', (c: Buffer) => chunks.push(c));
        req.on('end', () => void this.token(new URLSearchParams(Buffer.concat(chunks).toString()), json));
        return;
      }
      json(404, { error: 'not_found' });
    });
    await new Promise<void>((r) => this.server.listen(0, '127.0.0.1', r));
    this.base = `http://127.0.0.1:${(this.server.address() as { port: number }).port}`;
    return this;
  }
  async stop(): Promise<void> {
    await new Promise<void>((r) => this.server.close(() => r()));
  }

  /** What "the person did at Google": returns the callback URL Google would send the browser to. */
  grant(authUrl: string, claims: Claims, opts: { signWithOther?: boolean } = {}): string {
    const q = new URL(authUrl).searchParams;
    const code = randomBytes(12).toString('hex');
    this.codes.set(code, { claims, challenge: q.get('code_challenge')!, nonce: q.get('nonce')!, redirect: q.get('redirect_uri')!, signWithOther: !!opts.signWithOther });
    return `${q.get('redirect_uri')}?code=${code}&state=${q.get('state')}`;
  }

  private async token(f: URLSearchParams, json: (c: number, b: unknown) => void): Promise<void> {
    this.tokenRequests++;
    const entry = this.codes.get(f.get('code') ?? '');
    this.codes.delete(f.get('code') ?? ''); // one-time
    const verifierOk = entry && createHash('sha256').update(f.get('code_verifier') ?? '').digest('base64url') === entry.challenge;
    if (f.get('client_id') !== this.clientId || f.get('client_secret') !== this.clientSecret || f.get('grant_type') !== 'authorization_code' || !entry || !verifierOk || f.get('redirect_uri') !== entry.redirect) {
      return json(400, { error: 'invalid_grant' });
    }
    const c = entry.claims;
    const now = Math.floor(Date.now() / 1000);
    const jwt = await new SignJWT({ sub: c.sub ?? 'g-1', email: c.email, email_verified: c.email_verified ?? true, name: c.name, nonce: c.nonce ?? entry.nonce, ...(c.hd ? { hd: c.hd } : {}) })
      .setProtectedHeader({ alg: 'RS256', kid: 'k1' })
      .setIssuer(c.iss ?? this.base)
      .setAudience(c.aud ?? this.clientId)
      .setIssuedAt(now)
      .setExpirationTime(c.exp ?? now + 300)
      .sign(entry.signWithOther ? this.otherKey : this.key);
    json(200, { access_token: 'ignored', id_token: jwt, token_type: 'Bearer' });
  }
}
