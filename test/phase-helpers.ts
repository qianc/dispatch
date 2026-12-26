import type { OrchestrationStep, Plan, WorkerFacts } from '../src/shared/types.ts';
import { facts, planWorld, type Server } from './plan-helpers.ts';

export const HANDOVER = { built: 'The service', differs: 'No tables', next: 'Use the token', left: '' };

/** A finished plan of three phases, its documents merged and phase 1 ready; and what its orchestrators and its owner do. */
export async function phased(s: Server, o: { headers?: Record<string, string>; facts?: WorkerFacts } = {}) {
  // no orchestrator waits for a slot: one that was never given its plan cannot finish
  const p = await planWorld(s, { ...o, facts: o.facts ?? facts({ slots: 10_000, free_slots: 10_000 }) });
  await p.phases();
  s.ctx.records.addPhase(p.plan().id, { title: 'Remove the old path', goal: 'It is gone', outline_md: 'Remove the code and its tables', done_when: '' }, 'owner');
  await p.propose();
  const made = await p.create();
  if (made.status !== 200) throw new Error(JSON.stringify(made.data));
  for (const repo of ['aa', 'bb']) await p.onGitHub('merge', repo);

  const phase = (n: number) => p.plan().phases[n - 1];
  const statuses = () => p.plan().phases.map((x) => x.status);
  /** the session of phase n's orchestration */
  const orch = (n: number) => s.ctx.store.session(phase(n).orchestration_id!)!;
  /** the owner presses Start */
  const start = async (n: number, extra: Record<string, unknown> = {}) => {
    const r = await s.call('POST', '/orchestrations', { phase_id: phase(n).id, title: `Phase ${n}`, goal: 'Do it', project_keys: ['AA', 'BB'], ...extra }, o.headers);
    if (r.status !== 200) throw new Error(JSON.stringify(r.data));
    return r.data.session_id as number;
  };
  const status = (id: number, st: 'idle' | 'running' | 'failed') => s.ctx.sessions.onWorkerMessage(s.ctx.store.session(id)!.worker_id!, { t: 'status', session_id: id, status: st });
  /** its plan was approved and ran: one step for each of these states */
  const steps = (id: number, ...states: OrchestrationStep['state'][]) => {
    s.ctx.store.db.run('DELETE FROM orchestration_steps WHERE orchestration_id = ?', id);
    states.forEach((state, i) => s.ctx.store.db.run("INSERT INTO orchestration_steps (orchestration_id, position, title, project_id, prompt_md, state) VALUES (?, ?, ?, ?, '', ?)", id, i + 1, `Step ${i + 1}`, s.ctx.store.projectByKey('AA')!.id, state));
    s.ctx.store.updateOrchestration(id, { phase: 'run', plan_approved: true });
  };
  const rpc = (id: number, method: string, params: unknown = {}) => s.ctx.sessions.rpc(id, method, params) as Promise<string>;
  /** a word on every phase that is left: it stays, but for those in `changes` (by position) */
  const looks = (changes: Record<number, Record<string, unknown>> = {}) => p.plan().phases.filter((x) => x.status === 'outline' || x.status === 'ready').map((x) => (changes[x.position]
    ? { phase: x.id, keep: false, why: 'It turned out otherwise', ...changes[x.position] } : { phase: x.id, keep: true, why: 'Still right' }));
  /** its orchestrator finishes, and its turn ends */
  const finish = async (id: number, x: { states?: OrchestrationStep['state'][]; handover?: Record<string, unknown>; changes?: Record<number, Record<string, unknown>> } = {}) => {
    steps(id, ...(x.states ?? ['done']));
    const said = await rpc(id, 'finish', { result: 'Built it', handover: { ...HANDOVER, ...x.handover }, look_ahead: looks(x.changes) });
    status(id, 'idle');
    await p.settle();
    return said;
  };
  /** the owner presses Mark complete on an orchestration */
  const complete = async (id: number) => {
    const r = await s.call('POST', `/sessions/${id}/finish`, { status: 'completed' }, o.headers);
    await p.settle();
    return r;
  };
  const post = async (path: string, body: Record<string, unknown> = {}, headers = o.headers) => {
    const r = await s.call<Plan & { error?: string }>('POST', `/plan-records/${p.plan().id}${path}`, { version: p.plan().version, ...body }, headers);
    await p.settle();
    return r;
  };
  const inbox = async (headers = o.headers) => (await s.call('GET', '/inbox', undefined, headers)).data as { phases: { position: number; kind: string; changes: number; text?: string }[]; idle: { id: number; attention: { text: string } }[] };
  const pushes = (source: string) => s.ctx.notifier.sent.filter((x) => x.source === source);
  const chat = (id: number) => s.ctx.store.events(id).flatMap((e) => ('text' in e.body ? [e.body.text] : []));
  return { ...p, sessionId: p.id, phase, statuses, orch, start, status, steps, agent: rpc, looks, finish, complete, post, inbox, pushes, chat };
}
