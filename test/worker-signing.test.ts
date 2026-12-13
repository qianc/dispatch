import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { signingStatus } from '../src/worker/signing.ts';

// DISP-282: a worker says per repo whether its git can sign commits there.
describe('signingStatus', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsp-signing-'));
  const git = (...args: string[]) => execFileSync('git', args, { cwd: dir });
  git('init', '-q');
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it('no commit.gpgsign: cannot sign', async () => {
    git('config', 'commit.gpgsign', 'false');
    expect(await signingStatus(dir, 'o/r')).toEqual({ repo: 'o/r', ok: false, detail: 'commit.gpgsign is not true' });
  });

  it('an ssh key that is not there: cannot sign, with ssh-keygen\'s reason', async () => {
    git('config', 'commit.gpgsign', 'true');
    git('config', 'gpg.format', 'ssh');
    git('config', 'user.signingkey', join(dir, 'missing.pub'));
    const s = await signingStatus(dir, 'o/r');
    expect(s.ok).toBe(false);
    expect(s.detail).toContain('cannot sign');
  });

  it('an ssh key on disk signs', async () => {
    execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', join(dir, 'k')]);
    git('config', 'user.signingkey', join(dir, 'k'));
    expect(await signingStatus(dir, 'o/r')).toMatchObject({ ok: true });
  });
});
