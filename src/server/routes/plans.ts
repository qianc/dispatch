// Planning sessions: start one, its pages, and the comments on them. It belongs to whoever started it; everyone on the install can read it.
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { pageCommentInput, pageCommentPatch, planSessionInput, type Session } from '../../shared/types.ts';
import { PAGE_BRIDGE } from '../pageBridge.ts';
import { canDrive } from '../sessionGuard.ts';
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

  const param = (req: FastifyRequest) => intParam((req.params as { id: string }).id);
  const session = (req: FastifyRequest): Session => {
    const s = store.session(param(req));
    if (!s) throw notFound('Session');
    return s;
  };

  app.get('/api/sessions/:id/pages', async (req) => {
    const s = session(req);
    const mine = canDrive(req.principal!, s, users.installOwner);
    return { pages: store.planPages(s.id), comments: store.pageComments(s.id).filter((c) => mine || c.state !== 'draft') };
  });

  /**
   * A page, as published. Its content is untrusted: the policy seals it off, also when it is opened
   * by itself. But opened by itself it could still send itself to another site, with what it was
   * told; inside Dispatch the app's own policy stops that. So only a frame gets it, and no browser
   * keeps a copy that it could show without one.
   */
  app.get('/api/page-versions/:id/content', async (req, reply) => {
    const v = store.pageVersion(param(req));
    const file = v && (await attachments.readPage(v.session_id, v.file));
    if (!v || !file) throw notFound('Page');
    if (v.kind === 'image') return reply.header('cache-control', 'private, max-age=31536000, immutable').type(file.type).send(file.data);
    if (req.headers['sec-fetch-dest'] !== 'iframe') throw new HttpError(403, 'Open this page in Dispatch.');
    reply.framed = true;
    reply.header('content-security-policy', PAGE_CSP).header('x-frame-options', 'SAMEORIGIN').header('cache-control', 'private, no-store');
    return reply.type(file.type).send(sealed(file.data.toString('utf8'), PAGE_BRIDGE));
  });

  // who may: SESSION_ROUTES (the session's starter)
  app.post('/api/page-versions/:id/comments', async (req) => {
    const v = store.pageVersion(param(req));
    if (!v) throw notFound('Page');
    const c = store.addPageComment(v.id, pageCommentInput.parse(req.body));
    plans.changed(v.session_id);
    return c;
  });

  /** A comment that may still change, and its session. */
  const draft = (req: FastifyRequest) => {
    const c = store.pageComment(param(req));
    if (!c) throw notFound('Comment');
    if (c.state !== 'draft') throw new HttpError(409, 'This comment was sent: write another one.');
    return { c, sessionId: store.pageVersion(c.version_id)!.session_id };
  };

  app.patch('/api/page-comments/:id', async (req) => {
    const { c, sessionId } = draft(req);
    const updated = store.setPageCommentText(c.id, pageCommentPatch.parse(req.body).text);
    plans.changed(sessionId);
    return updated;
  });

  app.delete('/api/page-comments/:id', async (req) => {
    const { c, sessionId } = draft(req);
    store.deletePageComment(c.id);
    plans.changed(sessionId);
    return { ok: true };
  });

  app.post('/api/sessions/:id/page-comments/send', async (req) => {
    plans.sendComments(session(req), z.object({ remark: z.string().trim().max(10_000).default('') }).parse(req.body ?? {}).remark);
    return { ok: true };
  });
}
