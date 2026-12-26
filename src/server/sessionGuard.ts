// Other people's sessions are read-only (DISP-63). Whoever started a session drives it (replies,
// answers, merges, moves); the install owner may also stop it. A session no user started (the
// legacy API token) is driven by the install owner and the legacy token.
import type { Session } from '../shared/types.ts';
import type { Principal } from './access.ts';
import { HttpError } from './routes/ctx.ts';
import type { Store } from './store.ts';

type Params = Record<string, string>;
const id = (v: unknown) => Number(v) || 0;
const bySessionParam = (_store: Store, p: Params) => id(p.id) || undefined;
const byInput = (store: Store, p: Params) => store.input(id(p.id))?.session_id;
const byPr = (store: Store, p: Params) => store.pr(id(p.id))?.session_id ?? undefined;
const byTest = (store: Store, p: Params) => store.manualTest(id(p.id))?.session_id;

const byPageVersion = (store: Store, p: Params) => store.pageVersion(id(p.id))?.session_id;
const byPageComment = (store: Store, p: Params) => store.pageVersion(store.pageComment(id(p.id))?.version_id ?? 0)?.session_id;
const byPlan = (store: Store, p: Params) => store.planSessionId(id(p.id));
const byPhaseRemoval = (store: Store, p: Params) => store.phaseRemovalSessionId(id(p.id));
const byPhaseChange = (store: Store, p: Params) => store.phaseChangeSessionId(id(p.id));
const byFinish = (store: Store, p: Params) => store.finishSessionId(id(p.id));
const byPhaseNote = (store: Store, p: Params) => store.phaseNoteSessionId(id(p.id));

export type SessionNeed = 'drive' | 'stop';

/**
 * Every /api route that acts on agent work: how to find the session it acts on and what it needs,
 * or null when the handler checks (starting work, schedules, cleanup) or it changes nothing of
 * anyone else's. A test checks that none of the `sessions` scope is missing.
 */
export const SESSION_ROUTES: Record<string, { find: (store: Store, params: Params, body: unknown) => number | undefined; need: SessionNeed } | null> = {
  'POST /api/sessions/:id/messages': { find: bySessionParam, need: 'drive' },
  'POST /api/sessions/:id/start-now': { find: bySessionParam, need: 'drive' },
  'POST /api/sessions/:id/pause': { find: bySessionParam, need: 'drive' },
  'POST /api/sessions/:id/resume': { find: bySessionParam, need: 'drive' },
  'POST /api/sessions/:id/move': { find: bySessionParam, need: 'drive' },
  'POST /api/sessions/:id/retry-login': { find: bySessionParam, need: 'drive' },
  'POST /api/sessions/:id/ignore': { find: bySessionParam, need: 'drive' },
  'POST /api/sessions/:id/discuss-failure': { find: bySessionParam, need: 'drive' },
  'POST /api/sessions/:id/retry': { find: bySessionParam, need: 'drive' },
  'POST /api/sessions/:id/prs': { find: bySessionParam, need: 'drive' },
  'POST /api/sessions/:id/accept-items': { find: bySessionParam, need: 'drive' },
  'POST /api/sessions/:id/apply-update': { find: bySessionParam, need: 'drive' },
  'POST /api/sessions/:id/dismiss-proposal': { find: bySessionParam, need: 'drive' },
  'POST /api/sessions/:id/manual-tests': { find: bySessionParam, need: 'drive' },
  'POST /api/sessions/:id/finalize': { find: bySessionParam, need: 'drive' },
  'PATCH /api/manual-tests/:id': { find: byTest, need: 'drive' },
  'DELETE /api/manual-tests/:id': { find: byTest, need: 'drive' },
  'POST /api/manual-tests/:id/fail': { find: byTest, need: 'drive' },
  // comments on a planning session's pages (DISP-317)
  'POST /api/page-versions/:id/comments': { find: byPageVersion, need: 'drive' },
  'PATCH /api/page-comments/:id': { find: byPageComment, need: 'drive' },
  'DELETE /api/page-comments/:id': { find: byPageComment, need: 'drive' },
  'POST /api/sessions/:id/page-comments/send': { find: bySessionParam, need: 'drive' },
  // the plan and its phases
  'PATCH /api/plan-records/:id': { find: byPlan, need: 'drive' },
  'POST /api/plan-records/:id/phases': { find: byPlan, need: 'drive' },
  'PATCH /api/plan-records/:id/phases/:phaseId': { find: byPlan, need: 'drive' },
  'POST /api/plan-records/:id/phases/:phaseId/notes': { find: byPlan, need: 'drive' },
  'POST /api/plan-records/:id/phases/:phaseId/status': { find: byPlan, need: 'drive' },
  'POST /api/plan-records/:id/phases/:phaseId/later': { find: byPlan, need: 'drive' },
  'POST /api/plan-records/:id/phases/:phaseId/end': { find: byPlan, need: 'drive' },
  'PATCH /api/phase-notes/:id': { find: byPhaseNote, need: 'drive' },
  'POST /api/phase-removals/:id': { find: byPhaseRemoval, need: 'drive' },
  'POST /api/phase-changes/:id': { find: byPhaseChange, need: 'drive' },
  'POST /api/plan-records/:id/finish': { find: byPlan, need: 'drive' },
  'POST /api/plan-records/:id/documents': { find: byPlan, need: 'drive' },
  'POST /api/plan-finishes/:id/create': { find: byFinish, need: 'drive' },
  'POST /api/plan-finishes/:id/take': { find: byFinish, need: 'drive' },
  'DELETE /api/plan-finishes/:id': { find: byFinish, need: 'drive' },
  // a PR sync may push to the upstream and auto-merge, as the starter
  'POST /api/sessions/:id/sync-prs': { find: bySessionParam, need: 'drive' },
  'POST /api/sessions/:id/interrupt': { find: bySessionParam, need: 'stop' },
  'POST /api/sessions/:id/finish': { find: bySessionParam, need: 'stop' },
  'POST /api/inputs/:id/answer': { find: byInput, need: 'drive' },
  'POST /api/inputs/:id/overrule': { find: byInput, need: 'drive' },
  'POST /api/prs/:id/merge': { find: byPr, need: 'drive' },
  'POST /api/prs/:id/github-pr': { find: byPr, need: 'drive' },
  'POST /api/prs/:id/resolve-conflicts': { find: byPr, need: 'drive' },
  // only moves the caller's read point, but of a chat that is theirs
  'POST /api/assistant/read': { find: (_store, _p, body) => id((body as { session_id?: unknown } | undefined)?.session_id) || undefined, need: 'drive' },

  // new work: the handler checks the proposal card it comes from, if any
  'POST /api/projects/:key/batches': null,
  'POST /api/projects/:key/planner': null,
  'POST /api/projects/:key/github-check': null,
  'POST /api/projects/:key/releases': null,
  // the caller's own chats
  'POST /api/assistant/messages': null,
  'POST /api/assistant/new': null,
  'POST /api/items/:id/discuss': null,
  'POST /api/items/:id/discuss/new': null,
  'POST /api/chat-images': null,
  // a project's open PRs (DISP-111): a refresh acts on no session, and an approval is the caller's own review on GitHub
  'POST /api/projects/:key/prs/sync': null,
  'POST /api/prs/:id/approve': null,
  // schedules and cleanup: the handler checks who may
  'POST /api/projects/:key/schedules': null,
  'PATCH /api/schedules/:id': null,
  'DELETE /api/schedules/:id': null,
  'POST /api/schedules/:id/run': null,
  'POST /api/plans': null,
  // orchestrations check their starter in the route (routes/orchestrations.ts)
  'POST /api/orchestrations': null,
  'PATCH /api/orchestrations/:id': null,
  'POST /api/orchestrations/:id/approve': null,
  'POST /api/orchestrations/:id/decline': null,
  'POST /api/orchestrations/:id/pause': null,
  'POST /api/orchestrations/:id/resume': null,
  'POST /api/orchestrations/:id/stop': null,
  'POST /api/orchestration-steps/:id/skip': null,
  'POST /api/orchestration-steps/:id/retry': null,
  'POST /api/orchestration-steps/:id/worker': null,
  'POST /api/cleanup': null,
  'POST /api/cleanup/check': null,
};

/** May `p` reply to, answer, merge or move the session? */
export function canDrive(p: Pick<Principal, 'user' | 'legacy'>, s: Pick<Session, 'started_by'>, installOwner: string): boolean {
  return (p.user !== null && p.user === s.started_by) || (s.started_by === null && (p.user === installOwner || !!p.legacy));
}

/** May `p` interrupt or end the session? Its driver, and the install owner. */
export function canStop(p: Pick<Principal, 'user' | 'legacy'>, s: Pick<Session, 'started_by'>, installOwner: string): boolean {
  return canDrive(p, s, installOwner) || p.user === installOwner;
}

export const readOnlyMessage = (s: Pick<Session, 'started_by'>) => `Started by ${s.started_by ?? 'an API token'}: you can read it, not act on it.`;

/** Throws 403 unless `p` may drive the session. */
export function assertCanDrive(p: Pick<Principal, 'user' | 'legacy'>, s: Pick<Session, 'started_by'>, installOwner: string) {
  if (!canDrive(p, s, installOwner)) throw new HttpError(403, readOnlyMessage(s));
}

/** The session an /api route would act on that `p` may not, if any. */
export function refusedSession(store: Store, p: Principal, method: string, route: string, params: Params, body: unknown, installOwner: string): Session | null {
  const rule = SESSION_ROUTES[`${method} ${route}`];
  if (!rule) return null;
  const sessionId = rule.find(store, params, body);
  const s = sessionId ? store.session(sessionId) : undefined;
  if (!s) return null;
  const ok = rule.need === 'stop' ? canStop(p, s, installOwner) : canDrive(p, s, installOwner);
  return ok ? null : s;
}
