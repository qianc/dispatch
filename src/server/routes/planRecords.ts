// The plans of planning sessions: read them, and change their phases and notes. Everyone reads;
// only who started the session writes (SESSION_ROUTES), naming the version they saw.
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { PHASE_STATUSES, finishCreateInput, orchestrationInput, phaseEndInput, phaseInput, phaseNoteText, phasePatch, planPatch } from '../../shared/types.ts';
import { intParam, notFound, type Ctx } from './ctx.ts';

const seen = z.object({ version: z.number().int() });

export function planRecordRoutes(app: FastifyInstance, { records, plans, finishes, phases }: Ctx) {
  const params = (req: FastifyRequest) => req.params as { id: string; phaseId: string };
  /** the plan of a write, by somebody who saw it as it is now */
  const mine = (req: FastifyRequest, planId = intParam(params(req).id)) => {
    records.check(planId, seen.parse(req.body).version);
    return planId;
  };
  /** a phase of the plan in the path: the plan is what says who may */
  const phaseOf = (req: FastifyRequest, planId = mine(req)) => {
    const phase = records.get(planId).phases.find((p) => p.id === intParam(params(req).phaseId));
    if (!phase) throw notFound('Phase');
    return phase;
  };
  const view = (req: FastifyRequest, planId: number) => records.view(planId, req.principal!);

  app.get('/api/plan-records', async (req) => records.list(req.principal!));
  app.get('/api/plan-records/:id', async (req) => view(req, intParam(params(req).id)));

  app.patch('/api/plan-records/:id', async (req) => {
    const id = mine(req);
    records.edit(id, planPatch.parse(req.body), 'owner');
    return view(req, id);
  });

  app.post('/api/plan-records/:id/phases', async (req) => {
    const id = mine(req);
    records.addPhase(id, phaseInput.parse(req.body), 'owner');
    return view(req, id);
  });

  app.patch('/api/plan-records/:id/phases/:phaseId', async (req) => {
    const p = phaseOf(req);
    records.setPhase(p.id, phasePatch.parse(req.body), 'owner');
    return view(req, p.plan_id);
  });

  app.post('/api/plan-records/:id/phases/:phaseId/notes', async (req) => {
    const p = phaseOf(req);
    records.note(p.id, z.object({ text: phaseNoteText }).parse(req.body).text, 'owner');
    return view(req, p.plan_id);
  });

  app.post('/api/plan-records/:id/phases/:phaseId/status', async (req) => {
    const p = phaseOf(req);
    const { to, reason } = z.object({ to: z.enum(PHASE_STATUSES), reason: z.string().max(2000).optional() }).parse(req.body);
    // a page from before `end`: an orchestration worked on it
    if (to === 'done' && p.status === 'running') phases.end(p.id, { how: 'done' });
    else records.setStatus(p.id, to, { reason });
    return view(req, p.plan_id);
  });

  // a phase whose orchestration ended: done, on with it, or what is left to another one
  app.post('/api/plan-records/:id/phases/:phaseId/end', async (req) => {
    const p = phaseOf(req);
    phases.end(p.id, phaseEndInput.parse(req.body));
    return view(req, p.plan_id);
  });

  // no more word about it in Needs you, and it does not start by itself: nothing in the plan changes, so no version
  app.post('/api/plan-records/:id/phases/:phaseId/later', async (req) => {
    const p = phaseOf(req, intParam(params(req).id));
    phases.putOff(p.id);
    return view(req, p.plan_id);
  });

  // ---------- Finish: only these make something, and only the owner has them ----------

  app.post('/api/plan-records/:id/finish', async (req) => {
    const id = intParam(params(req).id);
    finishes.ask(id);
    return view(req, id);
  });
  // between two phases, or after the last one: Dispatch writes the documents again by itself
  app.post('/api/plan-records/:id/documents', async (req) => {
    const id = mine(req);
    return view(req, await finishes.again(id, seen.extend({ start: orchestrationInput.optional() }).parse(req.body)));
  });
  app.post('/api/plan-finishes/:id/create', async (req) => view(req, await finishes.create(intParam(params(req).id), finishCreateInput.parse(req.body))));
  // a document that was changed by hand: Claude takes that into the plan ("over" in create: it goes)
  app.post('/api/plan-finishes/:id/take', async (req) => view(req, finishes.take(intParam(params(req).id), seen.extend({ ref: z.string() }).parse(req.body))));
  app.delete('/api/plan-finishes/:id', async (req) => view(req, finishes.drop(intParam(params(req).id))));

  // the owner's yes or no to the agent's wish to drop a phase
  app.post('/api/phase-removals/:id', async (req) => {
    const { accept } = z.object({ accept: z.boolean() }).parse(req.body);
    return view(req, plans.answerRemoval(intParam(params(req).id), accept));
  });

  // and to a change that the orchestrator of a phase proposed
  app.post('/api/phase-changes/:id', async (req) => {
    const { accept, version } = seen.extend({ accept: z.boolean() }).parse(req.body);
    return view(req, plans.answerChange(intParam(params(req).id), accept, version));
  });

  app.patch('/api/phase-notes/:id', async (req) => {
    const noteId = intParam(params(req).id);
    const at = records.notePlace(noteId);
    if (!at) throw notFound('Note');
    mine(req, at.plan_id);
    records.noteDone(noteId, z.object({ done: z.boolean() }).parse(req.body).done, 'owner');
    return view(req, at.plan_id);
  });
}
