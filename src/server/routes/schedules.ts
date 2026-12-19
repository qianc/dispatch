// Scheduled planner runs (DISP-13): a project's schedules, and "Run now". A schedule belongs to
// whoever made it and runs as them (DISP-63); everyone can read it, the install owner may switch
// it off or remove it.
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { scheduleInput, schedulePatch, type Schedule } from '../../shared/types.ts';
import { addSchedule, changeSchedule, notYours, removeSchedule, runKinds, scheduleView } from '../scheduler.ts';
import { HttpError, intParam, notFound, type Ctx } from './ctx.ts';

export function scheduleRoutes(app: FastifyInstance, { store, bus, scheduler, users }: Ctx) {
  const schedule = (id: unknown) => {
    const s = store.schedule(intParam(id));
    if (!s) throw notFound('Schedule');
    return s;
  };
  const view = (s: Schedule) => scheduleView(store, s);
  /** who acts: the caller, or the install owner for the legacy API token (it acts for the install) */
  const user = (req: FastifyRequest) => req.principal!.user ?? (req.principal!.legacy ? users.installOwner : null);
  const changed = (s: Schedule) => bus.emit({ t: 'project', key: store.project(s.project_id)!.key });

  // the kinds a schedule may run instead of the batch planner (DISP-296)
  app.get('/api/run-kinds', async () => runKinds());

  app.get('/api/projects/:key/schedules', async (req) => {
    const p = store.projectByKey(String((req.params as { key: string }).key));
    if (!p) throw notFound('Project');
    // also the runs of other projects that cover its repos, so a project shows every run that reaches it
    return store.schedulesCovering(p.id).map(view);
  });

  app.post('/api/projects/:key/schedules', async (req) => {
    const p = store.projectByKey(String((req.params as { key: string }).key));
    if (!p) throw notFound('Project');
    const owner = user(req);
    if (!owner) throw new HttpError(400, 'A schedule runs as the person who makes it: make it signed in, or with a token of your own.');
    const input = scheduleInput.parse(req.body);
    const made = addSchedule(store, p, input, owner);
    changed(made);
    return view(made);
  });

  app.patch('/api/schedules/:id', async (req) => {
    const s = schedule((req.params as { id: string }).id);
    const patch = schedulePatch.parse(req.body);
    const updated = changeSchedule(store, s, patch, user(req), users.isOwner(user(req)));
    changed(updated);
    return view(updated);
  });

  app.delete('/api/schedules/:id', async (req) => {
    const s = schedule((req.params as { id: string }).id);
    removeSchedule(store, s, user(req), users.isOwner(user(req)));
    changed(s);
    return { ok: true };
  });

  app.post('/api/schedules/:id/run', async (req) => {
    const s = schedule((req.params as { id: string }).id);
    if (s.owner !== user(req)) throw notYours(s);
    return scheduler.run(s.id);
  });
}
