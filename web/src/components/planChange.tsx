// What the orchestrator of a phase said of the later ones (DISP-317): the changes it proposes, which only
// the owner answers, and what it left for whoever goes on.
import type { ReactNode } from 'react';
import type { Handover, PhaseChange, PhaseLook, Plan, PlanPhase } from '../../../src/shared/types.ts';
import { usePlanAction } from '../planData.ts';
import { Button, ErrorText, Md, cx } from './ui.tsx';

const PARTS = [['title', 'Title'], ['goal', 'Goal'], ['outline_md', 'Outline'], ['done_when', 'Done when']] as const;

export const Label = ({ children }: { children: ReactNode }) => <span className="block text-[12px] text-faint">{children}</span>;

const cardId = (c: PhaseChange) => `plan-change-${c.id}`;

/** Every change that waits, a card each. Nothing when none does. */
export function ChangeCards({ plan, className }: { plan: Plan; className?: string }) {
  return plan.changes.map((c) => <ChangeCard key={c.id} plan={plan} change={c} className={className} />);
}

function ChangeCard({ plan, change: c, className }: { plan: Plan; change: PhaseChange; className?: string }) {
  const act = usePlanAction(plan);
  const phase = plan.phases.find((p) => p.id === c.phase_id)!;
  const from = plan.phases.find((p) => p.id === c.from_phase_id);
  const notes = phase.notes.filter((n) => c.close_notes.includes(n.id));
  const answer = (accept: boolean) => act.mutate({ path: `/phase-changes/${c.id}`, body: { accept } });
  return (
    <div id={cardId(c)} role="group" aria-label={`Change of phase ${phase.position}`} className={cx('scroll-mt-4 rounded-xl border border-wait/40 bg-wait/5 px-3 py-2.5 text-[14px]', className)}>
      <p className="font-medium break-words">Claude proposes to change phase {phase.position} "{phase.title}"</p>
      <p className="mt-1 text-muted whitespace-pre-wrap break-words">{c.why}{from && <span className="text-faint"> · from phase {from.position}</span>}</p>
      <div className="mt-2 space-y-2.5">
        {PARTS.filter(([k]) => c[k] !== null).map(([k, name]) => (
          <div key={k}>
            <Label>{name}</Label>
            <Md className="text-[14px]">{c[k] || '(nothing)'}</Md>
            {c.moved.includes(k) && <p className="text-[13px] text-wait">This changed after Claude proposed it.</p>}
            <details className="group">
              <summary className="inline-flex items-center gap-1 min-h-8 max-lg:min-h-11 text-[13px] text-accent cursor-pointer list-none [&::-webkit-details-marker]:hidden"><span className="transition-transform group-open:rotate-90" aria-hidden>›</span>What it says now</summary>
              <Md className="text-[14px] border-l-2 border-line pl-3 text-muted">{phase[k] || '(nothing)'}</Md>
            </details>
          </div>
        ))}
        {notes.length > 0 && (
          <div>
            <Label>{notes.length === 1 ? 'It closes this note' : 'It closes these notes'}</Label>
            <ul>{notes.map((n) => <li key={n.id} className="whitespace-pre-wrap break-words">{n.text}</li>)}</ul>
          </div>
        )}
      </div>
      {plan.can_edit && (
        <div className="flex flex-wrap gap-2 mt-3">
          <Button variant="primary" className="max-lg:h-11" disabled={act.isPending} onClick={() => answer(true)}>Change phase {phase.position}</Button>
          <Button className="max-lg:h-11" disabled={act.isPending} onClick={() => answer(false)}>Keep it as it is</Button>
        </div>
      )}
      <ErrorText error={act.error} />
    </div>
  );
}

/** On the phase itself: a change of it waits, with the way to its card. */
export function ChangeWaits({ plan, phase }: { plan: Plan; phase: PlanPhase }) {
  const c = plan.changes.find((x) => x.phase_id === phase.id);
  if (!c) return null;
  return (
    <p className="flex flex-wrap items-center gap-x-3 text-wait">
      A change waits for you
      <button type="button" className="text-accent min-h-8 max-lg:min-h-11" onClick={() => document.getElementById(cardId(c))?.scrollIntoView({ block: 'start', behavior: 'smooth' })}>See the change</button>
    </p>
  );
}

/** What a phase left: what was built, and what whoever goes on must know. */
export function HandoverText({ handover: h }: { handover: Handover }) {
  const parts = [['What was built', h.built], ['What differs from the plan', h.differs], ['What the next phase must know', h.next], ['Left undone', h.left]] as const;
  return parts.filter(([, text]) => text).map(([name, text]) => <div key={name}><Label>{name}</Label><Md className="text-[14px]">{text}</Md></div>);
}

const LOOK: Record<PhaseLook['state'], string> = {
  kept: 'stays', open: 'should change, and waits for you', accepted: 'was changed', declined: 'stays, you kept it as it was', replaced: 'got a newer change instead', lapsed: 'should have changed, but it was dropped, merged or done before you answered',
};

/** What it said of each phase that was left then. */
export function LookedAt({ plan, phase }: { plan: Plan; phase: PlanPhase }) {
  const looks = phase.looked.flatMap((l) => {
    const at = plan.phases.find((p) => p.id === l.phase_id);
    return at ? [{ ...l, at }] : [];
  });
  if (!looks.length) return null;
  return (
    <div>
      <Label>Looked at the later phases:</Label>
      <ul className="space-y-1">{looks.map((l) => <li key={l.phase_id} className="break-words">Phase {l.at.position} {LOOK[l.state]}: <span className="text-muted">{l.why}</span></li>)}</ul>
    </div>
  );
}
