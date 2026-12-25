import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate } from 'react-router';
import type { Attention, OpenProposal } from '../../../src/shared/types.ts';
import { api, type Project, type Repo } from '../api.ts';
import { useChosenWorker, useRunOptions, useSentOptions } from './batch.tsx';
import { sureToEnd } from './planSession.tsx';
import { useCardEdits, useCardPicks, useProposalActions } from './proposals.ts';
import { SignInPanel } from './signIn.tsx';
import { Button, ErrorText, cx } from './ui.tsx';

interface Ask { label: string; text: string }

/** Ready-made replies for what a session needs. They go to Claude as your next message. */
export function asksFor(a: Attention): Ask[] {
  if (a.kind === 'merge_blocked') {
    return [
      { label: 'Explain the merge failure', text: `${a.text}\n\nExplain in plain words what went wrong and what the options are. Do not change anything yet.` },
      { label: 'Try to fix it', text: `${a.text}\n\nFix it: bring the branch up to date with the default branch, resolve any conflicts, run the tests, and push. Then tell me when it is ready to merge.` },
      { label: 'Tell me what to do', text: `${a.text}\n\nWhat do you need from me to get this merged? Give me short, concrete steps.` },
    ];
  }
  if (a.kind === 'merged') {
    return [
      { label: 'Any checks for me?', text: 'Are there any verifications owned by me? List what I should check by hand, with exact steps.' },
      { label: 'Show new output', text: 'Show me examples of the new or updated output from this work (for example screenshots, sample files, or before/after). Link to the files in the repo so I can open them in the app.' },
    ];
  }
  // a finished orchestrator whose goal is not met: it plans what is left, and the owner approves it (DISP-121)
  if (a.kind === 'finished' && !a.met) {
    return [
      { label: 'Re-plan', text: 'The goal is not fully met. Propose a change of the plan for what failed or was skipped (with amend_plan or set_plan), with one line per step on why it will work this time. Start nothing until I approve it.' },
    ];
  }
  if (a.kind === 'review') {
    return [
      { label: 'Summarise the change', text: 'Summarise what changed in this branch and why, and anything I should look at closely before merging.' },
    ];
  }
  return [];
}

/**
 * A planning chat's open card, as the card in the chat offers it: start the batch or create the
 * items as proposed, or dismiss it. Dismissing the last open card completes the planning chat.
 */
function ProposalActions({ sessionId, projectKey, card, many }: { sessionId: number; projectKey: string; card: OpenProposal; many: boolean }) {
  const { data: project } = useQuery({ queryKey: ['project', projectKey], queryFn: () => api.get<Project & { repos?: Repo[] }>(`/projects/${projectKey}`) });
  const [options] = useRunOptions(projectKey);
  const p = card.proposal;
  const [workerId] = useChosenWorker(project ?? { worker_id: null }, p.type === 'batch' ? p.worker : undefined);
  const sent = useSentOptions(options, workerId, project);
  const { start, create, dismiss, busy, error } = useProposalActions({ sessionId, eventId: card.event_id, project });
  // what was unticked on the card in the chat stays out here too
  const [picked] = useCardPicks(sessionId, card.event_id, p.type === 'batch' ? p.item_ids : []);
  // and so do the card's other edits: new items left out, title, instructions, plan first (DISP-245)
  const newItems = p.type === 'batch' ? p.new_items : p.items;
  const [edits] = useCardEdits(sessionId, card.event_id, {
    new_picked: newItems.map((_, i) => i),
    title: p.type === 'batch' ? p.title : '',
    prompt: p.type === 'batch' ? p.prompt : '',
    force_plan: p.type === 'batch' ? p.force_plan : false,
  });
  const pickedNew = newItems.filter((_, i) => edits.new_picked.includes(i));
  return (
    <>
      {p.type === 'batch' ? (
        <Button small variant="primary" disabled={busy || !project || (!picked.size && !pickedNew.length)} onClick={() => start.mutate({ title: edits.title, item_ids: [...picked], new_items: pickedNew, prompt: edits.prompt, force_plan: edits.force_plan, options: sent })}>
          Start {many ? `"${edits.title}"` : 'batch'} ({picked.size + pickedNew.length})
        </Button>
      ) : (
        <Button small variant="primary" disabled={busy || !pickedNew.length} onClick={() => create.mutate({ items: pickedNew, source_id: p.source_id })}>
          Create {pickedNew.length} item{pickedNew.length === 1 ? '' : 's'}
        </Button>
      )}
      <Button small disabled={busy} onClick={() => dismiss.mutate()} aria-label={many ? `Dismiss ${p.type === 'batch' ? `"${p.title}"` : 'the items'}` : undefined}>Dismiss</Button>
      <ErrorText error={error} />
    </>
  );
}

/**
 * Whether an idle session's own page shows NextSteps (DISP-124): for any kind, as the Inbox does,
 * except where the page has the controls itself: an orchestrator's plan, and a planning chat's
 * cards in the chat. The Assistant chat is never complete, so it has none (DISP-128). A finished
 * orchestrator has them: its plan has nothing left to do (DISP-121).
 */
export const nextStepsOnPage = (s: { kind: string }, a: Attention) =>
  a.kind === 'finished' || (s.kind !== 'orchestrator' && s.kind !== 'assistant' && a.kind !== 'proposal' && a.kind !== 'plan' && a.kind !== 'step_failed');

/**
 * What an idle session needs, with buttons. Ready-made replies are sent and open the session so
 * you see the answer; "Mark as complete" closes it in place, and so does "Move to Finalize", which
 * is there when it has manual tests left to do (DISP-314). A planning session's end deletes its folder:
 * it asks first, and is not the button that stands out, as most of its turns only wait for a reply (DISP-317).
 */
export function NextSteps({ sessionId, kind, projectKey, attention, compact, openTests = 0, canMove = false }: { sessionId: number; kind?: string; projectKey?: string | null; attention: Attention; compact?: boolean; openTests?: number; canMove?: boolean }) {
  const nav = useNavigate();
  const qc = useQueryClient();
  const send = useMutation({
    mutationFn: (text: string) => api.post(`/sessions/${sessionId}/messages`, { text }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['inbox'] });
      nav(`/s/${sessionId}`);
    },
  });
  const complete = useMutation({
    mutationFn: () => api.post(`/sessions/${sessionId}/finish`, { status: 'completed', cleanup: false }), // the janitor removes merged branches and worktrees
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['inbox'] });
      qc.invalidateQueries({ queryKey: ['session', sessionId] });
      qc.invalidateQueries({ queryKey: ['sessions'] });
    },
  });
  const move = useMutation({
    mutationFn: () => api.post(`/sessions/${sessionId}/finalize`),
    onSuccess: () => {
      for (const queryKey of [['inbox'], ['session', sessionId], ['sessions'], ['manual-tests'], ['session-tests', sessionId]]) qc.invalidateQueries({ queryKey });
    },
  });
  const plans = kind === 'plan';
  const end = () => (!plans || sureToEnd('Mark this planning session as complete?')) && complete.mutate();
  const busy = send.isPending || complete.isPending || move.isPending;
  const asks = asksFor(attention);
  // a signed-out account: Retry comes first, so the owner does not close the work by mistake (DISP-60)
  if (attention.kind === 'login') {
    return (
      <div className={cx(compact ? '' : 'mt-2.5')}>
        <SignInPanel sessionId={sessionId} help={attention.login} busy={busy} onComplete={end} />
        <ErrorText error={complete.error} />
      </div>
    );
  }
  return (
    <div className={cx('flex flex-wrap gap-2', compact ? '' : 'mt-2.5')}>
      {/* the same primary button wherever closing it is the next step: merged, a turn with no ready-made reply (DISP-113), a finished orchestrator (DISP-121) */}
      {(attention.kind === 'merged' || attention.kind === 'turn' || attention.kind === 'finished') && (
        <Button small variant={plans ? undefined : 'primary'} disabled={busy} onClick={end}>✓ Mark as complete</Button>
      )}
      {canMove && openTests > 0 && <Button small disabled={busy} onClick={() => move.mutate()}>Move to Finalize</Button>}
      {(attention.kind === 'review' || attention.kind === 'merge_blocked' || attention.kind === 'checking' || attention.kind === 'merging') && (
        <Link to={`/pr/${attention.pr_id}`} className="inline-flex items-center h-8 px-2.5 rounded-lg text-[13px] font-medium bg-raised border border-line active:bg-line">
          {attention.kind === 'review' ? 'Review & merge' : 'See the change'}
        </Link>
      )}
      {attention.kind === 'proposal' && projectKey && attention.proposals.map((c) => (
        <ProposalActions key={c.event_id} sessionId={sessionId} projectKey={projectKey} card={c} many={attention.proposals.length > 1} />
      ))}
      {attention.kind === 'proposal' && (
        <Link to={`/s/${sessionId}`} className="inline-flex items-center h-8 px-2.5 rounded-lg text-[13px] font-medium bg-raised border border-line active:bg-line">{kind === 'plan' ? 'Open' : 'Open to edit'}</Link>
      )}
      {/* an orchestrator: its page has the plan with Approve, and Retry and Skip on a failed step */}
      {(attention.kind === 'plan' || attention.kind === 'step_failed') && (
        <Link to={`/s/${sessionId}`} className="inline-flex items-center h-8 px-2.5 rounded-lg text-[13px] font-medium bg-raised border border-line active:bg-line">Open the plan</Link>
      )}
      {asks.map((a) => (
        <Button key={a.label} small disabled={busy} onClick={() => send.mutate(a.text)}>{a.label}</Button>
      ))}
      <ErrorText error={send.error ?? complete.error ?? move.error} />
    </div>
  );
}
