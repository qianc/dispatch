// Planning sessions (DISP-317): the sheet that starts one, the list of its pages, and the comments on them.
import { useState } from 'react';
import { Link, useNavigate } from 'react-router';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { OrchestratorDefaults, PageComment, PagePin, PlanPage } from '../../../src/shared/types.ts';
import { api, type ProjectSummary, type Session, type SessionPages } from '../api.ts';
import { commentDraft, draft, editDraft, remarkDraft, setDraft, useDraft } from '../drafts.ts';
import { ProjectChips, useOrchestratorDefaults } from './orchestration.tsx';
import { opts, useOwnWorkers } from './batch.tsx';
import type { WorkerRow } from '../workers.ts';
import { Button, Chip, Empty, ErrorText, Field, Segmented, Sheet, cx, inputCls, loadingText, timeAgo } from './ui.tsx';

/** On a phone every control in here is at least 44 px high. */
export const TOUCH = 'max-lg:[&_[role=checkbox]]:h-11 max-lg:[&_[role=radio]]:min-h-11';

/** Asks before a planning session ends, or its folder goes: what it did not publish is lost then. */
export const sureToEnd = (question: 'Mark this planning session as complete?' | 'Stop this planning session?' | 'Delete the files of this planning session?') =>
  confirm(`${question} Its published pages stay. The files it made and has not published are deleted.`);

// ---------- starting one ----------

export function planProblem(topic: string, projectKeys: string[]): string | null {
  if (!topic.trim()) return 'Say what you want to plan.';
  if (!projectKeys.length) return 'Pick at least one project.';
  return null;
}

/** What to know about the workers before Start; `blocks`: none of them can run a planning session at all. */
function workerNote(workers: WorkerRow[] | null): { text: string; blocks: boolean } | null {
  if (!workers) return null;
  const able = workers.filter((w) => w.facts?.caps?.includes('plan') && w.facts.caps.includes('browser'));
  if (able.some((w) => w.connected)) return null;
  if (able.length) return { text: `No connected worker can show pages now. ${able[0].name} can: the session starts when it is connected again.`, blocks: false };
  return { text: 'None of your workers can make and show pages. Connect one of the newest version with Chrome or Chromium on it (or set its BROWSER_PATH).', blocks: true };
}

/** "Plan a change": a topic, its projects, and the model that plans. */
export function PlanChange() {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" className="text-[12px] text-accent max-lg:min-h-11 max-lg:-my-3" onClick={() => setOpen(true)}>+ Plan a change</button>
      <Sheet open={open} onClose={() => setOpen(false)} title="Plan a change">
        {open && <PlanForm onDone={() => setOpen(false)} />}
      </Sheet>
    </>
  );
}

export function PlanForm({ onDone }: { onDone: () => void }) {
  const nav = useNavigate();
  const qc = useQueryClient();
  const { data: projects = [] } = useQuery({ queryKey: ['projects'], queryFn: () => api.get<ProjectSummary[]>('/projects') });
  const [topic, setTopic] = useState('');
  const [keys, setKeys] = useState<string[]>([]);
  // your orchestrator's model and effort (Settings), until you pick here
  const { data: mine } = useOrchestratorDefaults();
  const [own, setOwn] = useState<Partial<OrchestratorDefaults>>({});
  const model = own.model ?? mine?.model ?? 'default';
  const effort = own.effort ?? mine?.effort ?? 'default';
  const start = useMutation({
    mutationFn: () => api.post<Session>('/plans', { topic, project_keys: keys, model, effort }),
    onSuccess: (s) => {
      void qc.invalidateQueries({ queryKey: ['sessions'] });
      onDone();
      nav(`/s/${s.id}`);
    },
  });
  const note = workerNote(useOwnWorkers().loaded);
  const problem = note?.blocks ? 'No worker can run it' : planProblem(topic, keys);
  return (
    <form className={TOUCH} onSubmit={(e) => { e.preventDefault(); if (!problem) start.mutate(); }}>
      <p className="text-[13px] text-muted mb-3">Work out a change with Claude before anything is built. It reads the projects, asks you what is open, and shows you mockups that you can try and comment on. It changes no code.</p>
      {note && <p role="status" className="text-[14px] text-wait mb-3">{note.text}</p>}
      <Field label="What do you want to plan?" hint="A few words are enough to start.">
        <textarea className={cx(inputCls, 'min-h-28')} value={topic} maxLength={10_000} onChange={(e) => setTopic(e.target.value)} placeholder="One sign-in for the app and the admin tool" />
      </Field>
      <ProjectChips label="Projects" projects={projects.filter((p) => !p.disabled)} keys={keys} setKeys={setKeys} />
      <Field label="Model" group hint="Default: the server's default model. Your usual choice is in Settings, under Orchestrator.">
        <Segmented value={model} onChange={(v) => setOwn((o) => ({ ...o, model: v }))} options={opts('orchestratorModel')} />
      </Field>
      <Field label="Effort" group><Segmented value={effort} onChange={(v) => setOwn((o) => ({ ...o, effort: v }))} options={opts('effort')} /></Field>
      <ErrorText error={start.error} />
      <Button type="submit" variant="primary" className="w-full max-lg:h-11" disabled={!!problem || start.isPending}>{problem ?? 'Start'}</Button>
    </form>
  );
}

// ---------- its pages ----------

/** The pages of a planning session, with the comments the caller may see (their own drafts too). */
export function useSessionPages(sessionId: number, on = true) {
  return useQuery({ queryKey: ['plan-pages', sessionId], queryFn: () => api.get<SessionPages>(`/sessions/${sessionId}/pages`), enabled: on });
}

export const drafts = (comments: PageComment[]) => comments.filter((c) => c.state === 'draft');

export function PageList({ sessionId }: { sessionId: number }) {
  const { data, error } = useSessionPages(sessionId);
  if (!data) return <Empty>{loadingText(error)}</Empty>;
  if (!data.pages.length) return <Empty>No pages yet. Claude puts its mockups and diagrams here.</Empty>;
  return (
    <ul className="rounded-xl border border-line bg-panel overflow-hidden">
      {data.pages.map((p) => {
        const [newest] = p.versions;
        const unsent = drafts(data.comments).filter((c) => p.versions.some((v) => v.id === c.version_id)).length;
        return (
          <li key={p.id} className="border-b border-line last:border-b-0">
            <Link to={`/s/${sessionId}/pages/${p.id}`} className="flex items-center gap-2 min-h-14 px-3 py-2 hover:bg-raised active:bg-raised">
              <span className="flex-1 min-w-0">
                <span className="block truncate text-[15px] font-medium">{p.name}</span>
                <span className="block truncate text-[13px] text-muted">Version {newest.version} · {timeAgo(newest.created_at)}{newest.note && ` · ${newest.note}`}</span>
              </span>
              {unsent > 0 && <Chip tone="wait">{unsent} not sent</Chip>}
              <span className="text-muted" aria-hidden>›</span>
            </Link>
          </li>
        );
      })}
    </ul>
  );
}

/** Above the message box of the Pages tab, and under a page: what still has to be sent. */
export function UnsentBar({ sessionId, className }: { sessionId: number; className?: string }) {
  const { data } = useSessionPages(sessionId);
  const [open, setOpen] = useState(false);
  const [sent, setSent] = useState(false);
  const n = drafts(data?.comments ?? []).length;
  return (
    <>
      {n > 0
        ? (
          <div className={cx('flex items-center gap-2', className)}>
            <span className="flex-1 min-w-0 text-[14px]">{n} comment{n === 1 ? '' : 's'} not sent</span>
            <Button variant="primary" className="max-lg:h-11" onClick={() => setOpen(true)}>Send</Button>
          </div>
        )
        : sent && (
          <p role="status" className={cx('flex items-center text-[14px] text-ok', className)}>
            <span className="flex-1">Sent.</span><Link to={`/s/${sessionId}`} className="inline-flex items-center min-h-11 text-accent">Open the chat</Link>
          </p>
        )}
      <Sheet open={open} onClose={() => setOpen(false)} title="Send comments">
        {open && data && <SendForm sessionId={sessionId} data={data} onSent={() => { setOpen(false); setSent(true); }} />}
      </Sheet>
    </>
  );
}

function SendForm({ sessionId, data, onSent }: { sessionId: number; data: SessionPages; onSent: () => void }) {
  const qc = useQueryClient();
  const remark = useDraft(remarkDraft(sessionId)) ?? '';
  const list = drafts(data.comments);
  const pages = () => qc.invalidateQueries({ queryKey: ['plan-pages', sessionId] });
  const send = useMutation({
    mutationFn: async () => {
      // what you see is what is sent: an edit that is still open is saved first
      const edits = list.flatMap((c) => { const text = draft(editDraft(c.id)); return text === null ? [] : [{ c, text }]; });
      if (edits.some((e) => !e.text.trim())) throw new Error('A comment is empty. Write it, or delete it.');
      for (const { c, text } of edits) if (text.trim() !== c.text) await api.patch(`/page-comments/${c.id}`, { text });
      if (edits.length) await pages();
      for (const { c } of edits) setDraft(editDraft(c.id), null);
      await api.post(`/sessions/${sessionId}/page-comments/send`, { remark });
    },
    onError: () => void pages(),
    onSuccess: async () => {
      setDraft(remarkDraft(sessionId), null);
      void qc.invalidateQueries({ queryKey: ['session', sessionId] });
      await pages();
      onSent();
    },
  });
  return (
    <form onSubmit={(e) => { e.preventDefault(); send.mutate(); }}>
      <p className="text-[13px] text-muted mb-3">Claude gets them together, as one message in the chat.</p>
      <ul className="space-y-2 mb-4">
        {list.map((c) => <li key={c.id} className="rounded-xl border border-line px-3 py-2"><CommentCard sessionId={sessionId} pages={data.pages} comment={c} /></li>)}
      </ul>
      <Field label="Anything else? (optional)">
        <textarea className={cx(inputCls, 'min-h-20')} value={remark} maxLength={10_000} onChange={(e) => setDraft(remarkDraft(sessionId), e.target.value || null)} />
      </Field>
      <ErrorText error={send.error} />
      <Button type="submit" variant="primary" className="w-full max-lg:h-11" disabled={send.isPending || !(list.length || remark.trim())}>
        {send.isPending ? 'Sending…' : list.length ? `Send ${list.length} comment${list.length === 1 ? '' : 's'}` : 'Send'}
      </Button>
    </form>
  );
}

// ---------- comments ----------

/** Where a comment is: `Sign in · version 2 · button "Continue"`. */
export function placeText(pages: PlanPage[], c: Pick<PageComment, 'version_id' | 'pin'>): string {
  const page = pages.find((p) => p.versions.some((v) => v.id === c.version_id));
  const version = page?.versions.find((v) => v.id === c.version_id)?.version;
  return [page?.name, version && `version ${version}`, c.pin.view, c.pin.text].filter(Boolean).join(' · ');
}

const STATE: Record<PageComment['state'], { label: string; tone: 'wait' | 'run' | 'ok' | 'neutral' }> = {
  draft: { label: 'Not sent', tone: 'wait' },
  sent: { label: 'Sent', tone: 'run' },
  handled: { label: 'Done', tone: 'ok' },
  declined: { label: 'Not done', tone: 'neutral' },
};

/** One comment with Claude's answer; a draft can be changed and deleted here. */
export function CommentCard({ sessionId, pages, comment: c, onDeleted }: { sessionId: number; pages: PlanPage[]; comment: PageComment; onDeleted?: () => void }) {
  const qc = useQueryClient();
  const editing = useDraft(editDraft(c.id)) !== null && c.state === 'draft';
  const remove = useMutation({
    mutationFn: () => api.del(`/page-comments/${c.id}`),
    onSuccess: () => {
      setDraft(editDraft(c.id), null);
      void qc.invalidateQueries({ queryKey: ['plan-pages', sessionId] });
      onDeleted?.();
    },
  });
  return (
    <>
      <div className="flex items-start gap-2">
        <p className="flex-1 min-w-0 break-words text-[13px] text-muted">{placeText(pages, c)}</p>
        {c.state !== 'draft' && <Chip tone={STATE[c.state].tone}>{STATE[c.state].label}</Chip>}
      </div>
      {editing
        ? <CommentForm sessionId={sessionId} comment={c} />
        : <p className="mt-1 whitespace-pre-wrap break-words text-[15px]">{c.text}</p>}
      {c.reply && <p className="mt-1.5 border-l-2 border-line-strong pl-2.5 whitespace-pre-wrap break-words text-[14px] text-muted">{c.reply}</p>}
      {c.state === 'draft' && !editing && (
        <div className="flex gap-2 mt-1">
          <Button type="button" variant="ghost" className="max-lg:h-11 -ml-3.5" onClick={() => setDraft(editDraft(c.id), c.text)}>Edit</Button>
          <Button type="button" variant="ghost" className="max-lg:h-11" disabled={remove.isPending} onClick={() => remove.mutate()}>Delete</Button>
        </div>
      )}
      <ErrorText error={remove.error} />
    </>
  );
}

/** Write a comment on a place (`at`), or change a draft. Its text is kept until you save or cancel. No form element: it also stands in the send sheet's form. */
export function CommentForm({ sessionId, at, comment, onDone }: { sessionId: number; at?: { version_id: number; pin: PagePin }; comment?: PageComment; onDone?: () => void }) {
  const qc = useQueryClient();
  const key = comment ? editDraft(comment.id) : commentDraft(sessionId);
  const text = useDraft(key) ?? '';
  const done = () => {
    setDraft(key, null);
    onDone?.();
  };
  const save = useMutation({
    mutationFn: () => (comment ? api.patch(`/page-comments/${comment.id}`, { text }) : api.post(`/page-versions/${at!.version_id}/comments`, { pin: at!.pin, text })),
    onSuccess: async () => {
      await qc.invalidateQueries({ queryKey: ['plan-pages', sessionId] });
      done();
    },
  });
  return (
    <div className="mt-2">
      <textarea className={cx(inputCls, 'min-h-24')} aria-label="Comment" placeholder="What should change?" autoFocus value={text} maxLength={4000} onChange={(e) => setDraft(key, e.target.value)} />
      <ErrorText error={save.error} />
      <div className="flex gap-2 mt-2">
        <Button type="button" className="flex-1 max-lg:h-11" onClick={done}>Cancel</Button>
        <Button type="button" variant="primary" className="flex-1 max-lg:h-11" disabled={save.isPending || !text.trim()} onClick={() => save.mutate()}>{save.isPending ? 'Saving…' : 'Save'}</Button>
      </div>
    </div>
  );
}

/** The comments to read at one version: those made on it, and the older ones it dealt with. */
export function versionComments(comments: PageComment[], versionId: number) {
  const on = comments.filter((c) => c.version_id === versionId);
  return { on, handled: comments.filter((c) => c.handled_version_id === versionId && c.version_id !== versionId) };
}

/** Every comment of a version, also of an element that the page no longer shows. */
export function VersionComments({ pages, comments, versionId, onOpen }: { pages: PlanPage[]; comments: PageComment[]; versionId: number; onOpen: (c: PageComment) => void }) {
  const { on, handled } = versionComments(comments, versionId);
  const row = (c: PageComment, n?: number) => (
    <li key={c.id}>
      <button type="button" className="w-full rounded-xl border border-line px-3 py-2 text-left hover:border-faint" onClick={() => onOpen(c)}>
        <span className="flex items-start gap-2">
          {n && <span className="shrink-0 min-w-5 text-[13px] text-muted tabular-nums">{n}</span>}
          <span className="flex-1 min-w-0">
            <span className="block text-[13px] text-muted break-words">{c.version_id === versionId ? [c.pin.view, c.pin.text].filter(Boolean).join(' · ') : placeText(pages, c)}</span>
            <span className="block whitespace-pre-wrap break-words text-[15px]">{c.text}</span>
            {c.reply && <span className="block mt-1 whitespace-pre-wrap break-words text-[14px] text-muted">{c.reply}</span>}
          </span>
          <Chip tone={STATE[c.state].tone}>{STATE[c.state].label}</Chip>
        </span>
      </button>
    </li>
  );
  return (
    <div className="space-y-4">
      {on.length > 0 && <ul className="space-y-2">{on.map((c, i) => row(c, i + 1))}</ul>}
      {handled.length > 0 && (
        <section>
          <h3 className="text-[12px] font-semibold uppercase tracking-wide text-muted mb-2">Handled in this version</h3>
          <ul className="space-y-2">{handled.map((c) => row(c))}</ul>
        </section>
      )}
    </div>
  );
}
