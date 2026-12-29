import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import amqp, { type ChannelModel } from 'amqplib';
import type { Pool } from 'pg';
import { freshDb } from './helpers.js';
import { write } from '../src/ledger/ledger.js';
import { outboxStats, relayOnce } from '../src/ledger/outbox.js';
import { AmqpPublisher } from '../src/ledger/amqp.js';

// Integration test against a REAL RabbitMQ. Runs when TEST_AMQP_URL is set (CI sets it); skipped otherwise.
const URL = process.env.TEST_AMQP_URL;

describe.skipIf(!URL)('outbox relay against RabbitMQ', { timeout: 30000 }, () => {
  let pool: Pool, drop: () => Promise<void>, conn: ChannelModel;
  const pub = new AmqpPublisher(URL!, true); // the laptop switch: the test broker has no platform script
  beforeAll(async () => {
    ({ pool, drop } = await freshDb('ledger'));
    conn = await amqp.connect(URL!);
  });
  afterAll(async () => {
    await pub.close();
    await conn.close();
    await drop();
  });

  const earn = (user: string) => write(pool, { client: 'content-portal', idempotencyKey: randomUUID(), kind: 'earn', userId: user, reason: 'upload_approved', reference: 'r' });

  /** A consumer's own queue (queues belong to consumers), bound to the contract exchange, dead-lettering to crisper.dlx. */
  async function consumerQueue(binding: string) {
    const ch = await conn.createChannel();
    await ch.assertExchange('crisper.events', 'topic', { durable: true });
    const q = await ch.assertQueue('', { exclusive: true, arguments: { 'x-dead-letter-exchange': 'crisper.dlx' } });
    await ch.bindQueue(q.queue, 'crisper.events', binding);
    return { ch, queue: q.queue };
  }
  const take = async (ch: Awaited<ReturnType<typeof consumerQueue>>['ch'], queue: string, n: number) => {
    const got: { fields: { routingKey: string }; properties: { messageId?: string; deliveryMode?: number; contentType?: string }; content: Buffer }[] = [];
    for (let i = 0; i < 50 && got.length < n; i++) {
      const m = await ch.get(queue, { noAck: true });
      if (m) got.push(m as never);
      else await new Promise((r) => setTimeout(r, 100));
    }
    return got;
  };

  it('declares the contract exchanges and publishes persistent JSON events with the right routing key and message id', async () => {
    await pub.publish('token.earned', Buffer.from('{"warm":"up"}'), randomUUID()); // creates the exchanges
    const { ch, queue } = await consumerQueue('token.*');
    await pool.query('UPDATE outbox SET sent_at = now()');
    const user = randomUUID();
    const a = await earn(user);
    const b = await earn(user);
    expect(await relayOnce(pool, pub.publish)).toBe(2);
    const msgs = await take(ch, queue, 2);
    expect(msgs).toHaveLength(2);
    for (const m of msgs) {
      expect(m.fields.routingKey).toBe('token.earned');
      expect(m.properties.contentType).toBe('application/json');
      expect(m.properties.deliveryMode).toBe(2); // persistent
      const body = JSON.parse(m.content.toString());
      expect(body.id).toBe(m.properties.messageId);
      expect(body.type).toBe('token.earned');
      expect([a.txnId, b.txnId]).toContain(body.data.txn_id);
    }
    await ch.close();
  });

  it('drains the outbox even when no queue is bound yet (the broker confirms, the event has no consumer)', async () => {
    await pool.query('UPDATE outbox SET sent_at = now()');
    await earn(randomUUID());
    expect((await outboxStats(pool)).pending).toBe(1);
    expect(await relayOnce(pool, pub.publish)).toBe(1);
    expect((await outboxStats(pool)).pending).toBe(0);
  });

  it('survives the broker connection dropping: one pass fails, the next reconnects and delivers, nothing is lost or marked sent early', async () => {
    const { ch, queue } = await consumerQueue('token.#');
    await pool.query('UPDATE outbox SET sent_at = now()');
    await pub.publish('token.earned', Buffer.from('{}'), randomUUID()); // make sure there is a live connection
    await earn(randomUUID());
    await (pub as unknown as { conn: ChannelModel }).conn.close(); // kill it from under the publisher
    let failures = 0;
    let sent = 0;
    for (let i = 0; i < 3 && sent === 0; i++) {
      try {
        sent = await relayOnce(pool, pub.publish);
      } catch {
        failures++;
      }
    }
    expect(failures).toBeLessThanOrEqual(1);
    expect(sent).toBe(1);
    expect((await take(ch, queue, 1)).length).toBe(1);
    expect((await outboxStats(pool)).pending).toBe(0);
    await ch.close();
  });
});
