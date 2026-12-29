// The receiver's OWN settings. It never reads the app's AMQP_URL, database URLs, signing keys or cookie keys, and the compose file gives it none of them.

import { selfCreate } from '../selfCreate.js';

export interface ReceiverConfig {
  databaseUrl: string;
  amqpUrl: string;
  port: number;
  logLevel: string;
  /** At most this many notices per person per 24 hours; the rest are dropped (nobody can be flooded). */
  dailyLimit: number;
  links: { tokens: string; content: string; rental: string; home: string };
  retention: { readDays: number; unreadDays: number };
  amqp: { exchange: string; dlx: string; maxAttempts: number; retryDelayMs: number; reconnectMs: number; prefetch: number; selfCreate: boolean };
}

const blank = (v: string | undefined): string | undefined => (v && v.trim() ? v.trim() : undefined);

function link(env: NodeJS.ProcessEnv, name: string): string {
  const v = blank(env[name]);
  if (!v) return '';
  if (!/^https?:\/\/[^\s]+$/.test(v)) throw new Error(`${name} must be an http(s) address`);
  return v.replace(/\/+$/, '');
}

function whole(env: NodeJS.ProcessEnv, name: string, def: number, min: number, max: number): number {
  const v = blank(env[name]);
  if (v === undefined) return def;
  const n = Number(v);
  if (!Number.isInteger(n) || n < min || n > max) throw new Error(`${name} must be a whole number from ${min} to ${max}`);
  return n;
}

export function loadReceiverConfig(env: NodeJS.ProcessEnv = process.env): ReceiverConfig {
  const need = (n: string): string => {
    const v = blank(env[n]);
    if (!v) throw new Error(`${n} is required`);
    return v;
  };
  const issuer = link(env, 'OIDC_ISSUER');
  return {
    databaseUrl: need('INBOX_DATABASE_URL'),
    amqpUrl: need('INBOX_AMQP_URL'),
    port: whole(env, 'INBOX_PORT', 8082, 1, 65535),
    logLevel: blank(env.LOG_LEVEL) ?? 'info',
    dailyLimit: whole(env, 'INBOX_DAILY_LIMIT', 50, 1, 1000),
    links: { tokens: issuer ? `${issuer}/tokens` : '', home: issuer, content: link(env, 'CONTENT_PORTAL_URL'), rental: link(env, 'RENTAL_URL') },
    retention: { readDays: whole(env, 'INBOX_READ_DAYS', 90, 1, 3650), unreadDays: whole(env, 'INBOX_UNREAD_DAYS', 180, 1, 3650) },
    amqp: { exchange: 'crisper.events', dlx: 'crisper.dlx', maxAttempts: 5, retryDelayMs: whole(env, 'INBOX_RETRY_MS', 30_000, 100, 3_600_000), reconnectMs: whole(env, 'INBOX_RECONNECT_MS', 5_000, 50, 300_000), prefetch: 10, selfCreate: selfCreate(env, 'INBOX_SELF_CREATE') },
  };
}
