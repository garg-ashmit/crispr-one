// The notice receiver: turns broker events into rows of `notices`. It runs as its own process with its own database role
// (crisper_inbox_receiver: inbox tables only, plus a three-column read of user_preferences) and its own broker user (listen only).
// If it stops, sign-in and everything else keep working; events wait in its queue.
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Ajv2020, type ValidateFunction } from 'ajv/dist/2020.js';
import addFormatsImport from 'ajv-formats';
import amqp from 'amqplib';
import type pg from 'pg';
import { Counter, Gauge, Registry } from 'prom-client';
import type { ReceiverConfig } from './config.js';
import { EVENT_TYPES, noticeFor, PRODUCERS } from './texts.js';

export const QUEUE = 'crisper-one-inbox.events';
export const RETRY = `${QUEUE}.retry`;
/** The app's OWN retry exchange (the platform rule for retries): nobody writes to the default exchange. Its name starts with this app's prefix, so no extra broker right is needed. */
export const RETRY_EXCHANGE = 'crisper-one-inbox.retry';
export const DEAD_KEY = `${QUEUE}.dead`;
export const DLQ = `${QUEUE}.dlq`;

/** A message that can never succeed: dead-lettered at once. */
export class Poison extends Error {}

const schemaDir = fileURLToPath(new URL('../../schemas/events/', import.meta.url));
const addFormats = addFormatsImport as unknown as (a: Ajv2020) => void;
const ajv = new Ajv2020({ allErrors: false, strict: false });
addFormats(ajv);
for (const f of readdirSync(schemaDir).filter((x) => x.endsWith('.schema.json'))) ajv.addSchema(JSON.parse(readFileSync(schemaDir + f, 'utf8')));
const validators = new Map<string, ValidateFunction>();
for (const t of EVENT_TYPES) validators.set(t, ajv.getSchema(`${t}.schema.json`)!);

export interface Envelope { id: string; type: string; version: number; occurred_at: string; producer: string; data: Record<string, unknown> }

export const metrics = new Registry();
const eventsTotal = new Counter({ name: 'inbox_events_total', help: 'Events handled by the notice receiver', labelNames: ['type', 'result'], registers: [metrics] });
const connectedGauge = new Gauge({ name: 'inbox_receiver_connected', help: '1 while the receiver is connected to the broker', registers: [metrics] });

export function parseEnvelope(raw: Buffer | string): Envelope {
  let msg: unknown;
  try { msg = JSON.parse(raw.toString()); } catch { throw new Poison('not JSON'); }
  const type = (msg as { type?: unknown })?.type;
  const v = typeof type === 'string' ? validators.get(type) : undefined;
  if (!v) throw new Poison(`unsupported type ${String(type).slice(0, 60)}`);
  if (!v(msg)) throw new Poison(`schema: ${ajv.errorsText(v.errors).slice(0, 300)}`);
  const ev = msg as Envelope;
  // DO NOT TRUST THE SENDER: another app may be hacked and publish in somebody else's name.
  if (ev.producer !== PRODUCERS[ev.type]) throw new Poison(`producer ${String(ev.producer).slice(0, 40)} may not send ${ev.type}`);
  return ev;
}

export type Outcome = 'created' | 'duplicate' | 'ignored' | 'switched_off' | 'limited' | 'unknown_user';

export interface HandlerDeps { db: pg.Pool; cfg: ReceiverConfig }

export async function handleMessage(deps: HandlerDeps, raw: Buffer | string): Promise<{ ev: Envelope; outcome: Outcome }> {
  const ev = parseEnvelope(raw);
  const c = await deps.db.connect();
  try {
    await c.query('BEGIN');
    const claim = await c.query('INSERT INTO inbox_events (event_id, type) VALUES ($1, $2) ON CONFLICT DO NOTHING', [ev.id, ev.type]);
    if (claim.rowCount === 0) { await c.query('ROLLBACK'); return { ev, outcome: 'duplicate' }; }
    const outcome = await decide(deps, c, ev);
    await c.query('COMMIT');
    return { ev, outcome };
  } catch (err) {
    await c.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    c.release();
  }
}

async function decide(deps: HandlerDeps, c: pg.PoolClient, ev: Envelope): Promise<Outcome> {
  const n = noticeFor(ev.type, ev.data, deps.cfg.links);
  if (!n) return 'ignored';
  if (n.switch) {
    const off = await c.query('SELECT 1 FROM user_preferences WHERE user_id = $1 AND key = $2 AND enabled = false', [n.userId, n.switch]);
    if (off.rowCount) return 'switched_off';
  }
  const today = await c.query<{ n: number }>(`SELECT count(*)::int AS n FROM notices WHERE user_id = $1 AND created_at > now() - interval '24 hours'`, [n.userId]);
  if (today.rows[0]!.n >= deps.cfg.dailyLimit) return 'limited';
  await c.query('SAVEPOINT notice');
  try {
    await c.query('INSERT INTO notices (user_id, kind, title, body, link, source_event_id) VALUES ($1, $2, $3, $4, $5, $6)', [n.userId, n.kind, n.title, n.body, n.link, ev.id]);
  } catch (e) {
    // 23503: the person no longer exists (deleted): nothing to tell, and the event is done.
    if ((e as { code?: string }).code === '23503') { await c.query('ROLLBACK TO SAVEPOINT notice'); return 'unknown_user'; }
    throw e;
  }
  return 'created';
}

/** Retention: read notices 90 days, unread ones 180 days, then deleted. Handled ids are kept 30 days (longer than any retry or redelivery). */
export async function purge(db: pg.Pool, cfg: ReceiverConfig): Promise<{ notices: number; events: number }> {
  const a = await db.query(
    `DELETE FROM notices WHERE (read_at IS NOT NULL AND created_at < now() - make_interval(days => $1)) OR created_at < now() - make_interval(days => $2)`,
    [cfg.retention.readDays, cfg.retention.unreadDays]);
  const b = await db.query(`DELETE FROM inbox_events WHERE created_at < now() - interval '30 days'`);
  return { notices: a.rowCount ?? 0, events: b.rowCount ?? 0 };
}

export interface Log { info(o: object, m: string): void; warn(o: object, m: string): void; error(o: object, m: string): void }

/**
 * On a real broker the receiver creates NOTHING: the platform script makes the queues, the retry exchange and the bindings, and the receiver only
 * CHECKS at every start that its own are there (a missing one stops this attempt; the next one comes after a longer pause). `selfCreate` (INBOX_SELF_CREATE=1,
 * laptop and tests only) makes them itself, in the shape the platform script must make them (docs/INBOX.md, part QUEUES).
 */
export async function declareTopology(ch: amqp.Channel, cfg: ReceiverConfig['amqp']): Promise<void> {
  if (!cfg.selfCreate) {
    // Only what this user may touch: its own retry exchange (it may write to it) and its own three queues (it may read them). crisper.events and crisper.dlx are the platform's and
    // are not checked here: it has no right on them, and the queues bound to them exist only after the platform script made them.
    await ch.checkExchange(RETRY_EXCHANGE);
    for (const q of [QUEUE, RETRY, DLQ]) await ch.checkQueue(q);
    return;
  }
  await ch.assertExchange(cfg.exchange, 'topic', { durable: true });
  await ch.assertExchange(cfg.dlx, 'topic', { durable: true });
  await ch.assertQueue(DLQ, { durable: true });
  await ch.bindQueue(DLQ, cfg.dlx, DEAD_KEY);
  await ch.assertQueue(QUEUE, { durable: true, arguments: { 'x-dead-letter-exchange': cfg.dlx, 'x-dead-letter-routing-key': DEAD_KEY } });
  for (const t of EVENT_TYPES) await ch.bindQueue(QUEUE, cfg.exchange, t);
  // retry: publish to crisper-one-inbox.retry with key "<queue>.retry" -> the retry queue holds the message for the delay, then dead-letters it to the same exchange with key "<queue>", which is bound to the main queue
  await ch.assertExchange(RETRY_EXCHANGE, 'direct', { durable: true });
  await ch.assertQueue(RETRY, { durable: true, arguments: { 'x-message-ttl': cfg.retryDelayMs, 'x-dead-letter-exchange': RETRY_EXCHANGE, 'x-dead-letter-routing-key': QUEUE } });
  await ch.bindQueue(RETRY, RETRY_EXCHANGE, RETRY);
  await ch.bindQueue(QUEUE, RETRY_EXCHANGE, QUEUE);
}

export function startConsumer(cfg: ReceiverConfig, deps: HandlerDeps, log: Log) {
  let stopped = false;
  let conn: amqp.ChannelModel | undefined;
  let connected = false;
  let timer: NodeJS.Timeout | undefined;
  let inflight = 0;
  const typeOf = (body: Buffer): string => { try { return String(JSON.parse(body.toString()).type ?? 'unknown').slice(0, 40); } catch { return 'unknown'; } };

  /** ONE reconnect timer at a time. A failed attempt and the close event of its connection both ask for a retry; without this guard each cycle doubled the attempts and exhausted the broker's file descriptors. */
  let failures = 0;
  function schedule(): void {
    if (stopped || timer) return;
    // growing pauses (base, 2x, 4x ... at most 60 s or the base if that is larger) while the broker or its queues are not ready; reset by a good connection
    const pause = Math.min(cfg.amqp.reconnectMs * 2 ** Math.min(failures, 10), Math.max(60_000, cfg.amqp.reconnectMs));
    failures++;
    timer = setTimeout(() => { timer = undefined; void connect(); }, pause);
  }

  async function connect(): Promise<void> {
    if (stopped) return;
    try {
      const url = cfg.amqpUrl;
      const c = await amqp.connect(url.includes('heartbeat=') ? url : url + (url.includes('?') ? '&' : '?') + 'heartbeat=30');
      conn = c;
      c.on('error', (err) => log.warn({ err: err.message }, 'amqp connection error'));
      c.on('close', () => {
        connected = false; connectedGauge.set(0); conn = undefined;
        if (!stopped) { log.warn({}, 'amqp connection closed, reconnecting'); schedule(); }
      });
      const ch = await c.createConfirmChannel();
      await declareTopology(ch, cfg.amqp);
      await ch.prefetch(cfg.amqp.prefetch);
      await ch.consume(QUEUE, (msg) => { if (msg) void onMessage(ch, msg); }, { noAck: false });
      connected = true; failures = 0; connectedGauge.set(1);
      log.info({ queue: QUEUE }, 'consumer connected');
    } catch (err) {
      log.warn({ err: (err as Error).message }, 'amqp connect failed, retrying');
      connected = false; connectedGauge.set(0);
      try { await conn?.close(); } catch { /* ignore */ }
      conn = undefined;
      schedule();
    }
  }

  async function onMessage(ch: amqp.ConfirmChannel, msg: amqp.ConsumeMessage): Promise<void> {
    inflight++;
    const type = typeOf(msg.content);
    try {
      const { ev, outcome } = await handleMessage(deps, msg.content);
      eventsTotal.inc({ type, result: outcome });
      log.info({ event_id: ev.id, type, outcome }, 'event handled'); // ids and outcome only: no names, no text
      ch.ack(msg);
    } catch (err) {
      if (err instanceof Poison) {
        eventsTotal.inc({ type, result: 'dead_lettered' });
        log.warn({ type, reason: err.message }, 'poison message dead-lettered');
        ch.nack(msg, false, false);
        return;
      }
      const attempts = Number(msg.properties.headers?.['x-attempts'] ?? 0) + 1;
      if (attempts >= cfg.amqp.maxAttempts) {
        eventsTotal.inc({ type, result: 'dead_lettered' });
        log.error({ type, attempts, err: (err as Error).message }, 'giving up, dead-lettered');
        ch.nack(msg, false, false);
        return;
      }
      try {
        ch.publish(RETRY_EXCHANGE, RETRY, msg.content, { ...msg.properties, persistent: true, headers: { ...msg.properties.headers, 'x-attempts': attempts } });
        await ch.waitForConfirms();
        eventsTotal.inc({ type, result: 'retry' });
        log.warn({ type, attempts, err: (err as Error).message }, 'handler failed, retry scheduled');
        ch.ack(msg);
      } catch (e2) {
        log.error({ err: (e2 as Error).message }, 'could not schedule retry, requeueing');
        try { ch.nack(msg, false, true); } catch { /* channel gone: the broker redelivers */ }
      }
    } finally {
      inflight--;
    }
  }

  void connect();
  return {
    isConnected: () => connected,
    async stop(): Promise<void> {
      stopped = true;
      if (timer) clearTimeout(timer);
      for (let i = 0; i < 50 && inflight > 0; i++) await new Promise((r) => setTimeout(r, 100));
      try { await conn?.close(); } catch { /* ignore */ }
      connectedGauge.set(0);
    },
  };
}
