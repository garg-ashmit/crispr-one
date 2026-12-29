// Entry point of the notice receiver (docker: node dist/inbox/main.js). Own settings only (see config.ts), own database role, own broker user.
import http from 'node:http';
import pg from 'pg';
import { loadReceiverConfig } from './config.js';
import { metrics, purge, startConsumer, type Log } from './receiver.js';

const cfg = loadReceiverConfig();
const line = (level: string) => (o: object, msg: string): void => console.log(JSON.stringify({ ts: new Date().toISOString(), level, service: 'crisper-one-inbox', msg, ...o }));
const log: Log = { info: line('info'), warn: line('warn'), error: line('error') };

const db = new pg.Pool({ connectionString: cfg.databaseUrl, max: 4 });
db.on('error', (err) => log.error({ err: err.message }, 'database pool'));
const consumer = startConsumer(cfg, { db, cfg }, log);

// Health and metrics on a port nobody publishes (the container's own health check and the monitoring read it).
const server = http.createServer((req, res) => {
  void (async () => {
    if (req.url === '/healthz') { res.writeHead(200).end('ok'); return; }
    if (req.url === '/readyz') {
      const up = consumer.isConnected() && (await db.query('SELECT 1').then(() => true, () => false));
      res.writeHead(up ? 200 : 503).end(up ? 'ready' : 'not ready');
      return;
    }
    if (req.url === '/metrics') { res.writeHead(200, { 'content-type': metrics.contentType }).end(await metrics.metrics()); return; }
    res.writeHead(404).end();
  })();
});
server.listen(cfg.port, '0.0.0.0');

const sweep = async (): Promise<void> => {
  try {
    const r = await purge(db, cfg);
    if (r.notices || r.events) log.info(r, 'retention');
  } catch (err) { log.error({ err: (err as Error).message }, 'retention failed'); }
};
void sweep();
const timer = setInterval(() => void sweep(), 3_600_000);
timer.unref();

async function stop(signal: string): Promise<void> {
  log.info({ signal }, 'shutting down');
  clearInterval(timer);
  await consumer.stop();
  server.close();
  await db.end().catch(() => undefined);
  process.exit(0);
}
process.on('SIGTERM', () => void stop('SIGTERM'));
process.on('SIGINT', () => void stop('SIGINT'));
