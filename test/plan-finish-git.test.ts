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
      expect(file, name).toMatch(/^> Dispatch writes this whole file again each time the plan's documents are updated\. Change the plan in Dispatch, not this file: a change made here stops the next update until the plan's owner decides about it\.\n\n# Shared sign-in/);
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

  describe('and somebody changed by hand (DISP-328)', () => {
    const README = 'docs/README.md';
    const onMain = (path = README) => real.git('aa', 'show', `main:${path}`);
    const edits = () => p.plan().proposal?.steps.find((x) => x.edits)?.edits;
    const merge = async (name = 'aa') => {
      const [ref] = real.git(name, 'for-each-ref', '--format=%(refname)', '--sort=-version:refname', 'refs/heads/dispatch').split('\n');
      real.git(name, 'update-ref', 'refs/heads/main', ref);
      await p.onGitHub('merge', name);
    };
    /** phase 1 ran and is done, its documents are merged, and somebody added a line to the main one on GitHub */
    const between = async () => {
      await setup();
      await propose('docs', [{ name: 'Sign in' }]);
      await p.create();
      await merge();
      await merge('bb');
      const first = p.plan().phases[0];
      const o = s.ctx.phases.start(first.id, orchestrationInput.parse({ title: 'One', goal: 'Do it', project_keys: ['AA'] }), s.ctx.store.session(p.id)!.started_by!);
      s.ctx.store.updateOrchestration(o.session_id, { phase: 'run', plan_approved: true });
      await s.ctx.sessions.rpc(o.session_id, 'finish', { result: 'x', handover: { built: 'The service' }, look_ahead: [{ phase: p.plan().phases[1].id, keep: true, why: 'Still right' }] });
      s.ctx.phases.end(first.id, { how: 'done' });
      byHand({ [README]: `${onMain()}\nMy own line\n` });
    };
    const again = async (start = false) => {
      await s.ctx.finishes.again(p.plan().id, { version: p.plan().version, ...(start ? { start: orchestrationInput.parse({ title: 'Two', goal: 'Do two', project_keys: ['AA'], phase_id: p.plan().phases[1].id }) } : {}) });
      await s.ctx.finishes.settled(p.plan().id);
    };
    const stopped = () => {
      expect(failed()).toBe('docs/README.md in aa was changed by hand since Dispatch wrote it. Nothing was written. Choose what happens with that change.');
      expect(edits()).toMatchObject([{ path: 'README.md', diff: expect.stringContaining('+My own line') }]);
      expect(onMain()).toContain('My own line');
      expect(p.prs.filter((x) => x.repo === 'aa')).toHaveLength(1);
    };

    it('stops "Update the documents and start": the phase waits, and its owner is told why', async () => {
      await between();
      await again(true);
      stopped();
      expect(p.plan().phases[1]).toMatchObject({ status: 'ready', start_note: expect.stringContaining('changed by hand') });
      expect(s.ctx.orchestrator.list()).toHaveLength(1);
      // Continue without a choice, or the update once more, stops as well
      await p.create({ start: true });
      stopped();
      await again();
      stopped();
    });

    it('"Write over it" goes on, with that version only', async () => {
      await between();
      await again();
      const ref = p.plan().proposal!.steps.find((x) => x.edits)!.ref;
      const seen = edits()!.map((e) => e.blob);
      // changed once more after the owner looked at it
      byHand({ [README]: `${onMain()}\nAnd one more\n` });
      await p.create({ over: [{ ref, blobs: seen }] });
      expect(edits()).toMatchObject([{ diff: expect.stringContaining('+And one more') }]);
      await p.create({ over: [{ ref, blobs: seen }] }); // an older screen: it does not count for what came since
      expect(edits()).toMatchObject([{ diff: expect.stringContaining('+And one more') }]);
      await p.create({ over: [{ ref, blobs: edits()!.map((e) => e.blob) }] });
      expect(failed()).toBeUndefined();
      expect(real.branch('aa')[README]).toMatch(/What was built:\*\* The service/);
      expect(real.branch('aa')[README]).not.toContain('My own line');
    });

    it('in a plan from before the versions were kept: it stops too, and only for what was changed', async () => {
      await between();
      s.ctx.store.db.run("UPDATE plan_doc_repos SET blobs = '{}'");
      await again();
      stopped();
      const [{ ref }] = p.plan().proposal!.steps;
      await p.create({ over: [{ ref, blobs: edits()!.map((e) => e.blob) }] });
      expect(failed()).toBeUndefined();
    });

    it('asks nothing about what Dispatch wrote itself, though its answer was lost and that was merged', async () => {
      await setup();
      await propose('docs');
      await p.create();
      await propose(undefined, [], 'Two.');
      p.world.trip = (o) => (o === 'commit_docs aa' ? 'after' : null);
      await p.create();
      expect(failed()).toMatch(/lost/);
      p.world.trip = () => null;
      await merge();
      expect(onMain()).toContain('Two.');
      await propose(undefined, [], 'Three.');
      await p.create();
      expect(failed()).toBeUndefined();
      expect(real.branch('aa')[README]).toContain('Three.');
    });

    it('on a plan that is closed: Claude may propose its documents once more, without items', async () => {
      await between();
      const refused = await p.propose({ items: [] });
      expect(refused.failed).toBe(false);
      s.ctx.finishes.drop(p.plan().proposal!.id);
      const at = p.plan();
      expect((await s.call('POST', `/plan-records/${at.id}/phases/${at.phases[1].id}/status`, { version: at.version, to: 'dropped', reason: 'Not needed' })).status).toBe(200);
      expect(p.plan().state).toBe('closed');
      expect((await p.propose({ items: [] })).text).toContain('The plan is closed');
      await again();
      stopped();
      const { id, steps } = p.plan().proposal!;
      expect((await s.call('POST', `/plan-finishes/${id}/take`, { version: p.plan().version, ref: steps.find((x) => x.edits)!.ref })).status).toBe(200);
      expect((await p.propose()).text).toContain('leave `items` out');
      const r = await p.propose({ items: [], documents: p.proposal().documents.map((d) => (d.repo === 'aa' ? { ...d, body: 'The main plan.\n\nMy own line', pages: [{ name: 'Sign in' }] } : d)) });
      expect(r.failed, r.text).toBe(false);
      await p.create();
      expect(failed()).toBeUndefined();
      expect(real.branch('aa')[README]).toContain('My own line');
      expect((await p.propose({ items: [] })).text).toContain('The plan is closed');
    });

    it('"Take it into the plan" gives Claude the change, and its own proposal goes on; an update by Dispatch does not', async () => {
      await between();
      await again();
      const { id, steps } = p.plan().proposal!;
      const { ref } = steps.find((x) => x.edits)!;
      const at = p.plan();
      expect((await s.call('POST', `/plan-finishes/${id}/take`, { version: at.version - 1, ref })).status).toBe(409);
      expect((await s.call('POST', `/plan-finishes/${id}/take`, { version: at.version, ref: 'doc:999' })).status).toBe(409);
      expect((await s.call('POST', `/plan-finishes/${id}/take`, { version: at.version, ref })).status).toBe(200);
      expect(p.plan().proposal).toBeNull();
      expect(JSON.stringify(s.ctx.store.events(p.id))).toMatch(/changed documents of this plan by hand in me\/aa[^]*docs\/README\.md[^]*\+My own line/);
      await again();
      stopped();
      await p.propose({ items: [], documents: p.proposal().documents.map((d) => (d.repo === 'aa' ? { ...d, body: 'The main plan.\n\nMy own line', pages: [{ name: 'Sign in' }] } : d)) });
      await p.create();
      expect(failed()).toBeUndefined();
      expect(real.branch('aa')[README]).toContain('My own line');
      // that was for once: the next change by hand stops again
      await merge();
      byHand({ [README]: `${onMain()}\nAnother line\n` });
      await propose(undefined, [{ name: 'Sign in' }], 'Three.');
      await p.create();
      expect(edits()).toMatchObject([{ diff: expect.stringContaining('+Another line') }]);
    });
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
