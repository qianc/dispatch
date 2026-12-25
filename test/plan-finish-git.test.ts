// DISP-317: Finish through the worker's real commit_docs and real git. The fake worker of the other tests
// writes whatever it is told: what must never be written over can only be seen here.
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { startServer } from './helpers.ts';
import { git, planWorld, realDocs, type Server } from './plan-helpers.ts';

type World = Awaited<ReturnType<typeof planWorld>>;
let s: Server;
let p: World;
let real: ReturnType<typeof realDocs>;
const setup = async (files: Record<string, string> = {}) => {
  real = realDocs(files);
  s = await startServer();
  p = await planWorld(s, { docs: real.docs });
  await p.phases();
  await p.publish('Sign in', '<p>one</p>');
};
afterEach(async () => {
  await p.w.close();
  await s.app.close();
});

const propose = async (folder: string | undefined, pages: unknown[] = [], body = 'The main plan.') => {
  const [doc, part] = p.proposal().documents;
  const r = await p.propose({ documents: [{ ...doc, body, pages, ...(folder ? { folder } : {}) }, part] });
  expect(r.failed, r.text).toBe(false);
};
const failed = () => p.plan().proposal?.steps.find((x) => x.state === 'failed')?.error;
const dispatchFiles = () => Object.keys(real.branch('aa')).filter((f) => f.startsWith('docs/'));

describe('what the owner wrote themself', () => {
  it.each([
    ['the document', { 'docs/README.md': 'by hand\n' }, []],
    ['a page', { 'docs/pages/sign-in.html': 'by hand\n' }, [{ name: 'Sign in' }]],
    ['the document, in other case', { 'docs/Readme.md': 'by hand\n' }, []],
    ['the folder, in other case', { 'Docs/README.md': 'by hand\n' }, []],
    ['a page, in other case', { 'docs/pages/Sign-In.html': 'by hand\n' }, [{ name: 'Sign in' }]],
    // the same bytes do not make it Dispatch's: the next change would write over it
    ['a page with the same text', { 'docs/pages/sign-in.html': '<p>one</p>' }, [{ name: 'Sign in' }]],
  ] as const)('stays: %s', async (_n, files, pages) => {
    await setup(files);
    const [[path, text]] = Object.entries(files);
    await propose('docs', [...pages]);
    // also when it is tried again: a try does not make the file Dispatch's
    for (let i = 0; i < 2; i++) {
      await p.create({ start: true });
      expect(failed()).toContain(`${path} in aa is there already and is not from this plan`);
      expect(real.branch('aa')).toEqual({});
      expect(real.git('aa', 'show', `main:${path}`)).toBe(text.trim());
      expect(p.prs).toEqual([]);
    }
    // nothing was written there, so the documents can go somewhere else
    await propose('docs/plans/sign-in', [...pages]);
    await p.create();
    expect(p.plan().proposal).toBeNull();
    expect(real.branch('aa')).toMatchObject({ [path]: text.trim(), 'docs/plans/sign-in/README.md': expect.stringContaining('The main plan.') });
  });

  it('stays when a later round adds a page at its path', async () => {
    await setup({ 'docs/pages/sign-in.html': 'by hand\n' });
    await propose('docs');
    await p.create();
    expect(failed()).toBeUndefined();
    await propose(undefined, [{ name: 'Sign in' }]);
    await p.create();
    expect(failed()).toMatch(/^docs\/pages\/sign-in\.html in aa is there already/);
    await propose(undefined, [{ name: 'Sign in', path: 'pages/plan-sign-in.html' }]);
    await p.create();
    expect(real.branch('aa')).toMatchObject({ 'docs/pages/sign-in.html': 'by hand', 'docs/pages/plan-sign-in.html': '<p>one</p>' });
  });
});

it('a folder that is a link is refused, and the documents can go somewhere else', async () => {
  await setup({ 'notes/a.md': 'a' });
  const wt = mkdtempSync(join(tmpdir(), 'dsp-plan-link-'));
  real.git('aa', 'worktree', 'add', '-q', wt, 'main');
  symlinkSync('notes', join(wt, 'docs'));
  git(wt, 'add', '.');
  git(wt, 'commit', '-q', '-m', 'link');
  real.git('aa', 'worktree', 'remove', wt);
  await propose('docs');
  await p.create();
  expect(failed()).toContain('docs in aa is a link');
  await propose('plan');
  await p.create();
  expect(failed()).toBeUndefined();
  expect(Object.keys(real.branch('aa'))).toContain('plan/README.md');
});

it('a repo that ignores the folder gets the documents anyway, and the plan says so', async () => {
  await setup({ '.gitignore': 'docs/\n' });
  await propose('docs/plan');
  await p.create();
  expect(Object.keys(real.branch('aa'))).toContain('docs/plan/README.md');
  const [aa, bb] = p.plan().documents.map((d) => d.prs[0]);
  expect(aa.note).toBe('This repo ignores docs/plan; the documents are added anyway.');
  expect(bb.note).toBeUndefined();
});

describe('what Dispatch wrote', () => {
  it('is written over and taken away in the next round, before and after its merge', async () => {
    await setup({ 'docs/use.md': 'how to use it\n' });
    await propose('docs', [{ name: 'Sign in' }]);
    await p.create();
    expect(dispatchFiles()).toEqual(['docs/README.md', 'docs/pages/sign-in.html', 'docs/use.md']);
    await propose(undefined, [], 'Two.');
    await p.create();
    expect(dispatchFiles()).toEqual(['docs/README.md', 'docs/use.md']);
    expect(real.branch('aa')['docs/README.md']).toContain('Two.');
    const [ref] = real.git('aa', 'for-each-ref', '--format=%(refname)', 'refs/heads/dispatch').split('\n');
    real.git('aa', 'update-ref', 'refs/heads/main', ref);
    await p.onGitHub('merge', 'aa');
    await propose(undefined, [], 'Three.');
    await p.create();
    expect(failed()).toBeUndefined();
    expect(p.prs.filter((x) => x.repo === 'aa')).toHaveLength(2);
    expect(real.git('aa', 'log', '--all', '--format=%s', '--', 'docs/README.md').split('\n')).toHaveLength(3);
  });

  it('in a review that was closed is not Dispatch\'s any more: a file the owner made there since stays', async () => {
    await setup();
    await propose('docs');
    await p.create();
    await p.onGitHub('close', 'aa');
    const wt = mkdtempSync(join(tmpdir(), 'dsp-plan-own-'));
    real.git('aa', 'worktree', 'add', '-q', wt, 'main');
    mkdirSync(join(wt, 'docs'));
    writeFileSync(join(wt, 'docs', 'README.md'), 'by hand\n');
    git(wt, 'add', '.');
    git(wt, 'commit', '-q', '-m', 'mine');
    real.git('aa', 'worktree', 'remove', wt);
    await propose(undefined, [], 'Two.');
    await p.create();
    expect(failed()).toMatch(/^docs\/README\.md in aa is there already/);
    await propose('docs/plan', [], 'Two.');
    await p.create();
    expect(failed()).toBeUndefined();
    expect(real.branch('aa')).toMatchObject({ 'docs/README.md': 'by hand', 'docs/plan/README.md': expect.stringContaining('Two.') });
  });

  it('of a call that was cut off is written over: also when the plan changed meanwhile', async () => {
    await setup();
    await propose('docs', [{ name: 'Sign in' }]);
    p.world.trip = (o) => (o === 'commit_docs aa' ? 'after' : null);
    await p.create();
    expect(failed()).toMatch(/lost/);
    expect(dispatchFiles()).toHaveLength(2);
    p.world.trip = () => null;
    await p.publish('Sign in', '<p>two</p>');
    await propose(undefined, [{ name: 'Sign in' }], 'Two.');
    await p.create();
    expect(failed()).toBeUndefined();
    expect(real.branch('aa')).toMatchObject({ 'docs/README.md': expect.stringContaining('Two.'), 'docs/pages/sign-in.html': '<p>two</p>' });
  });
});
