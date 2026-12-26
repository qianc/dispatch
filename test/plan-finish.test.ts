// DISP-317: Finish. The agent proposes the documents and the items, the owner presses Create: nothing is
// made before that, nothing is made twice, and what stopped halfway goes on where it stopped.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { as, startMultiUser, startServer } from './helpers.ts';
import { FINISH_ASK } from '../src/server/planFinish.ts';
import { planTools } from '../src/worker/mcp.ts';
import { planPrompt } from '../src/worker/prompts.ts';
import { facts, planSpec, planWorld, repo, type Server } from './plan-helpers.ts';

type World = Awaited<ReturnType<typeof planWorld>>;
let s: Server;
let p: World;
const setup = async (o: Parameters<typeof planWorld>[1] = {}, server = startServer) => {
  s = await server();
  p = await planWorld(s, o);
  await p.phases();
  return p;
};
afterEach(async () => {
  await p.w.close();
  await s.app.close();
});

const states = () => p.plan().proposal?.steps.map((x) => `${x.ref.split(':')[0]} ${x.state}`);
/** everything that was made: at most one of each */
const made = () => ({
  branches: [...p.branches].map(([k, b]) => `${k.split('@')[0]} ${b.commits}`).sort(),
  prs: p.prs.map((x) => x.repo).sort(),
  items: [...p.items('AA'), ...p.items('BB')].map((i) => i.title).sort(),
  batches: p.plan().documents.map((d) => d.project_key).sort(),
});
const NOTHING = { branches: [], prs: [], items: [], batches: [] };
const ALL = { branches: ['aa 1', 'bb 1'], prs: ['aa', 'bb'], items: ['Login page', 'Token store'], batches: ['AA', 'BB'] };

describe('the proposal', () => {
  it('shows the owner what would be made, and makes nothing', async () => {
    await setup();
    const r = await p.propose();
    expect(r.failed, r.text).toBe(false);
    const { proposal, version, phases } = p.plan();
    expect(proposal).toMatchObject({
      plan_version: version, phase_id: phases[0].id, running: false,
      documents: [{ repo: 'me/aa', main: true, body_md: 'The main plan.', pages: [] }, { repo: 'me/bb', main: false }],
      items: [{ project_key: 'AA', item: { title: 'Token store', importance: 3 } }, { project_key: 'BB', item: { title: 'Login page', type: 'bug' } }],
      steps: [{ kind: 'documents', state: 'waiting' }, { kind: 'documents', state: 'waiting' }, { kind: 'item', state: 'waiting' }, { kind: 'item', state: 'waiting' }],
    });
    expect(proposal!.documents[0].folder).toMatch(/^docs\/plans\/\d{4}-\d\d-\d\d-shared-sign-in$/);
    expect(made()).toEqual(NOTHING);
    expect(p.ops).toEqual([]);
    expect((await s.call('GET', `/sessions/${p.id}`)).data.attention).toMatchObject({ kind: 'proposal', text: expect.stringMatching(/ready to finish/) });
  });

  it('is refused with the reason, and leaves the earlier one', async () => {
    await setup();
    await p.propose();
    const before = p.plan().proposal;
    const no = async (extra: Record<string, unknown>, why: RegExp) => {
      const r = await p.propose(extra);
      expect(r).toMatchObject({ failed: true, text: expect.stringMatching(why) });
      expect(p.plan().proposal).toEqual(before);
    };
    const [doc, part] = p.proposal().documents;
    const [item] = p.proposal().items;
    await no({ documents: [part] }, /main repo/);
    await no({ documents: [doc, doc] }, /twice/);
    await no({ documents: [doc, { repo: 'cc', body: 'x' }] }, /No repo "cc" in this plan/);
    await no({ documents: [{ ...doc, folder: '../x' }] }, /path/);
    await no({ documents: [{ ...doc, folder: '.git/x' }] }, /path/);
    await no({ documents: [{ ...doc, pages: [{ name: 'Sign in' }] }] }, /No page "Sign in"/);
    await no({ items: [] }, /phase 1 .*no items/i);
    await no({ items: [{ ...item, project_key: 'CC' }] }, /CC is not in this planning session/);
    await no({ items: [{ ...item, importance: 9 }] }, /Token store.*Importance "9"/);
    await no({ items: [{ ...item, effort: 'Huge' }] }, /Effort "Huge"/);
    await no({ items: [{ ...item, page: 'Sign in' }] }, /No page "Sign in"/);
    await no({ items: [item, { ...item, title: ' token  STORE' }] }, /twice/);
    await no({ items: [{ ...item, title: '' }] }, /title/);
  });

  it('needs phases, and a main repo', async () => {
    s = await startServer();
    p = await planWorld(s);
    expect((await p.propose()).text).toMatch(/no phases/);
    await p.rpc('set_phases', { phases: [{ title: 'One' }] });
    expect((await p.propose()).text).toMatch(/set_plan_info/);
  });

  it('takes pages by name and version, in files of their own kind', async () => {
    await setup();
    await p.publish('Sign in', '<p>one</p>');
    await p.publish('Sign in', '<p>two</p>');
    const [doc, part] = p.proposal().documents;
    const with_ = (pages: unknown[]) => p.propose({ documents: [{ ...doc, pages }, part] });
    expect((await with_([{ name: 'Sign in', version: 3 }])).text).toMatch(/no version 3/);
    expect((await with_([{ name: 'Sign in', path: 'x/../../y.html' }])).text).toMatch(/path/);
    expect((await with_([{ name: 'Sign in', path: 'run.sh' }])).text).toMatch(/\.html/);
    expect((await with_([{ name: 'Sign in', path: 'README.md' }])).text).toMatch(/\.html/);
    expect((await with_([{ name: 'Sign in' }, { name: 'Sign in', version: 1 }])).text).toMatch(/twice/);
    expect((await with_([{ name: 'Sign in', version: 1 }])).failed).toBe(false);
    expect(p.plan().proposal!.documents[0].pages).toEqual([{ name: 'Sign in', version: 1, path: 'pages/sign-in.html' }]);
    await p.create();
    const [[, main]] = [...p.branches].filter(([k]) => k.startsWith('aa@'));
    expect([...main.files].map(([k]) => k.split('/').slice(3).join('/')).sort()).toEqual(['README.md', 'pages/sign-in.html']);
    expect([...main.files.values()]).toContain('<p>one</p>');
  });
});

describe('while its phases are built', () => {
  it('a proposal needs no items any more: what it has is made as before', async () => {
    await setup();
    await p.propose();
    await p.create();
    s.ctx.records.setStatus(p.plan().phases[0].id, 'done', {});
    // phase 2 is ready and has none: its own orchestrator files them
    const r = await p.propose({ items: [] });
    expect([r.failed, r.text]).toEqual([false, expect.stringMatching(/1 document, 0 items/)]);
    expect((await p.propose({ items: [{ project_key: 'AA', type: 'backlog', title: 'Move app one', description: '', importance: 2 }] })).failed).toBe(false);
    await p.create();
    expect(p.plan().phases[1].items).toMatchObject([{ title: 'Move app one' }]);
  });

  it('Finish plan, the tool and the prompt say when items are asked for', () => {
    const tool = planTools((async () => '') as never, '/tmp').find((t) => t.name === 'propose_finish')!;
    const items = (tool.inputSchema as unknown as { items: { description: string } }).items.description;
    for (const text of [FINISH_ASK, items, planPrompt(planSpec([repo(1, 'aa')]))]) expect(text).toMatch(/until the first phase starts|while no phase has started/i);
  });
});

describe('Create', () => {
  it('makes the documents, their reviews and the items, and opens the plan', async () => {
    await setup();
    await p.propose();
    const r = await p.create();
    expect(r.status).toBe(200);
    expect(made()).toEqual(ALL);
    const plan = p.plan();
    expect(plan).toMatchObject({ state: 'open', proposal: null, phases: [{ status: 'ready', items: [{ title: 'Token store', status: 'backlog' }, { title: 'Login page', status: 'backlog' }] }, { status: 'outline', items: [] }] });
    expect(plan.documents).toMatchObject([{ project_key: 'AA', prs: [{ state: 'open', repo: 'me/aa' }] }, { project_key: 'BB', prs: [{ state: 'open', repo: 'me/bb' }] }]);
    // the documents say what the record says
    const text = (repo: string) => [...[...p.branches].find(([k]) => k.startsWith(`${repo}@`))![1].files.values()][0];
    expect(text('aa')).toMatch(/# Shared sign-in[\s\S]*The main plan\.[\s\S]*## Phases[\s\S]*### 1\. Sign-in service[\s\S]*### 2\. Move both apps/);
    expect(text('bb')).toMatch(/The part of bb\./);
    expect(text('bb')).toMatch(/https:\/\/github\.com\/me\/aa\/blob\/main\/docs\/plans\/.*README\.md/);
    // each item says where it comes from
    const [item] = p.items('BB');
    expect(item).toMatchObject({ status: 'backlog', type: 'bug', effort: null });
    expect(item.body_md).toMatch(/^Show it\.\n[\s\S]*Phase 1 "Sign-in service" of the plan \[Shared sign-in\]\(\/plans\/\d+\)/);
    expect(item.body_md).toMatch(/https:\/\/github\.com\/me\/bb\/blob\/main\/docs\/plans\//);
    // and the agent sees them in the plan
    expect(s.ctx.records.text(plan)).toContain('Token store [backlog]');
  });

  const STEPS = ['commit_docs aa', 'pulls.list aa', 'pulls.create aa', 'commit_docs bb', 'push_branch bb', 'pulls.create bb', 'item Token store', 'item Login page'];
  it.each(STEPS.flatMap((op) => (op.startsWith('item') ? [[op, 'before'] as const] : [[op, 'before'] as const, [op, 'after'] as const])))('that stops at %s (%s its work) goes on from there, and makes nothing twice', async (op, at) => {
    await setup();
    await p.propose();
    let times = 0;
    p.world.trip = (o) => (o === op && !times++ ? at : null);
    await p.create();
    expect(times).toBe(1);
    const half = p.plan();
    expect(half.state).toBe('draft');
    expect(half.proposal!.running).toBe(false);
    const failed = half.proposal!.steps.filter((x) => x.state === 'failed');
    expect(failed).toEqual([expect.objectContaining({ error: expect.stringContaining(op) })]);
    // what came before is made, what comes after waits
    const i = half.proposal!.steps.indexOf(failed[0]);
    expect(half.proposal!.steps.map((x) => x.state)).toEqual(half.proposal!.steps.map((_, n) => (n < i ? 'made' : n === i ? 'failed' : 'waiting')));
    expect((await s.call('GET', `/sessions/${p.id}`)).data.attention.text).toMatch(/stopped/);
    await p.create();
    expect(made()).toEqual(ALL);
    expect(p.plan()).toMatchObject({ state: 'open', proposal: null });
  });

  it('signs the commit where the default branch asks for it', async () => {
    await setup();
    const rules = { ...(await s.ctx.github.branchRules(undefined as never).ask), signatures: true };
    s.ctx.github.branchRules = (repo) => ({ ask: Promise.resolve(repo.github_name === 'aa' ? rules : { ...rules, signatures: false }) });
    await p.propose();
    await p.create();
    const cmds = p.w.got.flatMap((m) => { const { cmd } = m as { cmd?: { c: string; repo: { github_name: string }; signed?: boolean } }; return cmd?.c === 'commit_docs' ? [cmd] : []; });
    expect(cmds.map((c) => [c.repo.github_name, !!c.signed])).toEqual([['aa', true], ['bb', false]]);
  });

  it('goes on after a restart of the server', async () => {
    await setup();
    await p.propose();
    p.world.trip = (o) => (o === 'pulls.create bb' ? 'after' : null);
    await p.create();
    p.world.trip = () => null;
    // the restart forgets what only the memory held; a step that ran then is still "waiting"
    s.ctx.store.db.run("UPDATE plan_finish_steps SET state = 'waiting', error = NULL WHERE state = 'failed'");
    expect(states()).toEqual(['doc made', 'doc waiting', 'item waiting', 'item waiting']);
    await p.create();
    expect(made()).toEqual(ALL);
  });

  it('pressed twice at once makes one set', async () => {
    await setup();
    await p.propose();
    const { proposal, version, id } = p.plan();
    const press = () => s.call('POST', `/plan-finishes/${proposal!.id}/create`, { version, leave_out: [], start: false });
    const answers = await Promise.all([press(), press(), press()]);
    expect(answers.map((a) => a.status).sort()).toEqual([200, 409, 409]);
    await s.ctx.finishes.settled(id);
    expect(made()).toEqual(ALL);
    // and after it is done there is nothing to press
    expect((await press()).status).toBe(409);
    expect(made()).toEqual(ALL);
  });

  it.each([
    ['the agent changes the plan', () => p.rpc('note_phase', { phase: p.plan().phases[1].id, text: 'Keep the cookie' })],
    ['another device changes the plan', () => s.call('PATCH', `/plan-records/${p.plan().id}`, { title: 'Other', version: p.plan().version })],
  ])('makes nothing when %s while the card is open', async (_n, change) => {
    await setup();
    await p.propose();
    const { proposal, version } = p.plan();
    await change();
    // the version the owner saw, and the version that is there now: the proposal is older than that one
    for (const v of [version, p.plan().version]) {
      const r = await s.call('POST', `/plan-finishes/${proposal!.id}/create`, { version: v, leave_out: [], start: false });
      expect(r).toMatchObject({ status: 409, data: { error: expect.stringMatching(/The plan changed/) } });
    }
    await s.ctx.finishes.settled(p.plan().id);
    expect(p.ops).toEqual([]);
    expect(made()).toEqual(NOTHING);
  });

  it('an older proposal than the one that is there now is refused', async () => {
    await setup();
    await p.propose();
    const old = p.plan().proposal!;
    await p.propose({ items: [p.proposal().items[0]] });
    expect(await s.call('POST', `/plan-finishes/${old.id}/create`, { version: p.plan().version, leave_out: [], start: false })).toMatchObject({ status: 409 });
    expect(made()).toEqual(NOTHING);
  });

  it('leaves out what the owner leaves out, and offers it again the next time', async () => {
    await setup();
    await p.propose();
    const out = p.plan().proposal!.steps.filter((x) => /bb|Login page/.test(x.label)).map((x) => x.ref);
    expect(out).toHaveLength(2);
    await p.create({ leave_out: out });
    expect(made()).toEqual({ branches: ['aa 1'], prs: ['aa'], items: ['Token store'], batches: ['AA'] });
    expect(p.plan()).toMatchObject({ state: 'open', proposal: null });
    expect((await p.propose()).failed).toBe(false);
    expect(p.plan().proposal!.steps.map((x) => x.label)).toEqual([expect.stringContaining('bb'), expect.stringContaining('Login page')]);
    await p.create();
    expect(made()).toEqual(ALL);
    // all of it left out, or something that is not there: nothing to do
    await p.rpc('set_phases', { phases: p.plan().phases.map((x) => ({ id: x.id, title: `${x.title}!` })) });
    await p.propose();
    const left = p.plan().proposal!;
    expect(await s.call('POST', `/plan-finishes/${left.id}/create`, { version: p.plan().version, leave_out: left.steps.map((x) => x.ref), start: false })).toMatchObject({ status: 400 });
    expect(await s.call('POST', `/plan-finishes/${left.id}/create`, { version: p.plan().version, leave_out: ['doc:999'], start: false })).toMatchObject({ status: 400 });
  });

  it('a second finish after one changed document has one step, and one more commit in the same review', async () => {
    await setup();
    await p.propose();
    await p.create();
    expect((await p.propose()).text).toMatch(/Nothing.*differs/);
    const [doc, part] = p.proposal().documents;
    expect((await p.propose({ documents: [doc, { ...part, body: 'Another part.' }] })).failed).toBe(false);
    expect(states()).toEqual(['doc waiting']);
    await p.create();
    expect(made()).toEqual({ ...ALL, branches: ['aa 1', 'bb 2'] });
    // the owner renamed an item: the proposal's own title still finds it, and it is not changed
    const [item] = p.items('AA');
    s.ctx.store.updateItem(item.id, { title: 'Tokens, stored', body_md: 'mine' });
    await p.propose({ documents: [{ ...doc, body: 'New.' }, part] });
    expect(states()).toEqual(['doc waiting', 'doc waiting']);
    await p.create();
    expect(p.items('AA').map((i) => [i.title, i.body_md])).toEqual([['Tokens, stored', 'mine']]);
  });

  it('after the review was merged, a change gets a new batch; one that was closed is offered again', async () => {
    await setup();
    await p.propose();
    await p.create();
    const close = (repo: string, merged: boolean) => {
      const pr = p.prs.findLast((x) => x.repo === repo)!;
      Object.assign(pr, { state: 'closed', merged_at: merged ? '2026-03-14' : null });
      const batch = p.plan().documents.findLast((d) => d.prs.some((x) => x.repo === `me/${repo}`))!;
      return s.ctx.github.syncSession(s.ctx.store.session(batch.session_id)!);
    };
    await close('aa', true);
    await close('bb', false);
    const [doc, part] = p.proposal().documents;
    await p.propose({ documents: [{ ...doc, body: 'Changed.' }, part] });
    expect(states()).toEqual(['doc waiting', 'doc waiting']);
    await p.create();
    expect(made()).toMatchObject({ prs: ['aa', 'aa', 'bb', 'bb'], batches: ['AA', 'AA', 'BB', 'BB'], items: ALL.items });
    expect(p.prs.filter((x) => x.state === 'open').map((x) => x.repo)).toEqual(['aa', 'bb']);
  });

  describe('while GitHub knows more than Dispatch', () => {
    const files = (repo: string) => [...p.branches].filter(([k]) => k.startsWith(`${repo}@`)).map(([, b]) => [b.commits, [...b.files.values()].some((t) => t.includes('Changed.'))]);
    const again = async (body: Record<string, unknown> = {}) => {
      const [doc, part] = p.proposal().documents;
      await p.propose({ documents: [{ ...doc, body: 'Changed.' }, part] });
      await p.create(body);
    };

    it.each(['merge', 'close'] as const)('a review that was ended there (%s) gets no more commits: the change gets a review of its own', async (what) => {
      await setup();
      await p.propose();
      await p.create();
      p.unseen(what, 'aa');
      await again();
      expect(p.plan().proposal).toBeNull();
      expect(files('aa')).toEqual([[1, false], [1, true]]);
      expect(p.prs.filter((x) => x.repo === 'aa').map((x) => x.state)).toEqual(['closed', 'open']);
      expect(p.plan().documents.filter((d) => d.project_key === 'AA').map((d) => d.prs.map((x) => x.state))).toEqual([[what === 'merge' ? 'merged' : 'closed'], ['open']]);
    });

    it('also when it is merged while the change is written', async () => {
      await setup();
      await p.propose();
      await p.create();
      let once = 0;
      p.world.trip = (o) => {
        if (o === 'commit_docs aa' && !once++) p.unseen('merge', 'aa');
        return null;
      };
      await again();
      expect(p.plan().proposal).toBeNull();
      expect(p.prs.filter((x) => x.repo === 'aa').map((x) => x.state)).toEqual(['closed', 'open']);
      expect(files('aa').at(-1)).toEqual([1, true]);
    });

    it('a merge that has the change is enough', async () => {
      await setup();
      await p.propose();
      await p.create();
      let writes = 0;
      p.world.trip = (o) => {
        if (o === 'commit_docs aa') writes++;
        else if (o === 'pulls.list aa' && writes === 1) { writes++; p.unseen('merge', 'aa'); }
        return null;
      };
      await again();
      expect(p.plan().proposal).toBeNull();
      expect(p.prs.filter((x) => x.repo === 'aa')).toHaveLength(1);
      expect(p.plan().documents.find((d) => d.project_key === 'AA')!.prs).toMatchObject([{ state: 'merged' }]);
    });

    it('a review that cannot be read stops it, before anything is made', async () => {
      await setup();
      await p.propose();
      await p.create();
      p.world.trip = (o) => (o === 'pulls.list aa' ? 'before' : null);
      const [doc, part] = p.proposal().documents;
      await p.propose({ documents: [{ ...doc, body: 'Changed.' }, part] });
      const r = await p.create();
      expect(r).toMatchObject({ status: 502, data: { error: expect.stringMatching(/^The reviews of the documents in AA could not be read: /) } });
      expect(files('aa')).toEqual([[1, false]]);
      expect(p.plan().proposal!.running).toBe(false);
      // items alone do not need it
      const [item] = p.proposal().items;
      await p.propose({ items: [...p.proposal().items, { ...item, title: 'Third' }] });
      expect((await p.create()).status).toBe(200);
      expect(p.items('AA')).toHaveLength(2);
    });
  });

  it('documents above 10 MB go in several commits, one after the other', async () => {
    await setup();
    const big = (c: string) => `<p>${c.repeat(6 * 1024 * 1024)}</p>`;
    await p.publish('One', big('a'));
    await p.publish('Two', big('b'));
    const [doc, part] = p.proposal().documents;
    const propose = (body: string) => p.propose({ documents: [{ ...doc, body, pages: [{ name: 'One' }, { name: 'Two' }] }, part] });
    await propose('The main plan.');
    await p.create();
    expect(made()).toEqual({ ...ALL, branches: ['aa 2', 'bb 1'] });
    const main = [...p.branches].find(([k]) => k.startsWith('aa@'))![1];
    expect([...main.files.keys()].map((k) => k.split('/').pop()).sort()).toEqual(['README.md', 'one.html', 'two.html']);
    // the next time only the call with the changed file commits
    await propose('Changed.');
    await p.create();
    expect(main.commits + 1).toBe([...p.branches].find(([k]) => k.startsWith('aa@'))![1].commits);
    expect([...p.branches].find(([k]) => k.startsWith('aa@'))![1].files.size).toBe(3);
  });

  it('an item that was made for another phase is not made again, and the agent hears where it is', async () => {
    await setup();
    await p.propose();
    p.world.trip = (o) => (o === 'item Login page' ? 'before' : null);
    await p.create();
    p.world.trip = () => null;
    expect(p.items('AA').map((i) => i.title)).toEqual(['Token store']);
    // still a draft: the phases change places, and the items are for the other one now
    const [one, two] = p.plan().phases;
    await p.rpc('set_phases', { phases: [{ id: two.id }, { id: one.id }] });
    const r = await p.propose();
    expect(r.text).toMatch(/"Token store" is made already, for phase 2/);
    expect(p.plan().proposal!.items.map((x) => x.item.title)).toEqual(['Login page']);
    await p.create();
    expect(made().items).toEqual(ALL.items);
    expect(p.plan().phases.map((x) => x.items.map((i) => i.title))).toEqual([['Login page'], ['Token store']]);
  });

  it('two plans never write in one folder', async () => {
    await setup();
    await p.propose();
    const folder = p.plan().proposal!.documents[0].folder;
    s.ctx.store.db.run("INSERT INTO sessions (kind, title, status) VALUES ('plan', 'Other', 'idle')");
    const other = s.ctx.store.db.get<{ id: number }>('SELECT max(id) AS id FROM sessions')!.id;
    s.ctx.records.create(other, 'Other');
    s.ctx.store.db.run('INSERT INTO plan_doc_repos (plan_id, repo_id, folder) VALUES (?, ?, ?)', s.ctx.records.ofSession(other)!.id, s.ctx.store.repos(s.ctx.store.projectByKey('AA')!.id)[0].id, folder);
    const [doc, part] = p.proposal().documents;
    expect((await p.propose({ documents: [{ ...doc, folder }, part] })).text).toMatch(/another plan/);
    await p.propose();
    expect(p.plan().proposal!.documents[0].folder).toBe(`${folder}-2`);
  });
});

describe('Create checks first', () => {
  const refused = async (status: number, why: RegExp, start = false) => {
    const { proposal, version } = p.plan();
    const r = await s.call('POST', `/plan-finishes/${proposal!.id}/create`, { version, leave_out: [], start });
    expect(r).toMatchObject({ status, data: { error: expect.stringMatching(why) } });
    expect(made()).toEqual(NOTHING);
    expect(p.ops).toEqual([]);
    expect(p.plan().proposal!.running).toBe(false);
  };

  it('a disabled project', async () => {
    await setup();
    await p.propose();
    await s.call('POST', '/projects/BB/disable', {});
    await refused(423, /BB is disabled/);
  });

  it('a disabled project that only the start needs', async () => {
    await setup();
    const { documents: [doc], items: [item] } = p.proposal();
    await p.propose({ documents: [doc], items: [item] });
    await s.call('POST', '/projects/BB/disable', {});
    await refused(423, /BB is disabled/, true);
    // without the start nothing of BB is touched
    expect((await p.create()).status).toBe(200);
    expect(made().items).toEqual(['Token store']);
  });

  it('a repo of the plan that is not in Dispatch any more, also when its documents are made', async () => {
    await setup();
    await p.propose();
    const bb = p.plan().proposal!.steps[1];
    p.world.trip = (o) => (o === 'commit_docs bb' ? 'before' : null);
    await p.create();
    s.ctx.store.deleteRepo(Number(bb.ref.split(':')[1]));
    p.world.trip = () => null;
    for (const leave_out of [[], [bb.ref]]) {
      const r = await p.create({ leave_out });
      expect(r).toMatchObject({ status: 409, data: { error: 'me/bb is not in Dispatch any more. Ask Claude to propose again.' } });
    }
    expect(made().items).toEqual([]);
  });

  it('what goes wrong before the first step is on the plan', async () => {
    await setup();
    await p.propose();
    const run = s.ctx.finishes as unknown as { texts: () => unknown };
    const texts = run.texts;
    run.texts = () => { throw new Error('No words'); };
    await p.create();
    run.texts = texts;
    expect(p.plan().proposal!.steps[0]).toMatchObject({ state: 'failed', error: 'No words' });
    expect((await s.call('GET', `/sessions/${p.id}`)).data.attention.text).toMatch(/stopped/);
    await p.create();
    expect(made()).toEqual(ALL);
  });

  // one with `docs` alone would write over a change made by hand (DISP-328)
  it.each([[[]], [['docs']]])('a worker that is too old, with %j: update the worker', async (docs) => {
    await setup({ facts: facts({ caps: ['github_cred', 'self_update', 'plan', 'browser', ...docs] }) });
    await p.propose();
    await refused(409, /[Uu]pdate the worker/);
  });

  it('a worker that is away', async () => {
    await setup();
    await p.propose();
    await p.w.close();
    await refused(503, /not connected/);
  });

  it('a GitHub account that is missing', async () => {
    await setup();
    await p.propose();
    Object.defineProperty(s.ctx.github, 'octo', { value: null, configurable: true });
    await refused(409, /GitHub/);
  });
});

describe('who may press it', () => {
  it('only the starter; everybody may read it', async () => {
    await setup({ headers: as('alice') }, startMultiUser);
    await p.propose();
    const { proposal, version, id } = p.plan();
    const at = as('bob');
    expect((await s.call('GET', `/plan-records/${id}`, undefined, at)).data.proposal).toMatchObject({ id: proposal!.id });
    expect((await s.call('POST', `/plan-finishes/${proposal!.id}/create`, { version, leave_out: [], start: false }, at)).status).toBe(403);
    expect((await s.call('DELETE', `/plan-finishes/${proposal!.id}`, undefined, at)).status).toBe(403);
    expect((await s.call('POST', `/plan-records/${id}/finish`, {}, at)).status).toBe(403);
    expect(made()).toEqual(NOTHING);
  });

  it('no tool of the agent creates: only the button does', async () => {
    await setup();
    await p.propose();
    for (const m of ['create', 'finish', 'create_finish', 'create_item', 'create_items', 'propose', 'add_repo']) await expect(p.rpc(m, { id: p.plan().proposal!.id })).rejects.toThrow(/cannot call/);
    expect(made()).toEqual(NOTHING);
    expect(p.ops).toEqual([]);
  });
});

describe('Finish plan, and Keep planning', () => {
  it('asks the agent, or opens what it proposed already', async () => {
    await setup();
    const ask = () => s.call('POST', `/plan-records/${p.plan().id}/finish`, {});
    const asked = () => p.w.got.filter((m) => m.t === 'send' && /propose_finish/.test(m.text ?? '')).length;
    const r = await ask();
    expect(r).toMatchObject({ status: 200, data: { proposal: null } });
    await vi.waitFor(() => expect(asked()).toBe(1));
    s.ctx.store.updateSession(p.id, { status: 'idle' });
    await p.propose();
    expect((await ask()).data.proposal).not.toBeNull();
    // out of date: it asks again
    await p.rpc('note_phase', { phase: p.plan().phases[0].id, text: 'x' });
    await ask();
    await vi.waitFor(() => expect(asked()).toBe(2));
  });

  it('Keep planning puts the proposal away; not while it is being made', async () => {
    await setup();
    await p.propose();
    const { proposal } = p.plan();
    let go = () => {};
    const held = new Promise<void>((r) => (go = r));
    const cmd = s.ctx.hub.cmd.bind(s.ctx.hub);
    s.ctx.hub.cmd = (async (...a: Parameters<typeof cmd>) => { await held; return cmd(...a); }) as never;
    const create = p.create();
    await vi.waitFor(() => expect(p.plan().proposal!.running).toBe(true));
    expect((await s.call('DELETE', `/plan-finishes/${proposal!.id}`)).status).toBe(409);
    expect((await p.propose()).text).toMatch(/being made/);
    go();
    await create;
    expect(p.plan().proposal).toBeNull();
    await p.propose({ items: [...p.proposal().items, { project_key: 'AA', type: 'backlog', title: 'Third', description: '', importance: 1 }] });
    expect((await s.call('DELETE', `/plan-finishes/${p.plan().proposal!.id}`)).data.proposal).toBeNull();
    expect(made()).toEqual(ALL);
  });
});

describe('a documents batch', () => {
  it('says whose documents it holds, and asks for nothing while there is no review', async () => {
    await setup();
    await p.propose();
    p.world.trip = (op) => (op === 'commit_docs aa' ? 'before' : null);
    await p.create();
    const batch = s.ctx.store.session(p.plan().documents[0].session_id)!;
    expect(batch.status).toBe('idle');
    const detail = (await s.call('GET', `/sessions/${batch.id}`)).data;
    expect(detail.documents_of).toEqual({ id: p.plan().id, title: 'Shared sign-in' });
    expect((await s.call('GET', '/inbox')).data.idle.map((x: { id: number }) => x.id)).toEqual([p.id]);
  });

  it('is never retried on a new branch: it goes on where its documents are', async () => {
    await setup();
    await p.propose();
    await p.create();
    const { session_id } = p.plan().documents[0];
    s.ctx.store.updateSession(session_id, { status: 'failed' });
    expect(await s.call('POST', `/sessions/${session_id}/retry`, {})).toMatchObject({ status: 409, data: { error: expect.stringMatching(/Write to it/) } });
  });
});
