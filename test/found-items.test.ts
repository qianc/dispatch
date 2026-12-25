import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { startServer } from './helpers.ts';
import { setup, type Setup } from './orchestrator-helpers.ts';

// DISP-313: a session adds a bug it found to its batch, unless the owner or another session holds it
describe('add_to_batch with found items', () => {
  let s: Awaited<ReturnType<typeof startServer>>;
  type Ref = { id: number; key: string };
  let work: { id: number };
  let bug: Ref;
  let held: Ref;
  beforeAll(async () => {
    s = await startServer();
    await s.call('POST', '/projects', { key: 'FND', name: 'Found' });
    await s.call('POST', '/projects/FND/repos', { github_owner: 'me', github_name: 'fnd' });
  });
  afterAll(() => s.app.close());

  const item = async (title: string, status: string) => (await s.call('POST', '/projects/FND/items', { title, status, type: 'bug' })).data as Ref;
  const batch = async (...items: Ref[]) => (await s.call('POST', '/projects/FND/batches', { item_ids: items.map((i) => i.id) })).data as { id: number };
  const add = (id: number, keys: string[], found?: boolean) => s.ctx.sessions.rpc(id, 'add_to_batch', { keys, found });
  const texts = (id: number) => s.ctx.store.events(id).map((e) => (e.body.kind === 'system' ? e.body.text : ''));
  beforeEach(async () => {
    work = await batch(await item('The work', 'todo'));
    bug = await item('A bug', 'triage');
    held = await item('A held bug', 'hold');
  });

  it('adds a found item and says so in the session', async () => {
    await add(work.id, [bug.key], true);
    expect(s.ctx.store.session(work.id)!.item_ids).toContain(bug.id);
    expect(s.ctx.store.item(bug.id)!.status).toBe('in_progress');
    expect(texts(work.id)).toContain(`Found and added to this batch: ${bug.key}`);
  });

  it('refuses a found item on hold; the owner may still ask for it', async () => {
    await expect(add(work.id, [held.key], true)).rejects.toThrow(`${held.key} is on hold: only the owner takes it off. Leave it filed and name it in your last message.`);
    expect(s.ctx.store.item(held.id)!.status).toBe('hold');
    await add(work.id, [held.key], false);
    expect(s.ctx.store.session(work.id)!.item_ids).toContain(held.id);
    expect(texts(work.id)).toContain(`Added to this batch: ${held.key}`);
  });

  it('refuses a done or canceled item', async () => {
    const done = await item('Fixed before', 'done');
    const canceled = await item('Never mind', 'canceled');
    await expect(add(work.id, [done.key], true)).rejects.toThrow(`${done.key} is done: file a new item that names it.`);
    await expect(add(work.id, [canceled.key], true)).rejects.toThrow(`${canceled.key} is canceled: file a new item that names it.`);
  });

  it('checks an item of its own batch too: held or closed since, it stays that way', async () => {
    await add(work.id, [bug.key], true);
    await s.call('PATCH', `/items/${bug.id}`, { status: 'hold' });
    await expect(add(work.id, [bug.key], true)).rejects.toThrow(`${bug.key} is on hold`);
    expect(s.ctx.store.item(bug.id)!.status).toBe('hold');
    await s.call('PATCH', `/items/${bug.id}`, { status: 'done' });
    await expect(add(work.id, [bug.key], true)).rejects.toThrow(`${bug.key} is done: file a new item that names it.`);
  });

  it('refuses an item in review or in progress outside its batch', async () => {
    const review = await item('Fixed, not merged', 'in_review');
    const byHand = await item('Worked on by hand', 'in_progress');
    await expect(add(work.id, [review.key], true)).rejects.toThrow(`${review.key} is in review: its fix waits for a merge. Leave it filed`);
    await expect(add(work.id, [byHand.key], true)).rejects.toThrow(`${byHand.key} is being worked on elsewhere. Leave it filed`);
  });

  it('refuses an item the owner left out on the card, also after a message about something else', async () => {
    s.ctx.store.addEvent(work.id, { kind: 'system', text: `Left out by the owner on the proposal card: ${bug.key}` });
    s.ctx.store.addEvent(work.id, { kind: 'user', text: 'use the blue one' });
    await expect(add(work.id, [bug.key], true)).rejects.toThrow(`The owner left ${bug.key} out of this batch`);
    // the owner asked for it: then it is in the batch, and naming it again is fine
    await add(work.id, [bug.key]);
    await add(work.id, [bug.key], true);
    expect(s.ctx.store.session(work.id)!.item_ids).toContain(bug.id);
  });

  it('refuses an item of another open session, and takes it once that session ended', async () => {
    const taken = await item('Taken', 'todo');
    const other = await batch(taken);
    await expect(add(work.id, [taken.key], true)).rejects.toThrow(`${taken.key} is in session #${other.id}, which is not finished.`);
    s.ctx.sessions.finish(other.id, 'stopped');
    await add(work.id, [taken.key], true);
    expect(s.ctx.store.session(work.id)!.item_ids).toContain(taken.id);
  });

  it('adds none when one is refused, and takes an item it already has', async () => {
    await expect(add(work.id, [bug.key, held.key], true)).rejects.toThrow(/on hold/);
    expect(s.ctx.store.item(bug.id)!.status).toBe('triage');
    expect(s.ctx.store.session(work.id)!.item_ids).not.toContain(bug.id);
    await add(work.id, [bug.key], true);
    await add(work.id, [bug.key], true);
    expect(s.ctx.store.session(work.id)!.item_ids.filter((i) => i === bug.id)).toHaveLength(1);
  });
});

describe('add_to_batch with items an orchestration plans', () => {
  let t: Setup;
  beforeEach(async () => { t = await setup(); });
  afterEach(() => t.s.app.close());

  it('refuses an item of another unfinished step, not one of its own step', async () => {
    // `approved()`: first (AA, item a) runs; third (AA, item d) has not started
    const p = await t.approved();
    const child = await t.startStep(p.id, p.first.id);
    await expect(t.rpc(child, 'add_to_batch', { keys: [p.d.key], found: true })).rejects.toThrow(`${p.d.key} is planned in step 3 ("Docs") of orchestration #${p.id}.`);
    await t.rpc(child, 'add_to_batch', { keys: [p.a.key], found: true });
  });

  it('takes an item of its own step that is not in its batch, and one of a settled step', async () => {
    const p = await t.approved();
    const child = await t.startStep(p.id, p.first.id);
    t.store.removeSessionItem(child, p.a.id);
    t.store.updateItem(p.a.id, { status: 'todo' });
    await t.rpc(child, 'add_to_batch', { keys: [p.a.key], found: true });
    expect(t.store.session(child)!.item_ids).toContain(p.a.id);
    t.store.updateStep(p.third.id, { state: 'skipped' });
    await t.rpc(child, 'add_to_batch', { keys: [p.d.key], found: true });
    expect(t.store.session(child)!.item_ids).toContain(p.d.id);
  });

  it('refuses an item of a step that waits for the owner in a proposed plan change', async () => {
    const p = await t.approved();
    const child = await t.startStep(p.id, p.first.id);
    const extra = await t.item('AA', 'Token expiry');
    const keep = (x: { id: number; title: string; project_key: string }, item_keys: string[], after: number[] = []) => ({ id: x.id, title: x.title, project_key: x.project_key, prompt: '', item_keys, after });
    await t.rpc(p.id, 'set_plan', { plan_md: '', steps: [
      keep(p.first, [p.a.key]), keep(p.second, [p.b.key], [1]), keep(p.third, [p.d.key]),
      { title: 'Expiry', project_key: 'AA', prompt: '', item_keys: [extra.key] },
    ] });
    expect(t.s.ctx.orchestrator.view(p.id).proposal).not.toBeNull();
    await expect(t.rpc(child, 'add_to_batch', { keys: [extra.key], found: true })).rejects.toThrow(`${extra.key} is planned in the proposed step "Expiry" of orchestration #${p.id}.`);
    // its own step is in the proposal too
    await t.rpc(child, 'add_to_batch', { keys: [p.a.key], found: true });
  });
});
