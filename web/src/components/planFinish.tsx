// Finish a plan (DISP-317): what Claude proposes to make, opened piece by piece, and the button that makes it.
import { useRef, useState, type ReactNode } from 'react';
import { Link } from 'react-router';
import { useQuery } from '@tanstack/react-query';
import type { DocsEdit, Plan, PlanFinish, PlanFinishStep } from '../../../src/shared/types.ts';
import { mainDocument } from '../../../src/shared/planDocs.ts';
import { api, type ProjectSummary } from '../api.ts';
import { usePlanAction } from '../planData.ts';
import { finishState } from '../../../src/shared/planState.ts';
import { finishCounts, finishLines, finishText, itemFacts, replaces, startLimit } from '../planRecord.ts';
import { Patch } from './Patch.tsx';
import { Button, Card, Chip, ErrorText, ImportanceIcon, Md, Section, Sheet, cx } from './ui.tsx';

const linkCls = 'text-accent inline-flex items-center min-h-8 max-lg:min-h-11';

/** Where Finish is, in one card: the button that asks for it, what waits for you, how far it is, or why it stopped. */
export function FinishCard({ plan, className }: { plan: Plan; className?: string }) {
  const [open, setOpen] = useState(false);
  /** the version we asked Claude to finish, until something comes of it */
  const [asked, setAsked] = useState<number | null>(null);
  const ask = usePlanAction(plan, (p) => (finishState(p) === 'ready' ? setOpen(true) : setAsked(p.version)));
  const state = finishState(plan);
  const f = plan.proposal;
  const can = plan.can_edit && plan.phases.length > 0 && plan.state !== 'closed';
  const button = (can || (plan.can_edit && plan.state === 'closed')) && asked === plan.version && (state === 'none' || state === 'old')
    ? <p role="status" className="text-[13px] text-muted">Claude writes down what to make. You see it here when it is ready; when something is still open, it asks you in <Link to={`/s/${plan.session_id}`} className="text-accent">the chat</Link>.</p>
    : can && <Button className="max-lg:h-11" disabled={ask.isPending} onClick={() => ask.mutate({ path: `/plan-records/${plan.id}/finish` })}>Finish plan</Button>;
  const box = (tone: string, title: string, text: ReactNode, action?: ReactNode) => (
    <div role="group" aria-label={name} className={cx('rounded-xl border px-3 py-2.5 text-[14px]', tone, className)}>
      <p className="font-medium">{title}</p>
      <div className="mt-0.5 text-muted break-words">{text}</div>
      {action && <div className="mt-2">{action}</div>}
    </div>
  );
  const see = (label: string, primary = false) => <Button variant={primary ? 'primary' : undefined} className="max-lg:h-11" onClick={() => setOpen(true)}>{label}</Button>;
  const own = !!f?.again;
  const name = own ? 'Update the documents' : 'Finish plan';
  // a closed plan offers it with its documents, as long as nothing stopped
  const update = plan.can_edit && plan.documents_behind.length > 0 && (plan.state === 'open' || state === 'stopped_old')
    && <Button variant={own ? 'primary' : undefined} className="max-lg:h-11" disabled={ask.isPending} onClick={() => ask.mutate({ path: `/plan-records/${plan.id}/documents` })}>Update the documents</Button>;
  const beside = update && replaces(plan) && <p className="w-full text-[13px] text-muted">{replaces(plan)}</p>;
  const away = plan.can_edit && f && <Button variant="ghost" className="max-lg:h-11" disabled={ask.isPending} onClick={() => ask.mutate({ path: `/plan-finishes/${f.id}`, method: 'del' })}>Put it away</Button>;
  const take = usePlanAction(plan, (p) => { setOpen(false); setAsked(p.version); });
  const n = f && finishCounts(f);
  const failed = f?.steps.find((x) => x.state === 'failed');
  return (
    <>
      {state === 'none' || state === 'old' ? (button || (state === 'old' && update)) && <div className={cx('flex flex-wrap items-center gap-2', className)}>{button}{state === 'old' && <>{update}{beside}</>}</div>
        : state === 'ready' ? box('border-wait/40 bg-wait/5', 'Ready to finish', `${finishText(f!)}. Nothing is made until you press Create.`, see('See what it makes', true))
        : state === 'running' ? box('border-run/40 bg-run/5', own ? 'Writing the documents' : 'Making it', `${n!.made} of ${n!.all}: ${f!.steps.find((x) => x.state === 'waiting')?.label ?? 'almost done'}`, see('See the steps'))
        : box('border-bad/40 bg-bad/5', own ? 'Writing the documents stopped halfway' : 'It stopped halfway', <>
            {failed && <p className="line-clamp-3 whitespace-pre-wrap">{failed.label}: {failed.error}</p>}
            <p>{n!.made} of {n!.all} made{state === 'stopped_old' && '. The plan changed since then, so it cannot go on as it was. '}{state === 'stopped_old' && (own ? 'What is written stays; update them again to get the plan as it is now' : can ? 'What is made stays; Claude proposes the rest again' : 'What is made stays')}.</p>
          </>, state === 'stopped_old' ? (button || update || away) && <div className="flex flex-wrap items-center gap-2">{!own && button}{update}{away}{beside}</div> : see('See why, and go on', true))}
      <ErrorText error={ask.error} />
      {open && <FinishSheet plan={plan} onClose={() => setOpen(false)} onAsk={() => { setOpen(false); ask.mutate({ path: `/plan-records/${plan.id}/finish` }); }} take={take} />}
    </>
  );
}

function StepState({ step, now }: { step: PlanFinishStep; now: boolean }) {
  if (step.state === 'made') return <Chip tone="ok">Made</Chip>;
  if (step.state === 'failed') return <Chip tone="bad">Not made</Chip>;
  if (step.state === 'left_out') return <Chip>Left out</Chip>;
  return now ? <Chip tone="run"><span className="size-1.5 rounded-full bg-run animate-pulse" />Making it</Chip> : <Chip>Waiting</Chip>;
}

/** What somebody changed by hand in a document since Dispatch wrote it (DISP-328). */
function HandEdit({ edit }: { edit: DocsEdit }) {
  return (
    <figure role="group" aria-label={`Changed by hand: ${edit.path}`} className="mt-1">
      <figcaption className="mb-1 text-[13px] text-muted break-words">Changed by hand in {edit.path}:</figcaption>
      <div className="max-h-64 overflow-y-auto rounded-lg border border-line"><Patch patch={edit.diff} /></div>
    </figure>
  );
}

/** One document or item: a tick to leave it out, and the whole of it when you open it. */
function Row({ step, title, small, icon, picked, onPick, state, children }: { step: PlanFinishStep; title: string; small?: string; icon?: ReactNode; picked: boolean; onPick?: (on: boolean) => void; state: ReactNode; children: ReactNode }) {
  return (
    <li className="border-b border-line last:border-b-0">
      <div className="flex items-start">
        {onPick && (
          <label className="flex items-center justify-center w-11 h-12 shrink-0 cursor-pointer">
            <input type="checkbox" className="size-4 accent-accent-strong" checked={picked} aria-label={`Make ${title}`} onChange={(e) => onPick(e.target.checked)} />
          </label>
        )}
        <details className="group flex-1 min-w-0">
          <summary className={cx('flex items-center gap-2 min-h-12 pr-3 py-2 cursor-pointer list-none [&::-webkit-details-marker]:hidden', !onPick && 'pl-3')}>
            {icon}
            <span className="flex-1 min-w-0">
              <span className={cx('block text-[14px] break-words', !picked && 'text-faint line-through')}>{title}</span>
              {small && <span className="block text-[12.5px] text-muted break-words">{small}</span>}
            </span>
            {state}
            <span className="text-faint transition-transform group-open:rotate-90" aria-hidden>›</span>
          </summary>
          <div className={cx('pr-3 pb-3 text-[14px]', !onPick && 'pl-3')}>{children}</div>
        </details>
      </div>
      {step.edits && <div className={cx('px-3 pb-2', onPick && 'pl-11')}>{step.edits.map((e) => <HandEdit key={e.path} edit={e} />)}</div>}
      {(step.error || step.url) && (
        <div className={cx('px-3 pb-2 text-[13px]', onPick && 'pl-11')}>
          {step.error && <p className="text-bad whitespace-pre-wrap break-words max-h-48 overflow-y-auto">{step.error}</p>}
          {step.url && <Link to={step.url} className={linkCls}>{step.kind === 'documents' ? 'Open the review' : 'Open the item'}</Link>}
        </div>
      )}
    </li>
  );
}

function FinishSheet({ plan, onClose, onAsk, take }: { plan: Plan; onClose: () => void; onAsk: () => void; take: ReturnType<typeof usePlanAction> }) {
  const f = plan.proposal;
  /** what you left out, of which proposal; else what was left out before */
  const [mine, setMine] = useState<{ id: number; out: string[] } | null>(null);
  const { data: projects = [] } = useQuery({ queryKey: ['projects'], queryFn: () => api.get<ProjectSummary[]>('/projects') });
  const act = usePlanAction(plan);
  const drop = usePlanAction(plan, onClose);
  // the proposal is gone when all of it is made: say so, and not when another device put it away
  const making = useRef(false);
  if (f) making.current = f.running;
  // Dispatch's own: the documents again. The name stays when they are through
  const own = useRef(false);
  if (f) own.current = f.again;
  const name = own.current ? 'Update the documents' : 'Finish plan';
  if (!f) {
    const ready = plan.phases.find((p) => p.status === 'ready' || p.status === 'running');
    return (
      <Sheet open onClose={onClose} title={name}>
        {making.current ? (
          <>
            <p role="status" className="text-[15px] font-medium text-ok">✓ Everything is made</p>
            {ready && <p className="mt-1 text-[14px] text-muted">Phase {ready.position} "{ready.title}" is {ready.status}.</p>}
            <div className="-mx-4"><PlanDocuments plan={plan} /></div>
          </>
        ) : <p className="text-[14px]">This proposal is not there any more.</p>}
        <Button className="w-full mt-4 max-lg:h-11" onClick={onClose}>Close</Button>
      </Sheet>
    );
  }

  const state = finishState(plan);
  const old = state === 'old' || state === 'stopped_old';
  const stopped = state === 'stopped';
  const out = mine?.id === f.id ? mine.out : f.steps.filter((x) => x.state === 'left_out').map((x) => x.ref);
  const canPick = plan.can_edit && !f.running && !old;
  const pick = (ref: string) => (on: boolean) => setMine({ id: f.id, out: on ? out.filter((x) => x !== ref) : [...out, ref] });
  const next = f.steps.find((x) => x.state === 'waiting');
  const phase = plan.phases.find((p) => p.id === f.phase_id);
  const startStep = f.steps.find((x) => x.kind === 'start');
  const create = (start: boolean, over: { ref: string; blobs: string[] }[] = []) => act.mutate({ path: `/plan-finishes/${f.id}/create`, body: { leave_out: out, start, over } });
  // it stopped on a change by hand (DISP-328): going on needs the owner's choice
  const edited = f.steps.find((x) => x.edits && !out.includes(x.ref));
  const left = f.steps.filter((x) => x.kind !== 'start' && x.state !== 'made' && !out.includes(x.ref)).length;
  const n = finishCounts(f);
  // what the start of a phase does with the documents: said where it is pressed
  const merges = (plan.documents.some((d) => d.prs.some((x) => x.state === 'open')) || f.steps.some((x) => x.kind === 'documents' && !out.includes(x.ref)))
    && <p className="-mt-0.5 text-center text-[13px] text-muted">Dispatch merges the documents when their checks pass, and then starts the phase.</p>;
  const costs = <p className="-mt-0.5 text-center text-[13px] text-muted">{startLimit(plan)}</p>;
  const busy = act.isPending || drop.isPending || take.isPending;

  const row = (x: PlanFinishStep) => {
    const base = {
      step: x, picked: x.state === 'made' || !out.includes(x.ref), onPick: canPick && x.state !== 'made' ? pick(x.ref) : undefined,
      state: state === 'ready' && x.state !== 'left_out' ? null : <StepState step={x} now={f.running && x === next} />,
    };
    if (x.kind === 'documents') {
      const d = f.documents.find((y) => x.ref === `doc:${y.repo_id}`)!;
      return (
        <Row key={x.ref} {...base} title={`${d.repo}: ${d.main ? 'main plan' : 'its part'}`} small={d.folder}>
          {/* the main one as it is written, with the phases; a part gets a link to the main one above it. Its pages open here, not at their path in the repo */}
          <Md className="text-[14px]">{d.main ? mainDocument(plan, f.documents.map((y) => ({ ...y, pages: y.pages.map((p) => ({ name: p.name, title: p.name, path: `/s/${plan.session_id}?tab=pages` })) }))) : d.body_md}</Md>
          {d.pages.length > 0 && <p className="mt-2 text-[13px] text-muted">With {d.pages.map((p) => `${p.name} (version ${p.version})`).join(', ')}</p>}
        </Row>
      );
    }
    const made = f.items[Number(x.ref.split(':')[1])];
    const { item, project_key } = made;
    const facts = itemFacts(made, projects.find((p) => p.key === project_key)?.effort_scale);
    return (
      <Row key={x.ref} {...base} title={item.title} small={project_key} icon={<ImportanceIcon value={item.importance} />}>
        {facts && <p className="mb-1.5 text-[13px] text-muted">{facts}</p>}
        <Md className="text-[14px]">{item.body_md || '(no description)'}</Md>
      </Row>
    );
  };
  const list = (kind: PlanFinishStep['kind'], title: string) => {
    const steps = f.steps.filter((x) => x.kind === kind);
    return steps.length > 0 && <><h3 className="mt-4 mb-1.5 text-[12px] font-semibold uppercase tracking-wide text-muted">{title}</h3><ul className="rounded-xl border border-line">{steps.map(row)}</ul></>;
  };
  return (
    <Sheet open onClose={onClose} title={name}>
      {f.running && <p role="status" className="mb-3 text-[14px] text-run">Making it: {n.made} of {n.all} done. You can close this; it goes on.</p>}
      {stopped && <p role="status" className="mb-3 text-[14px] text-bad">It stopped: {n.made} of {n.all} made. {edited ? 'Somebody changed a document by hand. Say what happens with that change.' : 'Continue makes the rest, and nothing twice.'}</p>}
      {old && <p role="status" className="mb-3 text-[14px] text-wait">{f.again ? 'The plan changed after this was begun. Update the documents again to get the plan as it is now.' : 'The plan changed after Claude proposed this. Ask again to get what fits the plan as it is now.'}{state === 'stopped_old' && ' What is made stays.'}</p>}
      <dl className="grid grid-cols-[auto_minmax(0,1fr)_auto] gap-x-3 gap-y-1 text-[14px]">
        {finishLines(plan, f).map(([label, text, small]) => (
          <div key={label} className="contents">
            <dt className="text-muted">{label}</dt>
            <dd className={cx('break-words', !small && 'col-span-2')}>{text}</dd>
            {small && <dd className="text-right text-muted text-[13px]">{small}</dd>}
          </div>
        ))}
      </dl>
      {list('documents', 'Documents')}
      {list('item', phase ? `Items of phase ${phase.position}` : 'Items')}
      {startStep && (
        <div className="mt-4 rounded-xl border border-line px-3 py-2.5 text-[14px]">
          <p className="flex items-center gap-2"><span className="flex-1">{startStep.label}</span><StepState step={startStep} now={f.running && startStep === next} /></p>
          {startStep.error && <p className="mt-1 text-[13px] text-bad whitespace-pre-wrap break-words">{startStep.error}</p>}
        </div>
      )}
      {plan.can_edit && !f.running && (
        <div className="mt-4 flex flex-col gap-2">
          <ErrorText error={act.error ?? drop.error ?? take.error} />
          {old ? !f.again && plan.state !== 'closed' && <Button variant="primary" className="max-lg:h-11" onClick={onAsk}>Ask Claude again</Button>
            : stopped && edited ? (
              <>
                <Button variant="primary" className="max-lg:h-11" disabled={busy} onClick={() => take.mutate({ path: `/plan-finishes/${f.id}/take`, body: { ref: edited.ref } })}>Take it into the plan</Button>
                <p className="-mt-0.5 text-center text-[13px] text-muted">Claude gets this change in the planning chat and proposes the documents with it.{startStep && ' The phase does not start yet.'}</p>
                <Button className="max-lg:h-11" disabled={busy} onClick={() => create(!!startStep, [{ ref: edited.ref, blobs: edited.edits!.map((e) => e.blob) }])}>Write over it</Button>
                <p className="-mt-0.5 text-center text-[13px] text-muted">The document loses this change.{startStep && ' Dispatch goes on with the rest, and starts the phase after that.'}</p>
                {startStep && costs}
              </>
            )
            : stopped ? <><Button variant="primary" className="max-lg:h-11" disabled={busy} onClick={() => create(!!startStep)}>Continue</Button>{startStep && <>{merges}{costs}</>}</>
            : (
              <>
                <Button variant="primary" className="max-lg:h-11" disabled={busy || (!left && f.steps.length > 0)} onClick={() => create(false)}>{left || !f.steps.length ? 'Create' : 'Nothing is picked'}</Button>
                {phase && <><Button className="max-lg:h-11" disabled={busy} onClick={() => create(true)}>Create and start phase {phase.position}</Button>{merges}{costs}</>}
              </>
            )}
          <Button variant="ghost" className="max-lg:h-11" disabled={busy} onClick={() => drop.mutate({ path: `/plan-finishes/${f.id}`, method: 'del' })}>{f.again ? 'Put it away' : 'Keep planning'}</Button>
        </div>
      )}
    </Sheet>
  );
}

const PR_CHIP: Record<'open' | 'merged' | 'closed', ['wait' | 'accent' | 'neutral', string]> = { open: ['wait', 'to review'], merged: ['accent', 'merged'], closed: ['neutral', 'closed, not merged'] };

/** The reviews of the plan's documents, and the batches that hold them. */
export function PlanDocuments({ plan }: { plan: Plan }) {
  const act = usePlanAction(plan);
  if (!plan.documents.length) return null;
  const rows = plan.documents.flatMap((d): { key: string; to: string; name: string; blocked: string | null; note?: string; chip: (typeof PR_CHIP)['open'] }[] => (d.prs.length
    ? d.prs.map((pr) => ({ key: `pr${pr.id}`, to: `/pr/${pr.id}`, name: pr.repo, blocked: pr.blocked, note: pr.note, chip: PR_CHIP[pr.state] }))
    : [{ key: `s${d.session_id}`, to: `/s/${d.session_id}`, name: d.project_key, blocked: null, chip: ['neutral', 'no review yet'] }]));
  return (
    <Section title="Documents">
      <Card>
        {rows.map((x) => (
          <Link key={x.key} to={x.to} className="flex items-center gap-2 min-h-12 px-3 py-2 border-b border-line last:border-b-0 hover:bg-raised active:bg-raised">
            <span className="flex-1 min-w-0">
              <span className="block truncate text-[15px]">{x.name}</span>
              {x.blocked && <span className="block text-[13px] text-bad break-words">{x.blocked}</span>}
              {x.note && <span className="block text-[13px] text-muted break-words">{x.note}</span>}
            </span>
            <Chip tone={x.chip[0]}>{x.chip[1]}</Chip>
            <span className="text-muted" aria-hidden>›</span>
          </Link>
        ))}
      </Card>
      {/* between two phases the start of the next one offers it */}
      {plan.state === 'closed' && plan.can_edit && ['none', 'old', 'ready'].includes(finishState(plan)) && plan.documents_behind.length > 0 && (
        <div className="px-4 pt-3 text-[14px]">
          <p className="text-muted break-words">The documents in {plan.documents_behind.join(' and ')} do not say yet how the plan ended. Dispatch writes them from this page, for you to review. {replaces(plan)}</p>
          <Button className="mt-2 max-lg:h-11" disabled={act.isPending} onClick={() => act.mutate({ path: `/plan-records/${plan.id}/documents` })}>Update the documents</Button>
          <ErrorText error={act.error} />
        </div>
      )}
    </Section>
  );
}
