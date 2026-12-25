// Manual tests (DISP-314): what the owner still has to test by hand after a session's work is merged.
// The Finalize page lists the open ones of ended sessions. Only who may drive a session sees or
// changes its tests; agents do not know them, one reaches Claude only when the owner says it failed.
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { itemInput, manualTestInput, type FinalizeGroup, type ManualTest, type Session } from '../../shared/types.ts';
import { canMove, hasManualTests, sessionAttention } from '../attention.ts';
import { assertWritable } from '../projectLock.ts';
import { assertCanDrive, canDrive } from '../sessionGuard.ts';
import { HttpError, intParam, notFound, type Ctx } from './ctx.ts';

const saw = z.string().trim().max(4000).default('');
const failInput = z.discriminatedUnion('how', [
  z.object({ how: z.literal('reopen'), saw }),
  z.object({ how: z.literal('bug'), saw, title: z.string().trim().min(1).max(200), project_key: z.string().optional() }),
]);

/** What the owner tested and saw, then `last`: for the session, or for the bug. */
const failedText = (t: ManualTest, seen: string, last: string) => [
  'A manual test of this work failed.',
  [t.quote && `Test: ${t.quote}`, t.note && `My note: ${t.note}`, seen && `What I saw: ${seen}`].filter(Boolean).join('\n'),
  last,
].join('\n\n');

export function manualTestRoutes(app: FastifyInstance, ctx: Ctx) {
  const { store, sessions, orchestrator, users, bus } = ctx;
  const session = (req: FastifyRequest) => {
    const s = store.session(intParam((req.params as { id: string }).id));
    if (!s) throw notFound('Session');
    return s;
  };
  const test = (req: FastifyRequest) => {
    const t = store.manualTest(intParam((req.params as { id: string }).id));
    if (!t) throw notFound('Test');
    return t;
  };
  const changed = (sessionId: number) => bus.emit({ t: 'manual_tests', session_id: sessionId });
  /** a failed test is its bug's now, until that is deleted */
  const assertNoBug = (t: ManualTest) => {
    if (t.item) throw new HttpError(409, `This test failed and has a bug: ${t.item.key}.`);
  };
  const movable = (s: Session) => canMove(s, sessionAttention(ctx, s, store.prs({ session_id: s.id })));
  /** where a bug of this session can go */
  const projectKeys = (s: Session) => (s.kind === 'orchestrator' ? store.orchestration(s.id)?.project_keys ?? [] : s.project_key ? [s.project_key] : []);

  app.get('/api/manual-tests', async (req) => store.endedWithOpenTests()
    .filter((s) => canDrive(req.principal!, s, users.installOwner))
    .map((s): FinalizeGroup => ({
      session: { id: s.id, title: s.title, kind: s.kind, project_key: s.project_key, status: s.status, ended_at: s.ended_at },
      project_keys: projectKeys(s),
      tests: store.manualTests(s.id),
    })));

  app.get('/api/sessions/:id/manual-tests', async (req) => {
    const s = session(req);
    assertCanDrive(req.principal!, s, users.installOwner);
    return { tests: store.manualTests(s.id), can_move: movable(s), project_keys: projectKeys(s) };
  });

  app.post('/api/sessions/:id/manual-tests', async (req) => {
    const s = session(req);
    if (!hasManualTests(s)) throw new HttpError(400, 'Only work sessions and orchestrators have manual tests.');
    const input = manualTestInput.parse(req.body);
    if (input.event_id !== null && !store.events(s.id).some((e) => e.id === input.event_id && e.body.kind === 'assistant')) {
      throw new HttpError(400, "That message is not one of Claude's in this session.");
    }
    const t = store.createManualTest(s.id, input);
    changed(s.id);
    return t;
  });

  app.patch('/api/manual-tests/:id', async (req) => {
    const t = test(req);
    const patch = z.object({ quote: z.string().optional(), note: z.string().optional(), state: z.enum(['open', 'passed']).optional() }).parse(req.body);
    assertNoBug(t);
    // the same limits as a new one, and one of the two stays
    const { quote, note } = manualTestInput.parse({ quote: patch.quote ?? t.quote, note: patch.note ?? t.note });
    const updated = store.updateManualTest(t.id, { quote, note, state: patch.state });
    changed(t.session_id);
    return updated;
  });

  app.delete('/api/manual-tests/:id', async (req) => {
    const t = test(req);
    store.deleteManualTest(t.id);
    changed(t.session_id);
    return { ok: true };
  });

  /** It failed: write to the session, which reopens it, or file a bug, which closes the test. */
  app.post('/api/manual-tests/:id/fail', async (req) => {
    const t = test(req);
    const input = failInput.parse(req.body);
    assertNoBug(t);
    if (t.state !== 'open') throw new HttpError(409, t.state === 'failed' ? 'This test failed already: open it again first.' : 'This test is ticked: untick it first.');
    const s = store.session(t.session_id)!;
    if (input.how === 'reopen') {
      const prs = store.prs({ session_id: s.id });
      const merged = prs.some((p) => p.state === 'merged') && !prs.some((p) => p.state === 'open');
      sessions.send(s.id, failedText(t, input.saw, `Find the cause and fix it.${merged ? ' The earlier work is merged, so start from the newest default branch.' : ''}`));
      if (s.kind === 'orchestrator') orchestrator.ownerWrote(s.id);
      return store.manualTest(t.id);
    }
    const keys = projectKeys(s);
    const key = input.project_key ?? (keys.length === 1 ? keys[0] : undefined);
    const project = key && keys.includes(key) ? store.projectByKey(key) : undefined;
    if (!project) throw new HttpError(400, `Pick the project for the bug: ${keys.join(', ')}.`);
    assertWritable(store, project);
    const { item, failed } = store.db.tx(() => {
      const made = store.createItem(project.id, itemInput.parse({
        type: 'bug', title: input.title, status: 'triage', source_id: sessions.agentSource(s, project.id).id,
        body_md: failedText(t, input.saw, `From session [#${s.id}](/s/${s.id}).`),
      }));
      return { item: made, failed: store.updateManualTest(t.id, { state: 'failed', item_id: made.id }) };
    });
    bus.emit({ t: 'item', item });
    changed(s.id);
    return failed;
  });

  /** Complete a session whose tests are still to do: they are on the Finalize page from here on. */
  app.post('/api/sessions/:id/finalize', async (req) => {
    const s = session(req);
    if (!movable(s)) throw new HttpError(409, 'This session is not ready to move: it still runs, or has something open.');
    if (!store.openManualTests(s.id)) throw new HttpError(409, 'Add a test first, or mark the session as complete.');
    sessions.finish(s.id, 'completed');
    return store.session(s.id);
  });
}
