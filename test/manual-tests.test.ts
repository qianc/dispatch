// DISP-314: the owner's manual tests of a session, in the store.
import { describe, expect, it } from 'vitest';
import { Db } from '../src/server/db.ts';
import { Store } from '../src/server/store.ts';
import { DEFAULT_RUN_OPTIONS, manualTestInput, projectInput, itemInput, type SessionStatus } from '../src/shared/types.ts';

function fixture() {
  const db = new Db(':memory:');
  const store = new Store(db);
  const project = store.createProject(projectInput.parse({ key: 'MT', name: 'Manual tests' }));
  const session = (status: SessionStatus = 'idle', ended_at: string | null = null) => {
    const s = store.createSession({
      project_id: project.id, kind: 'work', title: 'Import flow', status: 'idle', force_plan: false, branch: null, initial_prompt: '', source_id: null,
      item_ids: [], options: { ...DEFAULT_RUN_OPTIONS }, worker_id: store.defaultWorkerId(), started_by: null,
    });
    return store.updateSession(s.id, { status, ended_at });
  };
  const add = (sessionId: number, quote = 'Upload a CSV') => store.createManualTest(sessionId, { event_id: null, quote, note: '' });
  return { db, store, project, session, add };
}

describe('manual tests in the store', () => {
  it('a new test is open, with its quote, note and message', () => {
    const { store, session } = fixture();
    const s = session();
    const t = store.createManualTest(s.id, { event_id: 7, quote: 'Upload a CSV', note: 'also on the iPad' });
    expect(store.manualTest(t.id)).toMatchObject({ session_id: s.id, event_id: 7, quote: 'Upload a CSV', note: 'also on the iPad', state: 'open', item: null, closed_at: null });
    expect(store.manualTests(s.id)).toEqual([t]);
  });

  it('closing sets the time, opening clears it, and a text change leaves both alone', () => {
    const { store, session, add } = fixture();
    const t = add(session().id);
    const passed = store.updateManualTest(t.id, { state: 'passed' });
    expect(passed.closed_at).toMatch(/^\d{4}-/);
    expect(store.updateManualTest(t.id, { note: 'fine' })).toEqual({ ...passed, note: 'fine' });
    expect(store.updateManualTest(t.id, { state: 'open' })).toMatchObject({ state: 'open', closed_at: null, note: 'fine' });
  });

  it('lists the ended sessions with an open test, the last ended first', () => {
    const { store, session, add } = fixture();
    const older = session('completed', '2026-12-01T10:00:00.000Z');
    const newer = session('stopped', '2026-12-02T10:00:00.000Z');
    const idle = session('idle');
    const finished = session('completed', '2026-12-03T10:00:00.000Z');
    session('completed', '2026-12-04T10:00:00.000Z'); // no tests
    for (const s of [older, older, newer, idle]) add(s.id);
    store.updateManualTest(add(finished.id).id, { state: 'passed' });
    expect(store.endedWithOpenTests().map((s) => s.id)).toEqual([newer.id, older.id]);
    expect([older, newer, idle, finished].map((s) => store.openManualTests(s.id))).toEqual([2, 1, 1, 0]);
  });

  it('a deleted test is gone, and a deleted session takes its tests along', () => {
    const { db, store, session, add } = fixture();
    const s = session();
    const [a, b] = [add(s.id), add(s.id)];
    store.deleteManualTest(a.id);
    expect(store.manualTests(s.id).map((t) => t.id)).toEqual([b.id]);
    db.run('DELETE FROM sessions WHERE id = ?', s.id);
    expect(store.manualTest(b.id)).toBeUndefined();
  });

  it('a failed test names its bug', () => {
    const { store, project, session, add } = fixture();
    const bug = store.createItem(project.id, itemInput.parse({ type: 'bug', title: 'Bar stuck' }));
    const t = store.updateManualTest(add(session().id).id, { state: 'failed', item_id: bug.id });
    expect(t).toMatchObject({ state: 'failed', item: { id: bug.id, key: bug.key } });
  });

  it('the input is trimmed, and needs a quote or a note', () => {
    expect(manualTestInput.parse({ note: ' try it ' })).toEqual({ event_id: null, quote: '', note: 'try it' });
    expect(manualTestInput.safeParse({ quote: '  ', note: '' }).success).toBe(false);
    expect(manualTestInput.safeParse({ quote: 'x'.repeat(2001) }).success).toBe(false);
  });
});
