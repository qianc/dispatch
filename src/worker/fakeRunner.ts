// RUNNER=fake: a scripted stand-in for Claude, for UI work and e2e tests without using the subscription.
import { createHash, randomUUID } from 'node:crypto';
import type { StartSpec } from '../shared/protocol.ts';
import type { InputAnswer, PendingInputPayload } from '../shared/types.ts';
import { releaseCommand } from './prompts.ts';
import type { AgentRunner, RunnerDeps, RunnerOptions } from './runner.ts';
import { loginNotice } from './login.ts';
import { imageMarkers } from '../shared/chatImages.ts';
import { withoutPlan } from '../shared/planText.ts';

const TINY_PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

/** The mockup of a fake planning session: two screens, a button and an input. */
const FAKE_PAGE = `<!doctype html>
<html lang="en">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Sign in</title>
<style>
  body { margin: 0; font: 16px/1.5 system-ui, sans-serif; color: #1c1c1e; background: #f4f4f6; }
  main { max-width: 420px; margin: 0 auto; padding: 32px 20px; }
  input, button { box-sizing: border-box; width: 100%; height: 48px; font: inherit; border-radius: 10px; }
  input { margin: 6px 0 16px; padding: 0 14px; border: 1px solid #c7c7cc; }
  button { border: 0; color: #fff; background: #3a3a3c; }
  [hidden] { display: none; }
</style>
<main>
  <section data-screen="login">
    <h1>Sign in</h1>
    <p>One account for both apps.</p>
    <label>Email <input type="email" placeholder="you@example.com"></label>
    <button id="continue">Continue</button>
  </section>
  <section data-screen="done" hidden>
    <h1>Welcome back</h1>
    <p>You are signed in.</p>
  </section>
</main>
<script>
  document.querySelector('#continue').addEventListener('click', () => {
    for (const s of document.querySelectorAll('[data-screen]')) s.hidden = s.dataset.screen !== 'done';
  });
</script>
</html>
`;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export class FakeRunner implements AgentRunner {
  readonly sessionId: number;
  private spec: StartSpec;
  private deps: RunnerDeps;
  private waiting = new Map<string, (a: InputAnswer | null) => void>();
  private closed = false;
  private turn = 0;
  /** turns that run now */
  private busy = 0;
  private delay: number;

  private opts: Pick<RunnerOptions, 'loginFailed' | 'sessionEnv'>;

  constructor(spec: StartSpec, deps: RunnerDeps, opts: Pick<RunnerOptions, 'loginFailed' | 'sessionEnv'> = {}, delayMs = Number(process.env.FAKE_DELAY_MS ?? 300)) {
    this.sessionId = spec.session_id;
    this.spec = spec;
    this.deps = deps;
    this.opts = opts;
    this.delay = delayMs;
  }

  start(text: string) {
    this.deps.emit({ t: 'status', session_id: this.sessionId, status: 'running', sdk_session_id: this.spec.resume ?? `fake-${randomUUID()}`, model: `fake-${this.spec.options.model}` });
    void this.go(text);
  }

  push(text: string) {
    void this.go(text);
  }

  private async go(text: string) {
    this.busy++;
    try {
      await this.run(text);
    } finally {
      this.busy--;
    }
  }

  activity(): string | null {
    if (this.closed) return null;
    if (this.waiting.size) return 'waits for an answer';
    return this.busy ? 'is working' : null;
  }

  waitingOn() {
    return [...this.waiting.keys()];
  }

  answer(localId: string, answer: InputAnswer) {
    this.waiting.get(localId)?.(answer);
    this.waiting.delete(localId);
  }

  async interrupt() {
    for (const r of this.waiting.values()) r(null);
    this.waiting.clear();
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    void this.interrupt();
    this.deps.onClosed();
  }

  private say(text: string) {
    this.deps.emit({ t: 'event', session_id: this.sessionId, body: { kind: 'assistant', text } });
  }

  private ask(payload: PendingInputPayload) {
    const local_id = randomUUID();
    return new Promise<InputAnswer | null>((resolve) => {
      this.waiting.set(local_id, resolve);
      this.deps.emit({ t: 'input_request', session_id: this.sessionId, local_id, payload });
    });
  }

  private finishTurn() {
    // like Claude, the cost is a running total; FAKE_COST_USD is what one turn costs (tests of the cost view)
    const cost_usd = this.turn * Number(process.env.FAKE_COST_USD ?? 0);
    this.deps.emit({ t: 'event', session_id: this.sessionId, body: { kind: 'result', subtype: 'success', cost_usd, turns: 1, duration_ms: this.delay } });
    this.deps.emit({ t: 'status', session_id: this.sessionId, status: 'idle' });
  }

  private async run(text: string) {
    this.turn++;
    await sleep(this.delay);
    if (this.closed) return;
    if (text.includes('[fake:signed-out]')) return this.signedOutTurn();
    if (text.includes('[fake:fail]') && this.spec.kind !== 'discuss') return this.failedTurn();
    if (text.includes('[fake:env]')) return this.envTurn();
    if (imageMarkers(text).length) return this.pastedImagesTurn(text);
    if (this.spec.kind === 'planner') return this.plannerTurn();
    if (this.spec.kind === 'orchestrator') return this.orchestratorTurn(text);
    if (this.spec.kind === 'plan') return this.planTurn(text);
    if (this.spec.kind === 'release' && this.turn === 1) return this.releaseTurn();
    if (this.spec.kind === 'assistant') return this.assistantTurn(text);
    if (this.spec.kind === 'discuss' && /which folders/i.test(text)) {
      // tests: what this chat may read, and the context it was given
      this.say(`(fake) I may read: ${(this.deps.readDirs ?? []).join(', ')} | context: ${(this.deps.context ?? []).map((c) => c.label).join(', ')}`);
      return this.finishTurn();
    } else if (this.spec.kind === 'discuss' && /add this to the item/i.test(text)) {
      // tests: suggest a change, as Claude would with propose_item_update
      const key = this.spec.items[0]?.key;
      await this.deps.rpc('propose', { type: 'item_update', key, importance: 'High', tags: ['design'], comment: '**Design note:** keep the two layers apart.', reason: 'Records what we found.' });
      this.say('(fake) I suggest a design note and the High importance. Apply it if it looks right.');
      return this.finishTurn();
    } else if (this.spec.kind === 'discuss') {
      const about = this.spec.items[0] ? `${this.spec.items[0].key}: ${this.spec.items[0].title}` : 'the failed session';
      this.say(`(fake) About ${about}. You asked: ${text.split('\n')[0]}`);
      return this.finishTurn();
    }
    // a session that its owner reopens goes on, as with Claude: it does not begin anew (DISP-331).
    // One that a worker restart cut off (`resume_note`) asks its open question again
    if (this.turn > 1 || (this.spec.resume && !this.spec.resume_note)) {
      if (/image/i.test(text)) {
        // like Claude reading a png: the tool result carries the image
        this.deps.emit({ t: 'event', session_id: this.sessionId, body: { kind: 'tool_use', tool_use_id: 'img1', name: 'Read', summary: '/tmp/shot.png', input: { file_path: '/tmp/shot.png' } } });
        this.deps.emit({ t: 'event', session_id: this.sessionId, body: { kind: 'tool_result', tool_use_id: 'img1', is_error: false, text: '' }, images: [{ media_type: 'image/png', data: TINY_PNG }] });
      }
      this.say(`(fake) You said: ${text}`);
      return this.finishTurn();
    }
    this.say(`(fake) Starting on ${this.spec.items.map((i) => i.key).join(', ') || 'the prompt'} in branch \`${this.spec.branch}\`.`);
    if (this.spec.force_plan) {
      const a = await this.ask({ kind: 'plan_approval', plan: '## Plan\n\n1. Read the code\n2. Make the change\n3. Open a PR' });
      if (!a || (a.kind === 'plan_approval' && !a.approve)) {
        this.say('(fake) Plan not approved. Tell me what to change.');
        return this.finishTurn();
      }
    }
    const a = await this.ask({
      kind: 'question',
      questions: [{
        question: 'Which approach should I take?', header: 'Approach', multiSelect: false,
        options: [{ label: 'Small fix', description: 'Change only what is needed' }, { label: 'Refactor', description: 'Clean up the module too' }],
      }],
    });
    if (!a) return this.finishTurn();
    const choice = a.kind === 'question' ? Object.values(a.answers)[0] : 'n/a';
    this.deps.emit({ t: 'event', session_id: this.sessionId, body: { kind: 'tool_use', tool_use_id: 't1', name: 'Bash', summary: 'npm test', input: { command: 'npm test' } } });
    await sleep(this.delay);
    this.deps.emit({ t: 'event', session_id: this.sessionId, body: { kind: 'tool_result', tool_use_id: 't1', is_error: false, text: 'All tests passed' } });
    this.say(`(fake) Done with "${choice}". In a real session I would now push and open a PR.`);
    this.finishTurn();
  }

  /** Like Claude on an account whose sign-in expired (DISP-60): the login notice, Claude's words, and the turn ends. */
  private signedOutTurn() {
    const detail = 'Failed to authenticate: OAuth session expired and could not be refreshed';
    const help = this.opts.loginFailed?.(this.spec.claude_account, 'authentication_failed', detail);
    if (help) this.deps.emit({ t: 'notice', session_id: this.sessionId, ...loginNotice(help) });
    this.say(detail);
    this.finishTurn();
  }

  /** Like a worker whose GitHub login lapsed (DISP-81): the session fails at once. */
  private failedTurn() {
    this.say('(fake) Pushing the branch.');
    this.deps.emit({ t: 'status', session_id: this.sessionId, status: 'failed', error: 'GitHub is not signed in on this worker\ngit push: Authentication failed. Run `gh auth login` on the worker.' });
  }

  /**
   * The session env's GitHub values in plain text, as an agent could print them (DISP-63 leak
   * test): the worker must scrub the token; its hash tells whose it was.
   */
  private envTurn() {
    const env = this.opts.sessionEnv?.(this.spec) ?? process.env;
    const vars = ['GH_TOKEN', 'GITHUB_TOKEN', 'DISPATCH_GH_TOKEN', 'GIT_AUTHOR_NAME', 'GIT_AUTHOR_EMAIL'].map((k) => `${k}=${env[k] ?? ''}`);
    this.say(`(fake) ${vars.join('\n')}\nsha256:${createHash('sha256').update(env.GH_TOKEN ?? '').digest('hex')}`);
    this.finishTurn();
  }

  /** Images pasted into the chat (DISP-34): fetch them as the real runner does; "attach to HC-3" attaches the first. */
  private async pastedImagesTurn(text: string) {
    const files = imageMarkers(text);
    const got = await Promise.all(files.map((file) => this.deps.rpc('get_chat_image', { file }) as Promise<{ mime: string; data: string }>));
    let key = text.match(/attach (?:it )?to ([A-Z][A-Z0-9]*-\d+)/)?.[1];
    // the assistant: "log a bug in HC" files a bug for the screenshot
    const project = this.spec.kind === 'assistant' ? text.match(/log a bug in ([A-Z][A-Z0-9]*)/)?.[1] : undefined;
    if (project) {
      const [created] = (await this.deps.rpc('create_items', { project_key: project, items: [{ type: 'bug', title: '(fake) Error from the screenshot', body_md: 'Seen in the pasted screenshot.' }] })) as { key: string }[];
      key = created.key;
    }
    if (key) await this.deps.rpc('attach_image', { key, image: files[0], name: 'screenshot.png' });
    this.say(`(fake) I see ${got.length} pasted image(s): ${got.map((g) => `${g.mime} ${Buffer.from(g.data, 'base64').length} bytes`).join(', ')}${key ? `. Attached the first to ${key}.` : '.'}`);
    this.finishTurn();
  }

  /** Pretends to run the release command; a command with "fail" in it fails, and nothing is labelled. */
  private async releaseTurn() {
    const r = this.spec.release!;
    const command = releaseCommand(this.spec) ?? `git tag -a ${r.version}`;
    this.say(`(fake) Releasing ${this.spec.repos[0]?.github_name} ${r.version} in ${this.deps.cwd} | context: ${(this.deps.context ?? []).map((c) => c.label).join(', ')}`);
    this.deps.emit({ t: 'event', session_id: this.sessionId, body: { kind: 'tool_use', tool_use_id: 'rel1', name: 'Bash', summary: command, input: { command } } });
    await sleep(this.delay);
    if (/fail/.test(command)) {
      this.deps.emit({ t: 'event', session_id: this.sessionId, body: { kind: 'tool_result', tool_use_id: 'rel1', is_error: true, text: 'release failed' } });
      this.say('(fake) The release command failed; I did not label the items.');
      return this.finishTurn();
    }
    this.deps.emit({ t: 'event', session_id: this.sessionId, body: { kind: 'tool_result', tool_use_id: 'rel1', is_error: false, text: 'released' } });
    if (r.labels === false) {
      this.say(`(fake) Released ${r.version} on ${r.channel}; this channel labels no items.`);
      return this.finishTurn();
    }
    const res = (await this.deps.rpc('release_items', { keys: this.spec.items.map((i) => i.key) })) as { released: string[]; label: string };
    this.say(`(fake) Released ${r.version}; labelled ${res.released.join(', ')} with ${res.label}.`);
    this.finishTurn();
  }

  /**
   * An orchestrator, as Claude would act: the first turn plans one step per project that has open
   * items, each after the one before; a message from Dispatch starts what it names as ready, and
   * ends the orchestration when all steps are finished. One of a phase (DISP-317) leaves its handover then.
   */
  private async orchestratorTurn(full: string) {
    const text = withoutPlan(full);
    const ready = text.match(/^Ready to start: ([\d, ]+)$/m)?.[1].split(',').map((n) => Number(n.trim())).filter(Boolean) ?? [];
    // what its batches asked it: the first option, and a yes to a plan
    const asked = [...text.matchAll(/asks you \(input_id (\d+)\)/g)].map((m) => ({ input_id: Number(m[1]), answer: 'Small fix' }));
    const plans = [...text.matchAll(/wants its plan approved \(input_id (\d+)\)/g)].map((m) => ({ input_id: Number(m[1]), approve: true }));
    if (/All steps are finished|^Go on with this phase/.test(text)) {
      await this.finishWork(full, text.startsWith('Go on'));
    } else if (ready.length || asked.length || plans.length) {
      const said: string[] = [];
      for (const a of [...asked, ...plans]) said.push(String(await this.deps.rpc('answer_session', a).catch((e: Error) => e.message)));
      for (const step_id of ready) said.push(String(await this.deps.rpc('start_step', { step_id }).catch((e: Error) => e.message)));
      this.say(`(fake) ${said.join(' ')}`);
    } else if (this.turn === 1) {
      const projects = (await this.deps.rpc('list_projects', {})) as { key: string }[];
      const steps: { title: string; project_key: string; prompt: string; item_keys: string[]; after: number[] }[] = [];
      for (const p of projects) {
        const items = (await this.deps.rpc('list_items', { project_key: p.key, status: ['triage', 'backlog', 'todo'] })) as { key: string }[];
        if (items.length) steps.push({ title: `(fake) ${p.key} work`, project_key: p.key, prompt: '', item_keys: items.map((i) => i.key), after: steps.length ? [steps.length] : [] });
      }
      if (steps.length) await this.deps.rpc('set_plan', { plan_md: '(fake) One step per project, in order.', steps });
      this.say(steps.length ? '(fake) Plan ready.' : '(fake) Nothing to plan: no open items.');
    } else {
      this.say(`(fake) You said: ${text.split('\n')[0]}`);
    }
    this.finishTurn();
  }

  /**
   * It forgets the look ahead first, as Claude may, and says it once Dispatch asks: every later phase stays,
   * but the last one of several changes, and its notes are answered by that. Tests: "[fake:left]" in the goal
   * leaves something, until it goes on.
   */
  private async finishWork(full: string, again: boolean) {
    const result = '(fake) All done.';
    const refused = await this.deps.rpc('finish', { result }).then(() => '', (e: Error) => e.message);
    if (refused) {
      this.say(`(fake) Refused: ${refused}`);
      // what is in front of the message: the plan, a phase per heading
      const later = full.split(/^(?=Phase \d+ \(id \d+\): )/m).filter((x) => /^Phase .* \[(outline|ready)\]$/m.test(x));
      const look_ahead = later.map((x, i) => {
        const phase = Number(x.match(/^Phase \d+ \(id (\d+)\)/)![1]);
        if (!i || i < later.length - 1) return { phase, keep: true, why: '(fake) What was built fits it.' };
        return {
          phase, keep: false, why: '(fake) The export still reads the old table, so the table cannot go yet.',
          outline: '- Move the export to the service\n- Remove the code, then its tables', done_when: 'The export works, and the old tables are gone.',
          close_notes: [...x.matchAll(/^ {2}Note (\d+)/gm)].map((n) => Number(n[1])),
        };
      });
      const left = /handover\.left/.test(refused) || (!again && this.spec.orchestration!.goal.includes('[fake:left]')) ? '- The page for a forgotten password' : '';
      await this.deps.rpc('finish', { result, look_ahead, handover: { built: 'A sign-in service with a login page.', differs: 'A token lives one hour, not a day.', next: 'Ask the service for its key at `/keys`; do not copy it.', left } });
    }
    this.say(result);
  }

  /** A planning session: it says back what it got, or does what the message asks for with the plan's tools. */
  private async planTurn(full: string) {
    const text = withoutPlan(full);
    /** the id of a phase, as the plan in front of the message says it */
    const phase = (n: string) => Number([...full.matchAll(/^Phase (\d+) \(id (\d+)\)/gm)].find((m) => m[1] === n)?.[2]);
    if (/write the phases/i.test(text)) {
      await this.deps.rpc('set_plan_info', { title: 'Shared sign-in', summary: 'One place to sign in, for every app.', main_repo: this.spec.plan!.projects[0].repos[0]?.dir });
      await this.deps.rpc('set_phases', { phases: [
        { title: 'Sign-in service', goal: 'One service signs people in.', outline: '- A service with a login page\n- Tokens that every app can check', done_when: 'A person signs in on a test page.' },
        { title: 'Move both apps', goal: 'Both apps use the service.', outline: '- Replace the login pages', done_when: 'Nobody sees an old login page.' },
        { title: 'Remove the old path', goal: 'The old sign-in is gone.', outline: '- Remove the code and its tables', done_when: 'The old tables are gone.' },
      ] });
      this.say('(fake) The plan has three phases.');
      return this.finishTurn();
    }
    const note = text.match(/note on phase (\d+): (.+)/i);
    if (note) {
      this.say(`(fake) ${String(await this.deps.rpc('note_phase', { phase: phase(note[1]), text: note[2] }))}`);
      return this.finishTurn();
    }
    const drop = text.match(/ask to drop phase (\d+)/i);
    if (drop) {
      this.say(`(fake) ${String(await this.deps.rpc('propose_phase_removal', { phase: phase(drop[1]), reason: 'Nobody uses it' }))}`);
      return this.finishTurn();
    }
    if (/pressed "Finish plan"|changed documents of this plan by hand/.test(text)) {
      // a document for the first repo of each project, and two items for the next phase
      const repos = this.spec.plan!.projects.flatMap((p) => p.repos.slice(0, 1).map((r) => r.dir));
      const [first, last] = [this.spec.plan!.projects[0].key, this.spec.plan!.projects.at(-1)!.key];
      const page = await this.deps.rpc('page_content', { name: 'Sign in' }).then(() => 'Sign in', () => undefined);
      this.say(`(fake) ${String(await this.deps.rpc('propose_finish', {
        documents: repos.map((repo, i) => ({ repo, body: i ? '## What changes here\n\nThis app sends people to the sign-in service.' : '## Why\n\nEvery app has its own sign-in today.\n\n## Decisions\n\n- One service, because two login pages drift apart.', ...(page && !i ? { pages: [{ name: page }] } : {}) })),
        items: [
          { project_key: first, type: 'backlog', title: 'Sign-in page', description: 'Show the page, and sign a person in.', importance: 3, ...(page ? { page } : {}) },
          { project_key: last, type: 'backlog', title: 'Check the token', description: 'Accept a token of the service.', importance: 2, effort: 0 },
        ],
      }).catch((e: Error) => `refused: ${e.message}`))}`);
      return this.finishTurn();
    }
    if (/mockup/i.test(text)) {
      const { page, version } = (await this.deps.rpc('publish_page', { name: 'Sign in', data: Buffer.from(FAKE_PAGE).toString('base64'), note: 'A first try' })) as { page: string; version: number };
      this.say(`(fake) I published "${page}" version ${version}.`);
      return this.finishTurn();
    }
    this.say(this.turn === 1 && !this.spec.resume ? '(fake) What should it look like?' : `(fake) You said: ${text.split('\n')[0]}`);
    this.finishTurn();
  }

  /** "create project <Name> <owner/repo>" creates it; anything else lists projects. */
  private async assistantTurn(text: string) {
    const m = text.match(/create project (\S+)(?: (\S+\/\S+))?/i);
    if (m) {
      const r = (await this.deps.rpc('create_project', { name: m[1], repos: m[2] ? [m[2]] : [] })) as { key: string; link: string };
      this.say(`(fake) Created [${r.key}](${r.link}).`);
    } else {
      const list = (await this.deps.rpc('list_projects', {})) as { key: string }[];
      this.say(`(fake) You have ${list.length} project(s): ${list.map((p) => p.key).join(', ') || 'none'}.`);
    }
    this.finishTurn();
  }

  private async plannerTurn() {
    // like a real planner: only items that are free to start (not already in a batch)
    const items = (await this.deps.rpc('list_items', { status: ['triage', 'backlog', 'todo'] })) as { id: number; key: string; title: string }[];
    if (this.spec.schedule) {
      // a scheduled run starts its pick itself, or nothing
      const reply = items.length
        ? String(await this.deps.rpc('propose', { type: 'batch', title: '(fake) Night batch', item_ids: [items[0].id], new_items: [], prompt: '', force_plan: false }))
        : 'Nothing fits the scope.';
      this.say(`(fake) Scheduled run: ${reply}`);
    } else if (this.spec.source) {
      await this.deps.rpc('propose', {
        type: 'items', source_id: this.spec.source.id,
        items: [
          { type: 'bug', title: `(fake) Bug from ${this.spec.source.title}`, body_md: 'Found in the retro.', importance: 3, effort: 1 },
          { type: 'backlog', title: '(fake) Follow-up improvement', body_md: '', importance: 2, effort: 2 },
        ],
      });
      this.say('(fake) I split the source into 2 items. Check the card.');
    } else {
      await this.deps.rpc('propose', {
        type: 'batch', title: '(fake) Next batch', item_ids: items.slice(0, 2).map((i) => i.id), new_items: [],
        prompt: 'Keep the change small.', force_plan: false,
      });
      this.say(`(fake) I suggest ${items.slice(0, 2).map((i) => i.key).join(' + ') || 'nothing yet'}.`);
    }
    this.finishTurn();
  }
}
