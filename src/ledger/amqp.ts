import amqp, { type ChannelModel, type ConfirmChannel } from 'amqplib';
import type { Publish } from './outbox.js';

const EXCHANGE = process.env.AMQP_EXCHANGE ?? 'crisper.events';
const DLX = process.env.AMQP_DLX ?? 'crisper.dlx';

/** Publisher with confirms and persistent messages. Reconnects lazily: a failed publish throws, the relay retries. */
export class AmqpPublisher {
  private conn: ChannelModel | undefined;
  private ch: ConfirmChannel | undefined;
  /** `selfCreate` (laptop and tests only): make the two exchanges. On a real broker the platform script makes them and the app only CHECKS that they are there. */
  constructor(private readonly url: string, private readonly selfCreate = false) {}

  publish: Publish = async (routingKey, body, messageId) => {
    try {
      const ch = await this.channel();
      await new Promise<void>((resolve, reject) => {
        ch.publish(EXCHANGE, routingKey, body, { persistent: true, contentType: 'application/json', messageId }, (err) => (err ? reject(err) : resolve()));
      });
    } catch (e) {
      await this.close();
      throw e;
    }
  };

  private async channel(): Promise<ConfirmChannel> {
    if (this.ch) return this.ch;
    this.conn = await amqp.connect(this.url);
    this.conn.on('error', () => void this.close());
    this.ch = await this.conn.createConfirmChannel();
    // The contract's topic exchange. Apps may CREATE nothing on the shared broker: it is only checked, and a missing one
    // makes this publish fail, which the outbox relay retries with growing pauses. Queues belong to the consumers.
    if (this.selfCreate) {
      await this.ch.assertExchange(EXCHANGE, 'topic', { durable: true });
      await this.ch.assertExchange(DLX, 'topic', { durable: true });
    } else {
      await this.ch.checkExchange(EXCHANGE); // needs only the right to WRITE to it (proved on RabbitMQ 4.4.2); the dead-letter exchange belongs to the consumers' queues, the publisher never touches it
    }
    return this.ch;
  }

  async close(): Promise<void> {
    const conn = this.conn;
    this.conn = undefined;
    this.ch = undefined;
    await conn?.close().catch(() => undefined);
  }
}
