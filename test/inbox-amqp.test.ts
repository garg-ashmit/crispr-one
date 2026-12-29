import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import amqp, { type ChannelModel } from 'amqplib';
import type { Pool } from 'pg';
import { freshDb } from './helpers.js';
import { loadReceiverConfig } from '../src/inbox/config.js';
import { DLQ, QUEUE, RETRY, RETRY_EXCHANGE, startConsumer, type Log } from '../src/inbox/receiver.js';
import { AmqpPublisher } from '../src/ledger/amqp.js';
import { listNotices } from '../src/inbox/store.js';

// The receiver against a REAL RabbitMQ (runs when TEST_AMQP_URL is set; CI sets it). The queues are named by the contract, so this file owns them while it runs.
const URL = process.env.TEST_AMQP_URL;
const silent: Log = { info: () => undefined, warn: () => undefined, error: () => undefined };

describe.skipIf(!URL)('the notice receiver against RabbitMQ', { timeout: 30000 }, () => {
  let pool: Pool, drop: () => Promise<void>, conn: ChannelModel;
  const pub = new AmqpPublisher(URL!, true); // the laptop switch: the test broker has no platform script
  const cfg = loadReceiverConfig({ INBOX_DATABASE_URL: 'p', INBOX_AMQP_URL: URL ?? 'amqp://unused', OIDC_ISSUER: 'http://localhost:18080', INBOX_RETRY_MS: '200', INBOX_SELF_CREATE: '1' });

  beforeAll(async () => {
    ({ pool, drop } = await freshDb('identity'));
    conn = await amqp.connect(URL!);
    const ch = await conn.createChannel();
    for (const q of [QUEUE, RETRY, DLQ]) await ch.deleteQueue(q);
    await ch.deleteExchange(RETRY_EXCHANGE);
    await ch.close();
    await pub.publish('warm.up', Buffer.from('{}'), randomUUID()); // declares the exchanges
  });
  afterAll(async () => {
    await pub.close();
    await conn.close();
    await drop();
  });

  const user = async () => (await pool.query(`INSERT INTO users (display_name, email) VALUES ('T', $1) RETURNING id`, [`a${randomUUID().slice(0, 8)}@example.edu`])).rows[0].id as string;
  const send = (type: string, producer: string, data: Record<string, unknown>) => {
    const id = randomUUID();
    return pub.publish(type, Buffer.from(JSON.stringify({ id, type, version: 1, occurred_at: new Date().toISOString(), producer, data })), id);
  };
  const earned = (u: string) => send('token.earned', 'crisper-one', { txn_id: randomUUID(), user_id: u, amount: 2, reason: 'x', balance_after: 2, app: 'a' });
  const until = async (fn: () => Promise<boolean>, ms = 8000) => {
    for (let t = 0; t < ms; t += 100) { if (await fn()) return; await new Promise((r) => setTimeout(r, 100)); }
    throw new Error('timed out');
  };
  const count = async (q: string) => { const c = await conn.createChannel(); const r = await c.checkQueue(q); await c.close(); return r.messageCount; };
  const stopped = async (c: ReturnType<typeof startConsumer>) => { await c.stop(); };

  it('declares its own queues (crisper-one-inbox.*), a notice arrives, and events that nobody asked for are not delivered', async () => {
    const u = await user();
    const c = startConsumer(cfg, { db: pool, cfg }, silent);
    try {
      await until(async () => c.isConnected());
      await earned(u);
      await send('user.deleted', 'crisper-one', { user_id: u }); // not bound to this queue
      await until(async () => (await listNotices(pool, u)).items.length === 1);
      expect((await listNotices(pool, u)).items[0]!.kind).toBe('token_earned');
      expect(await count(QUEUE)).toBe(0);
    } finally { await stopped(c); }
  });

  it('if the receiver is stopped the events WAIT in the queue and arrive when it starts again (nothing is lost, nothing else is affected)', async () => {
    const u = await user();
    await earned(u); await earned(u); await earned(u);
    await until(async () => (await count(QUEUE)) === 3);
    expect((await listNotices(pool, u)).items).toHaveLength(0);
    const c = startConsumer(cfg, { db: pool, cfg }, silent);
    try {
      await until(async () => (await listNotices(pool, u)).items.length === 3);
      expect(await count(QUEUE)).toBe(0);
    } finally { await stopped(c); }
  });

  it('a forged sender and a broken message go to the dead-letter queue at once, and the good ones around them still arrive', async () => {
    const u = await user();
    const before = await count(DLQ);
    const c = startConsumer(cfg, { db: pool, cfg }, silent);
    try {
      await until(async () => c.isConnected());
      await send('token.earned', 'content-portal', { txn_id: randomUUID(), user_id: u, amount: 99, reason: 'x', balance_after: 99, app: 'a' }); // wrong producer
      await pub.publish('token.spent', Buffer.from('not json'), randomUUID());
      await earned(u);
      await until(async () => (await count(DLQ)) === before + 2);
      await until(async () => (await listNotices(pool, u)).items.length === 1);
      expect((await listNotices(pool, u)).items[0]!.title).toBe('You earned 2 tokens');
    } finally { await stopped(c); }
  });

  it('a temporary database failure is retried after the delay and then succeeds; a permanent one ends in the dead-letter queue after 5 attempts', async () => {
    const u = await user();
    let fails = 2;
    const flaky = new Proxy(pool, { get: (t, p, r) => (p === 'connect' ? async () => { if (fails-- > 0) throw new Error('database away'); return t.connect(); } : Reflect.get(t, p, r)) }) as Pool;
    let c = startConsumer(cfg, { db: flaky, cfg }, silent);
    try {
      await until(async () => c.isConnected());
      await earned(u);
      await until(async () => (await listNotices(pool, u)).items.length === 1);
    } finally { await stopped(c); }

    const before = await count(DLQ);
    const dead = new Proxy(pool, { get: (t, p, r) => (p === 'connect' ? async () => { throw new Error('database gone'); } : Reflect.get(t, p, r)) }) as Pool;
    c = startConsumer(cfg, { db: dead, cfg }, silent);
    try {
      await until(async () => c.isConnected());
      await earned(u);
      await until(async () => (await count(DLQ)) === before + 1, 15000);
    } finally { await stopped(c); }
  });
});

describe.skipIf(!URL)('on a real broker the receiver creates nothing and checks', { timeout: 30000 }, () => {
  const real = () => loadReceiverConfig({ INBOX_DATABASE_URL: 'p', INBOX_AMQP_URL: URL!, OIDC_ISSUER: 'https://one.example', INBOX_RECONNECT_MS: '100' }); // no INBOX_SELF_CREATE
  const gone = async (model: ChannelModel, kind: 'queue' | 'exchange', name: string) => {
    const c = await model.createChannel();
    c.on('error', () => undefined);
    try { await (kind === 'queue' ? c.checkQueue(name) : c.checkExchange(name)); return false; } catch { return true; }
  };

  it('a missing retry exchange makes the receiver retry with growing pauses, not with more and more parallel attempts', async () => {
    const admin = await amqp.connect(URL!);
    const ac = await admin.createChannel();
    await ac.deleteExchange(RETRY_EXCHANGE);
    const realConnect = amqp.connect;
    let calls = 0;
    const spy = vi.spyOn(amqp, 'connect').mockImplementation((...a: Parameters<typeof realConnect>) => { calls++; return realConnect(...a); });
    const bad = real();
    const c = startConsumer(bad, { db: {} as Pool, cfg: bad }, silent);
    await new Promise((r) => setTimeout(r, 1500));
    await c.stop();
    spy.mockRestore();
    await admin.close();
    expect(c.isConnected()).toBe(false);
    expect(calls).toBeGreaterThanOrEqual(3);
    expect(calls).toBeLessThanOrEqual(6); // 100, 200, 400, 800 ms pauses: the old loop reached thousands
  });

  it('with the platform objects missing it makes none of them; once they exist it connects by itself', async () => {
    const admin = await amqp.connect(URL!);
    const ch = await admin.createChannel();
    for (const q of [QUEUE, RETRY, DLQ]) await ch.deleteQueue(q);
    await ch.deleteExchange(RETRY_EXCHANGE);
    const { pool, drop } = await freshDb('identity');
    try {
      const cfg = real();
      const c = startConsumer(cfg, { db: pool, cfg }, silent);
      await new Promise((r) => setTimeout(r, 700));
      expect(c.isConnected()).toBe(false);
      expect(await gone(admin, 'queue', QUEUE)).toBe(true);
      expect(await gone(admin, 'queue', RETRY)).toBe(true);
      expect(await gone(admin, 'queue', DLQ)).toBe(true);
      expect(await gone(admin, 'exchange', RETRY_EXCHANGE)).toBe(true);
      // "the platform script" makes them (here: the self-creating mode of the same code), then the waiting receiver finds them
      const maker = await admin.createConfirmChannel();
      const { declareTopology } = await import('../src/inbox/receiver.js');
      await declareTopology(maker, { ...cfg.amqp, selfCreate: true, retryDelayMs: 200 });
      for (let i = 0; i < 60 && !c.isConnected(); i++) await new Promise((r) => setTimeout(r, 100));
      expect(c.isConnected()).toBe(true);
      await c.stop();
    } finally {
      await drop();
      await admin.close();
    }
  });

  it('the publisher of the app only checks the two exchanges too (a missing one fails the publish, it is not made)', async () => {
    const admin = await amqp.connect(URL!);
    const ch = await admin.createChannel();
    await ch.deleteExchange('crisper.events');
    const p = new AmqpPublisher(URL!);
    await expect(p.publish('token.earned', Buffer.from('{}'), randomUUID())).rejects.toThrow();
    expect(await gone(admin, 'exchange', 'crisper.events')).toBe(true);
    await p.close();
    const made = new AmqpPublisher(URL!, true);
    await made.publish('warm.up', Buffer.from('{}'), randomUUID());
    expect(await gone(admin, 'exchange', 'crisper.events')).toBe(false);
    await made.close();
    await admin.close();
  });
});
