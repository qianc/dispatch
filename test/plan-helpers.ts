import WebSocket from 'ws';
import type { StartSpec } from '../src/shared/protocol.ts';
import type { WorkerFacts } from '../src/shared/types.ts';
import { startServer, waitFor } from './helpers.ts';

export type Server = Awaited<ReturnType<typeof startServer>>;

export const facts = (extra: Partial<WorkerFacts> = {}): WorkerFacts => ({
  os: 'linux', hostname: 'box', slots: 2, free_slots: 2, claude_accounts: [], github_accounts: [], local_repo_dirs: [], caps: ['github_cred', 'self_update', 'plan', 'browser'], ...extra,
});

type Msg = { t: string; spec?: StartSpec; session_id?: number; text?: string };

/** A worker driven by the test: it says these facts, and records what the server sends. */
export async function fakeWorker(s: Server, f: WorkerFacts = facts(), token = 'test-token') {
  const ws = new WebSocket(`ws://127.0.0.1:${s.port}/worker`, { headers: { 'x-worker-token': token } });
  const got: Msg[] = [];
  ws.on('message', (d) => got.push(JSON.parse(String(d))));
  await new Promise((r) => ws.once('open', r));
  ws.send(JSON.stringify({ t: 'hello', live: [], facts: f }));
  await waitFor(() => got.some((m) => m.t === 'welcome'), 'the welcome');
  return {
    got,
    /** the start spec of a session, once it came */
    started: (id: number) => waitFor(() => got.find((m) => m.t === 'start' && m.spec!.session_id === id)?.spec, `the start of session ${id}`),
    close: async () => {
      const gone = new Promise((r) => ws.once('close', r));
      ws.close();
      await gone;
    },
  };
}
