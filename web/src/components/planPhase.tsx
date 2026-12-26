// A phase at work (DISP-317): its start, what it waits for, how it ended and what happens then, and its line in Needs you.
import { useState, type ReactNode } from 'react';
import { Link } from 'react-router';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import type { InboxPhase, Plan, PlanPhase } from '../../../src/shared/types.ts';
import { inboxPhaseText } from '../../../src/shared/attention.ts';
import { finishState, mayUpdate } from '../../../src/shared/planState.ts';
import { api } from '../api.ts';
import { usePlanAction } from '../planData.ts';
import { replaces } from '../planRecord.ts';
import { NewOrchestrationForm } from './orchestration.tsx';
import { Label } from './planChange.tsx';
import { Button, ErrorText, Md, Section, Sheet, cx } from './ui.tsx';

const Box = ({ tone, children }: { tone: 'ok' | 'wait' | 'plain'; children: ReactNode }) => (
  <div className={cx('rounded-xl border px-3 py-2.5', tone === 'ok' ? 'border-ok/40 bg-ok/5' : tone === 'wait' ? 'border-wait/40 bg-wait/5' : 'border-line')}>{children}</div>
);

/** What can be done with this phase now, and what it waits for. Null for one whose turn has not come, or is over. */
export function PhaseNow({ plan, phase: p }: { plan: Plan; phase: PlanPhase }) {
  const act = usePlanAction(plan);
  const docs = usePlanAction(plan);
  const [open, setOpen] = useState<'start' | 'move' | null>(null);
  if (p.status !== 'ready' && p.status !== 'running') return null;
  const path = `/plan-records/${plan.id}/phases/${p.id}`;
  const reviews = plan.documents.flatMap((d) => d.prs.filter((x) => x.state === 'open'));
  const finish = finishState(plan);
  const links = <div className="flex flex-wrap gap-x-4">{reviews.map((x) => <Link key={x.id} to={`/pr/${x.id}`} className="text-accent inline-flex items-center min-h-8 max-lg:min-h-11">{x.repo}</Link>)}</div>;
  const end = (body: Record<string, unknown>) => act.mutate({ path: `${path}/end`, body });
  // one without an orchestration has only its items to go by
  const markDone = () => (p.status === 'running' ? end({ how: 'done' }) : act.mutate({ path: `${path}/status`, body: { to: 'done' } }));
  const done = p.ended && (
    <Box tone={p.ended.met ? 'ok' : 'wait'}>
      <p className="break-words">{p.ended.text}</p>
      {p.ended.choose && p.handover?.left && <div className="mt-2"><Label>What is left</Label><Md className="text-[14px]">{p.handover.left}</Md></div>}
      {plan.can_edit && (
        <div className="flex flex-wrap gap-2 mt-2">
          {p.ended.choose ? (
            <>
              <Button variant="primary" className="max-lg:h-11" disabled={act.isPending} onClick={() => end({ how: 'go_on' })}>Go on with it</Button>
              <Button className="max-lg:h-11" disabled={act.isPending} onClick={() => setOpen('move')}>Move the rest to a later phase</Button>
              <Button className="max-lg:h-11" disabled={act.isPending} onClick={() => confirm(`Call phase ${p.position} done? What is left stays in what it handed over. This cannot be undone.`) && end({ how: 'done' })}>Call it done</Button>
            </>
          ) : <Button variant="primary" className="max-lg:h-11" disabled={act.isPending} onClick={markDone}>Mark phase done</Button>}
        </div>
      )}
    </Box>
  );
  const behind = plan.start?.documents_behind ?? [];
  // a proposal of Claude's that fits the plan writes them too, and waits for an answer
  const canUpdate = behind.length > 0 && mayUpdate(plan);
  const start = p.status === 'ready' && plan.state === 'open' && (
    p.start_when_merged ? (
      <Box tone="plain">
        <p>{reviews.length ? `It starts by itself once ${reviews.length === 1 ? 'this is' : 'these are'} merged:` : 'It starts by itself once the documents are merged.'}</p>
        {reviews.length > 0 && links}
        {plan.can_edit && <Button small className="mt-1 max-lg:h-11" disabled={act.isPending} onClick={() => act.mutate({ path: `${path}/later` })}>Do not start by itself</Button>}
      </Box>
    ) : reviews.length ? <div><p className="text-muted">Merge the plan's documents first:</p>{links}</div>
      : finish === 'running' || finish === 'stopped' || finish === 'stopped_old' ? <p className="text-muted">It can start when {plan.proposal!.again ? 'the documents are written' : 'finishing the plan is through'}.</p>
      : plan.changes.some((c) => c.phase_id === p.id) ? plan.can_edit && <p className="text-muted">Answer Claude's change to phase {p.position} first. Then it can start.</p>
      : plan.can_edit && plan.start?.phase_id === p.id && <Button variant={p.ended ? undefined : 'primary'} className="max-lg:h-11" onClick={() => setOpen('start')}>Start phase {p.position}</Button>
  );
  return (
    <>
      {p.start_note && <Box tone="wait"><p role="status" className="break-words">{p.start_note}</p></Box>}
      {p.status === 'running' && p.orchestration_id && <Link to={`/s/${p.orchestration_id}`} className="text-accent inline-flex items-center max-lg:min-h-11">Open its orchestration</Link>}
      {done}
      {start}
      <ErrorText error={act.error} />
      <Sheet open={open === 'start'} onClose={() => setOpen(null)} title={`Start phase ${p.position}`}>
        {open === 'start' && plan.start && (
          <>
            {behind.length > 0 && (
              <p className="mb-3 text-[14px] text-wait break-words">The documents in {behind.join(' and ')} do not say what the plan says now. {canUpdate ? 'Update them first, or start without that' : "Create Claude's proposal to write them, or start without that"}: the goal below is from the plan as it is now.{canUpdate && replaces(plan) && ` ${replaces(plan)}`}</p>
            )}
            <NewOrchestrationForm onDone={() => setOpen(null)} preset={{
              title: p.title, goal: plan.start.goal, project_keys: plan.project_keys, phase_id: p.id, picked: plan.start.input,
              ...(canUpdate && { update: (start) => docs.mutateAsync({ path: `/plan-records/${plan.id}/documents`, body: { start } }) }),
            }} />
          </>
        )}
      </Sheet>
      {open === 'move' && <MoveSheet plan={plan} phase={p} busy={act.isPending} error={act.error} onClose={() => setOpen(null)} onMove={(into) => end({ how: 'move', into })} />}
    </>
  );
}

/** Where what is left of a phase goes. The button is the yes: the phase is done after it. */
function MoveSheet({ plan, phase: p, busy, error, onClose, onMove }: { plan: Plan; phase: PlanPhase; busy: boolean; error: Error | null; onClose: () => void; onMove: (into: number | null) => void }) {
  const later = plan.phases.filter((x) => x.status === 'outline' || x.status === 'ready');
  const [picked, setPicked] = useState<number | null>(later[0]?.id ?? null);
  // it can start or be dropped while this is open
  const into = later.find((x) => x.id === picked) ?? null;
  const open = p.items.filter((i) => i.status !== 'done' && i.status !== 'canceled').length;
  return (
    <Sheet open onClose={onClose} title="Move the rest to a later phase">
      <p className="mb-3 text-[14px] text-muted break-words">What is left becomes a note there{open ? `, with the ${open === 1 ? 'item that is' : `${open} items that are`} still open` : ''}. Phase {p.position} is done then, which cannot be undone.</p>
      <div role="radiogroup" aria-label="Where it goes" className="rounded-xl border border-line text-[14px]">
        {[...later, null].map((x) => (
          <label key={x?.id ?? 'new'} className="flex items-center gap-2.5 min-h-11 px-3 py-2 border-b border-line last:border-b-0 cursor-pointer hover:bg-raised">
            <input type="radio" name="into" className="size-4 shrink-0 accent-accent-strong" checked={into === x} onChange={() => setPicked(x?.id ?? null)} />
            <span className="min-w-0 break-words">{x ? `Phase ${x.position}: ${x.title}` : 'A new phase after this one'}</span>
          </label>
        ))}
      </div>
      <ErrorText error={error} />
      <div className="flex gap-2 mt-4">
        <Button className="flex-1 max-lg:h-11" onClick={onClose}>Cancel</Button>
        <Button variant="primary" className="flex-1 max-lg:h-11" disabled={busy} onClick={() => onMove(into?.id ?? null)}>{into ? `Move it to phase ${into.position}` : 'Add the phase'}</Button>
      </div>
    </Sheet>
  );
}

/** The phases that are ready after another one ended, until you start one or say Later, and those that ended with something left. */
export function NextPhases({ phases }: { phases: InboxPhase[] }) {
  if (!phases.length) return null;
  return (
    <Section title="Plans">
      <div className="grid grid-cols-1 gap-2 lg:grid-cols-2 lg:gap-x-0 lg:items-start">
        {phases.map((p) => <NextPhase key={p.phase_id} p={p} />)}
      </div>
    </Section>
  );
}

function NextPhase({ p }: { p: InboxPhase }) {
  const qc = useQueryClient();
  const later = useMutation({
    mutationFn: () => api.post<Plan>(`/plan-records/${p.plan_id}/phases/${p.phase_id}/later`),
    onSuccess: (plan) => {
      qc.setQueryData(['plan', p.plan_id], plan);
      return qc.invalidateQueries({ queryKey: ['inbox'] });
    },
  });
  return (
    <div className="mx-3 rounded-xl bg-panel border border-line border-l-[3px] border-l-wait px-3 py-2.5">
      <Link to={`/plans/${p.plan_id}`} className="block">
        <div className="flex items-center gap-2">
          <span className="flex-1 min-w-0 truncate font-medium">{p.plan_title}</span>
          <span className="text-faint text-[12px] shrink-0">{p.project_keys.join(' · ')}</span>
        </div>
        <p className="mt-1.5 text-[14px] font-medium text-wait break-words">{p.note ?? inboxPhaseText(p)}</p>
      </Link>
      <div className="flex gap-2 mt-2.5">
        <Link to={`/plans/${p.plan_id}`} className="inline-flex items-center h-8 max-lg:h-11 px-2.5 rounded-lg text-[13px] font-medium bg-raised border border-line active:bg-line">Open the plan</Link>
        {/* what happens with the rest cannot wait: until then nothing of the plan goes on */}
        {p.kind !== 'choose' && <Button small className="max-lg:h-11" disabled={later.isPending} onClick={() => later.mutate()}>Later</Button>}
      </div>
      <ErrorText error={later.error} />
    </div>
  );
}
