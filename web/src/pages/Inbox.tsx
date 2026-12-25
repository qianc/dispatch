import { ProjectKey } from '../components/ProjectBadge.tsx';
import { Link } from 'react-router';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { api, type FailedSession, type Inbox as InboxData } from '../api.ts';
import { cleanupReport, type CleanupAnswer, type CleanupReport } from '../cleanup.ts';
import { waitsOnOwner } from '../../../src/shared/attention.ts';
import { crossProjectSummary } from '../../../src/shared/types.ts';
import { Page } from '../components/Layout.tsx';
import { NextSteps } from '../components/nextSteps.tsx';
import { openTestCount, useFinalizeGroups } from '../components/manualTests.tsx';
import { NextPhases } from '../components/planPhase.tsx';
import { FailedActions } from '../components/failedActions.tsx';
import { PrOpenedBy } from '../components/PrState.tsx';
import { Button, Card, Chip, Empty, ErrorText, Section, cx, timeAgo } from '../components/ui.tsx';

type Idle = InboxData['idle'][number];
const ORDER: Record<Idle['attention']['kind'], number> = { login: 0, step_failed: 1, merge_blocked: 2, plan: 3, review: 4, proposal: 5, turn: 6, finished: 7, merged: 8, checking: 9, merging: 10 };
const LOOK: Record<Idle['attention']['kind'], { tone: 'bad' | 'run' | 'wait' | 'ok'; label: string; icon: string; spin?: boolean }> = {
  login: { tone: 'bad', label: 'Needs sign-in', icon: 'M15 3h4a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2h-4M10 17l5-5-5-5M15 12H3' },
  merge_blocked: { tone: 'bad', label: 'Merge stopped', icon: 'M12 8v5M12 16.5v.5M10.3 3.9 2.6 17.5A2 2 0 0 0 4.3 20.5h15.4a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z' },
  // in progress, like a running session: Dispatch checks and merges it, nothing to do yet
  checking: { tone: 'run', label: 'Checking', icon: 'M21 12a9 9 0 1 1-6.219-8.56', spin: true },
  merging: { tone: 'run', label: 'Merging', icon: 'M21 12a9 9 0 1 1-6.219-8.56', spin: true },
  review: { tone: 'wait', label: 'Ready to review', icon: 'M6 3v12M18 9a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM6 21a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM18 9a9 9 0 0 1-9 9' },
  proposal: { tone: 'wait', label: 'Proposal to act on', icon: 'M9 11l3 3 8-8M20 12v6a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h9' },
  turn: { tone: 'wait', label: 'Your reply', icon: 'M4 5h16v11H9l-5 4z' },
  // an orchestrator: its plan waits for a yes, or one of its steps failed
  plan: { tone: 'wait', label: 'Orchestrator needs you', icon: 'M9 11l3 3 8-8M20 12v6a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h9' },
  step_failed: { tone: 'bad', label: 'Step failed', icon: 'M12 8v5M12 16.5v.5M10.3 3.9 2.6 17.5A2 2 0 0 0 4.3 20.5h15.4a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z' },
  merged: { tone: 'ok', label: 'Done and merged', icon: 'M5 12.5l4.5 4.5L19 7.5' },
  // an orchestrator that called finish (DISP-121): its text says when the goal is not fully met
  finished: { tone: 'ok', label: 'Orchestrator finished', icon: 'M5 12.5l4.5 4.5L19 7.5' },
};
const TONE_TEXT = { bad: 'text-bad', run: 'text-run', wait: 'text-wait', ok: 'text-ok' };
const TONE_EDGE = { bad: 'border-l-bad', run: 'border-l-run', wait: 'border-l-wait', ok: 'border-l-ok' };

/** An idle session: what it needs from you in plain words, and buttons for the usual next steps. */
function TurnCard({ s }: { s: Idle }) {
  // a finished orchestrator whose goal is not met is not a green success (DISP-121)
  const look = s.attention.kind === 'finished' && !s.attention.met ? { ...LOOK.finished, tone: 'wait' as const } : LOOK[s.attention.kind];
  return (
    <div className={cx('mx-3 rounded-xl bg-panel border border-line border-l-[3px] px-3 py-2.5', TONE_EDGE[look.tone])}>
      <Link to={`/s/${s.id}`} className="block">
        <div className="flex items-center gap-2">
          <ProjectKey k={s.project_key} badge />
          <span className="flex-1 min-w-0 truncate font-medium">{s.title}</span>
          <span className="text-faint text-[12px] shrink-0">{timeAgo(s.updated_at)}</span>
        </div>
        <div className={cx('flex items-start gap-1.5 mt-1.5 text-[14px] font-medium', TONE_TEXT[look.tone])}>
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className={cx('shrink-0 mt-0.5', look.spin && 'animate-spin')}><path d={look.icon} /></svg>
          <span><span className="sr-only">{look.label}: </span>{s.attention.text}</span>
        </div>
        {s.card_text && <p className="text-[13px] text-muted mt-1 line-clamp-2">{s.card_text}</p>}
      </Link>
      <NextSteps sessionId={s.id} kind={s.kind} projectKey={s.project_key} attention={s.attention} openTests={s.open_tests} canMove={s.can_move} />
    </div>
  );
}

/** A failed session (DISP-81): why it failed, and its actions (ignore, ask what would fix it, retry). */
function FailedCard({ s }: { s: FailedSession }) {
  return (
    <div className={cx('mx-3 rounded-xl bg-panel border border-line border-l-[3px] px-3 py-2.5', TONE_EDGE.bad)}>
      <Link to={`/s/${s.id}`} className="block">
        <div className="flex items-center gap-2">
          <ProjectKey k={s.project_key} badge />
          <span className="flex-1 min-w-0 truncate font-medium">{s.title}</span>
          <span className="text-faint text-[12px] shrink-0">{timeAgo(s.updated_at)}</span>
        </div>
        <p className="mt-1.5 text-[14px] font-medium text-bad"><span className="sr-only">Failed: </span>{s.reason}</p>
      </Link>
      {s.login_needed && <p className="text-[13px] text-muted mt-1">Open the session for the sign-in steps.</p>}
      <FailedActions s={s} />
    </div>
  );
}

export function Inbox() {
  const { data } = useQuery({ queryKey: ['inbox'], queryFn: () => api.get<InboxData>('/inbox') });
  const { data: worker } = useQuery({ queryKey: ['worker'], queryFn: () => api.get<{ connected: boolean }>('/worker'), refetchInterval: 15_000 });
  const testsLeft = openTestCount(useFinalizeGroups().data);
  if (!data) return <Page title="Inbox"><Empty>Loading…</Empty></Page>;
  const sessionById = new Map(data.sessions.map((s) => [s.id, s]));
  const checking = data.idle.filter((s) => !waitsOnOwner(s.attention));
  const yours = data.idle.filter((s) => waitsOnOwner(s.attention));
  const failed = data.failed ?? [];
  const phases = data.phases ?? [];
  const nothing = !phases.length && !data.inputs.length && !data.idle.length && !failed.length && !data.prs.length && !data.cleanup;
  return (
    <Page title="Inbox" subtitle="Everything waiting on you" wide>
      {worker && !worker.connected && (
        <div className="m-3 rounded-lg border border-bad/30 bg-bad/10 text-bad text-sm px-3 py-2">The worker is not connected. Sessions will start when it is back.</div>
      )}
      {nothing && <Empty>Nothing needs you right now.</Empty>}
      {data.inputs.length > 0 && (
        <Section title="Questions & approvals">
          <Card>
            {data.inputs.map((i) => {
              const s = sessionById.get(i.session_id);
              const p = i.payload;
              const text = p.kind === 'plan_approval' ? 'Plan ready for approval' : p.kind === 'cross_project' ? crossProjectSummary(p) : p.questions.map((q) => q.question).join(' · ');
              return (
                <Link key={i.id} to={`/s/${i.session_id}`} className="block px-3 py-2.5 border-b border-line last:border-b-0 active:bg-raised">
                  <div className="flex items-center gap-2">
                    <ProjectKey k={s?.project_key} badge />
                    <span className="flex-1 min-w-0 truncate font-medium">{s?.title}</span>
                    <Chip tone="wait">{p.kind === 'plan_approval' ? 'Plan' : p.kind === 'cross_project' ? 'Access' : 'Question'}</Chip>
                  </div>
                  <div className="flex gap-2 text-[13px] text-muted mt-0.5">
                    <span className="flex-1 min-w-0 line-clamp-2">{text}</span>
                    <span className="text-faint text-[12px]">{timeAgo(i.created_at)}</span>
                  </div>
                </Link>
              );
            })}
          </Card>
        </Section>
      )}
      {yours.length > 0 && (
        <Section title="Your turn">
          <div className="grid grid-cols-1 gap-2 lg:grid-cols-2 lg:gap-x-0 lg:items-start">
            {yours.sort((a, b) => ORDER[a.attention.kind] - ORDER[b.attention.kind]).map((s) => <TurnCard key={s.id} s={s} />)}
          </div>
        </Section>
      )}
      <NextPhases phases={phases} />
      {failed.length > 0 && (
        <Section title="Failed">
          <div className="grid grid-cols-1 gap-2 lg:grid-cols-2 lg:gap-x-0 lg:items-start">
            {failed.map((s) => <FailedCard key={s.id} s={s} />)}
          </div>
        </Section>
      )}
      {checking.length > 0 && (
        <Section title="Checking and merging">
          <div className="grid grid-cols-1 gap-2 lg:grid-cols-2 lg:gap-x-0 lg:items-start">
            {checking.map((s) => <TurnCard key={s.id} s={s} />)}
          </div>
        </Section>
      )}
      <div className="lg:grid lg:grid-cols-2 lg:items-start">
      {data.cleanup && <CleanupCard offer={data.cleanup} />}
      {data.prs.length > 0 && (
        <Section title="To review">
          <Card>
            {data.prs.map((pr) => (
              <Link key={pr.id} to={`/pr/${pr.id}`} className="flex items-center gap-2 px-3 py-2.5 border-b border-line last:border-b-0 active:bg-raised">
                <span className="text-[12px] text-faint shrink-0">{pr.local ? `${pr.repo_full_name.split('/')[1]} branch` : `${pr.repo_full_name.split('/')[1]}#${pr.number}`}</span>
                <span className="flex-1 min-w-0 truncate">{pr.title}</span>
                <PrOpenedBy pr={pr} className="shrink-0 hidden sm:inline" />
                {pr.mergeable === false && <Chip tone="bad">Conflict</Chip>}
              </Link>
            ))}
          </Card>
        </Section>
      )}
      </div>
      {/* the phone's way to the manual tests for later (DISP-314) */}
      <Card className="mt-5">
        <Link to="/finalize" className="flex items-center gap-2 px-3 py-2.5 active:bg-raised">
          <span className="flex-1">Finalize</span>
          {testsLeft > 0 && <span className="text-[13px] text-faint">{testsLeft}</span>}
        </Link>
      </Card>
    </Page>
  );
}

/** Finished sessions left worktrees or merged branches on disk: offer to remove them. */
function CleanupCard({ offer }: { offer: NonNullable<InboxData['cleanup']> }) {
  const qc = useQueryClient();
  const [open, setOpen] = useState(false);
  // what the last Clean up could not remove; with nothing left the card goes, with no message
  const [report, setReport] = useState<CleanupReport | null>(null);
  const clean = useMutation({
    mutationFn: () => api.post<CleanupAnswer>('/cleanup'),
    onSuccess: (answer) => {
      setReport(cleanupReport(answer, offer));
      return qc.invalidateQueries({ queryKey: ['inbox'] });
    },
  });
  // which machines hold them (DISP-310)
  const workers = [...new Set(offer.sessions.map((s) => s.worker).filter(Boolean))];
  const parts = [offer.branches ? `${offer.branches} merged branch${offer.branches === 1 ? '' : 'es'}` : '', offer.worktrees ? `${offer.worktrees} worktree${offer.worktrees === 1 ? '' : 's'}` : ''].filter(Boolean);
  return (
    <Section title="Tidy up">
      <div className="mx-3 rounded-xl bg-panel border border-line px-3 py-2.5">
        <p className="text-[14px]">
          {parts.length > 0 && <>{offer.sessions.length} finished session{offer.sessions.length === 1 ? '' : 's'} left {parts.join(' and ')} on disk{workers.length ? `, on ${workers.join(', ')}` : ''}.</>}
          {parts.length > 0 && !!offer.checked_out && ' '}
          {!!offer.checked_out && <>{offer.checked_out} merged branch{offer.checked_out === 1 ? ' is' : 'es are'} checked out in a worktree outside {offer.checked_out === 1 ? 'its' : 'their'} session folder; remove that worktree first.</>}
        </p>
        <p className="text-[12.5px] text-muted mt-0.5">Clean up removes them. Branches that are not merged, and worktrees with uncommitted changes, stay.</p>
        {report && (
          <div className="mt-2 text-[13px]">
            {report.removed && <p className="text-muted">{report.removed}</p>}
            <p className="text-wait">{report.title}</p>
            <ul className="mt-0.5 text-muted space-y-0.5">
              {report.kept.map((k, i) => (
                <li key={i} className="break-words">
                  <Link to={`/s/${k.session_id}`} className="text-fg">{k.session}</Link>
                  {' · '}{k.repo && `${k.repo} `}{k.worker && `@ ${k.worker} `}{k.what}: {k.reason}
                </li>
              ))}
            </ul>
          </div>
        )}
        {open && (
          <ul className="mt-2 text-[13px] text-muted space-y-0.5">
            {offer.sessions.map((s) => (
              <li key={s.id} className="truncate">
                <Link to={`/s/${s.id}`} className="text-fg">{s.project_key ? `${s.project_key} ` : ''}#{s.id} {s.title}</Link>
                {s.worker && ` @ ${s.worker}`}
                {' · '}{[s.branches ? `${s.branches} branch${s.branches === 1 ? '' : 'es'}` : '', s.worktrees ? `${s.worktrees} worktree${s.worktrees === 1 ? '' : 's'}` : ''].filter(Boolean).join(', ')}
                {s.checked_out?.map((c) => <span key={c.repo} className="block truncate">{c.repo}: branch checked out in {c.path}</span>)}
              </li>
            ))}
          </ul>
        )}
        <div className="flex gap-2 mt-2.5">
          <Button small variant="primary" disabled={clean.isPending} onClick={() => clean.mutate()}>{clean.isPending ? 'Cleaning up…' : 'Clean up'}</Button>
          <Button small onClick={() => setOpen(!open)}>{open ? 'Hide list' : 'Show list'}</Button>
        </div>
        <ErrorText error={clean.error} />
      </div>
    </Section>
  );
}
