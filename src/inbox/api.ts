import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { createLocalJWKSet, jwtVerify } from 'jose';
import type { Pool } from 'pg';
import { publicJwks } from '../ledger/api.js';
import { RESOURCE } from '../oidc/provider.js';
import { unreadCount } from './store.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface InboxApiDeps {
  identity: Pool;
  jwks: { keys: object[] };
  issuer: string;
}

const problem = (reply: FastifyReply, req: FastifyRequest, status: number, code: string, title: string): FastifyReply =>
  reply.status(status).type('application/problem+json').header('Cache-Control', 'no-store').send({ type: `urn:crisper:problem:${code}`, title, status, code, instance: req.id });

/**
 * GET /v1/inbox/unread-count: how many unread notices the SIGNED-IN PERSON has, and nobody else's: the person is the token's subject; there is no parameter
 * to name anyone. Other apps call it from their SERVER (never from the browser, so there is no CORS) with the person's access token (aud urn:crisper:api).
 * The gate answers 404 for every /v1/ address, so this is reachable only inside the platform network.
 */
export async function registerInboxApi(app: FastifyInstance, d: InboxApiDeps): Promise<void> {
  const keys = createLocalJWKSet(publicJwks(d.jwks) as Parameters<typeof createLocalJWKSet>[0]);
  app.get('/v1/inbox/unread-count', async (req, reply) => {
    const h = req.headers.authorization;
    if (!h?.startsWith('Bearer ')) return problem(reply.header('WWW-Authenticate', 'Bearer'), req, 401, 'unauthorized', 'Bearer token required');
    let sub: string;
    try {
      const { payload } = await jwtVerify(h.slice(7), keys, { issuer: d.issuer, audience: RESOURCE });
      sub = String(payload.sub ?? '');
      if (!UUID.test(sub)) throw new Error('not a person');
    } catch {
      return problem(reply.header('WWW-Authenticate', 'Bearer error="invalid_token"'), req, 401, 'invalid_token', 'The token is invalid or expired');
    }
    return reply.header('Cache-Control', 'no-store').send({ unread: await unreadCount(d.identity, sub) });
  });
}
