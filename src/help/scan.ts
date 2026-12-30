import net from 'node:net';
import { Readable } from 'node:stream';
import type { Pool } from 'pg';
import type { ObjectStore } from '../storage/store.js';

// Virus scan of help files with ClamAV (the clamd INSTREAM protocol). A file is "waiting" until the scan says ok; nobody can open it before. When no scanner
// can be reached the files simply wait (the text of the request has already arrived) and are tried again on the next round.

export interface Scanner { scan(data: Buffer | AsyncIterable<Buffer>): Promise<'ok' | 'infected'> }
export class ScannerDown extends Error {}

/** A scanner on a TCP address (clamd). Throws ScannerDown when it cannot be reached or answers something unexpected. */
export class Clamd implements Scanner {
  constructor(private readonly host: string, private readonly port: number, private readonly timeoutMs = 60_000) {}
  /** The file is sent as it is read (a stream), in pieces of 64 KB, waiting when the scanner is slower: never the whole file in memory. */
  scan(data: Buffer | AsyncIterable<Buffer>): Promise<'ok' | 'infected'> {
    return new Promise((resolve, reject) => {
      const s = net.connect({ host: this.host, port: this.port });
      let out = '';
      let settled = false;
      const fail = (m: string) => { if (settled) return; settled = true; s.destroy(); reject(new ScannerDown(m)); };
      s.setTimeout(this.timeoutMs, () => fail('timeout'));
      s.on('error', (e) => fail(e.message));
      s.on('data', (d) => (out += d.toString('utf8')));
      s.on('end', () => {
        if (settled) return;
        const a = out.replace(/\0/g, '').trim();
        if (/\bOK$/.test(a)) { settled = true; resolve('ok'); }
        else if (/FOUND$/.test(a)) { settled = true; resolve('infected'); }
        else fail(`unexpected answer: ${a.slice(0, 60)}`);
      });
      const write = (b: Buffer): Promise<void> => new Promise((ok) => { if (s.write(b)) ok(); else s.once('drain', () => ok()); });
      s.on('connect', () => {
        void (async () => {
          try {
            await write(Buffer.from('zINSTREAM\0'));
            const source: AsyncIterable<Buffer> = Buffer.isBuffer(data) ? Readable.from([data]) : data;
            for await (const big of source) {
              for (let i = 0; i < big.length; i += 64 * 1024) {
                const chunk = big.subarray(i, i + 64 * 1024);
                const len = Buffer.alloc(4);
                len.writeUInt32BE(chunk.length);
                await write(len);
                await write(chunk);
              }
            }
            await write(Buffer.alloc(4)); // length 0: the end
          } catch (e) {
            fail((e as Error).message);
          }
        })();
      });
    });
  }
}

/** Asks the scanner whether it is there (clamd PING). */
export function clamPing(host: string, port: number, timeoutMs = 2000): Promise<boolean> {
  return new Promise((resolve) => {
    const s = net.connect({ host, port });
    let out = '';
    const done = (v: boolean) => { s.destroy(); resolve(v); };
    s.setTimeout(timeoutMs, () => done(false));
    s.on('error', () => done(false));
    s.on('data', (d) => (out += d.toString('utf8')));
    s.on('end', () => done(/PONG/.test(out)));
    s.on('connect', () => s.write('zPING\0'));
  });
}

let cached: { at: number; up: boolean } | undefined;
/** Is the virus scanner reachable now? Looked at most every 30 seconds. No CLAMAV_HOST setting = not reachable. */
export async function scannerUp(env: NodeJS.ProcessEnv = process.env): Promise<boolean> {
  const host = (env.CLAMAV_HOST ?? '').trim();
  if (!host) return false;
  if (cached && Date.now() - cached.at < 30_000) return cached.up;
  const up = await clamPing(host, Number(env.CLAMAV_PORT) || 3310);
  cached = { at: Date.now(), up };
  return up;
}
export const resetScannerCache = (): void => { cached = undefined; };

/** Takes files that wait, scans them one by one, marks them ok or refused. Returns how many were decided. */
export async function scanWaiting(identity: Pool, store: ObjectStore, scanner: Scanner, limit = 20): Promise<number> {
  const { rows } = await identity.query<{ id: string; object_key: string }>(`SELECT id, object_key FROM help_files WHERE state = 'waiting' ORDER BY created_at LIMIT $1`, [limit]);
  let decided = 0;
  for (const f of rows) {
    const obj = await store.getStream(f.object_key);
    if (!obj) {
      await identity.query(`UPDATE help_files SET state = 'refused', scanned_at = now() WHERE id = $1 AND state = 'waiting'`, [f.id]);
      decided++;
      continue;
    }
    let verdict: 'ok' | 'infected';
    try {
      verdict = await scanner.scan(obj.stream);
    } catch (e) {
      if (e instanceof ScannerDown) return decided; // no scanner: they wait
      throw e;
    }
    if (verdict === 'infected') await store.delete(f.object_key).catch(() => undefined); // an infected file is not kept
    await identity.query(`UPDATE help_files SET state = $2, scanned_at = now() WHERE id = $1 AND state = 'waiting'`, [f.id, verdict === 'ok' ? 'ok' : 'refused']);
    decided++;
  }
  return decided;
}

/** Requests are deleted 90 days after "done", with their files. Returns how many. */
export async function sweepDone(identity: Pool, store: ObjectStore | undefined, days = 90): Promise<number> {
  const { rows } = await identity.query<{ id: string }>(`SELECT id FROM help_requests WHERE status = 'done' AND done_at < now() - make_interval(days => $1) LIMIT 200`, [days]);
  for (const r of rows) {
    const files = await identity.query<{ object_key: string }>('SELECT object_key FROM help_files WHERE request_id = $1', [r.id]);
    if (store) for (const f of files.rows) await store.delete(f.object_key).catch(() => undefined);
    await identity.query('DELETE FROM help_requests WHERE id = $1', [r.id]);
  }
  return rows.length;
}
