import { describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

// deploy/set-address.sh: the one command that moves Crispr One between localhost and its final https address (address = argument, never in a file).
const SCRIPT = path.resolve('deploy/set-address.sh');
function sandbox() {
  const dir = mkdtempSync(path.join(tmpdir(), 'addr-'));
  copyFileSync(SCRIPT, path.join(dir, 'set-address.sh'));
  writeFileSync(path.join(dir, '.env'), "POSTGRES_PASSWORD=secret-one\nOIDC_ISSUER=http://localhost:18080\nMFA_ENCRYPTION_KEY='abc=='\n", { mode: 0o600 });
  const run = (...args: string[]) => spawnSync('bash', [path.join(dir, 'set-address.sh'), ...args], { cwd: dir, env: { ...process.env, NO_RESTART: '1' }, encoding: 'utf8' });
  const env = () => Object.fromEntries(readFileSync(path.join(dir, '.env'), 'utf8').split('\n').filter((l) => l.includes('=')).map((l) => [l.split('=')[0]!, l.split('=').slice(1).join('=')]));
  return { dir, run, env };
}

describe('set-address.sh', () => {
  it('moves issuer, Google redirect, trusted proxy and listening address together, and back', () => {
    const s = sandbox();
    const r = s.run('https://one.example.org/');
    expect(r.status, r.stderr).toBe(0);
    expect(s.env()).toMatchObject({
      OIDC_ISSUER: 'https://one.example.org',
      GOOGLE_REDIRECT_URI: 'https://one.example.org/auth/google/callback',
      TRUST_PROXY: '192.0.2.10',
      BIND_ADDR: '192.0.2.20',
      POSTGRES_PASSWORD: 'secret-one', // nothing else is touched
      MFA_ENCRYPTION_KEY: "'abc=='",
    });
    expect(statSync(path.join(s.dir, '.env')).mode & 0o777).toBe(0o600);
    expect(r.stdout).toContain('https://one.example.org/auth/google/callback'); // the hand steps name the exact redirect for Google
    expect(s.run('--show').stdout).toContain('listens on:  192.0.2.20');
    expect(s.run('--local').status).toBe(0);
    const back = s.env();
    expect(back.OIDC_ISSUER).toBe('http://localhost:18080');
    expect(back).not.toHaveProperty('GOOGLE_REDIRECT_URI');
    expect(back).not.toHaveProperty('TRUST_PROXY');
    expect(back).not.toHaveProperty('BIND_ADDR');
    expect(back.POSTGRES_PASSWORD).toBe('secret-one');
  });

  it('takes any address as the argument (the name is not fixed yet) and refuses things that are not a plain https address', () => {
    const s = sandbox();
    expect(s.run('https://one.example.org').status).toBe(0);
    expect(s.env().OIDC_ISSUER).toBe('https://one.example.org');
    for (const bad of ['http://one.example.org', 'https://localhost:18080', 'https://192.168.1.5', 'https://one.example.org/path', 'https://one example.org', 'one.example.org', '', 'https://192.0.2.20']) {
      const r = s.run(bad);
      expect(r.status, `refused: ${bad}`).not.toBe(0);
    }
    expect(s.env().OIDC_ISSUER).toBe('https://one.example.org'); // the refusals changed nothing
  });

  it('keeps no address in any tracked text', () => {
    const r = spawnSync('git', ['grep', '-n', '-E', 'one\\.crispr\\.(homes|example)', '--', 'deploy/set-address.sh', 'src'], { encoding: 'utf8' });
    expect(r.status, r.stdout).toBe(1); // git grep: 1 = no match
  });
});
