// DISP-317: Dispatch writes a plan's documents to a branch, with no agent: real git, all three kinds of repo.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { Repo } from '../src/shared/types.ts';
import { serverAppUrl } from '../src/worker/config.ts';
import { Workspaces } from '../src/worker/workspace.ts';
import { DEFAULT_RUN_OPTIONS } from '../src/shared/types.ts';
import { startServer, startWorker, stopWorker, waitFor, OWNER } from './helpers.ts';
import { fakeWorker, git, planLink, planned, repo, seedRepo } from './plan-helpers.ts';

const AS = { GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com' };
const BRANCH = 'dispatch/aa-9-shared-sign-in';
const FOLDER = 'docs/plans/2026-03-14-shared-sign-in';
const file = (path: string, text: string) => ({ path, data: Buffer.from(text).toString('base64') });
const MINE = ['README.md', 'pages/sign-in.html'];
const FILES = [file('README.md', '# Shared sign-in\n'), file('pages/sign-in.html', '<p>one</p>\n')];

/** One repo of a kind, a worker's workspaces for it, and where the reviewer reads its branch. */
interface Place { ws: Workspaces; repo: Repo; git: (...a: string[]) => string; close?: () => Promise<unknown> }

function local(files: Record<string, string> = { 'a.txt': 'one\n' }, extra: Partial<Repo> = {}): Place {
  const { dir } = seedRepo(files);
  return {
    ws: new Workspaces(mkdtempSync(join(tmpdir(), 'dsp-docs-ws-')), 'https://example.com', () => AS),
    repo: repo(1, 'app', { github_owner: 'local', local_path: dir, ...extra }), git: (...a) => git(dir, ...a),
  };
}

function github(seed: (dir: string) => void = () => {}): Place {
  const base = mkdtempSync(join(tmpdir(), 'dsp-docs-gh-'));
  const { dir } = seedRepo({ 'a.txt': 'one\n' });
  seed(dir);
  git(base, 'clone', '-q', '--bare', dir, join(base, 'acme', 'app.git'));
  return { ws: new Workspaces(mkdtempSync(join(tmpdir(), 'dsp-docs-ws-')), base, () => AS), repo: repo(1, 'app'), git: (...a) => git(join(base, 'acme', 'app.git'), ...a) };
}

async function hosted(): Promise<Place> {
  const s = await startServer({ DATA_DIR: mkdtempSync(join(tmpdir(), 'dsp-docs-data-')) });
  const p = s.ctx.store.createProject({ key: 'HW', name: 'Hosted', description: '', default_force_plan: false, importance_scale: ['a', 'b', 'c', 'd'], effort_scale: ['S'] });
  const r = s.ctx.store.addRepo(p.id, { github_owner: 'hosted', github_name: 'app', default_branch: 'main', check_command: null, kind: 'hosted' });
  await s.ctx.hosted.importFrom(r, seedRepo({ 'a.txt': 'one\n' }).dir, {});
  const { secret } = s.ctx.workers.create('linux', '', OWNER);
  const ws = new Workspaces(mkdtempSync(join(tmpdir(), 'dsp-docs-ws-')), 'https://example.com', () => AS, { base: `${serverAppUrl(`ws://127.0.0.1:${s.port}/worker`)}/git`, token: secret });
  return { ws, repo: r, git: (...a) => git(s.ctx.hosted.dir(r), ...a), close: () => s.app.close() };
}

type Extra = Partial<Parameters<Workspaces['commitDocs']>[0]>;
/** `replaces`: what these tests have written before is what Dispatch says it wrote */
const write = (p: Place, extra: Extra = {}) =>
  p.ws.commitDocs({ spec: { session_id: 9, branch: BRANCH, project_key: 'AA' }, repo: p.repo, folder: FOLDER, files: FILES, message: 'Plan: Shared sign-in', ...extra });
const paths = (p: Place, ref = BRANCH) => p.git('ls-tree', '-r', '--name-only', ref).split('\n');
const commits = (p: Place, ref = BRANCH) => Number(p.git('rev-list', '--count', ref));

let open: Place | null = null;
afterEach(async () => { await open?.close?.(); open = null; });

describe.each([['GitHub', () => github()], ['local', () => local()], ['local, in a clone', () => local(undefined, { worktree_from: 'clone' })], ['hosted', hosted]] as const)('documents on a branch of a %s repo', (_name, make) => {
  it('writes the files there and nowhere else, once', async () => {
    const p = (open = await make());
    const main = p.git('rev-parse', 'main');
    const { sha } = await write(p);
    expect(sha).toBe(p.git('rev-parse', BRANCH));
    expect(paths(p)).toEqual(['a.txt', `${FOLDER}/README.md`, `${FOLDER}/pages/sign-in.html`]);
    expect(p.git('show', `${BRANCH}:${FOLDER}/README.md`)).toBe('# Shared sign-in');
    expect(p.git('log', '-1', '--format=%s', BRANCH)).toBe('Plan: Shared sign-in');
    expect(p.git('rev-parse', 'main')).toBe(main);
    expect(paths(p, 'main')).toEqual(['a.txt']);
    // the same again: nothing new, and where it is
    expect(await write(p)).toMatchObject({ sha: null, head: sha });
    expect(commits(p)).toBe(2);
  });

  it('a changed plan adds one commit, and drops the file that is gone', async () => {
    const p = (open = await make());
    await write(p);
    const { sha } = await write(p, { files: [file('README.md', '# Two\n')], replaces: MINE });
    expect(sha).toBe(p.git('rev-parse', BRANCH));
    expect(commits(p)).toBe(3);
    expect(paths(p)).toEqual(['a.txt', `${FOLDER}/README.md`]);
  });

  it('several calls make one set', async () => {
    const p = (open = await make());
    const calls: Extra[] = [{ files: [FILES[0]], replaces: ['README.md'] }, { files: [FILES[1]], replaces: ['pages/sign-in.html'] }];
    for (const c of calls) expect((await write(p, c)).sha).toBeTruthy();
    expect(paths(p)).toEqual(['a.txt', `${FOLDER}/README.md`, `${FOLDER}/pages/sign-in.html`]);
    for (const c of calls) expect(await write(p, c)).toMatchObject({ sha: null });
  });
});

// DISP-328: an update never writes over what somebody changed by hand, unless the owner chose that.
describe.each([['GitHub', () => github()], ['local', () => local()], ['hosted', hosted]] as const)('a document that was changed by hand in a %s repo', (_name, make) => {
  /** the owner commits this text on a branch */
  const byHand = (p: Place, ref: string, text: string | null) => {
    const blob = join(mkdtempSync(join(tmpdir(), 'dsp-docs-hand-')), 'x');
    writeFileSync(blob, text ?? '');
    const env = { ...process.env, ...AS, GIT_INDEX_FILE: `${blob}.index` };
    const g = (...a: string[]) => execFileSync('git', ['-C', p.git('rev-parse', '--absolute-git-dir'), ...a], { env }).toString().trim();
    g('read-tree', ref);
    if (text === null) execFileSync('git', ['-C', p.git('rev-parse', '--absolute-git-dir'), 'update-index', '--index-info'], { env, input: `0 ${'0'.repeat(40)}\t${FOLDER}/README.md\n` });
    else g('update-index', '--add', '--cacheinfo', `100644,${g('hash-object', '-w', blob)},${FOLDER}/README.md`);
    g('update-ref', `refs/heads/${ref}`, g('commit-tree', g('write-tree'), '-p', ref, '-m', 'mine'));
  };
  const id = (text: string) => createHash('sha1').update(`blob ${text.length}\0${text}`).digest('hex');
  const NEXT: Extra = { spec: { session_id: 10, branch: `${BRANCH}-2`, project_key: 'AA' }, files: [file('README.md', '# Two\n'), FILES[1]], replaces: MINE };
  const merged = async (p: Place) => {
    const { blobs } = await write(p);
    p.git('update-ref', 'refs/heads/main', BRANCH);
    return Object.fromEntries(Object.entries(blobs!).map(([path, blob]) => [path, [blob]]));
  };

  it('on the default branch: nothing is written, and the answer has the change', async () => {
    const p = (open = await make());
    const wrote = await merged(p);
    expect(Object.keys(wrote).sort()).toEqual(MINE);
    byHand(p, 'main', '# Shared sign-in\nMy own line\n');
    const answer = await write(p, { ...NEXT, wrote });
    expect(answer).toMatchObject({ sha: null, edited: [{ path: 'README.md', diff: expect.stringMatching(/^@@[^]*\+My own line/) }] });
    expect(answer.edited).toHaveLength(1);
    expect(p.git('show', `main:${FOLDER}/README.md`)).toContain('My own line');
    // the owner said that this one may go: only this one
    const seen = { ...wrote, 'README.md': [...wrote['README.md'], answer.edited![0].blob] };
    byHand(p, 'main', '# Shared sign-in\nMy own line, and more\n');
    expect((await write(p, { ...NEXT, wrote: seen })).edited).toMatchObject([{ path: 'README.md', diff: expect.stringContaining('+My own line, and more') }]);
    byHand(p, 'main', '# Shared sign-in\nMy own line\n');
    expect((await write(p, { ...NEXT, wrote: seen })).sha).toBeTruthy();
    expect(p.git('show', `${BRANCH}-2:${FOLDER}/README.md`)).toBe('# Two');
  });

  it('also one that is taken away; one that is as Dispatch left it goes', async () => {
    const p = (open = await make());
    const wrote = await merged(p);
    byHand(p, 'main', 'mine\n');
    expect((await write(p, { ...NEXT, files: [FILES[1]], wrote })).edited).toMatchObject([{ path: 'README.md' }]);
    expect((await write(p, { ...NEXT, spec: { session_id: 11, branch: `${BRANCH}-3`, project_key: 'AA' }, files: [], replaces: ['pages/sign-in.html'], wrote: { 'pages/sign-in.html': wrote['pages/sign-in.html'] } })).edited).toBeUndefined();
    expect(paths(p, `${BRANCH}-3`)).toEqual(['a.txt', `${FOLDER}/README.md`]);
  });

  it('deleted: it is written again; another file in its place stops', async () => {
    const p = (open = await make());
    const wrote = await merged(p);
    byHand(p, 'main', null);
    expect(await write(p, { ...NEXT, wrote })).toMatchObject({ sha: expect.any(String), blobs: { 'README.md': id('# Two\n') } });
    byHand(p, 'main', 'Something else\n');
    expect((await write(p, { ...NEXT, spec: { session_id: 12, branch: `${BRANCH}-4`, project_key: 'AA' }, files: [file('README.md', '# Three\n'), FILES[1]], wrote })).edited).toMatchObject([{ path: 'README.md' }]);
  });

  it('changed to what is written now, or not at all: nothing stops', async () => {
    const p = (open = await make());
    const wrote = await merged(p);
    byHand(p, 'main', '# Two\n');
    expect((await write(p, { ...NEXT, wrote })).edited).toBeUndefined();
  });

  it('on the branch that is still in review', async () => {
    const p = (open = await make());
    const { blobs } = await write(p);
    const wrote = Object.fromEntries(Object.entries(blobs!).map(([path, blob]) => [path, [blob]]));
    // its own write whose answer was lost is not somebody's: the server kept what it was about to write
    wrote['README.md'].push(id('# One and a half\n'), id('# Two\n'));
    await write(p, { files: [file('README.md', '# One and a half\n'), FILES[1]], replaces: MINE, wrote });
    expect((await write(p, { files: [file('README.md', '# Two\n'), FILES[1]], replaces: MINE, wrote })).sha).toBeTruthy();
    if (_name === 'local') return; // its branch is checked out in the workspace: changed there, below
    byHand(p, BRANCH, 'mine\n');
    expect((await write(p, { files: [file('README.md', '# Three\n'), FILES[1]], replaces: MINE, wrote })).edited).toMatchObject([{ path: 'README.md' }]);
    expect(p.git('show', `${BRANCH}:${FOLDER}/README.md`)).toBe('mine');
  });

  it('written before the versions were kept: the last commit that Dispatch wrote tells; without that one the owner is asked', async () => {
    const p = (open = await make());
    await merged(p);
    const wrote_at = p.git('rev-parse', BRANCH);
    const none = Object.fromEntries(MINE.map((f) => [f, []]));
    byHand(p, 'main', 'mine\n');
    const { edited } = await write(p, { ...NEXT, wrote: none, wrote_at });
    expect(edited).toMatchObject([{ path: 'README.md', diff: expect.stringMatching(/-# Shared sign-in\n\+mine/) }]);
    expect((await write(p, { ...NEXT, wrote: none, wrote_at: 'f'.repeat(40) })).edited).toMatchObject([{ path: 'README.md', diff: expect.not.stringContaining('\n-') }]);
    byHand(p, 'main', '# Shared sign-in\n');
    expect(await write(p, { ...NEXT, wrote: none, wrote_at })).toMatchObject({ sha: expect.any(String), blobs: { 'README.md': id('# Two\n') } });
  });

  it('the last commit can be on another branch; an option in its place is refused', async () => {
    const p = (open = await make());
    await merged(p);
    const none = Object.fromEntries(MINE.map((f) => [f, []]));
    p.git('branch', 'other', 'main');
    byHand(p, 'other', 'Elsewhere\n');
    byHand(p, 'main', 'Elsewhere\n');
    expect(await write(p, { ...NEXT, wrote: none, wrote_at: p.git('rev-parse', 'other') })).toMatchObject({ sha: expect.any(String) });
    await expect(write(p, { ...NEXT, wrote: none, wrote_at: '--upload-pack=touch x' })).rejects.toThrow('no commit id');
  });

  it('in a file that another call is for: nothing of the set is written', async () => {
    const p = (open = await make());
    const wrote = await merged(p);
    byHand(p, 'main', 'mine\n');
    const answer = await write(p, { ...NEXT, files: [file('pages/sign-in.html', '<p>two</p>\n')], replaces: ['pages/sign-in.html'], wrote });
    expect(answer).toMatchObject({ sha: null, edited: [{ path: 'README.md' }] });
    // a GitHub repo and a hosted one have not even the branch
    expect(['', p.git('rev-parse', 'main')]).toContain(p.git('for-each-ref', '--format=%(objectname)', `refs/heads/${BRANCH}-2`));
  });
});

// DISP-335: somebody amends or rebases the branch of an open review, and pushes it with force
describe.each([['GitHub', () => github()], ['hosted', hosted], ['local, in a clone', () => local(undefined, { worktree_from: 'clone' })]] as const)('the branch of an open review that was rewritten in a %s repo', (_name, make) => {
  const kept = (blobs: Record<string, string>) => Object.fromEntries(Object.entries(blobs).map(([path, blob]) => [path, [blob]]));
  const NEXT: Extra = { files: [file('README.md', '# Two\n'), FILES[1]], replaces: MINE };
  /** the branch is one new commit on `onto`, with this text in the document */
  const rewrite = (p: Place, text: string, onto = 'main') => {
    const dir = mkdtempSync(join(tmpdir(), 'dsp-docs-rewrite-'));
    git(dir, 'clone', '-q', p.git('rev-parse', '--absolute-git-dir'), 'x');
    const x = (...a: string[]) => git(join(dir, 'x'), ...a);
    x('checkout', '-q', '-B', 'mine', `origin/${onto}`);
    x('checkout', '-q', `origin/${BRANCH}`, '--', FOLDER);
    writeFileSync(join(dir, 'x', FOLDER, 'README.md'), text);
    x('add', '-A');
    x('commit', '-qm', 'Rewritten');
    p.git('fetch', '-q', join(dir, 'x'), `+mine:refs/heads/${BRANCH}`);
    return p.git('rev-parse', BRANCH);
  };

  it('only its history: the update goes on from there', async () => {
    const p = (open = await make());
    const { blobs } = await write(p);
    p.git('branch', 'newer', p.git('commit-tree', 'main^{tree}', '-p', 'main', '-m', 'newer'));
    const at = rewrite(p, '# Shared sign-in\n', 'newer');
    const { sha } = await write(p, { ...NEXT, wrote: kept(blobs!) });
    expect(sha).toBe(p.git('rev-parse', BRANCH));
    expect(p.git('rev-parse', `${BRANCH}^`)).toBe(at);
    expect(p.git('show', `${BRANCH}:${FOLDER}/README.md`)).toBe('# Two');
  });

  it('with a change in a document: the owner is asked, and it goes on when they gave it up', async () => {
    const p = (open = await make());
    const { blobs } = await write(p);
    const at = rewrite(p, '# Mine\n');
    const wrote = kept(blobs!);
    const { edited } = await write(p, { ...NEXT, wrote });
    expect(edited).toMatchObject([{ path: 'README.md', diff: expect.stringContaining('+# Mine') }]);
    expect(p.git('rev-parse', BRANCH)).toBe(at);
    wrote['README.md'].push(edited![0].blob);
    expect((await write(p, { ...NEXT, wrote })).sha).toBe(p.git('rev-parse', BRANCH));
    expect(p.git('rev-parse', `${BRANCH}^`)).toBe(at);
  });

  it.each([['another file', 'b.txt'], ['a document', `${FOLDER}/README.md`]])('while the checkout has a change of %s that is not there: it stops, and nothing is lost', async (_n, path) => {
    const p = (open = await make());
    const { blobs } = await write(p);
    const wt = p.ws.repoDir(9, p.repo);
    writeFileSync(join(wt, path), 'only here\n');
    git(wt, 'add', '-A');
    git(wt, 'commit', '-qm', 'Only here');
    const head = git(wt, 'rev-parse', 'HEAD');
    const at = rewrite(p, '# Shared sign-in\n');
    await expect(write(p, { ...NEXT, wrote: kept(blobs!) })).rejects.toThrow(`was rewritten in app since, and the checkout here has changes that are not in it: ${path}. Merge or close that review`);
    expect([git(wt, 'rev-parse', 'HEAD'), p.git('rev-parse', BRANCH)]).toEqual([head, at]);
  });

  it('while a document is being changed in the checkout: it stops, and that stays', async () => {
    const p = (open = await make());
    const { blobs } = await write(p);
    const at = join(p.ws.repoDir(9, p.repo), FOLDER, 'README.md');
    writeFileSync(at, 'not committed\n');
    rewrite(p, '# Mine\n');
    await expect(write(p, { ...NEXT, wrote: kept(blobs!) })).rejects.toThrow('was rewritten in app since');
    expect(readFileSync(at, 'utf8')).toBe('not committed\n');
  });
});

describe('in a review that is open, in its workspace (DISP-328)', () => {
  const NEXT: Extra = { files: [file('README.md', '# Two\n'), FILES[1]], replaces: MINE };
  const kept = (blobs: Record<string, string>) => Object.fromEntries(Object.entries(blobs).map(([path, blob]) => [path, [blob]]));

  it.each([['*.md text eol=crlf', '# One\n'], ['* text=auto', '# One\r\n'], ['*.md text eol=lf', '# One\r\n']])('line endings that git changes are nobody\'s change: %s, %j', async (attributes, text) => {
    const p = local({ 'a.txt': 'one\n', '.gitattributes': `${attributes}\n` });
    const first = await write(p, { files: [file('README.md', text), FILES[1]] });
    expect(await write(p, { ...NEXT, wrote: kept(first.blobs!) })).toMatchObject({ sha: expect.any(String), blobs: expect.any(Object) });
    // and a real one is seen there
    writeFileSync(join(p.ws.repoDir(9, p.repo), FOLDER, 'README.md'), 'mine\r\n');
    expect((await write(p, { ...NEXT, files: [file('README.md', '# Three\n'), FILES[1]], wrote: kept(first.blobs!) })).edited).toMatchObject([{ path: 'README.md' }]);
  });

  it.each([['with a message like that of Dispatch', ['commit', '-qam', 'Plan: fix a typo']], ['put into the commit of Dispatch', ['commit', '-qa', '--amend', '--no-edit']]])('a change by hand %s is by hand', async (_n, commit) => {
    const p = local();
    const { blobs } = await write(p);
    const wt = p.ws.repoDir(9, p.repo);
    writeFileSync(join(wt, FOLDER, 'README.md'), 'mine\n');
    git(wt, ...commit);
    expect((await write(p, { ...NEXT, wrote: kept(blobs!) })).edited).toMatchObject([{ path: 'README.md', diff: expect.stringContaining('+mine') }]);
    // also when the answer to the first write was lost, so that the server does not know that the files are there
    await expect(write(p, { ...NEXT, replaces: [], wrote: kept(blobs!) })).rejects.toThrow('README.md in app is there already');
  });
});

it('a change in the workspace that nobody committed is by hand too (DISP-328)', async () => {
  const p = local();
  const { blobs } = await write(p);
  const wt = p.ws.repoDir(9, p.repo);
  writeFileSync(join(wt, FOLDER, 'README.md'), 'mine, not committed\n');
  const { edited } = await write(p, { files: [file('README.md', '# Two\n'), FILES[1]], replaces: MINE, wrote: Object.fromEntries(Object.entries(blobs!).map(([path, blob]) => [path, [blob]])) });
  expect(edited).toMatchObject([{ path: 'README.md', diff: expect.stringContaining('+mine, not committed') }]);
  expect(readFileSync(join(wt, FOLDER, 'README.md'), 'utf8')).toBe('mine, not committed\n');
});

describe('what a document may not do', () => {
  it.each(['../x', '/x', '.git/x', 'a/../../x', 'a/.git/hooks/x', '.GIT/config', 'a//b', '.', '', 'a\\b', 'a\nb', ' a'])('refuses the path %j, in a file, the folder and what it replaces', async (path) => {
    const p = local();
    await expect(write(p, { files: [file(path, 'x')] })).rejects.toThrow(/path/);
    await expect(write(p, { folder: path })).rejects.toThrow(/path/);
    await expect(write(p, { replaces: [path] })).rejects.toThrow(/path/);
    expect(p.git('branch', '--list', BRANCH)).toBe('');
  });

  it('refuses the same file twice', async () => {
    await expect(write(local(), { files: [FILES[0], FILES[0]] })).rejects.toThrow(/twice/);
  });

  it.each([['the folder', 'docs/plans/2026-03-14-shared-sign-in'], ['a folder above it', 'docs']])('refuses when %s is a link in the repo', async (_n, link) => {
    const outside = mkdtempSync(join(tmpdir(), 'dsp-docs-out-'));
    writeFileSync(join(outside, 'mine.txt'), 'mine');
    const p = github((dir) => {
      mkdirSync(join(dir, link, '..'), { recursive: true });
      symlinkSync(outside, join(dir, link));
      git(dir, 'add', '.');
      git(dir, 'commit', '-q', '-m', 'link');
    });
    await expect(write(p)).rejects.toThrow(/is a link/);
    expect(existsSync(join(outside, 'README.md'))).toBe(false);
    expect(readFileSync(join(outside, 'mine.txt'), 'utf8')).toBe('mine');
    expect(p.git('branch', '--list', BRANCH)).toBe('');
  });

  it('never writes through a link inside the folder', async () => {
    const outside = mkdtempSync(join(tmpdir(), 'dsp-docs-out-'));
    const p = github((dir) => {
      mkdirSync(join(dir, FOLDER), { recursive: true });
      symlinkSync(outside, join(dir, FOLDER, 'pages'));
      git(dir, 'add', '.');
      git(dir, 'commit', '-q', '-m', 'link');
    });
    await expect(write(p, { replaces: MINE })).rejects.toThrow(/pages in app is a link/);
    expect(existsSync(join(outside, 'sign-in.html'))).toBe(false);
  });

  it('keeps what is in the folder and not from Dispatch, and never writes over it', async () => {
    const p = github((dir) => {
      mkdirSync(join(dir, 'docs'));
      writeFileSync(join(dir, 'docs', 'README.md'), 'the docs of the repo\n');
      writeFileSync(join(dir, 'docs', 'use.md'), 'how to use it\n');
      git(dir, 'add', '.');
      git(dir, 'commit', '-q', '-m', 'docs');
    });
    await expect(write(p, { folder: 'docs' })).rejects.toThrow('docs/README.md in app is there already, and Dispatch has no record of writing it. Ask Claude for another folder for the documents.');
    expect(p.git('branch', '--list', BRANCH)).toBe('');
    await write(p, { folder: 'docs', files: [file('plan.md', '# Plan\n')] });
    await write(p, { folder: 'docs', files: [file('plan-2.md', '# Plan\n')], replaces: ['plan.md'] });
    expect(paths(p)).toEqual(['a.txt', 'docs/README.md', 'docs/plan-2.md', 'docs/use.md']);
  });

  it('a file that somebody else committed on the branch stays; what a call left that was cut off does not', async () => {
    const p = local();
    await write(p, { files: [FILES[0]] });
    const wt = p.ws.repoDir(9, p.repo);
    mkdirSync(join(wt, FOLDER, 'pages'));
    writeFileSync(join(wt, FOLDER, 'pages', 'sign-in.html'), 'half of i');
    // a worker that stopped between writing and committing leaves this
    await write(p, { replaces: ['README.md'] });
    expect(p.git('show', `${BRANCH}:${FOLDER}/pages/sign-in.html`)).toBe('<p>one</p>');
    writeFileSync(join(wt, FOLDER, 'mine.html'), 'mine\n');
    git(wt, 'add', '.');
    git(wt, 'commit', '-q', '-m', 'mine');
    await expect(write(p, { files: [file('mine.html', 'x')] })).rejects.toThrow(/mine\.html in app is there already/);
    expect(p.git('show', `${BRANCH}:${FOLDER}/mine.html`)).toBe('mine');
    // an agent worked here since: what is not committed is not Dispatch's either
    await p.ws.prepare({ session_id: 9, kind: 'work', branch: BRANCH, repos: [p.repo], github: undefined }, []);
    writeFileSync(join(wt, FOLDER, 'new.html'), 'not committed\n');
    await write(p, { files: [file('new.html', 'x')] }).then(() => { throw new Error('it was written over'); }, (e: Error) => expect(e.message).toMatch(/new\.html in app is there already/));
  });

  it('offers another folder only while the plan may still choose one', async () => {
    const p = local();
    writeFileSync(join(p.repo.local_path!, 'mine.html'), 'mine\n');
    p.git('add', '.');
    p.git('commit', '-q', '-m', 'mine');
    const page = { folder: '.dispatch', files: [file('README.md', 'x'), file('mine.html', 'x')] };
    mkdirSync(join(p.repo.local_path!, '.dispatch'));
    p.git('mv', 'mine.html', '.dispatch/mine.html');
    p.git('commit', '-q', '-m', 'moved');
    const said = '.dispatch/mine.html in app is there already, and Dispatch has no record of writing it. Ask Claude for ';
    await expect(write(p, page)).rejects.toThrow(`${said}another path for the page, or another folder for the documents.`);
    await expect(write(p, { ...page, fixed: true })).rejects.toThrow(`${said}another path for the page.`);
  });

  it('refuses a folder that is a file in the repo, and a file that is a folder, by their path there', async () => {
    const p = local();
    await expect(write(p, { folder: 'a.txt' })).rejects.toThrow(/^a\.txt in app is a file, so the documents cannot go in it\. Ask Claude for another folder for the documents\.$/);
    await expect(write(p, { folder: 'a.txt/plan' })).rejects.toThrow(/^a\.txt in app is a file/);
    mkdirSync(join(p.repo.local_path!, 'docs', 'README.md'), { recursive: true });
    writeFileSync(join(p.repo.local_path!, 'docs', 'README.md', 'x'), 'x');
    writeFileSync(join(p.repo.local_path!, 'docs', 'pages'), 'x');
    p.git('add', '.');
    p.git('commit', '-q', '-m', 'odd');
    const q = { ws: new Workspaces(mkdtempSync(join(tmpdir(), 'dsp-docs-ws-')), 'https://example.com', () => AS), repo: p.repo, git: p.git };
    const at = (extra: Extra) => write(q, { spec: { session_id: 10, branch: `${BRANCH}-2`, project_key: 'AA' }, folder: 'docs', ...extra });
    await expect(at({})).rejects.toThrow(/^docs\/README\.md in app is a folder, so the document cannot be written there\. Ask Claude for another folder/);
    await expect(at({ files: [FILES[1]], fixed: true })).rejects.toThrow(/^docs\/pages in app is a file, so the documents cannot go in it\. Ask Claude for another path for the page\.$/);
  });

  it('refuses a commit with something else in it, and keeps that where it was', async () => {
    const p = local();
    await write(p);
    const wt = p.ws.repoDir(9, p.repo);
    writeFileSync(join(wt, 'a.txt'), 'an agent was here\n');
    git(wt, 'add', 'a.txt');
    await expect(write(p, { files: [file('README.md', 'x')], replaces: MINE })).rejects.toThrow(/a\.txt/);
    expect(commits(p)).toBe(2);
    expect(git(wt, 'diff', '--cached', '--name-only')).toBe('a.txt');
    expect(readFileSync(join(wt, FOLDER, 'README.md'), 'utf8')).toBe('# Shared sign-in\n');
  });

  it('refuses a checkout that is on another branch', async () => {
    const p = local();
    await write(p);
    git(p.ws.repoDir(9, p.repo), 'checkout', '-q', '-b', 'other');
    await expect(write(p, { files: [file('README.md', 'x')], replaces: MINE })).rejects.toThrow(/not on/);
    expect(commits(p)).toBe(2);
  });

  it('a hook of the repo that adds another file: no commit stays', async () => {
    const p = local();
    const hook = p.git('rev-parse', '--git-path', 'hooks/pre-commit');
    writeFileSync(join(p.repo.local_path!, hook), '#!/bin/sh\necho x > made.txt\ngit add made.txt\n', { mode: 0o755 });
    await expect(write(p)).rejects.toThrow(/made\.txt/);
    expect(commits(p)).toBe(1);
    expect(existsSync(join(p.ws.repoDir(9, p.repo), FOLDER, 'README.md'))).toBe(false);
  });
});

describe('the owner\'s things', () => {
  it('does not change a dirty checkout of the owner', async () => {
    const p = local();
    const dir = p.repo.local_path!;
    writeFileSync(join(dir, 'a.txt'), 'my edit\n');
    writeFileSync(join(dir, 'b.txt'), 'new\n');
    await write(p);
    expect(git(dir, 'status', '--porcelain').split('\n').map((l) => l.trim())).toEqual(['M a.txt', '?? b.txt']);
    expect(git(dir, 'branch', '--show-current')).toBe('main');
    expect(paths(p)).not.toContain('b.txt');
  });

  it('writes documents that the repo ignores', async () => {
    const p = local({ '.gitignore': 'docs/\n' });
    // and says so, each time
    expect(await write(p)).toMatchObject({ sha: expect.any(String), ignored: true });
    expect(await write(p)).toMatchObject({ sha: null, ignored: true });
    expect(paths(p)).toContain(`${FOLDER}/README.md`);
  });

  it('goes on from a commit that the owner made on the branch on GitHub', async () => {
    const p = github();
    await write(p);
    const mine = mkdtempSync(join(tmpdir(), 'dsp-docs-mine-'));
    git(mine, 'clone', '-q', '-b', BRANCH, p.git('rev-parse', '--absolute-git-dir'), 'app');
    writeFileSync(join(mine, 'app', 'c.txt'), 'c\n');
    git(join(mine, 'app'), 'add', '.');
    git(join(mine, 'app'), 'commit', '-q', '-m', 'mine');
    git(join(mine, 'app'), 'push', '-q');
    await write(p, { files: [file('README.md', '# Two\n')], replaces: MINE });
    expect(paths(p)).toEqual(['a.txt', 'c.txt', `${FOLDER}/README.md`]);
  });

  it('pushes what an earlier call committed but could not push', async () => {
    const p = github();
    const bare = p.git('rev-parse', '--absolute-git-dir');
    writeFileSync(join(bare, 'hooks', 'pre-receive'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    await expect(write(p)).rejects.toThrow(/push/);
    expect(p.git('branch', '--list', BRANCH)).toBe('');
    writeFileSync(join(bare, 'hooks', 'pre-receive'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    expect(await write(p)).toMatchObject({ sha: null });
    expect(paths(p)).toContain(`${FOLDER}/README.md`);
    expect(commits(p)).toBe(2);
  });
});

describe('a repo that needs signed commits', () => {
  const sign = (dir: string, key: string) => {
    git(dir, 'config', 'commit.gpgsign', 'true');
    git(dir, 'config', 'gpg.format', 'ssh');
    git(dir, 'config', 'user.signingkey', key);
  };

  it('gets a signed commit', async () => {
    const p = local();
    const key = join(mkdtempSync(join(tmpdir(), 'dsp-docs-key-')), 'k');
    execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', key]);
    sign(p.repo.local_path!, key);
    await write(p, { signed: true });
    expect(p.git('cat-file', 'commit', BRANCH)).toContain('gpgsig');
  });

  it('is refused by a worker that cannot sign, before anything is written', async () => {
    const p = local();
    sign(p.repo.local_path!, '/nonexistent/k');
    await expect(write(p, { signed: true })).rejects.toThrow(/cannot sign commits/);
    expect(commits(p)).toBe(1);
  });
});

describe('the worker\'s command', () => {
  it('runs for a local repo in an allowed folder, and is refused outside it', async () => {
    const { dir } = seedRepo({ 'a.txt': 'one\n' });
    const r = repo(1, 'app', { github_owner: 'local', local_path: dir });
    const cmd = { c: 'commit_docs' as const, spec: { session_id: 9, branch: BRANCH, project_key: 'AA' }, repo: r, folder: FOLDER, files: FILES, message: 'Plan' };
    const ok = planLink({ remoteBase: '/nonexistent', localDirs: [dir], gitEnv: () => AS });
    expect(await ok.link.command(cmd)).toEqual({ sha: git(dir, 'rev-parse', BRANCH), head: git(dir, 'rev-parse', BRANCH), blobs: Object.fromEntries(MINE.map((f) => [f, git(dir, 'rev-parse', `${BRANCH}:${FOLDER}/${f}`)])) });
    const no = planLink({ remoteBase: '/nonexistent', localDirs: [] });
    await expect(no.link.command(cmd)).rejects.toThrow(/outside the folders/);
  });

  it('a worker says that it has it', async () => {
    const { link } = planLink({ remoteBase: '/nonexistent' });
    expect((await link.facts()).caps).toContain('docs');
  });

  it('an agent that starts later in the same checkout gets its setup', async () => {
    const p = local(undefined, { setup_command: 'true' });
    await write(p);
    const spec = { session_id: 9, kind: 'work' as const, branch: BRANCH, repos: [p.repo], github: null };
    const created: { repo: Repo; wt: string }[] = [];
    await p.ws.prepare(spec, created);
    expect(created.map((c) => c.wt)).toEqual([p.ws.repoDir(9, p.repo)]);
    const again: typeof created = [];
    await p.ws.prepare(spec, again);
    expect(again).toEqual([]);
  });
});

describe('a documents batch', () => {
  it('is idle without an agent, shows its review, and starts an agent on its branch when the owner writes', async () => {
    const { dir } = seedRepo({ 'a.txt': 'one\n' });
    const s = await startServer();
    const worker = startWorker(s.port, { LOCAL_REPO_DIRS: dir, ...AS });
    try {
      await waitFor(() => s.ctx.hub.connected, 'the worker');
      const { store, sessions, github: gh } = s.ctx;
      await s.call('POST', '/projects', { key: 'AA', name: 'Alpha' });
      expect((await s.call('POST', '/projects/AA/repos', { local_path: dir })).status).toBe(200);
      const project = store.projectByKey('AA')!;
      const b = sessions.startDocuments(project, { title: 'Shared sign-in', worker_id: s.ctx.workers.list(OWNER)[0].id, auto_merge: 'off' }, OWNER);
      expect(b).toMatchObject({ kind: 'work', status: 'idle', title: 'Plan documents: Shared sign-in', item_ids: [], started_by: OWNER, branch: `dispatch/aa-${b.id}-shared-sign-in`, sdk_session_id: null });
      const r = store.repos(project.id)[0];
      await s.ctx.hub.cmd(b.worker_id!, { c: 'commit_docs', spec: { session_id: b.id, branch: b.branch!, project_key: 'AA' }, repo: r, folder: FOLDER, files: FILES, message: 'Plan' });
      expect(await gh.syncSession(b)).toEqual([expect.objectContaining({ state: 'open', title: 'Plan documents: Shared sign-in' })]);
      expect(store.events(b.id).filter((e) => e.body.kind === 'assistant')).toEqual([]);
      expect(store.session(b.id)!.status).toBe('idle');

      sessions.send(b.id, 'Solve the conflict');
      expect(store.session(b.id)!.status).toBe('running');
      await waitFor(() => store.events(b.id).some((e) => e.body.kind === 'assistant'), 'the agent');
      expect(git(dir, 'branch', '--list', b.branch!)).toContain(b.branch!);
    } finally {
      await stopWorker(worker);
      await s.app.close();
    }
  });

  it('its first message tells the agent what the branch is for; the chat has the owner\'s words', async () => {
    const s = await startServer();
    const p = await planned(s);
    const { store, sessions, records } = s.ctx;
    const project = store.projectByKey('AA')!;
    const start = () => {
      const b = sessions.startDocuments(project, { title: 'Shared sign-in', worker_id: store.session(p.id)!.worker_id!, auto_merge: 'off' }, OWNER);
      store.db.run('INSERT INTO plan_documents (plan_id, project_id, session_id) VALUES (?, ?, ?)', records.ofSession(p.id)!.id, project.id, b.id);
      return b;
    };
    const sent = (id: number) => waitFor(() => p.w.got.find((m) => m.t === 'send' && m.session_id === id), 'the message');
    const a = start();
    sessions.send(a.id, 'Solve the conflict');
    expect((await sent(a.id)).text).toMatch(/holds the documents of the plan "Shared sign-in"[\s\S]*Solve the conflict$/);
    expect(store.events(a.id).map((e) => ('text' in e.body ? e.body.text : ''))).toContain('Solve the conflict');
    // so does a message from Dispatch itself; and once a conversation is there, only the message goes
    const b = start();
    sessions.sendFromDispatch(b.id, 'Bring main in');
    expect((await sent(b.id)).text).toMatch(/holds the documents[\s\S]*Bring main in$/);
    const c = start();
    store.updateSession(c.id, { sdk_session_id: 'sdk' });
    sessions.send(c.id, 'More');
    expect((await sent(c.id)).text).toBe('More');
    await p.w.close();
    await s.app.close();
  });

  it('holds back a queued batch only while its own review waits for an auto-merge', async () => {
    const s = await startServer();
    const w = await fakeWorker(s);
    await s.call('POST', '/projects', { key: 'AA', name: 'Alpha' });
    await s.call('POST', '/projects/AA/repos', { github_owner: 'acme', github_name: 'app' });
    const { store, sessions } = s.ctx;
    const project = store.projectByKey('AA')!;
    const docs = (auto_merge: 'off' | 'github') => sessions.startDocuments(project, { title: 'Plan', worker_id: s.ctx.workers.list(OWNER)[0].id, auto_merge }, OWNER);
    const a = docs('off');
    const b = docs('github');
    const next = sessions.startBatch(project, { title: 'Next', item_ids: [], new_items: [], prompt: 'x', options: { ...DEFAULT_RUN_OPTIONS, start: 'after' } }, OWNER);
    expect(next.status).toBe('running');
    const review = (id: number, state: 'open' | 'merged') => store.upsertPr({ session_id: id, repo_id: store.repos(project.id)[0].id, number: id, url: '', title: '', state, mergeable: true, mergeable_state: null, head_ref: 'b', head_sha: 'abc' });
    review(a.id, 'open');
    expect(sessions.waitingFor(next)).toBeNull();
    review(b.id, 'open');
    expect(sessions.waitingFor(next)).toMatch(/to merge/);
    review(b.id, 'merged');
    expect(sessions.waitingFor(next)).toBeNull();
    await w.close();
    await s.app.close();
  });
});
