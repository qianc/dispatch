// DISP-117: a session runs on the model its spec names; the worker has no model of its own.
// (DISP-95, no Haiku for the orchestrator, and 'default' are the server's: see default-model.test.ts.)
import { describe, expect, it, vi } from 'vitest';
import type { StartSpec } from '../src/shared/protocol.ts';
import { DEFAULT_RUN_OPTIONS } from '../src/shared/types.ts';

/** A stand-in for Claude that records the model each process was started with. */
const models: (string | undefined)[] = [];
/** the models a live process was switched to (setModel) */
const switched: (string | undefined)[] = [];
vi.mock('@anthropic-ai/claude-agent-sdk', async (real) => ({
  ...(await real<object>()),
  query: ({ options }: { options: { model?: string } }) => {
    models.push(options.model);
    const it = (async function* () {})();
    return Object.assign(it, { interrupt: async () => undefined, close: () => undefined, setPermissionMode: async () => undefined, setModel: async (m?: string) => void switched.push(m) });
  },
}));

const { ClaudeRunner } = await import('../src/worker/runner.ts');

const spec = (kind: StartSpec['kind'], model: StartSpec['options']['model'], extra: Partial<StartSpec> = {}): StartSpec => ({
  session_id: 3, kind, project_key: 'HC', project_name: 'HC', importance_scale: [], effort_scale: [],
  title: 't', branch: null, repos: [], items: [], source: null, prompt: '', force_plan: false, options: { ...DEFAULT_RUN_OPTIONS, model },
  claude_account: null, github_account: null, resume: null, resume_note: null,
  orchestration: { goal: 'g', phase: 'plan', projects: [], max_children: 1, status_md: '' }, ...extra,
});
const opts = () => ({ pluginDirs: [], settingSources: [], idleCloseMs: 60_000, assistantModel: 'haiku', discussModel: 'haiku', assistantReadDirs: [] });

describe('ClaudeRunner: the model of a session', () => {
  const started = (kind: StartSpec['kind'], model: StartSpec['options']['model'], extra: Partial<StartSpec> = {}) => {
    const runner = new ClaudeRunner(spec(kind, model, extra), { emit: () => undefined, rpc: async () => undefined, cwd: '/tmp', onClosed: () => undefined }, opts());
    runner.start('go');
    runner.close();
    return models.at(-1);
  };

  it('runs on the model the spec names; chats on their own', () => {
    expect(started('orchestrator', 'fable')).toBe('fable');
    expect(started('work', 'opus')).toBe('opus');
    expect(started('planner', 'sonnet')).toBe('sonnet');
    expect(started('assistant', 'opus')).toBe('haiku');
  });

  it("the Assistant chat answers on its owner's pick (DISP-298), also when it changes mid-chat", () => {
    expect(started('assistant', 'default', { chat_model: 'fable' })).toBe('fable');
    expect(started('discuss', 'default', { chat_model: 'fable' })).toBe('haiku');
    const runner = new ClaudeRunner(spec('assistant', 'default'), { emit: () => undefined, rpc: async () => undefined, cwd: '/tmp', onClosed: () => undefined }, opts());
    runner.start('go');
    expect(models.at(-1)).toBe('haiku');
    runner.setChatModel('sonnet');
    runner.setChatModel('sonnet'); // the same again: no switch
    runner.setChatModel(undefined); // back to the worker's own
    expect(switched).toEqual(['sonnet', 'haiku']);
    runner.close();
  });
});
