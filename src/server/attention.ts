import type { Attention, PullRequest, Session } from '../shared/types.ts';
import { attentionOf } from '../shared/attention.ts';
import type { Ctx } from './routes/ctx.ts';

/** What a session needs from you, for the inbox and its page alike (DISP-159): a PR being merged shows as merging. */
export function sessionAttention(ctx: Pick<Ctx, 'store' | 'orchestrator' | 'github'>, s: Session, prs: PullRequest[]): Attention | null {
  return s.kind === 'orchestrator' ? ctx.orchestrator.attention(s.id)
    : attentionOf(s, prs, s.kind === 'planner' ? ctx.store.proposalEvents(s.id) : [], ctx.github.mergingNow);
}

/** Sessions of these kinds change something the owner can test by hand (DISP-314). */
export const hasManualTests = (s: Pick<Session, 'kind'>) => s.kind === 'work' || s.kind === 'orchestrator';

/** May it move to Finalize: it is idle, and all it needs is to be marked complete (DISP-314). */
export function canMove(s: Pick<Session, 'kind' | 'status'>, a: Attention | null): boolean {
  return hasManualTests(s) && s.status === 'idle' && (a?.kind === 'merged' || a?.kind === 'turn' || a?.kind === 'finished');
}
