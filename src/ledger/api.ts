import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { createLocalJWKSet, jwtVerify } from 'jose';
import { Counter } from 'prom-client';
import type { Pool } from 'pg';
import {
  activity, balance, DailyCapError, ForbiddenReasonError, IdempotencyConflictError, InsufficientFundsError, InvalidRequestError,
  TokenExemptError, totalsByApp, UnknownReasonError, write, type WriteKind,
} from './ledger.js';
import { isTokenExempt } from './exempt.js';
import { createHold, heldAmount, HoldClosedError, HoldNotFoundError, releaseHold, settleHold } from './holds.js';

export const LEDGER_AUDIENCE = 'urn:crisper:ledger';
export const LEDGER_SCOPES = ['ledger:earn', 'ledger:spend', 'ledger:read', 'ledger:hold'] as const;

export interface LedgerApiDeps {
  ledger: Pool;
  identity: Pool;
  /** Signing keys of the provider (private parts are dropped here). */
  jwks: { keys: object[] };
  issuer: string;
  exemptRoles: string[];
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PRIVATE_JWK = new Set(['d', 'p', 'q', 'dp', 'dq', 'qi', 'oth', 'k']);

export const publicJwks = (jwks: { keys: object[] }): { keys: object[] } => ({
  keys: jwks.keys.map((k) => Object.fromEntries(Object.entries(k).filter(([n]) => !PRIVATE_JWK.has(n)))),
});

function problemResponse(reply: FastifyReply, req: FastifyRequest, status: number, code: string, title: string): FastifyReply {
  return reply.status(status).type('application/problem+json').send({ type: `urn:crisper:problem:${code}`, title, status, code, instance: req.id });
}

interface Caller {
  id: string;
  scopes: Set<string>;
}

/**
 * The ledger's write and read API, on the INTERNAL listener only. Callers are services using OAuth2 client credentials:
 * a JWT from Crisper One with aud urn:crisper:ledger, scopes per client, and the client id as the caller identity.
 * Callers send a reason (never an amount); which reasons a client may use is decided by the ledger's client_reasons table.
 */
export async function registerLedgerApi(app: FastifyInstance, d: LedgerApiDeps): Promise<void> {
  const keys = createLocalJWKSet(publicJwks(d.jwks) as Parameters<typeof createLocalJWKSet>[0]);
  // Dashboards: writes by reason and outcome, refusals by error code. Labels are low-cardinality (no user ids, no keys).
  const writes = new Counter({ name: 'ledger_writes_total', help: 'Ledger earn and spend writes', labelNames: ['client', 'kind', 'reason', 'result'], registers: [app.metricsRegistry] });
  const refusals = new Counter({ name: 'ledger_refusals_total', help: 'Ledger API refusals by problem code', labelNames: ['code'], registers: [app.metricsRegistry] });
  const problem = (reply: FastifyReply, req: FastifyRequest, status: number, code: string, title: string): FastifyReply => {
    refusals.inc({ code });
    return problemResponse(reply, req, status, code, title);
  };

  async function authenticate(req: FastifyRequest, reply: FastifyReply, scope: string): Promise<Caller | undefined> {
    const h = req.headers.authorization;
    if (!h?.startsWith('Bearer ')) {
      void problem(reply.header('WWW-Authenticate', 'Bearer'), req, 401, 'unauthorized', 'Bearer token required');
      return undefined;
    }
    try {
      const { payload } = await jwtVerify(h.slice(7), keys, { issuer: d.issuer, audience: LEDGER_AUDIENCE });
      const id = String((payload.client_id as string | undefined) ?? payload.sub ?? '');
      const scopes = new Set(String(payload.scope ?? '').split(' ').filter(Boolean));
      if (!id) throw new Error('no client');
      if (!scopes.has(scope)) {
        void problem(reply, req, 403, 'insufficient_scope', `The token lacks the ${scope} scope`);
        return undefined;
      }
      return { id, scopes };
    } catch {
      void problem(reply.header('WWW-Authenticate', 'Bearer error="invalid_token"'), req, 401, 'invalid_token', 'The token is invalid or expired');
      return undefined;
    }
  }

  async function lookup(userId: string): Promise<{ roles: string[]; status: string } | undefined> {
    const { rows } = await d.identity.query<{ roles: string[]; status: string }>('SELECT roles, status FROM users WHERE id = $1', [userId]);
    return rows[0];
  }

  const field = (b: Record<string, unknown>, k: string): string | undefined => (typeof b[k] === 'string' ? (b[k] as string) : undefined);

  async function writeRoute(kind: WriteKind, req: FastifyRequest<{ Body: Record<string, unknown> }>, reply: FastifyReply) {
    const caller = await authenticate(req, reply, kind === 'earn' ? 'ledger:earn' : 'ledger:spend');
    if (!caller) return reply;
    const b = (req.body ?? {}) as Record<string, unknown>;
    const userId = field(b, 'user_id');
    const reason = field(b, 'reason');
    const key = field(b, 'idempotency_key');
    const quantity = b.quantity === undefined ? 1 : b.quantity;
    if (!userId || !UUID.test(userId) || !reason || !key || key.length > 200 || typeof quantity !== 'number') return problem(reply, req, 400, 'invalid_request', 'user_id (uuid), reason and idempotency_key are required');
    const user = await lookup(userId);
    if (!user) return problem(reply, req, 404, 'unknown_user', 'No such user');
    if (user.status !== 'active') return problem(reply, req, 409, 'account_inactive', 'This account is not active');
    if (isTokenExempt(user.roles, d.exemptRoles)) return problem(reply, req, 409, 'exempt_role', 'This account is outside the token system');
    // A club does not earn: it gets tokens only by a request that an admin approves. It may spend.
    if (kind === 'earn' && user.roles.includes('club')) return problem(reply, req, 409, 'club_no_earn', 'Club accounts do not earn tokens');
    try {
      const r = await write(
        d.ledger,
        { client: caller.id, idempotencyKey: key, kind, userId, reason, quantity, reference: field(b, 'reference'), message: field(b, 'message') },
        { isExempt: async () => false }, // checked above, with the role list we just read
      );
      writes.inc({ client: caller.id, kind, reason, result: r.replayed ? 'replayed' : 'created' });
      req.log.info({ caller: caller.id, kind, reason, idempotency_key: key, replayed: r.replayed }, 'ledger write');
      return reply.status(r.replayed ? 200 : 201).send({ txn_id: r.txnId, amount: r.amount, balance_after: r.balanceAfter, replayed: r.replayed });
    } catch (e) {
      if (e instanceof InsufficientFundsError) return problem(reply, req, 409, 'insufficient_funds', 'Not enough tokens');
      if (e instanceof DailyCapError) return problem(reply, req, 409, 'daily_cap_reached', 'The daily earn cap is reached');
      if (e instanceof IdempotencyConflictError) return problem(reply, req, 409, 'idempotency_conflict', 'That idempotency key was used with a different request');
      if (e instanceof TokenExemptError) return problem(reply, req, 409, 'exempt_role', 'This account is outside the token system');
      if (e instanceof ForbiddenReasonError) return problem(reply, req, 403, 'forbidden_reason', 'This client may not use that reason');
      if (e instanceof UnknownReasonError) return problem(reply, req, 422, 'unknown_reason', 'Unknown reason for this operation');
      if (e instanceof InvalidRequestError) return problem(reply, req, 400, 'invalid_request', e.message);
      throw e;
    }
  }

  app.post<{ Body: Record<string, unknown> }>('/v1/earn', (req, reply) => writeRoute('earn', req, reply));
  app.post<{ Body: Record<string, unknown> }>('/v1/spend', (req, reply) => writeRoute('spend', req, reply));

  // ---- holds (scope ledger:hold covers hold, settle and release) ----
  const holds = new Counter({ name: 'ledger_holds_total', help: 'Ledger hold operations', labelNames: ['client', 'op', 'result'], registers: [app.metricsRegistry] });
  const holdError = (e: unknown, req: FastifyRequest, reply: FastifyReply): FastifyReply => {
    if (e instanceof InsufficientFundsError) return problem(reply, req, 409, 'insufficient_funds', 'Not enough available tokens');
    if (e instanceof IdempotencyConflictError) return problem(reply, req, 409, 'idempotency_conflict', 'That idempotency key was used with a different request');
    if (e instanceof TokenExemptError) return problem(reply, req, 409, 'exempt_role', 'This account is outside the token system');
    if (e instanceof ForbiddenReasonError) return problem(reply, req, 403, 'forbidden_reason', 'This client may not use that reason');
    if (e instanceof UnknownReasonError) return problem(reply, req, 422, 'unknown_reason', 'Unknown reason for this operation');
    if (e instanceof HoldNotFoundError) return problem(reply, req, 404, 'hold_not_found', 'No such hold');
    if (e instanceof HoldClosedError) return problem(reply, req, 409, 'hold_closed', `The hold is ${e.status}`);
    if (e instanceof InvalidRequestError) return problem(reply, req, 400, 'invalid_request', e.message);
    throw e;
  };

  app.post<{ Body: Record<string, unknown> }>('/v1/holds', async (req, reply) => {
    const caller = await authenticate(req, reply, 'ledger:hold');
    if (!caller) return reply;
    const b = (req.body ?? {}) as Record<string, unknown>;
    const userId = field(b, 'user_id');
    const reason = field(b, 'reason');
    const key = field(b, 'idempotency_key');
    const reference = field(b, 'reference');
    const quantity = b.quantity === undefined ? 1 : b.quantity;
    if (!userId || !UUID.test(userId) || !reason || !key || key.length > 200 || !reference || typeof quantity !== 'number') return problem(reply, req, 400, 'invalid_request', 'user_id (uuid), reason, quantity, reference and idempotency_key are required');
    const user = await lookup(userId);
    if (!user) return problem(reply, req, 404, 'unknown_user', 'No such user');
    if (user.status !== 'active') return problem(reply, req, 409, 'account_inactive', 'This account is not active');
    if (isTokenExempt(user.roles, d.exemptRoles)) return problem(reply, req, 409, 'exempt_role', 'This account is outside the token system');
    try {
      const h = await createHold(d.ledger, { client: caller.id, idempotencyKey: key, userId, reason, quantity, reference, message: field(b, 'message') }, { isExempt: async () => false });
      holds.inc({ client: caller.id, op: 'hold', result: h.replayed ? 'replayed' : 'created' });
      req.log.info({ caller: caller.id, op: 'hold', reason, idempotency_key: key, replayed: h.replayed }, 'ledger hold');
      return reply.status(h.replayed ? 200 : 201).send({ hold_id: h.holdId, amount: h.amount, expires_at: h.expiresAt });
    } catch (e) {
      holds.inc({ client: caller.id, op: 'hold', result: 'refused' });
      return holdError(e, req, reply);
    }
  });

  app.post<{ Params: { id: string }; Body: Record<string, unknown> }>('/v1/holds/:id/settle', async (req, reply) => {
    const caller = await authenticate(req, reply, 'ledger:hold');
    if (!caller) return reply;
    const b = (req.body ?? {}) as Record<string, unknown>;
    const key = field(b, 'idempotency_key');
    if (!UUID.test(req.params.id) || !key || key.length > 200 || (b.quantity !== undefined && typeof b.quantity !== 'number')) return problem(reply, req, 400, 'invalid_request', 'a hold id (uuid) and an idempotency_key are required');
    try {
      const r = await settleHold(d.ledger, caller.id, req.params.id, key, b.quantity as number | undefined);
      holds.inc({ client: caller.id, op: 'settle', result: r.replayed ? 'replayed' : 'settled' });
      req.log.info({ caller: caller.id, op: 'settle', idempotency_key: key, replayed: r.replayed }, 'ledger hold');
      return reply.status(200).send({ amount: r.amount, txn_id: r.txnId, balance_after: r.balanceAfter, replayed: r.replayed });
    } catch (e) {
      holds.inc({ client: caller.id, op: 'settle', result: 'refused' });
      return holdError(e, req, reply);
    }
  });

  app.post<{ Params: { id: string }; Body: Record<string, unknown> }>('/v1/holds/:id/release', async (req, reply) => {
    const caller = await authenticate(req, reply, 'ledger:hold');
    if (!caller) return reply;
    const key = field((req.body ?? {}) as Record<string, unknown>, 'idempotency_key');
    if (!UUID.test(req.params.id) || !key || key.length > 200) return problem(reply, req, 400, 'invalid_request', 'a hold id (uuid) and an idempotency_key are required');
    try {
      const r = await releaseHold(d.ledger, caller.id, req.params.id, key);
      holds.inc({ client: caller.id, op: 'release', result: r.replayed ? 'replayed' : r.status });
      req.log.info({ caller: caller.id, op: 'release', idempotency_key: key, replayed: r.replayed }, 'ledger hold');
      return reply.status(200).send({ hold_id: req.params.id, status: r.status });
    } catch (e) {
      holds.inc({ client: caller.id, op: 'release', result: 'refused' });
      return holdError(e, req, reply);
    }
  });

  app.get<{ Params: { id: string } }>('/v1/users/:id/summary', async (req, reply) => {
    if (!(await authenticate(req, reply, 'ledger:read'))) return reply;
    if (!UUID.test(req.params.id)) return problem(reply, req, 400, 'invalid_request', 'user id must be a uuid');
    const user = await lookup(req.params.id);
    if (!user) return problem(reply, req, 404, 'unknown_user', 'No such user');
    if (isTokenExempt(user.roles, d.exemptRoles)) return { user_id: req.params.id, exempt: true, balance: 0, held: 0, available: 0, totals_by_app: [] };
    const [bal, held, totals] = await Promise.all([balance(d.ledger, req.params.id), heldAmount(d.ledger, req.params.id), totalsByApp(d.ledger, req.params.id)]);
    // balance = everything the member owns; held = reserved by open rentals; available = what can be spent now (additive fields, v0.1 contract)
    return { user_id: req.params.id, exempt: false, balance: bal, held, available: bal - held, totals_by_app: totals.map((t) => ({ app: t.app, earned: t.earned, spent: t.spent })) };
  });

  app.get<{ Params: { id: string }; Querystring: { app?: string; cursor?: string; limit?: string } }>('/v1/users/:id/activity', async (req, reply) => {
    if (!(await authenticate(req, reply, 'ledger:read'))) return reply;
    if (!UUID.test(req.params.id)) return problem(reply, req, 400, 'invalid_request', 'user id must be a uuid');
    const user = await lookup(req.params.id);
    if (!user) return problem(reply, req, 404, 'unknown_user', 'No such user');
    if (isTokenExempt(user.roles, d.exemptRoles)) return { items: [], next: null };
    try {
      const page = await activity(d.ledger, req.params.id, Number(req.query.limit ?? 20) || 20, req.query.cursor, req.query.app);
      return {
        items: page.items.map((i) => ({ at: i.at, app: i.app, reason: i.reason, amount: i.amount, balance_after: i.balanceAfter, reference: i.reference, message: i.message })),
        next: page.next,
      };
    } catch (e) {
      if (e instanceof InvalidRequestError) return problem(reply, req, 400, 'invalid_request', e.message);
      throw e;
    }
  });
}
