import Fastify, { type FastifyInstance } from 'fastify';
import { randomUUID } from 'node:crypto';
import { Counter, Gauge, Histogram, Registry, collectDefaultMetrics } from 'prom-client';
import { outboxStats } from './ledger/outbox.js';
import type { Pool } from 'pg';

const SERVICE = 'crisper-one';

declare module 'fastify' {
  interface FastifyInstance {
    /** This listener's Prometheus registry, so modules (the ledger API) can add their own counters. */
    metricsRegistry: Registry;
  }
}

export interface Deps {
  logLevel: string;
  /** Pools checked by /readyz. */
  checks: Record<string, Pool>;
  /** Ledger pool: when given, /metrics reports outbox_pending and outbox_oldest_age_seconds. */
  outbox?: Pool;
  /** Proxies whose X-Forwarded-* headers are trusted. Default none: when exposed directly, a client must not be able to forge its address. */
  trustProxy?: boolean | string[];
  /** Registers the public pages and the OIDC provider routes (public listener only). */
  web?: (app: FastifyInstance) => Promise<void>;
  /** Registers the ledger API (internal listener only). */
  api?: (app: FastifyInstance) => Promise<void>;
  /** Machine-to-machine routes on the PUBLIC listener (other apps' servers call them with the person's token; the gate shows /v1/ to nobody outside). */
  publicApi?: (app: FastifyInstance) => Promise<void>;
}

/**
 * Build one HTTP listener with the contract's standard endpoints (/healthz, /readyz, /metrics),
 * X-Request-Id on every response, JSON-line logs and RFC 9457 problem+json errors.
 * Used twice: the public listener and the internal one (ledger writes arrive with step 4).
 */
export function buildApp(listener: 'public' | 'internal', deps: Deps): FastifyInstance {
  const app = Fastify({
    logger: {
      level: deps.logLevel,
      base: { service: SERVICE, listener },
      timestamp: () => `,"ts":"${new Date().toISOString()}"`,
      formatters: { level: (label) => ({ level: label }) },
      messageKey: 'msg',
      // Never log credentials or tokens.
      redact: ['req.headers.authorization', 'req.headers.cookie'],
    },
    genReqId: (req) => (typeof req.headers['x-request-id'] === 'string' && req.headers['x-request-id'].length <= 100 ? req.headers['x-request-id'] : randomUUID()),
    requestIdLogLabel: 'request_id', // deprecated in Fastify 5.12; revisit before Fastify 6
    trustProxy: deps.trustProxy ?? false,
  });

  const registry = new Registry();
  registry.setDefaultLabels({ service: SERVICE, listener });
  collectDefaultMetrics({ register: registry });
  app.decorate('metricsRegistry', registry);
  const requests = new Counter({ name: 'http_requests_total', help: 'HTTP requests', labelNames: ['method', 'route', 'status'], registers: [registry] });
  const latency = new Histogram({ name: 'http_request_duration_seconds', help: 'HTTP latency', labelNames: ['method', 'route'], registers: [registry] });

  if (deps.outbox) {
    const pool = deps.outbox;
    new Gauge({
      name: 'outbox_pending', help: 'Outbox rows not yet published', registers: [registry],
      async collect() { this.set((await outboxStats(pool)).pending); },
    });
    new Gauge({
      name: 'outbox_oldest_age_seconds', help: 'Age of the oldest unpublished outbox row', registers: [registry],
      async collect() { this.set((await outboxStats(pool)).oldestAgeSeconds); },
    });
  }

  app.addHook('onRequest', async (req, reply) => {
    reply.header('X-Request-Id', req.id);
    (req as unknown as { _t: bigint })._t = process.hrtime.bigint();
  });
  app.addHook('onResponse', async (req, reply) => {
    const route = req.routeOptions.url ?? 'unmatched';
    requests.inc({ method: req.method, route, status: reply.statusCode });
    latency.observe({ method: req.method, route }, Number(process.hrtime.bigint() - (req as unknown as { _t: bigint })._t) / 1e9);
  });

  app.setErrorHandler((err: Error & { statusCode?: number }, req, reply) => {
    const status = err.statusCode && err.statusCode >= 400 ? err.statusCode : 500;
    if (status >= 500) req.log.error({ err }, 'unhandled error');
    reply.status(status).type('application/problem+json').send({
      type: 'about:blank',
      title: status >= 500 ? 'Internal Server Error' : err.message,
      status,
      instance: req.id,
    });
  });
  app.setNotFoundHandler((req, reply) => {
    reply.status(404).type('application/problem+json').send({ type: 'about:blank', title: 'Not Found', status: 404, instance: req.id });
  });

  app.get('/healthz', async () => ({ status: 'ok' }));
  app.get('/readyz', async (req, reply) => {
    const failed: string[] = [];
    await Promise.all(
      Object.entries(deps.checks).map(async ([name, pool]) => {
        try {
          await pool.query('SELECT 1');
        } catch (e) {
          req.log.warn({ err: e, dependency: name }, 'readiness check failed');
          failed.push(name);
        }
      }),
    );
    if (failed.length) return reply.status(503).type('application/problem+json').send({ type: 'about:blank', title: 'Not ready', status: 503, detail: `unavailable: ${failed.join(', ')}`, instance: req.id });
    return { status: 'ready' };
  });
  app.get('/metrics', async (_req, reply) => reply.type(registry.contentType).send(await registry.metrics()));

  if (listener === 'internal' && deps.api) {
    const api = deps.api;
    app.register(async (scope) => api(scope));
  }
  if (listener === 'public' && deps.publicApi) {
    const publicApi = deps.publicApi;
    app.register(async (scope) => publicApi(scope));
  }
  if (listener === 'public' && deps.web) {
    const web = deps.web;
    app.register(async (scope) => web(scope));
  }
  return app;
}
