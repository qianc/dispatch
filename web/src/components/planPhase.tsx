// A phase at work (DISP-317): its start, what it waits for, how it ended, and its line in Needs you.
import { useState, type ReactNode } from 'react';
import { Link } from 'react-router';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import type { InboxPhase, Plan, PlanPhase } from '../../../src/shared/types.ts';
import { finishState } from '../../../src/shared/planState.ts';
import { api } from '../api.ts';
import { usePlanAction } from '../planData.ts';
import { NewOrchestrationForm } from './orchestration.tsx';
import { Button, ErrorText, Section, Sheet, cx } from './ui.tsx';

const Box = ({ tone, children }: { tone: 'ok' | 'wait' | 'plain'; children: ReactNode }) => (
  <div className={cx('rounded-xl border px-3 py-2.5', tone === 'ok' ? 'border-ok/40 bg-ok/5' : tone === 'wait' ? 'border-wait/40 bg-wait/5' : 'border-line')}>{children}</div>
);

/** What can be done with this phase now, and what it waits for. Null for one whose turn has not come, or is over. */
export function PhaseNow({ plan, phase: p }: { plan: Plan; phase: PlanPhase }) {
  const act = usePlanAction(plan);
  const [starting, setStarting] = useState(false);
  if (p.status !== 'ready' && p.status !== 'running') return null;
  const path = `/plan-records/${plan.id}/phases/${p.id}`;
  const reviews = plan.documents.flatMap((d) => d.prs.filter((x) => x.state === 'open'));
  const finish = finishState(plan);
  const links = <div className="flex flex-wrap gap-x-4">{reviews.map((x) => <Link key={x.id} to={`/pr/${x.id}`} className="text-accent inline-flex items-center min-h-8 max-lg:min-h-11">{x.repo}</Link>)}</div>;
  const done = p.ended && (
    <Box tone={p.ended.met ? 'ok' : 'wait'}>
      <p className="break-words">{p.ended.text}</p>
      {plan.can_edit && <Button variant="primary" className="mt-2 max-lg:h-11" disabled={act.isPending} onClick={() => confirm(`Mark phase ${p.position} done? This cannot be undone.`) && act.mutate({ path: `${path}/status`, body: { to: 'done' } })}>Mark phase done</Button>}
    </Box>
  );
  const start = p.status === 'ready' && plan.state === 'open' && (
    p.start_when_merged ? (
      <Box tone="plain">
        <p>{reviews.length ? `It starts by itself once ${reviews.length === 1 ? 'this is' : 'these are'} merged:` : 'It starts by itself once the documents are merged.'}</p>
        {reviews.length > 0 && links}
        {plan.can_edit && <Button small className="mt-1 max-lg:h-11" disabled={act.isPending} onClick={() => act.mutate({ path: `${path}/later` })}>Do not start by itself</Button>}
      </Box>
    ) : reviews.length ? <div><p className="text-muted">Merge the plan's documents first:</p>{links}</div>
      : finish === 'running' || finish === 'stopped' || finish === 'stopped_old' ? <p className="text-muted">It can start when finishing the plan is through.</p>
      : plan.can_edit && plan.start?.phase_id === p.id && <Button variant={p.ended ? undefined : 'primary'} className="max-lg:h-11" onClick={() => setStarting(true)}>Start phase {p.position}</Button>
  );
  return (
    <>
      {p.start_note && <Box tone="wait"><p role="status" className="break-words">{p.start_note}</p></Box>}
      {p.status === 'running' && p.orchestration_id && <Link to={`/s/${p.orchestration_id}`} className="text-accent inline-flex items-center max-lg:min-h-11">Open its orchestration</Link>}
      {done}
      {start}
      <ErrorText error={act.error} />
      <Sheet open={starting} onClose={() => setStarting(false)} title={`Start phase ${p.position}`}>
        {starting && plan.start && (
          <>
            {plan.start.documents_behind.length > 0 && (
              <p className="mb-3 text-[14px] text-wait break-words">The documents in {plan.start.documents_behind.join(' and ')} do not say what the plan says now. Finish the plan again to write them, or start without that: the goal below is from the plan as it is now.</p>
            )}
            <NewOrchestrationForm preset={{ title: p.title, goal: plan.start.goal, project_keys: plan.project_keys, phase_id: p.id }} onDone={() => setStarting(false)} />
          </>
        )}
      </Sheet>
    </>
  );
}

/** The phases that are ready after another one ended: in the inbox until you start one, or say Later. */
export function NextPhases({ phases }: { phases: InboxPhase[] }) {
  if (!phases.length) return null;
  return (
    <Section title="Next phase">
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
        <p className="mt-1.5 text-[14px] font-medium text-wait break-words">{p.note ?? `Phase ${p.position} is ready to start: ${p.title}`}</p>
      </Link>
      <div className="flex gap-2 mt-2.5">
        <Link to={`/plans/${p.plan_id}`} className="inline-flex items-center h-8 max-lg:h-11 px-2.5 rounded-lg text-[13px] font-medium bg-raised border border-line active:bg-line">Open the plan</Link>
        <Button small className="max-lg:h-11" disabled={later.isPending} onClick={() => later.mutate()}>Later</Button>
      </div>
      <ErrorText error={later.error} />
    </div>
  );
}
