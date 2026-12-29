import { describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

// deploy/secrets-fingerprint.sh + deploy/move-check.sh: proof that no secret of the old machine was copied to the new one (MOVE_DAY.txt).
function machine(env: string, files: Record<string, string> = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), 'mv-'));
  for (const s of ['secrets-fingerprint.sh', 'move-check.sh']) copyFileSync(path.resolve('deploy', s), path.join(dir, s));
  writeFileSync(path.join(dir, '.env'), env);
  mkdirSync(path.join(dir, 'secrets'));
  for (const [n, v] of Object.entries(files)) writeFileSync(path.join(dir, 'secrets', n), v + '\n');
  return dir;
}
const run = (dir: string, script: string, ...args: string[]) => spawnSync('bash', [path.join(dir, script), ...args], { cwd: dir, encoding: 'utf8' });

describe('moving to a new machine: nothing secret may travel', () => {
  const OLD = `POSTGRES_PASSWORD=oldpassword-aaaaaaaaaaaaaaaa\nMFA_ENCRYPTION_KEY='oldmfakey-bbbbbbbbbbbbbbbbbbbbbbbbbbbb'\nOIDC_JWKS={"keys":[{"d":"oldprivate"}]}\nSMTP_HOST=smtp.gmail.com\nOIDC_ISSUER=http://localhost:18080\nGOOGLE_CLIENT_ID=old-client.apps.example\n`;

  it('the fingerprint holds names and short hashes, never a value, and skips plain settings', () => {
    const old = machine(OLD, { 'authbahn-ledger.secret': 'oldledgersecret-cccccccccccc' });
    const r = run(old, 'secrets-fingerprint.sh');
    expect(r.status, r.stderr).toBe(0);
    const names = r.stdout.trim().split('\n').map((l) => l.split(' ')[0]);
    expect(names).toEqual(['POSTGRES_PASSWORD', 'MFA_ENCRYPTION_KEY', 'OIDC_JWKS', 'GOOGLE_CLIENT_ID', 'file:authbahn-ledger.secret']);
    for (const bad of ['oldpassword', 'oldmfakey', 'oldprivate', 'oldledgersecret', 'smtp.gmail.com']) expect(r.stdout).not.toContain(bad);
    for (const l of r.stdout.trim().split('\n')) expect(l.split(' ')[1]).toMatch(/^[0-9a-f]{16}$/);
  });

  it('PASSES for a machine with all-new secrets (same plain settings are fine)', () => {
    const old = machine(OLD, { 'authbahn-ledger.secret': 'oldledgersecret-cccccccccccc' });
    const fp = path.join(old, 'fp.txt');
    writeFileSync(fp, run(old, 'secrets-fingerprint.sh').stdout);
    const fresh = machine(`POSTGRES_PASSWORD=brandnew-1111111111111111\nMFA_ENCRYPTION_KEY=newkey-2222222222222222222222222222\nOIDC_JWKS={"keys":[{"d":"newprivate"}]}\nSMTP_HOST=smtp.gmail.com\nGOOGLE_CLIENT_ID=new-client.apps.example\n`, { 'authbahn-ledger.secret': 'newledger-dddddddddddd' });
    const r = run(fresh, 'move-check.sh', fp);
    expect(r.status, r.stdout).toBe(0);
    expect(r.stdout).toContain('PASS');
  });

  it('FAILS, naming the setting, when a value is copied, even under another name or inside a file', () => {
    const old = machine(OLD, { 'authbahn-ledger.secret': 'oldledgersecret-cccccccccccc' });
    const fp = path.join(old, 'fp.txt');
    writeFileSync(fp, run(old, 'secrets-fingerprint.sh').stdout);
    const copied = machine(`POSTGRES_PASSWORD=oldpassword-aaaaaaaaaaaaaaaa\nLEDGER_APP_PASSWORD=oldmfakey-bbbbbbbbbbbbbbbbbbbbbbbbbbbb\n`, { 'rental-service.secret': 'oldledgersecret-cccccccccccc' });
    const r = run(copied, 'move-check.sh', fp);
    expect(r.status).toBe(1);
    expect(r.stdout).toContain('FAIL  POSTGRES_PASSWORD here is the same value as POSTGRES_PASSWORD');
    expect(r.stdout).toContain('FAIL  LEDGER_APP_PASSWORD here is the same value as MFA_ENCRYPTION_KEY'); // renamed, still caught
    expect(r.stdout).toContain('file:rental-service.secret');
    expect(r.stdout).not.toContain('oldpassword'); // names only
  });

  it('refuses to pass an empty machine or a missing file', () => {
    const old = machine(OLD);
    const fp = path.join(old, 'fp.txt');
    writeFileSync(fp, run(old, 'secrets-fingerprint.sh').stdout);
    expect(run(machine('SMTP_HOST=x\n'), 'move-check.sh', fp).status).toBe(1);
    expect(run(machine(OLD), 'move-check.sh', '/nonexistent').status).toBe(2);
  });
});
