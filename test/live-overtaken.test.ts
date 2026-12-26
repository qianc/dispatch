// A change that comes while a page reads its data: the answer can be older than the change, and is put over it. Without
// a new read the page stays behind until the next change (DISP-317).
import { QueryClient, QueryObserver } from '@tanstack/react-query';
import { expect, it, vi } from 'vitest';
import type { LiveEvent } from '../src/shared/types.ts';
import { apply, connectLive } from '../web/src/live.ts';

const settle = () => new Promise((r) => setTimeout(r, 5));

it.each<[string, unknown[], LiveEvent]>([
  ['the question of a session', ['session', 5], { t: 'input', input: { id: 1, session_id: 5 } as never }],
  ['the status of a session', ['session', 5], { t: 'session', session: { id: 5, status: 'waiting_input' } as never }],
  ['a change of a plan', ['plan', 3], { t: 'plan', plan_id: 3 }],
])('%s is not lost when it comes during a read', async (_, queryKey, event) => {
  const qc = new QueryClient();
  const answers: ((v: unknown) => void)[] = [];
  const off = new QueryObserver(qc, { queryKey, queryFn: () => new Promise((r) => answers.push(r)) }).subscribe(() => undefined);
  const old = { session: { id: 5 }, inputs: [], events: [], phases: [], documents: [] };
  apply(qc, event);
  apply(qc, event);
  answers[0](old);
  await settle();
  // read again, once; and not again for that
  expect(answers).toHaveLength(2);
  answers[1](old);
  await settle();
  expect(answers).toHaveLength(2);
  // the same for a later read: the page has data, and gets an older answer over the change
  void qc.invalidateQueries({ queryKey });
  apply(qc, event.t === 'session' ? { t: 'session', session: { id: 5, status: 'idle' } as never } : event);
  answers.slice(2).forEach((a) => a(old));
  await settle();
  expect(answers.length).toBeGreaterThanOrEqual(4);
  off();
});

it('a session that only counts its use is not read over and over', async () => {
  const qc = new QueryClient();
  const answers: ((v: unknown) => void)[] = [];
  const off = new QueryObserver(qc, { queryKey: ['session', 8], queryFn: () => new Promise((r) => answers.push(r)) }).subscribe(() => undefined);
  const use = (n: number) => apply(qc, { t: 'session', session: { id: 8, status: 'running', usage: { turns: n } } as never });
  use(1);
  answers[0]({ session: { id: 8 } });
  await settle();
  use(2);
  answers[1]({ session: { id: 8 } });
  await settle();
  expect(answers).toHaveLength(2);
  off();
});

it('reads once when nothing changed meanwhile, or only something else did', async () => {
  const qc = new QueryClient();
  let reads = 0;
  const off = new QueryObserver(qc, { queryKey: ['session', 5], queryFn: async () => ++reads }).subscribe(() => undefined);
  apply(qc, { t: 'input', input: { id: 1, session_id: 6 } as never });
  await settle();
  expect(reads).toBe(1);
  off();
});

it('a page that still loads when the stream opens is read again: what changed before that came over no stream', async () => {
  let stream!: { onopen: () => void };
  vi.stubGlobal('EventSource', class { constructor() { stream = this as never; } close() {} });
  vi.stubGlobal('document', { visibilityState: 'visible', addEventListener: () => undefined, removeEventListener: () => undefined });
  vi.stubGlobal('window', { addEventListener: () => undefined, removeEventListener: () => undefined, setInterval: () => 0, setTimeout: () => 0 });
  const qc = new QueryClient();
  const answers: ((v: unknown) => void)[] = [];
  const off = new QueryObserver(qc, { queryKey: ['session', 5], queryFn: () => new Promise((r) => answers.push(r)) }).subscribe(() => undefined);
  const stop = connectLive(qc);
  try {
    // the server has answered; Claude asks; the stream opens; the answer arrives
    stream.onopen();
    answers[0]({ session: { id: 5, status: 'running' }, inputs: [], events: [] });
    await settle();
    expect(answers).toHaveLength(2);
    answers[1]({ session: { id: 5, status: 'waiting_input' }, inputs: [{ id: 1 }], events: [] });
    await settle();
    expect(answers).toHaveLength(2);
  } finally {
    stop();
    off();
    vi.unstubAllGlobals();
  }
});
