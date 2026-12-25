// Planning sessions: start one, and its pages. It belongs to whoever started it; everyone on the install can read it.
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { planSessionInput } from '../../shared/types.ts';
import { PAGE_CSP, sealed } from '../../shared/pages.ts';
import { HttpError, intParam, notFound, type Ctx } from './ctx.ts';

export function planRoutes(app: FastifyInstance, { plans, users, store, attachments }: Ctx) {
  /** who acts: the caller, or the install owner for the legacy API token (it acts for the install) */
  const user = (req: FastifyRequest) => req.principal!.user ?? (req.principal!.legacy ? users.installOwner : null);

  app.post('/api/plans', async (req) => {
    const starter = user(req);
    if (!starter) throw new HttpError(400, 'A planning session belongs to the person who starts it: start it signed in, or with a token of your own.');
    return plans.start(planSessionInput.parse(req.body), starter);
  });

  app.get('/api/sessions/:id/pages', async (req) => {
    const s = store.session(intParam((req.params as { id: string }).id));
    if (!s) throw notFound('Session');
    return { pages: store.planPages(s.id), comments: [] };
  });

  /**
   * A page, as published. Its content is untrusted: the policy seals it off, also when it is opened
   * by itself. But opened by itself it could still send itself to another site, with what it was
   * told; inside Dispatch the app's own policy stops that. So only a frame gets it, and no browser
   * keeps a copy that it could show without one.
   */
  app.get('/api/page-versions/:id/content', async (req, reply) => {
    const v = store.pageVersion(intParam((req.params as { id: string }).id));
    const file = v && (await attachments.readPage(v.session_id, v.file));
    if (!v || !file) throw notFound('Page');
    if (v.kind === 'image') return reply.header('cache-control', 'private, max-age=31536000, immutable').type(file.type).send(file.data);
    if (req.headers['sec-fetch-dest'] !== 'iframe') throw new HttpError(403, 'Open this page in Dispatch.');
    reply.framed = true;
    reply.header('content-security-policy', PAGE_CSP).header('x-frame-options', 'SAMEORIGIN').header('cache-control', 'private, no-store');
    return reply.type(file.type).send(sealed(file.data.toString('utf8')));
  });
}
