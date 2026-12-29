import { describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';

const down = { query: async () => { throw new Error('boom'); } } as never;
const up = { query: async () => ({ rows: [] }) } as never;

describe('http shell', () => {
  it('serves health, readiness, metrics and sets X-Request-Id', async () => {
    const app = buildApp('public', { logLevel: 'silent', checks: { identity: up } });
    const h = await app.inject('/healthz');
    expect(h.statusCode).toBe(200);
    expect(h.headers['x-request-id']).toBeTruthy();
    expect((await app.inject('/readyz')).statusCode).toBe(200);
    expect((await app.inject('/metrics')).body).toContain('http_requests_total');
    expect((await app.inject({ url: '/healthz', headers: { 'x-request-id': 'abc' } })).headers['x-request-id']).toBe('abc');
  });

  it('reports not-ready as problem+json when a dependency is down', async () => {
    const app = buildApp('public', { logLevel: 'silent', checks: { ledger: down } });
    const r = await app.inject('/readyz');
    expect(r.statusCode).toBe(503);
    expect(r.headers['content-type']).toContain('application/problem+json');
  });

  it('exposes outbox gauges when given the ledger pool', async () => {
    const pool = { query: async () => ({ rows: [{ pending: '3', age: '12.5' }] }) } as never;
    const app = buildApp('public', { logLevel: 'silent', checks: {}, outbox: pool });
    const body = (await app.inject('/metrics')).body;
    expect(body).toMatch(/outbox_pending\{[^}]*\} 3/);
    expect(body).toMatch(/outbox_oldest_age_seconds\{[^}]*\} 12.5/);
  });

  it('returns problem+json for unknown routes', async () => {
    const r = await buildApp('internal', { logLevel: 'silent', checks: {} }).inject('/nope');
    expect(r.statusCode).toBe(404);
    expect(r.json()).toMatchObject({ status: 404, title: 'Not Found' });
  });
});
