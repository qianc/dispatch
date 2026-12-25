// The owner's manual tests of a session (DISP-314): noted while reading it, done after its merge.
import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { ManualTest } from '../../../src/shared/types.ts';
import { api, type Session, type SessionManualTests } from '../api.ts';
import { useQuote, type Quote } from '../quote.ts';
import { Button, ErrorText, Field, Sheet, cx, inputCls } from './ui.tsx';

/** Only these change something to test by hand; the server refuses the others. */
export const hasManualTests = (s: Pick<Session, 'kind'>) => s.kind === 'work' || s.kind === 'orchestrator';

/** A session's tests, and whether it may move to Finalize. `on` false: not asked (the server refuses who may not drive it). */
export function useSessionTests(sessionId: number, on = true) {
  return useQuery({ queryKey: ['session-tests', sessionId], queryFn: () => api.get<SessionManualTests>(`/sessions/${sessionId}/manual-tests`), enabled: on });
}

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
      qc.invalidateQueries({ queryKey: ['session-tests', sessionId] });
      qc.invalidateQueries({ queryKey: ['manual-tests'] });
      qc.invalidateQueries({ queryKey: ['inbox'] });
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

/** One test: what it quotes and the owner's note. */
export function TestRow({ test }: { test: ManualTest; projectKeys: string[]; sessionId: number }) {
  return (
    <li className="px-3 py-2.5 border-b border-line last:border-b-0">
      {test.quote && <QuoteText>{test.quote}</QuoteText>}
      {test.note && <p className={cx('whitespace-pre-wrap break-words', test.quote ? 'mt-1 text-[13px] text-muted' : 'text-[14px]')}>{test.note}</p>}
    </li>
  );
}

/** A session's tests under its transcript; with none, only the button to write one by hand. */
export function SessionTests({ session: s }: { session: Session }) {
  const { data } = useSessionTests(s.id);
  const [adding, setAdding] = useState(false);
  const tests = data?.tests ?? [];
  return (
    <div className="px-4 pt-2">
      {tests.length > 0 && (
        <section aria-label="Manual tests" className="mb-2">
          <h2 className="mb-1.5 text-[12px] font-semibold uppercase tracking-wide text-muted">Manual tests</h2>
          <ul className="rounded-xl border border-line bg-panel">
            {tests.map((t) => <TestRow key={t.id} test={t} projectKeys={data!.project_keys} sessionId={s.id} />)}
          </ul>
        </section>
      )}
      <Button small variant="ghost" onClick={() => setAdding(true)}>Add a test</Button>
      <TestSheet sessionId={s.id} quote={null} open={adding} onClose={() => setAdding(false)} />
    </div>
  );
}
