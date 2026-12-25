import { memo, useEffect, useMemo, useState, type ReactNode } from 'react';
import { useNavigate } from 'react-router';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { crossProjectSummary, type Proposal, type ProposedItem, type Question, type ReportFinding, type SessionEventBody } from '../../../src/shared/types.ts';
import { api, type Item, type PendingInput, type Project, type Session, type SessionEvent } from '../api.ts';
import { dispatchEvents, shownAnswer } from '../orchestration.ts';
import { Button, Chip, ErrorText, ITEM_STATUS_LABEL, ImportanceIcon, Md, cx, inputCls } from './ui.tsx';
import { effortLabel } from './items.tsx';
import { RichMd } from './RichMd.tsx';
import { HIDDEN_TOOLS, groupWork } from './turns.ts';
import { Lightbox } from './images.tsx';
import { useCardEdits, useCardPicks, useProposalActions } from './proposals.ts';
import { ItemKeyLink } from './itemPeek.tsx';
import { fullTime, messageTime } from '../time.ts';
import { RunOptionsFields, WorkerField, runOptionsSummary, useChosenWorker, useRunOptions, useSentOptions } from './batch.tsx';


/** One assistant message. Memoized on primitives so a refetch does not re-parse every message's markdown. */
const AssistantText = memo(function AssistantText({ text, projectId, projectKey, sourceId }: { text: string; projectId?: number; projectKey?: string; sourceId: number | null }) {
  return projectId && projectKey ? <RichMd ctx={{ project: { id: projectId, key: projectKey }, sourceId }}>{text}</RichMd> : <Md>{text}</Md>;
});

type ToolUse = Extract<SessionEventBody, { kind: 'tool_use' }>;
type ToolResult = Extract<SessionEventBody, { kind: 'tool_result' }>;

export function Thumbs({ images, className = 'ml-3.5 mb-1' }: { images: { url: string }[]; className?: string }) {
  const [full, setFull] = useState<string | null>(null);
  return (
    <div className={cx('flex flex-wrap gap-2', className)}>
      {images.map((img) => (
        <button key={img.url} onClick={() => setFull(img.url)} className="rounded-lg overflow-hidden border border-line bg-raised" aria-label="Show image">
          <img src={img.url} alt="" loading="lazy" className="h-24 max-w-[60vw] object-cover" />
        </button>
      ))}
      {full && <Lightbox src={full} onClose={() => setFull(null)} />}
    </div>
  );
}

/** Memoized: a live event leaves the rows it does not touch alone (DISP-247). */
const ToolRow = memo(function ToolRow({ use, result }: { use: ToolUse; result?: ToolResult }) {
  const [open, setOpen] = useState(false);
  const name = use.name.replace(/^mcp__dispatch__/, '');
  return (
    <div className="my-0.5">
      <button onClick={() => setOpen(!open)} className="w-full flex items-center gap-2 text-left text-[13px] py-1 text-muted" aria-expanded={open}>
        <span className={cx('size-1.5 rounded-full shrink-0', !result ? 'bg-run animate-pulse' : result.is_error ? 'bg-bad' : 'bg-faint')} />
        <span className="font-medium text-fg/80 shrink-0">{name}</span>
        <span className="truncate font-mono text-[12px]">{use.summary}</span>
      </button>
      {result?.images?.length ? <Thumbs images={result.images} /> : null}
      {open && (
        <div className="ml-3.5 mb-2 rounded-lg bg-raised p-2 text-[12px] font-mono whitespace-pre-wrap break-all max-h-80 overflow-y-auto">
          {JSON.stringify(use.input, null, 2)}
          {result && <div className={cx('mt-2 pt-2 border-t border-line', result.is_error && 'text-bad')}>{result.text || '(no output)'}</div>}
        </div>
      )}
    </div>
  );
});

/** A message or tool call: what a work group holds, and how the transcript shows it outside one. */
function workEvent(e: SessionEvent, results: Map<string, ToolResult>, project: Project | null, sourceId: number | null): ReactNode {
  const b = e.body;
  if (b.kind === 'assistant') {
    return (
      <div key={e.seq}>
        {/* data-event-id: selected text is quoted from this message, without its time (quote.ts, DISP-314) */}
        <div data-event-id={e.id}>
          <AssistantText text={b.text} projectId={project?.id} projectKey={project?.key} sourceId={sourceId} />
        </div>
        <MessageTime at={e.created_at} />
      </div>
    );
  }
  if (b.kind === 'tool_use') return HIDDEN_TOOLS.has(b.name) ? null : <ToolRow key={e.seq} use={b} result={results.get(b.tool_use_id)} />;
  return null;
}

interface WorkProps { events: SessionEvent[]; live: boolean; results: Map<string, ToolResult>; project: Project | null; sourceId: number | null }

/** Same events, and the same results for its tool calls: a new event elsewhere does not redraw the group (DISP-247). */
export const sameWork = (a: WorkProps, b: WorkProps) =>
  a.live === b.live && a.project === b.project && a.sourceId === b.sourceId && a.events.length === b.events.length &&
  a.events.every((e, i) => e === b.events[i] && (e.body.kind !== 'tool_use' || a.results.get(e.body.tool_use_id) === b.results.get(e.body.tool_use_id)));

const WorkGroup = memo(function WorkGroup({ events, live, results, project, sourceId }: WorkProps) {
  const [open, setOpen] = useState(live);
  useEffect(() => { if (!live) setOpen(false); }, [live]);
  const uses = events.flatMap((e) => (e.body.kind === 'tool_use' && !HIDDEN_TOOLS.has(e.body.name) ? [e.body] : []));
  const failed = uses.filter((u) => results.get(u.tool_use_id)?.is_error).length;
  const names = [...new Set(uses.map((u) => u.name.replace(/^mcp__dispatch__/, '')))].slice(0, 4).join(', ');
  const images = uses.flatMap((u) => results.get(u.tool_use_id)?.images ?? []);
  return (
    <div className="rounded-lg border border-line/70">
      <button onClick={() => setOpen(!open)} className="w-full flex items-center gap-2 px-2.5 py-1.5 text-left text-[12.5px] text-muted" aria-expanded={open}>
        <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" className={cx('shrink-0 transition-transform', open && 'rotate-90')}><path d="M9 6l6 6-6 6" /></svg>
        <span className="font-medium shrink-0">{live ? 'Working' : 'Worked'} · {uses.length} step{uses.length === 1 ? '' : 's'}</span>
        <span className="truncate text-faint">{names}</span>
        {failed > 0 && <span className="text-bad shrink-0">{failed} failed</span>}
      </button>
      {open ? (
        <div className="px-2.5 pb-2 space-y-2 border-t border-line/70 pt-2 text-[14px] text-muted">{events.map((e) => workEvent(e, results, project, sourceId))}</div>
      ) : images.length > 0 && <div className="pb-2"><Thumbs images={images} /></div>}
    </div>
  );
}, sameWork);

/** When a message was sent: small, under it; the full date and time on hover or long-press. */
function MessageTime({ at }: { at: string }) {
  return <time dateTime={at} title={fullTime(at)} className="block mt-0.5 text-[11px] leading-4 text-faint tabular-nums">{messageTime(at)}</time>;
}

/** `readOnly`: someone else's session (DISP-63): no answers, approvals or proposal buttons. */
/** `partial`: only the last events are loaded (DISP-162); an open question asked before them still shows, at the end. */
export function Transcript({ session, events, inputs, project, readOnly = false, partial = false }: { session: Session; events: SessionEvent[]; inputs: PendingInput[]; project: Project | null; readOnly?: boolean; partial?: boolean }) {
  const results = useMemo(() => {
    const m = new Map<string, ToolResult>();
    for (const e of events) if (e.body.kind === 'tool_result') m.set(e.body.tool_use_id, e.body);
    return m;
  }, [events]);
  const units = useMemo(() => groupWork(events, session.status === 'running'), [events, session.status]);
  const inputById = new Map(inputs.map((i) => [i.id, i]));
  const proposalDone = new Map<number, string>();
  for (const e of events) if (e.body.kind === 'proposal_done') proposalDone.set(e.body.event_id, e.body.note);
  const render = (e: SessionEvent): ReactNode => {
    const b = e.body;
    switch (b.kind) {
      case 'user':
        return (
          <div key={e.seq} className="flex flex-col items-end">
            {b.images?.length ? <Thumbs images={b.images} className="justify-end mb-1 max-w-[85%]" /> : null}
            {b.text && <div className="max-w-[85%] rounded-2xl rounded-br-md bg-accent-soft border border-accent/25 px-3 py-2 whitespace-pre-wrap">{b.text}</div>}
            <MessageTime at={e.created_at} />
          </div>
        );
      case 'assistant':
      case 'tool_use':
      case 'tool_result':
        return workEvent(e, results, project, session.source_id);
      case 'result':
        return (
          <div key={e.seq} className="flex items-center gap-2 text-[11px] text-faint py-1">
            <div className="h-px flex-1 bg-line" />
            {b.subtype === 'success' ? 'turn finished' : b.subtype.replace(/_/g, ' ')}
            {typeof b.cost_usd === 'number' && b.cost_usd > 0 && ` · $${b.cost_usd.toFixed(2)}`}
            <div className="h-px flex-1 bg-line" />
          </div>
        );
      case 'system': {
        // what Dispatch told an orchestrator: its events, with the whole message (the plan as it stood) behind them
        const events = dispatchEvents(b.text);
        if (events) {
          return (
            <details key={e.seq} className="text-[12px] text-faint">
              <summary className="cursor-pointer text-center list-none">Dispatch: {events.join(' ') || 'the plan as it stands'}</summary>
              <pre className="mt-1.5 whitespace-pre-wrap font-sans text-left rounded-lg bg-panel border border-line px-3 py-2">{b.text}</pre>
            </details>
          );
        }
        return <div key={e.seq} className="text-[12px] text-faint text-center">{b.text}</div>;
      }
      case 'error':
        return <div key={e.seq} className="text-[13px] text-bad rounded-lg bg-bad/10 border border-bad/20 px-3 py-2 whitespace-pre-wrap">{b.text}</div>;
      case 'input_request': {
        const input = inputById.get(b.input_id);
        return input ? <InputCard key={e.seq} input={input} readOnly={readOnly} /> : null;
      }
      case 'proposal':
        return <ProposalLoader key={e.seq} eventId={e.id} done={proposalDone.get(e.id) ?? null} proposal={b.proposal} session={session} project={project} readOnly={readOnly} />;
      case 'proposal_done':
        return null;
    }
  };
  return (
    <div className="px-4 py-3 space-y-2">
      {units.map((u) =>
        u.t === 'event' ? render(u.e)
        : u.t === 'pending_proposal' ? <p key={`p-${u.key}`} className="text-[13px] text-accent animate-pulse">Claude is writing up a proposal…</p>
        : <WorkGroup key={`w-${u.key}`} events={u.events} live={u.live} results={results} project={project} sourceId={session.source_id} />)}
      {partial && openNotShown(events, inputs).map((i) => <InputCard key={`i-${i.id}`} input={i} readOnly={readOnly} />)}
    </div>
  );
}

/** Open questions whose request is not among the loaded events. */
function openNotShown(events: SessionEvent[], inputs: PendingInput[]) {
  const asked = new Set(events.flatMap((e) => (e.body.kind === 'input_request' ? [e.body.input_id] : [])));
  return inputs.filter((i) => !i.answered_at && !i.expired && !asked.has(i.id));
}

// ---------- questions & plan approval ----------

/** An answer as picked: the options, and the Other text, apart until it is sent (DISP-246). */
export interface AnswerParts { picked: string[]; other: string }

/** The answer sent: a multi-select's options and Other text joined with ", "; a single one is either. */
export function joinAnswer(q: Pick<Question, 'multiSelect'>, a: AnswerParts): string {
  return q.multiSelect ? [...a.picked, a.other.trim()].filter(Boolean).join(', ') : a.other || a.picked[0] || '';
}

/** A sent answer read back for showing: the options it names (an option may hold ", " itself), the rest is Other. */
export function parseAnswer(q: Pick<Question, 'multiSelect' | 'options'>, value: string): AnswerParts {
  const labels = q.options.map((o) => o.label);
  if (!q.multiSelect) return labels.includes(value) ? { picked: [value], other: '' } : { picked: [], other: value };
  let rest = `, ${value}, `;
  const picked: string[] = [];
  for (const l of [...labels].sort((a, b) => b.length - a.length)) {
    if (!rest.includes(`, ${l}, `)) continue;
    picked.push(l);
    rest = rest.replace(`, ${l}, `, ', ');
  }
  return { picked: labels.filter((l) => picked.includes(l)), other: rest.slice(2, -2) };
}

function QuestionBlock({ q, value, onChange, disabled }: { q: Question; value: AnswerParts; onChange: (v: AnswerParts) => void; disabled: boolean }) {
  const { picked, other } = value;
  const toggle = (label: string) => {
    if (!q.multiSelect) return onChange({ picked: [label], other: '' });
    onChange({ picked: picked.includes(label) ? picked.filter((p) => p !== label) : [...picked, label], other });
  };
  return (
    <div className="mb-3 last:mb-0">
      <Chip tone="wait" className="mb-1">{q.header}</Chip>
      <p className="font-medium mb-2">{q.question}</p>
      <div className="space-y-1.5">
        {q.options.map((o) => {
          const on = picked.includes(o.label);
          return (
            <button
              key={o.label}
              type="button"
              disabled={disabled}
              onClick={() => toggle(o.label)}
              aria-pressed={on}
              className={cx('w-full text-left rounded-lg border px-3 py-2', on ? 'border-accent bg-accent-soft' : 'border-line bg-bg hover:border-faint', disabled && 'opacity-60')}
            >
              <div className="font-medium text-[14px]">{o.label}</div>
              {o.description && <div className="text-[13px] text-muted">{o.description}</div>}
              {o.preview && on && <pre className="mt-2 text-[12px] font-mono whitespace-pre-wrap bg-raised rounded p-2">{o.preview}</pre>}
            </button>
          );
        })}
        <input
          className={inputCls}
          placeholder="Other…"
          disabled={disabled}
          value={other}
          onChange={(e) => onChange({ picked: q.multiSelect ? picked : [], other: e.target.value })}
        />
      </div>
    </div>
  );
}

/** Memoized: an open question does not redraw with every live event (DISP-247). */
export const InputCard = memo(function InputCard({ input, readOnly = false }: { input: PendingInput; readOnly?: boolean }) {
  const qc = useQueryClient();
  const waiting = !input.answered_at && !input.expired;
  // only whoever started the session answers it
  const open = waiting && !readOnly;
  const questions = input.payload.kind === 'question' ? input.payload.questions : [];
  const [parts, setParts] = useState<Record<string, AnswerParts>>(() => {
    const given = input.answer?.kind === 'question' ? input.answer.answers : {};
    return Object.fromEntries(questions.map((q) => [q.question, parseAnswer(q, given[q.question] ?? '')]));
  });
  const answers = Object.fromEntries(questions.map((q) => [q.question, joinAnswer(q, parts[q.question] ?? { picked: [], other: '' })]));
  const [feedback, setFeedback] = useState('');
  const send = useMutation({
    mutationFn: (body: unknown) => api.post(`/inputs/${input.id}/answer`, body),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['session', input.session_id] }),
  });
  // a step's batch: its orchestrator answered, and the owner can put his own answer in its place
  const [own, setOwn] = useState<string | null>(null);
  const overrule = useMutation({
    mutationFn: (text: string) => api.post(`/inputs/${input.id}/overrule`, { text }),
    onSuccess: () => {
      setOwn(null);
      return qc.invalidateQueries({ queryKey: ['session', input.session_id] });
    },
  });
  const byOrchestrator = input.answered_by === 'orchestrator';
  const p = input.payload;
  return (
    <div id={`input-${input.id}`} className={cx('rounded-xl border p-3 scroll-mt-3', waiting ? 'border-wait/70 bg-panel shadow-sm' : 'border-line bg-panel')}>
      {!open && (
        <div className="text-[12px] text-faint mb-2">{waiting ? 'Waiting for an answer' : input.expired ? 'Closed without an answer' : byOrchestrator ? 'Answered by the orchestrator' : input.answered_by === 'overruled' ? 'Answered by the orchestrator, overruled by you' : 'Answered'}</div>
      )}
      {open && input.delegated_to && (
        <div className="text-[12px] text-muted mb-2">The orchestrator answers this, or passes it to you. You can answer it yourself.</div>
      )}
      {p.kind === 'question' ? (
        <>
          {p.questions.map((q) => (
            <QuestionBlock key={q.question} q={q} value={open ? parts[q.question] : parseAnswer(q, shownAnswer(input, answers, q.question))} disabled={!open} onChange={(v) => setParts({ ...parts, [q.question]: v })} />
          ))}
          {open && (
            <Button
              variant="primary"
              className="w-full mt-3"
              disabled={send.isPending || p.questions.some((q) => !answers[q.question]?.trim())}
              onClick={() => send.mutate({ kind: 'question', answers })}
            >
              Send answer
            </Button>
          )}
        </>
      ) : p.kind === 'cross_project' ? (
        <>
          <div className="text-[12px] font-semibold uppercase tracking-wide text-wait mb-1">{p.action === 'transcript' ? 'Read a session' : `Access to project ${p.project_key}`}</div>
          <div className="text-[14px] font-medium">{crossProjectSummary(p)}</div>
          {p.reason && <p className="mt-1 text-[13px] text-muted">{p.reason}</p>}
          {p.action === 'comment' && (
            <>
              <div className="mt-2 text-[12px] text-faint">The comment, exactly as it will be added:</div>
              <pre className="mt-1 text-[13px] whitespace-pre-wrap bg-raised rounded p-2">{p.body}</pre>
            </>
          )}
          {input.answer?.kind === 'cross_project' && (
            <p className="mt-2 text-[13px] text-muted">{input.answer.approve ? 'Approved' : 'Denied'}</p>
          )}
          {open && (
            <div className="mt-3 flex gap-2">
              <Button className="flex-1" disabled={send.isPending} onClick={() => send.mutate({ kind: 'cross_project', approve: false })}>Deny</Button>
              <Button variant="primary" className="flex-1" disabled={send.isPending} onClick={() => send.mutate({ kind: 'cross_project', approve: true })}>Approve</Button>
            </div>
          )}
        </>
      ) : (
        <>
          <div className="text-[12px] font-semibold uppercase tracking-wide text-wait mb-1">Plan for approval</div>
          <Md className="text-[14px]">{p.plan}</Md>
          {input.answer?.kind === 'plan_approval' && (
            <p className="mt-2 text-[13px] text-muted">{input.answer.approve ? 'Approved' : `Changes requested: ${input.answer.feedback ?? ''}`}</p>
          )}
          {open && (
            <div className="mt-3 space-y-2">
              <textarea className={cx(inputCls, 'min-h-16')} placeholder="Feedback (for changes)" value={feedback} onChange={(e) => setFeedback(e.target.value)} />
              <div className="flex gap-2">
                <Button className="flex-1" disabled={send.isPending || !feedback.trim()} onClick={() => send.mutate({ kind: 'plan_approval', approve: false, feedback })}>Request changes</Button>
                <Button variant="primary" className="flex-1" disabled={send.isPending} onClick={() => send.mutate({ kind: 'plan_approval', approve: true })}>Approve</Button>
              </div>
            </div>
          )}
        </>
      )}
      {byOrchestrator && !readOnly && (own === null ? (
        <Button small className="mt-3" onClick={() => setOwn('')}>Overrule</Button>
      ) : (
        <div className="mt-3 space-y-2">
          <textarea className={cx(inputCls, 'min-h-16')} placeholder="Your own answer. The batch gets it as your message." value={own} onChange={(e) => setOwn(e.target.value)} aria-label="Your own answer" />
          <div className="flex gap-2">
            <Button className="flex-1" onClick={() => setOwn(null)}>Cancel</Button>
            <Button variant="primary" className="flex-1" disabled={overrule.isPending || !own.trim()} onClick={() => overrule.mutate(own)}>Send my answer</Button>
          </div>
        </div>
      ))}
      <ErrorText error={send.error ?? overrule.error} />
    </div>
  );
});

// ---------- proposals ----------

/** Markdown as one line of plain text, for short previews. */
function plainExcerpt(md: string) {
  return md
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/[*_`>]+/g, '')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
}

function ProposedItemRow({ item, project, on, toggle }: { item: ProposedItem; project: Project; on: boolean; toggle: () => void }) {
  return (
    <button type="button" onClick={toggle} aria-pressed={on} className="w-full flex items-start gap-2 py-1.5 text-left">
      <span className={cx('mt-0.5 size-4 rounded border shrink-0', on ? 'bg-accent-strong border-accent-strong' : 'border-line')} />
      <ImportanceIcon value={item.importance} label={project.importance_scale[item.importance - 1]} />
      <span className="flex-1 min-w-0">
        <span className="block text-[14px] [overflow-wrap:anywhere]">{item.title}</span>
        {item.body_md && <span className="text-[12px] text-muted line-clamp-2 [overflow-wrap:anywhere]">{plainExcerpt(item.body_md)}</span>}
      </span>
      {item.type === 'bug' && <Chip tone="bad">Bug</Chip>}
      {effortLabel(project, item.effort) && <Chip>{effortLabel(project, item.effort)}</Chip>}
    </button>
  );
}

const SEVERITY_TONE = { critical: 'bad', high: 'bad', medium: 'wait', low: 'neutral' } as const;

/** A finding of a run's report (DISP-295): tick it to make it an item; its action shows, its evidence folds out. */
function ReportFindingRow({ item, finding, project, on, toggle }: { item: ProposedItem; finding: ReportFinding; project: Project; on: boolean; toggle: () => void }) {
  return (
    <div className="py-1.5 border-b border-line last:border-b-0">
      <button type="button" onClick={toggle} aria-pressed={on} className="w-full flex items-start gap-2 text-left">
        <span className={cx('mt-0.5 size-4 rounded border shrink-0', on ? 'bg-accent-strong border-accent-strong' : 'border-line')} />
        <span className="flex-1 min-w-0">
          <span className="block text-[14px] [overflow-wrap:anywhere]">{item.title}</span>
          <span className="block text-[12px] text-muted">{finding.repo}</span>
        </span>
        <Chip tone={SEVERITY_TONE[finding.severity]}>{finding.severity}</Chip>
        {effortLabel(project, item.effort) && <Chip>{effortLabel(project, item.effort)}</Chip>}
      </button>
      <div className="ml-6 mt-1 text-[13px]"><Md>{finding.action_md}</Md></div>
      <details className="ml-6 mt-1 text-[13px]">
        <summary className="text-muted cursor-pointer">Evidence</summary>
        <div className="mt-1 rounded-lg bg-raised p-2"><Md>{finding.evidence_md}</Md></div>
      </details>
    </div>
  );
}

/** Assistant proposals name their project; others belong to the session's project. */
/** The Assistant proposes an orchestration: the goal (which the owner may edit) and the projects it may work in. */
export function OrchestrationProposalCard({ eventId, done, proposal, session, readOnly }: { eventId: number; done: string | null; proposal: Extract<Proposal, { type: 'orchestration' }>; session: Pick<Session, 'id'>; readOnly: boolean }) {
  const nav = useNavigate();
  const [goal, setGoal] = useState(proposal.goal);
  const start = useMutation({
    mutationFn: () => api.post<{ session_id: number }>('/orchestrations', { goal, title: proposal.title, project_keys: proposal.project_keys, proposal: { session_id: session.id, event_id: eventId } }),
    onSuccess: (o) => nav(`/s/${o.session_id}`),
  });
  return (
    <div className="rounded-xl border border-accent/50 bg-panel shadow-sm p-3">
      <div className="text-[12px] font-semibold uppercase tracking-wide text-accent mb-2">Orchestration · {proposal.project_keys.join(' · ')}</div>
      {done ? (
        <p className={cx('text-[13px]', /^(Replaced|Not used)/.test(done) ? 'text-faint' : 'text-ok')}>{done}</p>
      ) : readOnly ? (
        <p className="text-[14px] whitespace-pre-wrap">{proposal.goal}</p>
      ) : (
        <>
          <textarea className={cx(inputCls, 'min-h-20 text-[14px]')} value={goal} onChange={(e) => setGoal(e.target.value)} aria-label="Goal" />
          <p className="mt-1.5 text-[12px] text-muted">It plans this as steps and asks you what is unclear. Nothing starts before you approve its plan. Limits can be set on its page.</p>
          <Button variant="primary" className="w-full mt-3" disabled={start.isPending || !goal.trim()} onClick={() => start.mutate()}>Start orchestration</Button>
        </>
      )}
      <ErrorText error={start.error} />
    </div>
  );
}

function ProposalLoader(props: { eventId: number; done: string | null; proposal: Proposal; session: Session; project: Project | null; readOnly: boolean }) {
  const key = 'project_key' in props.proposal ? props.proposal.project_key : undefined;
  const { data: loaded } = useQuery({ queryKey: ['project', key], queryFn: () => api.get<Project>(`/projects/${key}`), enabled: !!key });
  const project = key ? loaded : props.project;
  // an orchestration spans projects: it needs none loaded
  if (props.proposal.type === 'orchestration') return <OrchestrationProposalCard {...props} proposal={props.proposal} />;
  if (!project) return null;
  if (props.proposal.type === 'planner') return <PlannerProposalCard {...props} proposal={props.proposal} project={project} />;
  if (props.proposal.type === 'item_update') return <ItemUpdateCard {...props} proposal={props.proposal} project={project} />;
  return <ProposalCard {...props} proposal={props.proposal} project={project} />;
}

const FIELD_LABEL: Record<string, string> = { title: 'Title', body_md: 'Description', type: 'Type', status: 'Status', importance: 'Importance', effort: 'Effort', labels: 'Tags', modules: 'Modules' };

/** A change to an item that a Discuss chat suggests: old → new for each field, a comment, Apply / Dismiss. */
function ItemUpdateCard({ eventId, done, proposal, session, project, readOnly }: { eventId: number; done: string | null; proposal: Extract<Proposal, { type: 'item_update' }>; session: Session; project: Project; readOnly: boolean }) {
  const qc = useQueryClient();
  const [showBody, setShowBody] = useState(false);
  const refresh = () => {
    qc.invalidateQueries({ queryKey: ['session', session.id] });
    qc.invalidateQueries({ queryKey: ['item', proposal.item_id] });
    qc.invalidateQueries({ queryKey: ['items', project.id] });
  };
  const apply = useMutation({ mutationFn: () => api.post(`/sessions/${session.id}/apply-update`, { event_id: eventId }), onSuccess: refresh });
  const { dismiss } = useProposalActions({ sessionId: session.id, eventId, project, onChange: refresh });
  const show = (field: string, v: unknown): string => {
    if (v === null || v === undefined || (Array.isArray(v) && !v.length)) return '—';
    if (field === 'importance') return project.importance_scale[Number(v) - 1] ?? String(v);
    if (field === 'effort') return effortLabel(project, Number(v))!;
    if (field === 'status') return ITEM_STATUS_LABEL[v as keyof typeof ITEM_STATUS_LABEL] ?? String(v);
    if (Array.isArray(v)) return v.join(', ');
    return String(v);
  };
  const fields = Object.keys(proposal.changes) as (keyof typeof proposal.changes)[];
  const replaced = !!done && /^(Replaced|Not used|Dismissed)/.test(done);
  return (
    <div className={cx('rounded-xl border border-accent/50 bg-panel shadow-sm p-3', replaced && 'opacity-60')}>
      <div className="text-[12px] font-semibold uppercase tracking-wide text-accent mb-1">Suggested change · <ItemKeyLink id={proposal.item_id} itemKey={proposal.item_key} className="uppercase" /></div>
      {proposal.reason && <p className="text-[13px] text-muted mb-2">{proposal.reason}</p>}
      <div className="space-y-1.5 text-[14px]">
        {fields.filter((f) => f !== 'body_md').map((f) => (
          <div key={f} className="flex flex-wrap items-baseline gap-x-2">
            <span className="text-[12px] text-faint w-20 shrink-0">{FIELD_LABEL[f]}</span>
            <span className="line-through text-faint">{show(f, proposal.before[f])}</span>
            <span aria-hidden="true">→</span>
            <span className="font-medium">{show(f, proposal.changes[f])}</span>
          </div>
        ))}
        {proposal.changes.body_md !== undefined && (
          <div>
            <button className="text-[13px] text-accent" onClick={() => setShowBody(!showBody)}>{showBody ? 'Hide' : 'Show'} the new description</button>
            {showBody && <div className="mt-1.5 rounded-lg bg-panel border border-line p-2.5"><Md className="text-[13.5px]">{proposal.changes.body_md}</Md></div>}
          </div>
        )}
        {proposal.comment && (
          <div>
            <div className="text-[12px] text-faint mb-1">New comment</div>
            <div className="rounded-lg bg-panel border border-line p-2.5"><Md className="text-[13.5px]">{proposal.comment}</Md></div>
          </div>
        )}
      </div>
      {done ? (
        <p className={cx('mt-2 text-[13px]', replaced ? 'text-faint' : 'text-ok')}>{done}</p>
      ) : !readOnly && (
        <div className="flex gap-2 mt-3">
          <Button variant="primary" className="flex-1" disabled={apply.isPending || dismiss.isPending} onClick={() => apply.mutate()}>Apply</Button>
          <Button disabled={apply.isPending || dismiss.isPending} onClick={() => dismiss.mutate()}>Dismiss</Button>
        </div>
      )}
      <ErrorText error={apply.error ?? dismiss.error} />
    </div>
  );
}

function PlannerProposalCard({ eventId, done, proposal, session, project, readOnly }: { eventId: number; done: string | null; proposal: Extract<Proposal, { type: 'planner' }>; session: Session; project: Project; readOnly: boolean }) {
  const nav = useNavigate();
  const [prompt, setPrompt] = useState(proposal.prompt);
  const start = useMutation({
    mutationFn: () => api.post<Session>(`/projects/${project.key}/planner`, { prompt, proposal: { session_id: session.id, event_id: eventId } }),
    onSuccess: (s) => nav(`/s/${s.id}`),
  });
  return (
    <div className="rounded-xl border border-accent/50 bg-panel shadow-sm p-3">
      <div className="text-[12px] font-semibold uppercase tracking-wide text-accent mb-2">Planning chat · {project.name}</div>
      {done ? (
        <p className={cx('text-[13px]', /^(Replaced|Not used)/.test(done) ? 'text-faint' : 'text-ok')}>{done}</p>
      ) : readOnly ? (
        proposal.prompt && <p className="text-[14px] whitespace-pre-wrap">{proposal.prompt}</p>
      ) : (
        <>
          <textarea className={cx(inputCls, 'min-h-16 text-[14px]')} placeholder="Focus (optional)" value={prompt} onChange={(e) => setPrompt(e.target.value)} />
          <Button variant="primary" className="w-full mt-3" disabled={start.isPending} onClick={() => start.mutate()}>Start planning chat</Button>
        </>
      )}
      <ErrorText error={start.error} />
    </div>
  );
}

function ProposalCard({ eventId, done, proposal, session, project, readOnly }: { eventId: number; done: string | null; proposal: Exclude<Proposal, { type: 'planner' } | { type: 'item_update' } | { type: 'orchestration' }>; session: Session; project: Project; readOnly: boolean }) {
  const cardIds = proposal.type === 'batch' ? proposal.item_ids : [];
  // only the card's items, not every item the project ever had (DISP-247)
  const { data: items = [] } = useQuery({
    queryKey: ['card-items', project.id, cardIds],
    queryFn: () => api.get<Item[]>(`/projects/${project.key}/items?ids=${cardIds.join(',')}`),
    enabled: cardIds.length > 0,
  });
  const [picked, setPicked] = useCardPicks(session.id, eventId, proposal.type === 'batch' ? proposal.item_ids : []);
  const newItems = proposal.type === 'batch' ? proposal.new_items : proposal.items;
  const [edits, setEdits] = useCardEdits(session.id, eventId, {
    new_picked: newItems.map((_, i) => i),
    title: proposal.type === 'batch' ? proposal.title : '',
    prompt: proposal.type === 'batch' ? proposal.prompt : '',
    force_plan: proposal.type === 'batch' ? proposal.force_plan : false,
  });
  const pickedNew = new Set(edits.new_picked);
  const setPickedNew = (n: Set<number>) => setEdits({ new_picked: [...n] });
  const { title, prompt, force_plan: forcePlan } = edits;
  const setTitle = (title: string) => setEdits({ title });
  const setPrompt = (prompt: string) => setEdits({ prompt });
  const setForcePlan = (force_plan: boolean) => setEdits({ force_plan });
  const [options, setOptions] = useRunOptions(project.key);
  const [showOptions, setShowOptions] = useState(false);
  const proposedWorker = proposal.type === 'batch' ? { name: proposal.worker, reason: proposal.worker_reason } : undefined;
  const [workerId, setWorkerId] = useChosenWorker(project, proposedWorker?.name);
  const sent = useSentOptions(options, workerId, project);

  // items can move on after the card was made (closed, or started in another session): leave them out.
  // The server says which, so an item whose session only waits for its usage limit stays startable (DISP-246).
  const { data: gone = [] } = useQuery({
    queryKey: ['card-gone', project.id, cardIds],
    queryFn: () => api.get<number[]>(`/projects/${project.key}/items/gone?ids=${cardIds.join(',')}`),
    enabled: cardIds.length > 0 && !done,
  });
  const goneIds = new Set(gone);
  const usable = [...picked].filter((id) => !goneIds.has(id));
  const { start, create } = useProposalActions({ sessionId: session.id, eventId, project });
  const startBatch = () => start.mutate({
    title, item_ids: usable, new_items: newItems.filter((_, i) => pickedNew.has(i)), prompt, force_plan: forcePlan, options: sent,
  });
  const createItems = () => create.mutate({ items: newItems.filter((_, i) => pickedNew.has(i)), source_id: proposal.type === 'items' ? proposal.source_id : null });
  const report = proposal.type === 'items' ? proposal.report : undefined;
  // a report's ticked findings as a batch of new items, with the project's usual run options
  const startReport = () => start.mutate({ title: report!.title, item_ids: [], new_items: newItems.filter((_, i) => pickedNew.has(i)), prompt: '', force_plan: false, options: sent });

  const toggle = <T,>(set: Set<T>, v: T, apply: (s: Set<T>) => void) => {
    const n = new Set(set);
    if (n.has(v)) n.delete(v);
    else n.add(v);
    apply(n);
  };
  const existing = items.filter((i) => picked.has(i.id) || (proposal.type === 'batch' && proposal.item_ids.includes(i.id)));
  const replaced = !!done && /^(Replaced|Not used)/.test(done);
  // done, or someone else's card: nothing to pick or start here
  const locked = !!done || readOnly;

  return (
    <div className={cx('rounded-xl border border-accent/50 bg-panel shadow-sm p-3', replaced && 'opacity-60')}>
      <div className="text-[12px] font-semibold uppercase tracking-wide text-accent mb-2">
        {proposal.type === 'batch' ? 'Proposed batch' : report ? `Report · ${report.title}` : 'Proposed items'}{session.kind === 'assistant' && ` · ${project.name}`}
      </div>
      {report?.summary_md && <div className="text-[14px] mb-2"><Md>{report.summary_md}</Md></div>}
      {proposal.type === 'batch' && (
        <input className={cx(inputCls, 'mb-2 font-medium')} value={title} onChange={(e) => setTitle(e.target.value)} disabled={locked} aria-label="Batch title" />
      )}
      {existing.map((it) => {
        const gone = !done && goneIds.has(it.id);
        const on = picked.has(it.id) && !gone;
        return (
          // the key opens the item; the rest of the row picks it (a key inside the pick button would be a button in a button)
          <div key={it.id} className="relative flex items-center gap-2 py-1.5">
            <button type="button" disabled={locked || gone} onClick={() => toggle(picked, it.id, setPicked)} aria-pressed={on} aria-label={it.title} className="absolute inset-0" />
            <span className={cx('size-4 rounded border shrink-0', on ? 'bg-accent-strong border-accent-strong' : 'border-line')} />
            <ImportanceIcon value={it.importance} />
            <ItemKeyLink id={it.id} itemKey={it.key} className="relative text-[12px]" />
            <span className={cx('flex-1 min-w-0 truncate text-[14px]', gone && 'line-through text-faint')}>{it.title}</span>
            {gone ? <Chip>{it.status === 'done' || it.status === 'canceled' ? it.status : 'in progress'}</Chip> : effortLabel(project, it.effort) && <Chip>{effortLabel(project, it.effort)}</Chip>}
          </div>
        );
      })}
      {!done && proposal.type === 'batch' && existing.length > 0 && existing.every((i) => goneIds.has(i.id)) && !newItems.length && (
        <p className="mt-1 text-[13px] text-muted">Every item on this card is already closed or in progress elsewhere. There is nothing left to start.</p>
      )}
      {newItems.length > 0 && proposal.type === 'batch' && <div className="text-[12px] text-muted mt-2">New items</div>}
      {newItems.map((it, i) => (report?.findings[i]
        ? <ReportFindingRow key={i} item={it} finding={report.findings[i]} project={project} on={pickedNew.has(i)} toggle={() => !locked && toggle(pickedNew, i, setPickedNew)} />
        : <ProposedItemRow key={i} item={it} project={project} on={pickedNew.has(i)} toggle={() => !locked && toggle(pickedNew, i, setPickedNew)} />
      ))}
      {proposal.type === 'batch' && !locked && (
        <>
          <textarea className={cx(inputCls, 'mt-2 min-h-16 text-[14px]')} placeholder="Instructions for the session" value={prompt} onChange={(e) => setPrompt(e.target.value)} />
          <label className="flex items-center gap-2 mt-2 text-[14px]">
            <input type="checkbox" checked={forcePlan} onChange={(e) => setForcePlan(e.target.checked)} className="size-4 accent-[var(--color-accent-strong)]" />
            Plan first (spec + approval before code)
          </label>
          <div className="mt-2"><WorkerField value={workerId} onChange={setWorkerId} project={project} proposed={proposedWorker} /></div>
          <button type="button" className="mt-2 text-[13px] text-accent" onClick={() => setShowOptions(!showOptions)} aria-expanded={showOptions}>
            Run options{runOptionsSummary(sent).length ? `: ${runOptionsSummary(sent).join(', ')}` : ' (defaults)'} {showOptions ? '▴' : '▾'}
          </button>
          {showOptions && <div className="mt-2"><RunOptionsFields value={options} set={setOptions} project={project} workerId={workerId} /></div>}
        </>
      )}
      {done ? (
        <p className={cx('mt-2 text-[13px]', /^(Replaced|Not used)/.test(done) ? 'text-faint' : 'text-ok')}>{done}</p>
      ) : readOnly ? null : proposal.type === 'batch' ? (
        <Button variant="primary" className="w-full mt-3" disabled={start.isPending || (!usable.length && !pickedNew.size)} onClick={startBatch}>
          Start batch ({usable.length + pickedNew.size})
        </Button>
      ) : (
        <div className="flex gap-2 mt-3">
          <Button variant="primary" className="flex-1" disabled={create.isPending || start.isPending || !pickedNew.size} onClick={createItems}>
            Create {pickedNew.size} items
          </Button>
          {report && (
            <Button className="flex-1" disabled={create.isPending || start.isPending || !pickedNew.size} onClick={startReport}>
              Start a batch ({pickedNew.size})
            </Button>
          )}
        </div>
      )}
      <ErrorText error={start.error ?? create.error} />
    </div>
  );
}
