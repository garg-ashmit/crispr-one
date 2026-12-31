import pg from 'pg';
import { loadConfig } from './config.js';
import { buildApp } from './app.js';
import { AmqpPublisher } from './ledger/amqp.js';
import { purgeSent, relayOnce } from './ledger/outbox.js';
import { sweepExpired } from './ledger/holds.js';
import { Redis } from 'ioredis';
import { createProvider } from './oidc/provider.js';
import { registerWeb } from './web/portal.js';
import { seedDevData } from './seed.js';
import { S3Store } from './storage/store.js';
import { Mailer } from './mail/mailer.js';
import { registerLedgerApi } from './ledger/api.js';
import { registerInboxApi } from './inbox/api.js';
import { registerStaffApi } from './staff/api.js';
import { resumeJobs } from './staff/tokens.js';
import { endEverything } from './auth/account-delete.js';
import { Clamd, scanWaiting, sweepDone } from './help/scan.js';

const cfg = loadConfig();

// A pool re-creates a lost connection by itself, but it EMITS 'error' for the dead idle one: with no listener Node treats that as an uncaught
// exception and the whole process dies (for example when Postgres restarts). Log it and carry on.
const logError = (what: string) => (err: Error): void =>
  console.error(JSON.stringify({ ts: new Date().toISOString(), level: 'error', service: 'crisper-one', msg: `${what}: ${err.message}` }));
const identity = new pg.Pool({ connectionString: cfg.databaseUrl, max: 10 });
const ledger = new pg.Pool({ connectionString: cfg.ledgerDatabaseUrl, max: 20 });
identity.on('error', logError('identity database pool'));
ledger.on('error', logError('ledger database pool'));
const checks = { identity, ledger } as Record<string, pg.Pool>;

const valkey = new Redis(cfg.valkeyUrl, { maxRetriesPerRequest: 3 });
valkey.on('error', logError('valkey'));
const provider = createProvider({
  issuer: cfg.issuer, jwks: cfg.oidcJwks, cookieKeys: cfg.cookieKeys, valkey, identity, sessions: cfg.sessions,
  portalBase: cfg.issuer, devClients: cfg.devFakeLogin, extraClients: cfg.extraClients, serviceClients: cfg.serviceClients,
});
const store = cfg.s3 ? new S3Store(cfg.s3) : undefined;
if (cfg.devSeed) await seedDevData(identity, ledger);
const web = (a: Parameters<typeof registerWeb>[0]) =>
  registerWeb(a, { exportSources: cfg.exportSources, jwks: cfg.oidcJwks, issuer: cfg.issuer, sessions: cfg.sessions, identity, ledger, valkey, provider, devFakeLogin: cfg.devFakeLogin, google: cfg.google, ...(cfg.mfaKey ? { mfaKey: cfg.mfaKey } : {}), ...(cfg.mail ? { mailer: new Mailer(cfg.mail) } : {}), devLoginAllow: cfg.devLoginAllow, sharedAddresses: cfg.sharedAddresses, tokenExemptRoles: cfg.tokenExemptRoles, store, envName: cfg.envName });

const pub = buildApp('public', { logLevel: cfg.logLevel, checks, outbox: ledger, web, trustProxy: cfg.trustProxy, publicApi: (a) => registerInboxApi(a, { identity, jwks: cfg.oidcJwks, issuer: cfg.issuer }) });
const internal = buildApp('internal', {
  logLevel: cfg.logLevel,
  checks,
  outbox: ledger, // monitoring scrapes the internal listener (127.0.0.1:18081/metrics)
  trustProxy: cfg.trustProxy,
  api: async (a) => {
    await registerLedgerApi(a, { ledger, identity, jwks: cfg.oidcJwks, issuer: cfg.issuer, exemptRoles: cfg.tokenExemptRoles });
    // The staff API (STAFF_API.txt): the moderator portal calls it with the token of the person who clicked. Internal listener only.
    await registerStaffApi(a, { identity, ledger, valkey, jwks: cfg.oidcJwks, issuer: cfg.issuer, exemptRoles: cfg.tokenExemptRoles, endEverything: (id) => endEverything(valkey, id), ...(cfg.mfaKey ? { mfaKey: cfg.mfaKey } : {}), ...(store ? { store } : {}) });
  },
});

await pub.listen({ port: cfg.port, host: '0.0.0.0' });
await internal.listen({ port: cfg.internalPort, host: '0.0.0.0' });

// Outbox relay (one per database; here only the ledger has an outbox so far). Needs a broker; without AMQP_URL events
// simply wait in the outbox and outbox_pending on /metrics shows it.
let stopping = false;
const publisher = cfg.amqpUrl ? new AmqpPublisher(cfg.amqpUrl, cfg.amqpSelfCreate) : undefined;
const relayLoop = (async () => {
  if (!publisher) {
    pub.log.warn('AMQP_URL not set: outbox relay disabled');
    return;
  }
  let lastPurge = 0;
  while (!stopping) {
    let sent = 0;
    try {
      sent = await relayOnce(ledger, publisher.publish);
      if (Date.now() - lastPurge > 3_600_000) {
        lastPurge = Date.now();
        await purgeSent(ledger, cfg.outboxRetentionDays);
      }
    } catch (err) {
      pub.log.error({ err }, 'outbox relay pass failed');
      await new Promise((r) => setTimeout(r, 5000));
    }
    if (sent === 0) await new Promise((r) => setTimeout(r, 1000));
  }
})();

// Holds that ran past their 24 hours free their tokens (they are also freed on demand when their owner next acts).
const holdSweep = setInterval(() => {
  void sweepExpired(ledger).catch((err) => pub.log.error({ err }, 'hold sweep failed'));
}, 60_000);
holdSweep.unref();

// Staff token jobs that were running when the process stopped go on, and every minute: help files are scanned for viruses (a scanner that cannot be
// reached just means they wait) and requests 90 days after "done" are deleted.
void resumeJobs(ledger, (m) => pub.log.error(m)).catch((err) => pub.log.error({ err }, 'resuming token jobs failed'));
const clamHost = (process.env.CLAMAV_HOST ?? '').trim();
const scanner = clamHost ? new Clamd(clamHost, Number(process.env.CLAMAV_PORT) || 3310) : undefined;
const helpSweep = setInterval(() => {
  if (store && scanner) void scanWaiting(identity, store, scanner).catch((err) => pub.log.error({ err }, 'help file scan failed'));
  void sweepDone(identity, store).catch((err) => pub.log.error({ err }, 'help sweep failed'));
}, 60_000);
helpSweep.unref();

// Graceful shutdown on SIGTERM: stop accepting, drain, close pools.
async function stop(signal: string): Promise<void> {
  if (stopping) return;
  stopping = true;
  pub.log.info({ signal }, 'shutting down');
  await Promise.allSettled([pub.close(), internal.close(), relayLoop]);
  await publisher?.close();
  await Promise.allSettled([identity.end(), ledger.end(), valkey.quit()]);
  process.exit(0);
}
process.on('SIGTERM', () => void stop('SIGTERM'));
process.on('SIGINT', () => void stop('SIGINT'));
