import type { Pool } from 'pg';
import { write } from './ledger/ledger.js';

// DEV ONLY (DEV_SEED=1): one dummy user per category, with a little token history written through the real ledger rules.
export const DEV_USERS = [
  { id: '00000000-0000-4000-8000-000000000001', name: 'Aarav Student', email: 'student@dev.example.test', roles: ['student'] },
  { id: '00000000-0000-4000-8000-000000000002', name: 'Tara Teacher', email: 'teacher@dev.example.test', roles: ['teacher'] },
  { id: '00000000-0000-4000-8000-000000000003', name: 'Mira Moderator', email: 'moderator@dev.example.test', roles: ['moderator'] },
] as const;

export async function seedDevData(identity: Pool, ledger: Pool): Promise<void> {
  for (const u of DEV_USERS) {
    await identity.query(
      `INSERT INTO users (id, display_name, email, roles) VALUES ($1,$2,$3,$4) ON CONFLICT (id) DO NOTHING`,
      [u.id, u.name, u.email, u.roles],
    );
  }
  // Idempotency keys make re-seeding a no-op.
  const earn = (n: number, user: string, client: string, reason: string, i: number) =>
    write(ledger, { client, idempotencyKey: `seed-${n}-${i}`, kind: 'earn', userId: user, reason, reference: `seed-${i}` });
  const [student,, moderator] = DEV_USERS;
  for (let i = 0; i < 4; i++) await earn(1, student.id, 'content-portal', 'upload_approved', i);
  await earn(1, student.id, 'authbahn', 'site_report_accepted', 9);
  await write(ledger, { client: 'authbahn', idempotencyKey: 'seed-1-spend', kind: 'spend', userId: student.id, reason: 'session_extension', quantity: 2 });
  // (teachers are outside the token system: no ledger history for them)
  await earn(3, moderator.id, 'content-portal', 'upload_approved', 0);
}
