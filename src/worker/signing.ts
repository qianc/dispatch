// Can this worker sign commits in a repo (DISP-282)? Read the git config as a commit there would,
// and sign a test text with the key, as git does, so a missing key or agent shows before a push does.
import { existsSync } from 'node:fs';
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { run } from './workspace.ts';
import type { SigningStatus } from '../shared/types.ts';

export async function signingStatus(cwd: string, repo: string): Promise<SigningStatus> {
  const get = async (key: string) => (await run('git', ['config', '--get', key], cwd, 10_000)).out.trim();
  if (await get('commit.gpgsign') !== 'true') return { repo, ok: false, detail: 'commit.gpgsign is not true' };
  const format = (await get('gpg.format')) || 'openpgp';
  const key = await get('user.signingkey');
  if (!key) return { repo, ok: false, detail: `gpg.format ${format}, but no user.signingkey` };
  const tmp = await mkdtemp(join(tmpdir(), 'dsp-sign-'));
  try {
    const text = join(tmp, 'text');
    await writeFile(text, 'dispatch signing check\n');
    let r;
    if (format === 'ssh') {
      // a literal public key (key::ssh-… or ssh-…) goes in a file; ssh-keygen then signs with the agent
      let file = key.replace(/^~(?=\/)/, homedir());
      if (/^(key::)?(ssh-|ecdsa-|sk-)/.test(key)) {
        file = join(tmp, 'key.pub');
        await writeFile(file, key.replace(/^key::/, '') + '\n');
      }
      r = await run((await get('gpg.ssh.program')) || 'ssh-keygen', ['-Y', 'sign', '-n', 'git', '-f', file, text], cwd, 15_000);
    } else if (format === 'openpgp') {
      r = await run((await get('gpg.program')) || 'gpg', ['--batch', '--yes', '-bsau', key, '-o', join(tmp, 'text.sig'), text], cwd, 15_000);
    } else {
      return { repo, ok: true, detail: `gpg.format ${format}: not tried` };
    }
    if (r.code !== 0) return { repo, ok: false, detail: `${format} key ${key.slice(0, 60)} cannot sign: ${r.out.trim().split('\n').pop()}` };
    return { repo, ok: true, detail: `${format} key ${key.slice(0, 60)}` };
  } catch (e) {
    return { repo, ok: false, detail: (e as Error).message };
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
}

/** Signing per GitHub repo this worker has a clone of (<root>/cache/<owner>/<name>), and '*' outside any repo. */
export async function workerSigning(root: string): Promise<SigningStatus[]> {
  const cache = join(root, 'cache');
  const dirs: [string, string][] = [['*', tmpdir()]];
  if (existsSync(cache)) {
    for (const owner of await readdir(cache, { withFileTypes: true })) {
      // hosted/ and local/ hold repos that are not on GitHub
      if (!owner.isDirectory() || owner.name === 'hosted' || owner.name === 'local') continue;
      for (const name of await readdir(join(cache, owner.name), { withFileTypes: true })) {
        if (name.isDirectory() && existsSync(join(cache, owner.name, name.name, '.git'))) dirs.push([`${owner.name}/${name.name}`, join(cache, owner.name, name.name)]);
      }
    }
  }
  return Promise.all(dirs.map(([repo, dir]) => signingStatus(dir, repo)));
}
