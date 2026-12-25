import type { Attention, PullRequest, Session } from '../shared/types.ts';
import { attentionOf, planAttention } from '../shared/attention.ts';
import type { Ctx } from './routes/ctx.ts';

/** What a session needs from you, for the inbox and its page alike (DISP-159): a PR being merged shows as merging. */
export function sessionAttention(ctx: Pick<Ctx, 'store' | 'orchestrator' | 'github' | 'records'>, s: Session, prs: PullRequest[]): Attention | null {
  if (s.kind === 'plan' && !s.login_needed) {
    const plan = ctx.records.ofSession(s.id);
    const text = plan && planAttention(plan);
    if (text) return { kind: 'proposal', proposals: [], text };
  }
  // no agent worked in it and there is no review yet: what stopped is on the plan
  if (!prs.length && !s.sdk_session_id && ctx.store.documentsPlan(s.id)) return null;
  return s.kind === 'orchestrator' ? ctx.orchestrator.attention(s.id)
    : attentionOf(s, prs, s.kind === 'planner' ? ctx.store.proposalEvents(s.id) : [], ctx.github.mergingNow);
}

/** Sessions of these kinds change something the owner can test by hand (DISP-314). */
export const hasManualTests = (s: Pick<Session, 'kind'>) => s.kind === 'work' || s.kind === 'orchestrator';

/** May it move to Finalize: it is idle, and all it needs is to be marked complete (DISP-314). */
export function canMove(s: Pick<Session, 'kind' | 'status'>, a: Attention | null): boolean {
  return hasManualTests(s) && s.status === 'idle' && (a?.kind === 'merged' || a?.kind === 'turn' || a?.kind === 'finished');
}
