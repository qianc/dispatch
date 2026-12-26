// DISP-317: Finish through the worker's real commit_docs and real git. The fake worker of the other tests
// writes whatever it is told: what must never be written over can only be seen here.
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { mainDocument } from '../src/shared/planDocs.ts';
import { orchestrationInput } from '../src/shared/types.ts';
import { startServer } from './helpers.ts';
import { git, planWorld, realDocs, type Server } from './plan-helpers.ts';

type World = Awaited<ReturnType<typeof planWorld>>;
let s: Server;
let p: World;
let real: ReturnType<typeof realDocs>;
const setup = async (files: Record<string, string> = {}) => {
  real = realDocs(files);
  s = await startServer();
  p = await planWorld(s, { docs: real.docs, contains: real.contains });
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
/** the owner commits these files on the default branch of aa; null: takes the file away */
const byHand = (files: Record<string, string>) => {
  const wt = mkdtempSync(join(tmpdir(), 'dsp-plan-own-'));
  real.git('aa', 'worktree', 'add', '-q', wt, 'main');
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(wt, path)), { recursive: true });
    writeFileSync(join(wt, path), text);
  }
  git(wt, 'add', '-f', '.');
  git(wt, 'commit', '-q', '-m', 'mine');
  real.git('aa', 'worktree', 'remove', wt);
};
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
      expect(failed()).toContain(`${path} in aa is there already, and Dispatch has no record of writing it`);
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
    // the documents have their folder by now
    expect(failed()).toMatch(/^docs\/pages\/sign-in\.html in aa is there already.*Ask Claude for another path for the page\.$/);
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
  it('says above every document that a change made there is lost; a document from before that line is not behind for it', async () => {
    await setup();
    await propose('docs');
    await p.create();
    const [, part] = p.plan().proposal?.documents ?? [];
    expect(part).toBeUndefined();
    for (const name of ['aa', 'bb']) {
      const file = Object.entries(real.branch(name)).find(([path]) => path.endsWith('README.md'))![1];
      expect(file, name).toMatch(/^> Dispatch writes this whole file again each time the plan's documents are updated\. A change made here is lost: change the plan in Dispatch instead\.\n\n# Shared sign-in/);
    }
    // what tells whether a document is behind has no such line: it is the one that an older Dispatch kept
    const plan = p.plan();
    const documents = JSON.parse(s.ctx.store.db.get<{ documents: string }>('SELECT documents FROM plan_finishes WHERE plan_id = ?', plan.id)!.documents) as { repo_id: number; repo: string; main: boolean; folder: string; body_md: string; pages: never[] }[];
    const main = documents.find((d) => d.main)!;
    const before = createHash('sha256').update(JSON.stringify([main.folder, mainDocument(plan, documents), []])).digest('hex');
    expect(s.ctx.store.db.get('SELECT digest FROM plan_doc_repos WHERE plan_id = ? AND repo_id = ?', plan.id, main.repo_id)).toEqual({ digest: before });
    expect(s.ctx.finishes.behind(plan)).toEqual([]);
  });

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

  it('says after a phase what that one left, in the default branch, beside a file of the owner', async () => {
    await setup();
    await propose('docs', [{ name: 'Sign in' }]);
    await p.create();
    const merge = async () => {
      const refs = real.git('aa', 'for-each-ref', '--format=%(refname)', '--sort=version:refname', 'refs/heads/dispatch').split('\n');
      const wt = mkdtempSync(join(tmpdir(), 'dsp-plan-merge-'));
      real.git('aa', 'worktree', 'add', '-q', wt, 'main');
      git(wt, 'merge', '-q', '--no-edit', refs.at(-1)!);
      real.git('aa', 'worktree', 'remove', wt);
      await p.onGitHub('merge', 'aa');
    };
    await merge();
    await p.onGitHub('merge', 'bb');
    byHand({ 'docs/mine.md': 'my own notes\n' });

    const first = p.plan().phases[0];
    const o = s.ctx.phases.start(first.id, orchestrationInput.parse({ title: 'One', goal: 'Do it', project_keys: ['AA'] }), s.ctx.store.session(p.id)!.started_by!);
    s.ctx.store.updateOrchestration(o.session_id, { phase: 'run', plan_approved: true });
    await s.ctx.sessions.rpc(o.session_id, 'finish', { result: 'x', handover: { built: 'The service', next: 'Use the token' }, look_ahead: [{ phase: p.plan().phases[1].id, keep: true, why: 'Still right' }] });
    s.ctx.phases.end(first.id, { how: 'done' });
    await s.ctx.finishes.again(p.plan().id, { version: p.plan().version });
    await s.ctx.finishes.settled(p.plan().id);
    expect(failed()).toBeUndefined();
    await merge();
    const file = (path: string) => real.git('aa', 'show', `main:${path}`);
    expect(file('docs/README.md')).toMatch(/### 1\. Sign-in service \(done\)[^]*\*\*What was built:\*\* The service[^]*\*\*What the next phase must know:\*\* Use the token/);
    expect([file('docs/mine.md'), file('docs/pages/sign-in.html')]).toEqual(['my own notes', '<p>one</p>']);
  });

  it('in a review that was closed is not Dispatch\'s any more: a file the owner made there since stays', async () => {
    await setup();
    await propose('docs');
    await p.create();
    await p.onGitHub('close', 'aa');
    byHand({ 'docs/README.md': 'by hand\n' });
    await propose(undefined, [], 'Two.');
    await p.create();
    expect(failed()).toMatch(/^docs\/README\.md in aa is there already/);
    await propose('docs/plan', [], 'Two.');
    await p.create();
    expect(failed()).toBeUndefined();
    expect(real.branch('aa')).toMatchObject({ 'docs/README.md': 'by hand', 'docs/plan/README.md': expect.stringContaining('Two.') });
  });

  describe('in a batch that ended without a review', () => {
    /** the documents are committed, and then no review is made of them */
    const half = async (op: string) => {
      await propose('docs');
      p.world.trip = (o) => (o === op ? 'before' : null);
      await p.create();
      expect(failed()).toContain(`${op} failed`);
      p.world.trip = () => null;
      expect(p.plan().documents[0].prs).toEqual([]);
    };
    const end = async (status: string) => expect((await s.call('POST', `/sessions/${p.plan().documents[0].session_id}/finish`, { status })).status).toBe(200);
    const branch = () => real.git('aa', 'for-each-ref', '--format=%(refname)', 'refs/heads/dispatch');
    const local = () => s.ctx.store.db.run("UPDATE repos SET local_path = ? WHERE github_name = 'aa'", real.dir('aa'));

    it.each([['stopped', false], ['stopped', true], ['completed', false], ['completed', true]])('is not in the repo: a file the owner made there since stays (%s, start: %s)', async (status, start) => {
      await setup();
      await half('pulls.create aa');
      await end(status);
      byHand({ 'docs/README.md': 'by hand\n' });
      await p.create({ start });
      expect(failed()).toMatch(/^docs\/README\.md in aa is there already/);
      expect(p.prs).toEqual([]);
      expect(real.git('aa', 'show', 'main:docs/README.md')).toBe('by hand');
      expect(s.ctx.orchestrator.list()).toEqual([]);
      await propose('docs/plan');
      await p.create();
      expect(real.branch('aa')).toMatchObject({ 'docs/README.md': 'by hand', 'docs/plan/README.md': expect.stringContaining('The main plan.') });
    });

    it.each([['on GitHub', 'pulls.create aa', false, false], ['local', 'branch_status aa', true, false], ['local, its branch is gone', 'branch_status aa', true, true]] as const)('and was merged by hand is in the repo: the next round writes over it (%s)', async (_n, op, isLocal, gone) => {
      await setup();
      if (isLocal) local();
      await half(op);
      real.git('aa', 'update-ref', 'refs/heads/main', branch());
      await end('completed');
      if (gone) real.git('aa', 'update-ref', '-d', branch());
      await propose(undefined, [], 'Two.');
      await p.create();
      expect(failed()).toBeUndefined();
      expect(real.branch('aa')['docs/README.md']).toContain('Two.');
    });

    it('nor in a local repo when it was not merged', async () => {
      await setup();
      local();
      await half('branch_status aa');
      await end('stopped');
      real.git('aa', 'worktree', 'prune');
      const at = branch();
      const wt = real.git('aa', 'worktree', 'list', '--porcelain').split('\n').find((l) => l.startsWith('worktree ') && !l.endsWith('aa.git'));
      if (wt) real.git('aa', 'worktree', 'remove', '--force', wt.slice('worktree '.length));
      real.git('aa', 'update-ref', '-d', at);
      byHand({ 'docs/README.md': 'by hand\n' });
      await p.create();
      expect(failed()).toMatch(/^docs\/README\.md in aa is there already/);
    });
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
