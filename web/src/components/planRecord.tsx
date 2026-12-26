// A plan and its phases (DISP-317): on its own page, in a tab of its session, and as a line in lists.
import { useState, type ReactNode } from 'react';
import { Link } from 'react-router';
import type { PhaseNote, PhaseStatus, Plan, PlanPhase } from '../../../src/shared/types.ts';
import { setDraft, useDraft } from '../drafts.ts';
import { usePlanAction, usePlans, type PlanChange } from '../planData.ts';
import { PHASE_LABEL, activePhase, planLine } from '../planRecord.ts';
import { ChangeCards, ChangeWaits, HandoverText, Label, LookedAt } from './planChange.tsx';
import { FinishCard, PlanDocuments } from './planFinish.tsx';
import { PhaseNow } from './planPhase.tsx';
import { Button, Card, Chip, ErrorText, Field, ItemStatusIcon, Md, Section, Sheet, cx, inputCls } from './ui.tsx';

const TONE: Record<PhaseStatus, 'neutral' | 'wait' | 'run' | 'ok'> = { outline: 'neutral', ready: 'wait', running: 'run', done: 'ok', dropped: 'neutral' };
const MARK: Record<PhaseStatus, string> = { outline: '○', ready: '●', running: '●', done: '✓', dropped: '✕' };
const MARK_TONE: Record<PhaseStatus, string> = { outline: 'text-faint', ready: 'text-wait', running: 'text-run', done: 'text-ok', dropped: 'text-faint' };

// ---------- forms ----------

interface FieldDef { name: string; label: string; lines?: number; hint?: string; max?: number }

/**
 * A sheet with text fields. What you type stays until you save or cancel, also when the sheet closes.
 * Only the fields you touched are sent; when one of them was changed meanwhile, the sheet shows how.
 */
function EditSheet({ title, plan, draftKey, now = {}, fields, submit = 'Save', required, send, onClose, intro, danger }: {
  title: string; plan: Plan; draftKey: string; now?: Record<string, string>; fields: FieldDef[]; submit?: string; required: string;
  send: (changed: Record<string, string>) => PlanChange; onClose: () => void; intro?: ReactNode; danger?: boolean;
}) {
  const kept = useDraft(draftKey);
  /** per touched field: what it said when you began, and what you made of it */
  const typed = (kept ? JSON.parse(kept) : {}) as Record<string, { from: string; to: string }>;
  const old = (name: string) => now[name] ?? '';
  const value = (name: string) => typed[name]?.to ?? old(name);
  const done = () => {
    setDraft(draftKey, null);
    onClose();
  };
  const act = usePlanAction(plan, done);
  const save = () => act.mutate(send(Object.fromEntries(Object.entries(typed).filter(([k, v]) => v.to !== old(k)).map(([k, v]) => [k, v.to]))));
  return (
    <Sheet open onClose={onClose} title={title}>
      <form onSubmit={(e) => { e.preventDefault(); save(); }}>
        {intro}
        {fields.map((f) => {
          const moved = typed[f.name] && typed[f.name].from !== old(f.name);
          const props = {
            className: cx(inputCls, f.lines ? undefined : 'h-11'), value: value(f.name), maxLength: f.max,
            onChange: (e: { target: { value: string } }) => setDraft(draftKey, JSON.stringify({ ...typed, [f.name]: { from: typed[f.name]?.from ?? old(f.name), to: e.target.value } })),
          };
          return (
            <div key={f.name}>
              <Field label={f.label} hint={f.hint}>{f.lines ? <textarea rows={f.lines} {...props} /> : <input {...props} />}</Field>
              {moved && <p role="status" className="-mt-2 mb-3 text-[13px] text-wait whitespace-pre-wrap">This changed while you typed. It now says: {old(f.name) || '(nothing)'}</p>}
            </div>
          );
        })}
        <ErrorText error={act.error} />
        <div className="flex gap-2">
          <Button type="button" className="flex-1 max-lg:h-11" onClick={done}>Cancel</Button>
          <Button type="submit" variant={danger ? 'danger' : 'primary'} className="flex-1 max-lg:h-11" disabled={act.isPending || !value(required).trim()}>{submit}</Button>
        </div>
      </form>
    </Sheet>
  );
}

const PHASE_FIELDS: FieldDef[] = [
  { name: 'title', label: 'Title', max: 200 },
  { name: 'goal', label: 'Goal', lines: 3, hint: 'What is true when it is done.', max: 4000 },
  { name: 'outline_md', label: 'Outline', lines: 7, hint: 'What it changes.', max: 20_000 },
  { name: 'done_when', label: 'Done when', lines: 3, hint: 'How you see that it is done.', max: 4000 },
];

/** `phase`: its id. What it says is read from the plan each time: it can change while the form is open. */
type Open = { what: 'plan' } | { what: 'add' } | { what: 'edit' | 'note' | 'drop'; phase: number };

function Forms({ plan, open, onClose }: { plan: Plan; open: Open; onClose: () => void }) {
  const base = `/plan-records/${plan.id}`;
  const common = { plan, onClose };
  if (open.what === 'plan') {
    return <EditSheet {...common} title="Edit the plan" draftKey={`plan:${plan.id}`} now={{ title: plan.title, summary_md: plan.summary_md }} required="title"
      fields={[{ name: 'title', label: 'Title', max: 200 }, { name: 'summary_md', label: 'Summary', lines: 8, hint: 'Why, and what was decided.', max: 20_000 }]} send={(body) => ({ path: base, body, method: 'patch' })} />;
  }
  if (open.what === 'add') {
    return <EditSheet {...common} title="Add a phase" draftKey={`phase-new:${plan.id}`} fields={PHASE_FIELDS} required="title" submit="Add"
      intro={<p className="text-[13px] text-muted mb-3">It comes last. Claude sees it with your next message.</p>} send={(body) => ({ path: `${base}/phases`, body })} />;
  }
  const phase = plan.phases.find((p) => p.id === open.phase);
  if (!phase) return null;
  const path = `${base}/phases/${phase.id}`;
  if (open.what === 'edit') {
    return <EditSheet {...common} title={`Phase ${phase.position}`} draftKey={`phase:${phase.id}`} now={{ title: phase.title, goal: phase.goal, outline_md: phase.outline_md, done_when: phase.done_when }} fields={PHASE_FIELDS} required="title"
      send={(body) => ({ path, body, method: 'patch' })} />;
  }
  if (open.what === 'note') {
    return <EditSheet {...common} title={`Note on phase ${phase.position}`} draftKey={`phase-note:${phase.id}`} fields={[{ name: 'text', label: 'Note', lines: 4, max: 4000 }]} required="text"
      intro={<p className="text-[14px] mb-3">{phase.title}</p>} send={(body) => ({ path: `${path}/notes`, body })} />;
  }
  return <EditSheet {...common} title={`Drop phase ${phase.position}`} draftKey={`phase-drop:${phase.id}`} fields={[{ name: 'reason', label: 'Why?', lines: 3, max: 2000 }]} required="reason" submit="Drop phase" danger
    intro={<p className="text-[14px] mb-3">{phase.title}. It stays visible in the plan, with your reason, and you can bring it back.</p>} send={(body) => ({ path: `${path}/status`, body: { ...body, to: 'dropped' } })} />;
}

// ---------- the plan ----------

/** Claude asks to drop a phase, or to merge it into another one: only the owner decides. Nothing when it asks nothing. */
export function RemovalCard({ plan, className }: { plan: Plan; className?: string }) {
  const act = usePlanAction(plan);
  const r = plan.removal;
  const phase = r && plan.phases.find((p) => p.id === r.phase_id);
  if (!r || !phase) return null;
  const into = plan.phases.find((p) => p.id === r.into_phase_id);
  const answer = (accept: boolean) => act.mutate({ path: `/phase-removals/${r.id}`, body: { accept } });
  return (
    <div role="group" aria-label="Phase to drop" className={cx('rounded-xl border border-wait/40 bg-wait/5 px-3 py-2.5 text-[14px]', className)}>
      <p className="font-medium">Claude proposes to {into ? `merge phase ${phase.position} "${phase.title}" into phase ${into.position} "${into.title}"` : `drop phase ${phase.position} "${phase.title}"`}</p>
      <p className="mt-1 text-muted whitespace-pre-wrap break-words">{r.reason}</p>
      {into && <p className="mt-1 text-[13px] text-muted">Its goal, outline and notes go to phase {into.position}.</p>}
      {plan.can_edit && (
        <div className="flex flex-wrap gap-2 mt-2">
          <Button variant="danger" className="max-lg:h-11" disabled={act.isPending} onClick={() => answer(true)}>{into ? 'Merge' : 'Drop'} phase {phase.position}</Button>
          <Button className="max-lg:h-11" disabled={act.isPending} onClick={() => answer(false)}>Keep it</Button>
        </div>
      )}
      <ErrorText error={act.error} />
    </div>
  );
}

function Note({ plan, note: n }: { plan: Plan; note: PhaseNote }) {
  const act = usePlanAction(plan);
  // the box shows what you did at once, not after the answer
  const [mine, setMine] = useState<boolean | null>(null);
  const done = mine ?? n.done;
  const set = (to: boolean) => {
    if (mine !== null) return;
    setMine(to);
    act.mutate({ path: `/phase-notes/${n.id}`, body: { done: to }, method: 'patch' }, { onSettled: () => setMine(null) });
  };
  return (
    <li>
      <label className={cx('flex items-start gap-2 py-1.5 max-lg:min-h-11', plan.can_edit && 'cursor-pointer')}>
        {plan.can_edit && <input type="checkbox" className="mt-1 size-4 shrink-0 accent-accent-strong" aria-label={`Dealt with: ${n.text}`} checked={done} onChange={(e) => set(e.target.checked)} />}
        <span className={cx('min-w-0 whitespace-pre-wrap break-words', done && 'line-through text-faint')}>{n.text}{n.author === 'agent' && <span className="text-faint"> · Claude</span>}</span>
      </label>
      <ErrorText error={act.error} />
    </li>
  );
}

function Phase({ plan, phase: p, onOpen }: { plan: Plan; phase: PlanPhase; onOpen: (o: Open) => void }) {
  const act = usePlanAction(plan);
  const over = p.status === 'done' || p.status === 'dropped';
  const open = p.status === 'outline' || p.status === 'ready';
  const items = p.items.length;
  const closed = p.items.filter((i) => i.status === 'done' || i.status === 'canceled').length;
  const notes = p.notes.filter((n) => !n.done).length;
  const small = [items && `${closed} of ${items} items done`, notes && `${notes} note${notes === 1 ? '' : 's'}`].filter(Boolean).join(' · ');
  const status = (to: PhaseStatus) => act.mutate({ path: `/plan-records/${plan.id}/phases/${p.id}/status`, body: { to } });
  return (
    <li className="border-b border-line last:border-b-0">
      {/* what is behind you folds; what is ahead does not */}
      <details open={!over} className="group">
        <summary className="flex items-center gap-2 min-h-12 px-3 py-2 cursor-pointer list-none [&::-webkit-details-marker]:hidden hover:bg-raised">
          <span className={cx('w-4 shrink-0 text-center', MARK_TONE[p.status])} aria-hidden>{MARK[p.status]}</span>
          <span className="w-4 shrink-0 text-right text-faint tabular-nums">{p.position}</span>
          <span className="flex-1 min-w-0">
            <span className={cx('block font-medium text-[15px] break-words', p.status === 'dropped' && 'line-through text-muted')}>{p.title}</span>
            {small && <span className="block text-[12.5px] text-muted">{small}</span>}
          </span>
          <Chip tone={TONE[p.status]}>{PHASE_LABEL[p.status]}</Chip>
          <span className="text-faint transition-transform group-open:rotate-90" aria-hidden>›</span>
        </summary>
        <div className="px-3 pb-3 pl-[60px] space-y-2.5 text-[14px]">
          <ChangeWaits plan={plan} phase={p} />
          <PhaseNow plan={plan} phase={p} />
          {/* what is left is with the choice above, while there is one */}
          {p.handover && <HandoverText handover={p.ended?.choose ? { ...p.handover, left: '' } : p.handover} />}
          <LookedAt plan={plan} phase={p} />
          {p.dropped_reason && <div><Label>Dropped because</Label><p className="whitespace-pre-wrap break-words">{p.dropped_reason}</p></div>}
          {p.goal && <div><Label>Goal</Label><Md className="text-[14px]">{p.goal}</Md></div>}
          {p.outline_md && <div><Label>Outline</Label><Md className="text-[14px]">{p.outline_md}</Md></div>}
          {p.done_when && <div><Label>Done when</Label><Md className="text-[14px]">{p.done_when}</Md></div>}
          {items > 0 && (
            <div>
              <Label>Items</Label>
              <ul>
                {p.items.map((i, n) => (
                  <li key={i.key}><Link to={`/items/${p.item_ids[n]}`} className="flex items-center gap-2 min-h-8 max-lg:min-h-11 hover:bg-raised rounded-md"><ItemStatusIcon status={i.status} /><span className="text-faint shrink-0">{i.key}</span><span className="min-w-0 truncate">{i.title}</span></Link></li>
                ))}
              </ul>
            </div>
          )}
          {p.notes.length > 0 && (
            <div>
              <Label>Notes</Label>
              <ul>
                {p.notes.map((n) => <Note key={n.id} plan={plan} note={n} />)}
              </ul>
            </div>
          )}
          {plan.can_edit && (
            <div className="flex flex-wrap gap-2 pt-1">
              <Button small className="max-lg:h-11" onClick={() => onOpen({ what: 'note', phase: p.id })}>Add a note</Button>
              {open && <Button small className="max-lg:h-11" onClick={() => onOpen({ what: 'edit', phase: p.id })}>Edit</Button>}
              {p.status === 'outline' && plan.state === 'open' && !activePhase(plan) && <Button small className="max-lg:h-11" disabled={act.isPending} onClick={() => status('ready')}>Make it ready</Button>}
              {/* at any time; once its work ended, it is offered above */}
              {p.status === 'ready' && !p.ended && plan.state === 'open' && <Button small className="max-lg:h-11" disabled={act.isPending} onClick={() => confirm(`Mark phase ${p.position} done? This cannot be undone.`) && status('done')}>Mark phase done</Button>}
              {open && <Button small variant="ghost" className="max-lg:h-11" onClick={() => onOpen({ what: 'drop', phase: p.id })}>Drop phase</Button>}
              {p.status === 'dropped' && <Button small className="max-lg:h-11" disabled={act.isPending} onClick={() => status('outline')}>Bring it back</Button>}
            </div>
          )}
          <ErrorText error={act.error} />
        </div>
      </details>
    </li>
  );
}

/** The whole plan: on its page, and in the Plan tab of its session. */
export function PlanView({ plan }: { plan: Plan }) {
  const [open, setOpen] = useState<Open | null>(null);
  return (
    <div className="pb-4">
      <div className="px-4 pt-3">
        <p className="text-[13px] text-muted">{planLine(plan)}</p>
        {plan.summary_md && <Md className="mt-2 text-[14px]">{plan.summary_md}</Md>}
        {plan.can_edit && <Button small className="mt-2 max-lg:h-11" onClick={() => setOpen({ what: 'plan' })}>Edit title and summary</Button>}
      </div>
      <FinishCard plan={plan} className="mx-3 mt-4" />
      <RemovalCard plan={plan} className="mx-3 mt-4" />
      <ChangeCards plan={plan} className="mx-3 mt-4" />
      <Section title="Phases">
        {plan.phases.length
          ? <Card><ol>{plan.phases.map((p) => <Phase key={p.id} plan={plan} phase={p} onOpen={setOpen} />)}</ol></Card>
          : <p className="px-4 text-[14px] text-muted">No phases yet. Claude writes them down while you talk.</p>}
        {plan.can_edit && <div className="px-3 mt-2"><Button small variant="ghost" className="max-lg:h-11" onClick={() => setOpen({ what: 'add' })}>+ Add a phase</Button></div>}
      </Section>
      <PlanDocuments plan={plan} />
      {open && <Forms plan={plan} open={open} onClose={() => setOpen(null)} />}
    </div>
  );
}

/** The phases in a line each, for a narrow side panel; the plan's page has the rest. */
export function PlanOutline({ plan }: { plan: Plan }) {
  return (
    <div>
      <h2 className="text-[12px] font-semibold uppercase tracking-wide text-muted mb-1.5">Plan</h2>
      {plan.phases.length > 0 && (
        <ol className="mb-1.5">
          {plan.phases.map((p) => (
            <li key={p.id} className="flex items-baseline gap-2 py-0.5">
              <span className={cx('w-3 shrink-0 text-center', MARK_TONE[p.status])} role="img" aria-label={PHASE_LABEL[p.status]}>{MARK[p.status]}</span>
              <span className={cx('min-w-0 flex-1 truncate', p.status === 'dropped' && 'line-through text-muted')} title={p.title}>{p.position} {p.title}</span>
            </li>
          ))}
        </ol>
      )}
      <Link to={`/plans/${plan.id}`} className="text-accent">{plan.phases.length ? 'Open the plan' : 'No phases yet. Open the plan'}</Link>
      <FinishCard plan={plan} className="mt-2" />
    </div>
  );
}

/** On the Projects page: the plans that are open, and on request the closed ones. */
export function PlanList() {
  const { data } = usePlans();
  const [closed, setClosed] = useState(false);
  if (!data?.length) return null;
  const old = data.filter((p) => p.state === 'closed').length;
  const shown = data.filter((p) => closed || p.state !== 'closed');
  return (
    <Section title="Plans" action={old > 0 && <button type="button" className="text-[12px] text-accent max-lg:min-h-11 max-lg:-my-3" onClick={() => setClosed(!closed)}>{closed ? 'Hide closed' : `Show closed (${old})`}</button>}>
      {shown.length > 0 && (
        <Card>
          {shown.map((p) => (
            <Link key={p.id} to={`/plans/${p.id}`} className="flex items-center gap-2 min-h-14 px-3 py-2 border-b border-line last:border-b-0 hover:bg-raised active:bg-raised">
              <span className="flex-1 min-w-0">
                <span className="block truncate font-medium text-[15px]">{p.title}</span>
                <span className="block truncate text-[13px] text-muted">{planLine(p)} · {p.project_keys.join(' · ')}</span>
              </span>
              <span className="text-muted" aria-hidden>›</span>
            </Link>
          ))}
        </Card>
      )}
    </Section>
  );
}
