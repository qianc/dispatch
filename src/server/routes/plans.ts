// Planning sessions: start one. It belongs to whoever started it; everyone on the install can read it.
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { planSessionInput } from '../../shared/types.ts';
import { HttpError, type Ctx } from './ctx.ts';

export function planRoutes(app: FastifyInstance, { plans, users }: Ctx) {
  /** who acts: the caller, or the install owner for the legacy API token (it acts for the install) */
  const user = (req: FastifyRequest) => req.principal!.user ?? (req.principal!.legacy ? users.installOwner : null);

  app.post('/api/plans', async (req) => {
    const starter = user(req);
    if (!starter) throw new HttpError(400, 'A planning session belongs to the person who starts it: start it signed in, or with a token of your own.');
    return plans.start(planSessionInput.parse(req.body), starter);
  });
}
