import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import { adminBook, type AdminAction } from '../ledger/transfer.js';

// Staff token changes for many people. A PREVIEW (kept 10 minutes in Valkey) names the exact people; APPLY runs exactly those people as a job in the
// background. The job can stop and go on after a restart and nobody is booked twice (one row per person, and the booking has its own key).

export type Target =
  | { kind: 'person'; who: string }
  | { kind: 'everyone'; include: string[] }
  | { kind: 'year'; year: number; program?: string }
  | { kind: 'branch'; branch: string; program?: string }
  | { kind: 'year_branch'; year: number; branch: string; program?: string }
  | { kind: 'range'; program: string; year: number; branch: string; from: number; to: number };

const word = (v: unknown): string | undefined => (typeof v === 'string' && /^[a-z]{2,12}$/i.test(v) ? v.toLowerCase() : undefined);
const int = (v: unknown, min: number, max: number): number | undefined => (typeof v === 'number' && Number.isInteger(v) && v >= min && v <= max ? v : undefined);

/** null = the target is not well formed. */
export function parseTarget(v: unknown): Target | null {
  const t = (v ?? {}) as Record<string, unknown>;
  const program = t.program === undefined ? undefined : word(t.program);
  if (t.program !== undefined && !program) return null;
  const p = program ? { program } : {};
  switch (t.kind) {
    case 'person':
      return typeof t.who === 'string' && t.who.length <= 200 && t.who.trim() ? { kind: 'person', who: t.who.trim().toLowerCase() } : null;
    case 'everyone': {
      const inc = Array.isArray(t.include) ? t.include : [];
      return inc.every((x) => x === 'club' || x === 'staff') ? { kind: 'everyone', include: inc as string[] } : null;
    }
    case 'year': {
      const year = int(t.year, 2000, 2099);
      return year ? { kind: 'year', year, ...p } : null;
    }
    case 'branch': {
      const branch = word(t.branch);
      return branch ? { kind: 'branch', branch, ...p } : null;
    }
    case 'year_branch': {
      const year = int(t.year, 2000, 2099);
      const branch = word(t.branch);
      return year && branch ? { kind: 'year_branch', year, branch, ...p } : null;
    }
    case 'range': {
      const year = int(t.year, 2000, 2099);
      const branch = word(t.branch);
      const from = int(t.from, 0, 99999);
      const to = int(t.to, 0, 99999);
      return program && year && branch && from !== undefined && to !== undefined && from <= to ? { kind: 'range', program, year, branch, from, to } : null;
    }
    default:
      return null;
  }
}

export interface Chosen { id: string; real_name: string; roll_no: string | null }

/** The people a target names. Teachers are always left out; clubs and staff only when chosen. */
export async function resolveTarget(identity: Pool, t: Target): Promise<Chosen[]> {
  const sel = `SELECT id, COALESCE(real_name, display_name) AS real_name, roll_no FROM users WHERE status = 'active'`;
  const students = `AND NOT roles && ARRAY['teacher','club','moderator','admin']`;
  const order = ' ORDER BY roll_no NULLS LAST, id';
  const prog = (x: { program?: string }, i: number) => (x.program ? ` AND roll_program = $${i}` : '');
  const pv = (x: { program?: string }) => (x.program ? [x.program] : []);
  switch (t.kind) {
    case 'person': {
      const { rows } = await identity.query<Chosen & { roles: string[] }>(`SELECT id, COALESCE(real_name, display_name) AS real_name, roll_no, roles FROM users WHERE status = 'active' AND (roll_no = $1 OR email = $1)`, [t.who]);
      return rows.filter((r) => !r.roles.includes('teacher')).map(({ roles: _r, ...c }) => c);
    }
    case 'everyone': {
      const extra: string[] = [];
      if (t.include.includes('club')) extra.push('club');
      if (t.include.includes('staff')) extra.push('moderator', 'admin');
      const { rows } = await identity.query<Chosen>(`${sel} AND (NOT roles && ARRAY['teacher','club','moderator','admin'] OR roles && $1::text[])${order}`, [extra]);
      return rows;
    }
    case 'year':
      return (await identity.query<Chosen>(`${sel} ${students} AND roll_year = $1${prog(t, 2)}${order}`, [t.year, ...pv(t)])).rows;
    case 'branch':
      return (await identity.query<Chosen>(`${sel} ${students} AND roll_branch = $1${prog(t, 2)}${order}`, [t.branch, ...pv(t)])).rows;
    case 'year_branch':
      return (await identity.query<Chosen>(`${sel} ${students} AND roll_year = $1 AND roll_branch = $2${prog(t, 3)}${order}`, [t.year, t.branch, ...pv(t)])).rows;
    case 'range':
      return (await identity.query<Chosen>(`${sel} ${students} AND roll_program = $1 AND roll_year = $2 AND roll_branch = $3 AND roll_number BETWEEN $4 AND $5${order}`, [t.program, t.year, t.branch, t.from, t.to])).rows;
  }
}

/** What the change would do to the tokens right now: give = amount each; take = what is really there; freeze / unfreeze = the balances concerned. */
export async function tokensAffected(ledger: Pool, action: AdminAction, amount: number | undefined, ids: string[]): Promise<number> {
  if (!ids.length) return 0;
  if (action === 'give') return ids.length * (amount ?? 0);
  const { rows } = await ledger.query<{ n: string }>(
    action === 'take'
      ? `SELECT COALESCE(SUM(LEAST($2::bigint, GREATEST(balance - held, 0))), 0) AS n FROM accounts WHERE user_id = ANY($1::uuid[])`
      : `SELECT COALESCE(SUM(balance), 0) AS n FROM accounts WHERE user_id = ANY($1::uuid[])`,
    action === 'take' ? [ids, amount] : [ids],
  );
  return Number(rows[0]!.n);
}

export async function createJob(ledger: Pool, j: { admin: string; action: AdminAction; amount?: number; reason: string; ids: string[] }): Promise<string> {
  const c = await ledger.connect();
  try {
    await c.query('BEGIN');
    const id = (await c.query<{ id: string }>(`INSERT INTO token_jobs (id, admin_id, action, amount, reason, people) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`, [randomUUID(), j.admin, j.action, j.amount ?? null, j.reason, j.ids.length])).rows[0]!.id;
    await c.query(`INSERT INTO token_job_items (job_id, user_id) SELECT $1, UNNEST($2::uuid[])`, [id, j.ids]);
    await c.query('COMMIT');
    return id;
  } catch (e) {
    await c.query('ROLLBACK').catch(() => undefined);
    throw e;
  } finally {
    c.release();
  }
}

const running = new Set<string>();

/** Runs one job to its end. Safe to call twice and after a restart: a person is booked once (their key is made from the job and the person). */
export async function runJob(ledger: Pool, jobId: string): Promise<void> {
  if (running.has(jobId)) return;
  running.add(jobId);
  try {
    const job = (await ledger.query<{ action: AdminAction; amount: number | null; reason: string; state: string }>('SELECT action, amount, reason, state FROM token_jobs WHERE id = $1', [jobId])).rows[0];
    if (!job || job.state === 'done' || job.state === 'failed') return;
    await ledger.query(`UPDATE token_jobs SET state = 'running', updated_at = now() WHERE id = $1`, [jobId]);
    for (;;) {
      const batch = (await ledger.query<{ user_id: string }>('SELECT user_id FROM token_job_items WHERE job_id = $1 AND NOT done ORDER BY user_id LIMIT 50', [jobId])).rows;
      if (!batch.length) break;
      for (const { user_id: userId } of batch) {
        const r = await adminBook(ledger, { action: job.action, ...(job.amount ? { amount: job.amount } : {}), reason: job.reason, userId, key: `job:${jobId}:${userId}` });
        await ledger.query('UPDATE token_job_items SET done = true WHERE job_id = $1 AND user_id = $2', [jobId, userId]);
        await ledger.query('UPDATE token_jobs SET done = done + 1, tokens = tokens + $2, skipped = skipped + $3, updated_at = now() WHERE id = $1', [jobId, r.booked, r.skipped ? 1 : 0]);
      }
    }
    await ledger.query(`UPDATE token_jobs SET state = 'done', updated_at = now() WHERE id = $1`, [jobId]);
  } catch (e) {
    await ledger.query(`UPDATE token_jobs SET state = 'failed', updated_at = now() WHERE id = $1`, [jobId]).catch(() => undefined);
    throw e;
  } finally {
    running.delete(jobId);
  }
}

/** After a restart: every job that was not finished goes on. */
export async function resumeJobs(ledger: Pool, log?: (m: string) => void): Promise<number> {
  const { rows } = await ledger.query<{ id: string }>(`SELECT id FROM token_jobs WHERE state IN ('waiting', 'running') ORDER BY created_at`);
  for (const r of rows) void runJob(ledger, r.id).catch((e) => log?.(`token job ${r.id} failed: ${(e as Error).message}`));
  return rows.length;
}
