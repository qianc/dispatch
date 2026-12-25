// The owner's manual tests of a session (DISP-314): noted while reading it, done after its merge.
import { useState } from 'react';
import { useMutation, useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query';
import { Link, useLocation, useNavigate } from 'react-router';
import type { FinalizeGroup, ManualTest } from '../../../src/shared/types.ts';
import { api, type Session, type SessionManualTests } from '../api.ts';
import { useQuote, type Quote } from '../quote.ts';
import { Button, ErrorText, Field, Sheet, cx, inputCls } from './ui.tsx';

/** Only these change something to test by hand; the server refuses the others. */
export const hasManualTests = (s: Pick<Session, 'kind'>) => s.kind === 'work' || s.kind === 'orchestrator';

/** A session's tests, and whether it may move to Finalize. `on` false: not asked (the server refuses who may not drive it). */
export function useSessionTests(sessionId: number, on = true) {
  return useQuery({ queryKey: ['session-tests', sessionId], queryFn: () => api.get<SessionManualTests>(`/sessions/${sessionId}/manual-tests`), enabled: on });
}

/** What the Finalize page lists; its count is in the menu and the Inbox. */
export function useFinalizeGroups(on = true) {
  return useQuery({ queryKey: ['manual-tests'], queryFn: () => api.get<FinalizeGroup[]>('/manual-tests'), enabled: on });
}

export const openTestCount = (groups: FinalizeGroup[] | undefined) => (groups ?? []).flatMap((g) => g.tests).filter((t) => t.state === 'open').length;

/** A session's tests changed: read them again wherever they show. */
const refresh = (qc: QueryClient, sessionId: number) => {
  for (const queryKey of [['session-tests', sessionId], ['manual-tests'], ['inbox']]) void qc.invalidateQueries({ queryKey });
};

/** Above the message box while part of one of Claude's messages is selected, clear of the phone's own selection menu. */
export function SelectionButton({ onPick }: { onPick: (q: Quote) => void }) {
  const quote = useQuote();
  // taken when the press starts: a tap can clear the selection before its click comes
  const [pressed, setPressed] = useState<Quote | null>(null);
  const shown = pressed ?? quote;
  if (!shown) return null;
  const release = () => setTimeout(() => setPressed(null), 500);
  return (
    <div className="relative z-10">
      <Button
        small
        variant="primary"
        className="absolute bottom-3 left-1/2 -translate-x-1/2 shadow-lg"
        onPointerDown={(e) => {
          e.preventDefault();
          setPressed(quote);
          window.addEventListener('pointerup', release, { once: true });
        }}
        onClick={() => {
          setPressed(null);
          onPick(shown);
        }}
      >
        Test later
      </Button>
    </div>
  );
}

/** Note a test, or change one: the quoted text, and what to do or look for. */
export function TestSheet({ sessionId, quote, test, open, onClose }: { sessionId: number; quote: Quote | null; test?: ManualTest; open: boolean; onClose: () => void }) {
  return (
    <Sheet open={open} onClose={onClose} title={test ? 'Edit test' : 'Test later'}>
      {/* made anew each time it opens, so it starts with this test's text */}
      <TestForm sessionId={sessionId} quote={quote} test={test} onDone={onClose} />
    </Sheet>
  );
}

function TestForm({ sessionId, quote, test, onDone }: { sessionId: number; quote: Quote | null; test?: ManualTest; onDone: () => void }) {
  const qc = useQueryClient();
  const [note, setNote] = useState(test?.note ?? '');
  const quoted = test?.quote ?? quote?.text ?? '';
  const save = useMutation({
    mutationFn: () => (test
      ? api.patch<ManualTest>(`/manual-tests/${test.id}`, { note })
      : api.post<ManualTest>(`/sessions/${sessionId}/manual-tests`, { event_id: quote?.event_id ?? null, quote: quoted, note })),
    onSuccess: () => {
      refresh(qc, sessionId);
      onDone();
    },
  });
  return (
    <form onSubmit={(e) => { e.preventDefault(); save.mutate(); }}>
      {quoted && <QuoteText className="mb-3 max-h-40 overflow-y-auto">{quoted}</QuoteText>}
      <Field label={quoted ? 'Note (optional)' : 'What to test'}>
        <textarea className={cx(inputCls, 'min-h-20')} value={note} maxLength={4000} onChange={(e) => setNote(e.target.value)} />
      </Field>
      <ErrorText error={save.error} />
      <Button type="submit" variant="primary" className="w-full" disabled={save.isPending || (!quoted && !note.trim())}>{save.isPending ? 'Saving…' : 'Save'}</Button>
    </form>
  );
}

const QuoteText = ({ children, className }: { children: string; className?: string }) => (
  <blockquote className={cx('border-l-2 border-line-strong pl-2.5 whitespace-pre-wrap break-words text-[14px]', className)}>{children}</blockquote>
);

/** The first line of a text, as a bug's title. */
const firstLine = (text: string) => text.trim().split('\n')[0].slice(0, 80).trim();

/** A test the owner says failed, and where a bug for it can go. */
export interface Failing { test: ManualTest; projectKeys: string[] }

/** "It failed". It belongs to the page, not to the test's row: the row goes when the session reopens elsewhere, and what is typed here must not. */
export function FailSheet({ failing, onClose }: { failing: Failing | null; onClose: () => void }) {
  return (
    <Sheet open={!!failing} onClose={onClose} title="It failed">
      {failing && <FailForm {...failing} onDone={onClose} />}
    </Sheet>
  );
}

/** What the owner saw goes to the session, or into a bug. It stays here when the server refuses it. */
function FailForm({ test, projectKeys, onDone }: Failing & { onDone: () => void }) {
  const qc = useQueryClient();
  const nav = useNavigate();
  const here = useLocation().pathname;
  const [saw, setSaw] = useState('');
  const [asBug, setAsBug] = useState(false);
  // follows what the owner saw until it is typed in
  const [typed, setTyped] = useState<string | null>(null);
  const [project, setProject] = useState(projectKeys.length === 1 ? projectKeys[0] : '');
  const title = typed ?? firstLine(saw);
  const fail = useMutation({
    mutationFn: (how: 'reopen' | 'bug') => api.post<ManualTest>(`/manual-tests/${test.id}/fail`, how === 'bug' ? { how, saw, title, project_key: project } : { how, saw }),
    // its session as it is now: a retry or a move takes an open test along
    onSuccess: ({ session_id }, how) => {
      refresh(qc, session_id);
      onDone();
      if (how === 'bug') return;
      void qc.invalidateQueries({ queryKey: ['session', session_id] });
      if (here !== `/s/${session_id}`) nav(`/s/${session_id}`);
    },
  });
  return (
    <form onSubmit={(e) => { e.preventDefault(); fail.mutate(asBug ? 'bug' : 'reopen'); }}>
      <TestText test={test} className="mb-3 max-h-40 overflow-y-auto" />
      <Field label="What did you see?">
        <textarea className={cx(inputCls, 'min-h-20')} value={saw} maxLength={4000} onChange={(e) => setSaw(e.target.value)} />
      </Field>
      {asBug && (
        <Field label="Title of the bug">
          <input className={inputCls} value={title} maxLength={200} onChange={(e) => setTyped(e.target.value)} />
        </Field>
      )}
      {asBug && projectKeys.length > 1 && (
        <Field label="Project">
          <select className={inputCls} value={project} onChange={(e) => setProject(e.target.value)}>
            <option value="">Pick a project</option>
            {projectKeys.map((k) => <option key={k} value={k}>{k}</option>)}
          </select>
        </Field>
      )}
      <ErrorText error={fail.error} />
      {/* keyed: "File a bug" would otherwise become the submit button during its own click, and send the form */}
      <div key={asBug ? 'bug' : 'choice'} className="flex gap-2">
        {asBug ? (
          <>
            <Button type="button" className="flex-1" disabled={fail.isPending} onClick={() => setAsBug(false)}>Back</Button>
            <Button type="submit" variant="primary" className="flex-1" disabled={fail.isPending || !title.trim() || !project}>{fail.isPending ? 'Filing…' : 'File the bug'}</Button>
          </>
        ) : (
          <>
            <Button type="submit" variant="primary" className="flex-1" disabled={fail.isPending}>{fail.isPending ? 'Sending…' : 'Reopen the session'}</Button>
            {projectKeys.length > 0 && <Button type="button" className="flex-1" disabled={fail.isPending} onClick={() => setAsBug(true)}>File a bug</Button>}
          </>
        )}
      </div>
    </form>
  );
}

/** What a test quotes, and the owner's note. */
const TestText = ({ test, className }: { test: ManualTest; className?: string }) => (
  <div className={className}>
    {test.quote && <QuoteText>{test.quote}</QuoteText>}
    {test.note && <p className={cx('whitespace-pre-wrap break-words', test.quote ? 'mt-1 text-[13px] text-muted' : 'text-[14px]')}>{test.note}</p>}
  </div>
);

/** One test, on its session's page and on the Finalize page: tick it, say it failed, edit or delete it. */
export function TestRow({ test, onFail }: { test: ManualTest; onFail: () => void }) {
  const qc = useQueryClient();
  const [editing, setEditing] = useState(false);
  const done = { onSuccess: () => refresh(qc, test.session_id) };
  const tick = useMutation({ mutationFn: (state: 'open' | 'passed') => api.patch(`/manual-tests/${test.id}`, { state }), ...done });
  const remove = useMutation({ mutationFn: () => api.del(`/manual-tests/${test.id}`), ...done });
  const busy = tick.isPending || remove.isPending;
  const failed = test.state === 'failed';
  const text = <TestText test={test} className={cx('flex-1 min-w-0', test.state !== 'open' && 'opacity-60')} />;
  return (
    <li className="border-b border-line last:border-b-0">
      {failed ? <div className="px-3 pt-2.5">{text}</div> : (
        // the text ticks it too, and at least 44 px high: the box alone is too small for a thumb
        <label className="flex min-h-11 cursor-pointer gap-3 px-3 pt-2.5">
          <input
            type="checkbox"
            checked={test.state === 'passed'}
            disabled={busy}
            onChange={(e) => tick.mutate(e.target.checked ? 'passed' : 'open')}
            className="mt-0.5 size-5 shrink-0 accent-[var(--color-accent-strong)]"
          />
          {text}
        </label>
      )}
      <div className={cx('pr-3 pb-2.5', failed ? 'pl-3' : 'pl-11')}>
        {failed && (
          <p className="mt-1 text-[13px] text-bad">
            {test.item ? <>Failed: <Link to={`/items/${test.item.id}`} className="text-accent font-medium">{test.item.key}</Link></> : 'Failed. Its bug was deleted.'}
          </p>
        )}
        <div className={cx('flex gap-1.5 mt-1.5', test.state !== 'open' && '-ml-2.5')}>
          {test.state === 'open' && <Button small disabled={busy} onClick={onFail}>It failed</Button>}
          {failed && !test.item && <Button small variant="ghost" disabled={busy} onClick={() => tick.mutate('open')}>Test again</Button>}
          {!test.item && <Button small variant="ghost" disabled={busy} onClick={() => setEditing(true)}>Edit</Button>}
          <Button small variant="ghost" disabled={busy} onClick={() => confirm('Delete this test?') && remove.mutate()}>Delete</Button>
        </div>
        <ErrorText error={tick.error ?? remove.error} />
      </div>
      <TestSheet sessionId={test.session_id} quote={null} test={test} open={editing} onClose={() => setEditing(false)} />
    </li>
  );
}

/** A session's tests under its transcript; with none, only the button to write one by hand. */
export function SessionTests({ session: s }: { session: Session }) {
  const { data } = useSessionTests(s.id);
  const [adding, setAdding] = useState(false);
  const [failing, setFailing] = useState<Failing | null>(null);
  const tests = data?.tests ?? [];
  return (
    <div className="px-4 pt-2">
      {tests.length > 0 && (
        <section aria-label="Manual tests" className="mb-2">
          <h2 className="mb-1.5 text-[12px] font-semibold uppercase tracking-wide text-muted">Manual tests</h2>
          <ul className="rounded-xl border border-line bg-panel">
            {tests.map((t) => <TestRow key={t.id} test={t} onFail={() => setFailing({ test: t, projectKeys: data!.project_keys })} />)}
          </ul>
        </section>
      )}
      <Button small variant="ghost" onClick={() => setAdding(true)}>Add a test</Button>
      <TestSheet sessionId={s.id} quote={null} open={adding} onClose={() => setAdding(false)} />
      <FailSheet failing={failing} onClose={() => setFailing(null)} />
    </div>
  );
}
