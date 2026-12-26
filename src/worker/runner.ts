// One live Claude Code session, driven through the Agent SDK with streaming input.
import { randomUUID } from 'node:crypto';
import { query, type CanUseTool, type HookCallback, type Query, type SDKMessage, type SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import type { StartSpec, WorkerToServer } from '../shared/protocol.ts';
import type { CrossProjectRequest, InputAnswer, PendingInputPayload, Question, SessionEventBody } from '../shared/types.ts';
import { dispatchMcp, listFolder, type Rpc } from './mcp.ts';
import { imageMarkers } from '../shared/chatImages.ts';
import { assistantPrompt, discussPrompt, orchestratorPrompt, plannerPrompt, planPrompt, releasePrompt, workPrompt } from './prompts.ts';
import { loginNotice } from './login.ts';
import type { LoginHelp } from '../shared/accounts.ts';
import { existsSync, globSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { homedir } from 'node:os';
import { z } from 'zod';

export interface RunnerDeps {
  emit(msg: WorkerToServer): void;
  rpc: Rpc;
  cwd: string;
  onClosed(): void;
  /** discuss chats: folders it may read; discuss and planner chats: CLAUDE.md-style context to put in its prompt */
  readDirs?: string[];
  context?: { label: string; text: string }[];
  /**
   * Work sessions: runs when a turn ends, before it is reported done (the repo's check, DISP-15).
   * A text: send it as the next turn instead.
   */
  beforeIdle?: () => Promise<string | null>;
}

export interface AgentRunner {
  readonly sessionId: number;
  start(text: string): void;
  push(text: string): void;
  /** The Assistant chat's model as the server sends it with a message (DISP-298): the next turn answers on it. */
  setChatModel?(model: string | undefined): void;
  answer(localId: string, answer: InputAnswer): void;
  interrupt(): Promise<void>;
  close(): void;
  /** What a restart of the worker would cut off now ("is working"), or null: for the update gate (DISP-112). */
  activity(): string | null;
  /** The `local_id`s of the questions it waits on: the hello names them (DISP-239 #26). */
  waitingOn(): string[];
}

export interface RunnerOptions {
  /** AGENT_PLUGIN_DIRS as configured; see resolvePluginDirs. */
  pluginDirs: string[];
  /** AGENT_OPTIONAL_PLUGINS: plugins a batch turns on with its run options (DISP-222); see parseOptionalPlugins. */
  optionalPlugins?: OptionalPlugin[];
  settingSources: ('user' | 'project' | 'local')[];
  idleCloseMs: number;
  assistantModel: string;
  discussModel: string;
  /** environment for a session's Claude process (its Claude account, its project's GitHub account) */
  sessionEnv?: (spec: StartSpec) => Record<string, string | undefined>;
  accountLabel?: (name: string | null) => string;
  /** Claude refused an account's login: the worker notes it, and says how to sign in again (DISP-60) */
  loginFailed?: (name: string | null, error: string, detail: string) => LoginHelp;
  /** Folders the assistant may read (absolute, ~ expanded). */
  assistantReadDirs: string[];
  /** Folder whose .claude/skills holds the skills work sessions may load (see linkAgentSkills). */
  agentSkillsDir?: string;
}

export function expandDirs(list: string): string[] {
  return list.split(':').filter(Boolean).map((d) => resolve(d.replace(/^~(?=$|\/)/, homedir())));
}

/**
 * Links each skill folder into <dir>/.claude/skills, and removes links no longer listed. Sessions get
 * <dir> as an additional directory, so they load these skills even when AGENT_SETTING_SOURCES leaves out
 * 'user', and nothing else from ~/.claude comes with them. Returns <dir>, or undefined if no skill is linked.
 */
export function linkAgentSkills(skillDirs: string[], dir: string): string | undefined {
  const links = join(dir, '.claude', 'skills');
  const skills = skillDirs.filter((d) => {
    if (existsSync(join(d, 'SKILL.md'))) return true;
    console.warn(`AGENT_SKILLS: skipping ${d}: it has no SKILL.md`);
    return false;
  });
  mkdirSync(links, { recursive: true });
  for (const name of readdirSync(links)) rmSync(join(links, name));
  for (const d of skills) symlinkSync(d, join(links, basename(d)));
  return skills.length ? dir : undefined;
}

/** Where Claude's plugin list (under `configDir`) says a plugin (`name@marketplace`) is installed. */
function installedPluginPath(id: string, configDir: string): string | undefined {
  try {
    const list = JSON.parse(readFileSync(join(configDir, 'plugins', 'installed_plugins.json'), 'utf8'));
    const installs: { scope?: string; installPath?: string }[] = list.plugins?.[id] ?? [];
    return (installs.find((i) => i.scope === 'user') ?? installs[0])?.installPath;
  } catch {
    return undefined;
  }
}

/**
 * The folders to load for the entries in AGENT_PLUGIN_DIRS. Claude updates plugins in the background and
 * removes old versions, so call this when a session starts, not once at worker start. An entry is a plugin
 * by its Claude name (superpowers@claude-plugins-official), or a folder. A folder in Claude's plugin cache
 * (<config>/plugins/cache/<marketplace>/<plugin>/<version>) means that plugin at its installed version,
 * whichever version the entry names. An entry that leads to no folder is left out, with a warning.
 */
export function resolvePluginDirs(entries: string[], configDir = process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), '.claude')): string[] {
  return entries.flatMap((entry) => {
    let path: string | undefined;
    if (!entry.includes('/') && entry.includes('@')) {
      path = installedPluginPath(entry, configDir);
    } else {
      path = resolve(entry.replace(/^~(?=$|\/)/, homedir()));
      const cached = path.match(/^(.*)\/plugins\/cache\/([^/]+)\/([^/]+)\/[^/]+$/);
      if (cached) path = installedPluginPath(`${cached[3]}@${cached[2]}`, cached[1]) ?? path;
    }
    if (path && existsSync(path)) return [path];
    console.warn(`AGENT_PLUGIN_DIRS: skipping ${entry}: ${path ? `${path} does not exist` : 'it is not installed'}`);
    return [];
  });
}

const optionalPluginsSchema = z.array(z.object({
  /** short name, shown on the run options card and stored in `RunOptions.plugins` */
  name: z.string().regex(/^[\w.-]+$/),
  /** a Claude plugin name or a folder, as in AGENT_PLUGIN_DIRS */
  plugin: z.string().min(1),
  /** env for a session that turns it on */
  env: z.record(z.string(), z.string()).default({}),
  /** env for every other session, e.g. to keep a mode off that a config file on the host turns on */
  off_env: z.record(z.string(), z.string()).default({}),
}));
/** A plugin a batch can turn on (DISP-222). */
export type OptionalPlugin = z.infer<typeof optionalPluginsSchema>[number];

/**
 * Reads AGENT_OPTIONAL_PLUGINS, a JSON list, e.g.
 * `[{"name":"ponytail","plugin":"ponytail@ponytail","env":{"PONYTAIL_DEFAULT_MODE":"full"},"off_env":{"PONYTAIL_DEFAULT_MODE":"off"}}]`.
 * A broken value gives no optional plugins, with a warning.
 */
export function parseOptionalPlugins(value: string): OptionalPlugin[] {
  if (!value.trim()) return [];
  try {
    return optionalPluginsSchema.parse(JSON.parse(value));
  } catch (e) {
    console.warn(`AGENT_OPTIONAL_PLUGINS: ignored, it is not a valid list: ${(e as Error).message}`);
    return [];
  }
}

/**
 * What a session gets from the optional plugins: only a batch (kind 'work') turns them on, by
 * `chosen` names. `dirs`: the plugins to load; `env`: their on or off env; `disabled`: the Claude
 * plugin names to switch off in the user settings, so one enabled there does not load anyway.
 */
export function optionalPluginsFor(list: OptionalPlugin[], kind: StartSpec['kind'], chosen: string[]) {
  const picked = kind === 'work' ? list.filter((p) => chosen.includes(p.name)) : [];
  const rest = list.filter((p) => !picked.includes(p));
  return {
    dirs: resolvePluginDirs(picked.map((p) => p.plugin)),
    env: Object.assign({}, ...rest.map((p) => p.off_env), ...picked.map((p) => p.env)) as Record<string, string>,
    disabled: rest.map((p) => p.plugin).filter((id) => !id.includes('/') && id.includes('@')),
  };
}

/** True if `path` (after resolving symlinks) is inside one of `dirs`. */
/**
 * Discuss: the owner often names a file relative to an extra reference folder ("cvdd/renders/x.png"),
 * or relative to the repo root, and the model then looks for it in its own checkout. If the path
 * does not exist there, find the same path under an extra folder (or under one of its parents,
 * as long as the result stays inside that folder). Returns the path to read, or null.
 */
export function rescuePath(path: string, cwd: string, extraDirs: string[]): string | null {
  if (!path || !extraDirs.length) return null;
  const asked = resolve(cwd, path);
  if (existsSync(asked)) return null;
  const rel = isAbsolute(path) ? (asked.startsWith(cwd + sep) ? relative(cwd, asked) : null) : path;
  if (!rel || rel.split(/[\\/]/).includes('..')) return null;
  for (const dir of extraDirs) {
    for (let base = dir, up = 0; up < 4; base = dirname(base), up++) {
      const candidate = join(base, rel);
      if (existsSync(candidate) && insideDirs(candidate, [dir], '/')) return candidate;
      if (dirname(base) === base) break;
    }
  }
  return null;
}

/** Glob: if the pattern finds nothing where the model searched, search the extra folders. */
export function rescueGlob(pattern: string, path: string | undefined, cwd: string, extraDirs: string[]): string | null {
  if (!pattern || !extraDirs.length) return null;
  const where = resolve(cwd, path || '.');
  if (extraDirs.some((d) => insideDirs(where, [d], '/'))) return null; // already searching one
  const finds = (dir: string) => {
    try {
      return globSync(pattern, { cwd: dir }).some((f) => insideDirs(join(dir, f), [dir], '/'));
    } catch {
      return false;
    }
  };
  if (existsSync(where) && finds(where)) return null;
  return extraDirs.find((d) => existsSync(d) && finds(d)) ?? null;
}

/**
 * Discuss: a PreToolUse hook that sends Read and Glob to the extra folders when the path or pattern
 * is not in the checkout. A hook, not canUseTool: reads inside the working folder never ask for
 * permission, so canUseTool does not see them.
 */
export function discussPathHook(cwd: string, extraDirs: string[]): HookCallback {
  return async (hookInput) => {
    if (hookInput.hook_event_name !== 'PreToolUse') return {};
    const input = (hookInput.tool_input ?? {}) as Record<string, unknown>;
    let updated: Record<string, unknown> | null = null;
    if (hookInput.tool_name === 'Read') {
      const found = rescuePath(String(input.file_path ?? ''), cwd, extraDirs);
      if (found) updated = { ...input, file_path: found };
    } else if (hookInput.tool_name === 'Glob') {
      const dir = rescueGlob(String(input.pattern ?? ''), input.path ? String(input.path) : undefined, cwd, extraDirs);
      if (dir) updated = { ...input, path: dir };
    }
    if (!updated) return {};
    return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow', permissionDecisionReason: 'Found in an extra readable folder', updatedInput: updated } };
  };
}

export function insideDirs(path: string, dirs: string[], cwd: string): boolean {
  let real: string;
  try {
    real = realpathSync(resolve(cwd, path.replace(/^~(?=$|\/)/, homedir())));
  } catch {
    real = resolve(cwd, path);
  }
  return dirs.some((d) => {
    let root = d;
    try { root = realpathSync(d); } catch { /* keep as given */ }
    return real === root || real.startsWith(root + sep);
  });
}

const ASSISTANT_TOOLS = ['Read', 'Glob', 'Grep'];

const PLANNER_TOOLS_DENIED = ['Write', 'Edit', 'NotebookEdit', 'Bash', 'KillShell'];
const MAX_TOOL_TEXT = 4000;

type ImageFetch = (file: string) => Promise<{ mime: string; data: string }>;

/**
 * A user message for Claude. Images pasted into the chat (DISP-34) come as markers in the text:
 * each is fetched from the server and sent as an image block after the text, which keeps the
 * markers (the agent names an image by its marker to attach it to an item).
 */
export async function userContent(text: string, fetchImage: ImageFetch): Promise<SDKUserMessage['message']['content']> {
  const files = imageMarkers(text);
  if (!files.length) return text;
  const blocks: Exclude<SDKUserMessage['message']['content'], string> = [{ type: 'text', text }];
  for (const file of files) {
    try {
      const img = await fetchImage(file);
      blocks.push({ type: 'image', source: { type: 'base64', media_type: img.mime as 'image/png', data: img.data } });
    } catch (e) {
      blocks.push({ type: 'text', text: `(The pasted image ${file} could not be loaded: ${(e as Error).message})` });
    }
  }
  return blocks;
}

/** Async iterable of user messages that we can push into while the query runs. */
class InputQueue implements AsyncIterable<SDKUserMessage> {
  private items: SDKUserMessage[] = [];
  private wake: (() => void) | null = null;
  private done = false;
  /** messages are added in order, also while an earlier one's images are still being fetched */
  private chain: Promise<void> = Promise.resolve();
  private fetchImage: ImageFetch;
  /** messages pushed that Claude has not taken yet (an image fetch, or not read) */
  unread = 0;

  constructor(fetchImage: ImageFetch) {
    this.fetchImage = fetchImage;
  }

  push(text: string) {
    this.unread++;
    this.chain = this.chain.then(async () => {
      const content = await userContent(text, this.fetchImage);
      // 'next': a message that comes while a turn runs is read after the current tool step, not when the turn ends (DISP-263)
      this.items.push({ type: 'user', message: { role: 'user', content }, parent_tool_use_id: null, session_id: '', priority: 'next' } as SDKUserMessage);
      this.wake?.();
    });
  }

  end() {
    this.chain = this.chain.then(() => {
      this.done = true;
      this.wake?.();
    });
  }

  async *[Symbol.asyncIterator]() {
    for (;;) {
      while (this.items.length) {
        this.unread--;
        yield this.items.shift()!;
      }
      if (this.done) return;
      await new Promise<void>((r) => (this.wake = r));
      this.wake = null;
    }
  }
}

export function summarizeToolInput(name: string, input: Record<string, unknown>): string {
  const s = (v: unknown) => String(v ?? '');
  switch (name) {
    case 'Bash': return s(input.command).split('\n')[0].slice(0, 160);
    case 'Read': case 'Write': case 'Edit': case 'NotebookEdit': return s(input.file_path);
    case 'Grep': return `${s(input.pattern)}${input.path ? ` in ${s(input.path)}` : ''}`;
    case 'Glob': return s(input.pattern);
    case 'WebFetch': return s(input.url);
    case 'WebSearch': return s(input.query);
    case 'Task': case 'Agent': return s(input.description);
    case 'Skill': return s(input.skill ?? input.command);
    case 'TodoWrite': return `${(input.todos as unknown[] | undefined)?.length ?? 0} todos`;
    default: {
      const first = Object.values(input).find((v) => typeof v === 'string');
      return first ? s(first).slice(0, 120) : '';
    }
  }
}

function toolResultText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map((c) => (c && typeof c === 'object' && 'text' in c ? String(c.text) : '')).join('\n');
  return '';
}

const MAX_IMAGE_B64 = 14_000_000; // ~10 MB decoded

/** Assistant-message errors that mean the account itself needs the owner (log in, org, billing). */
export const LOGIN_ERRORS = new Set(['authentication_failed', 'oauth_org_not_allowed', 'account_on_hold', 'verification_required', 'billing_error', 'cloud_credential_error']);

/**
 * The notice for a usage limit. The limit is the Claude account's (`label`), not the model's, so the
 * title names the account; the body names the model the session runs on (DISP-117).
 */
export function rateLimitNotice(label: string, info: { status: string; resetsAt?: number; rateLimitType?: string; utilization?: number }, model?: string | null) {
  const when = info.resetsAt ? new Date(resetMs(info.resetsAt)).toLocaleString('sv-SE', { hour: '2-digit', minute: '2-digit', day: 'numeric', month: 'short' }) : null;
  const kind = info.rateLimitType ? info.rateLimitType.replace(/_/g, ' ') : 'usage';
  const account = `Claude account ${label}`;
  const runsOn = model ? ` This session runs on ${model}.` : '';
  return info.status === 'rejected'
    ? { title: `${account}: ${kind} limit reached`, body: `The session waits until the limit resets${when ? ` (${when})` : ''}, and goes on by itself then. To continue sooner, start the remaining work as a new batch on another allowed Claude account.${runsOn}` }
    : { title: `${account}: close to the ${kind} limit`, body: `${info.utilization ? `${Math.round(info.utilization * 100)}% used.` : ''}${when ? ` Resets ${when}.` : ''}${runsOn}`.trim() };
}

/** Seconds or milliseconds since 1970, as Claude gives a reset time: in milliseconds. */
const resetMs = (at: number) => at * (at < 1e12 ? 1000 : 1);

/** After the reset time, wait this much more before the session goes on: the clocks may differ. */
export const LIMIT_MARGIN_MS = 60_000;
/** A wake-up counts as set until this long after its time: the turn it starts shows by then. */
const WAKE_MARGIN_MS = 60_000;
/**
 * A turn that ended with only background shells left (a dev server) is the owner's after this (DISP-239 #29).
 * Claude stops a background shell at its timeout (2 hours at most), and the agent often waits for one (a
 * long test run, DISP-253): so this is only for a shell that Claude did not stop.
 */
export const SHELL_IDLE_MS = 2 * 60 * 60_000 + 10 * 60_000;
/** The reset time is not known: try again after this time. */
export const LIMIT_RETRY_MS = 15 * 60_000;
/** What the session is sent when its usage limit has reset (DISP-108). */
export const LIMIT_RESUME = 'The usage limit of the Claude account has reset. Your last turn stopped on that limit before it was done. Continue where you stopped. If a step failed or did not finish because of the limit, do it again.';

/** True for the message Claude Code writes itself when the account's usage limit stops a turn. */
export function isLimitHit(m: { error?: string; message: { model?: string; content: unknown } }): boolean {
  if (m.error === 'rate_limit') return true;
  if (m.message.model !== '<synthetic>' || !Array.isArray(m.message.content)) return false;
  return m.message.content.some((c) => c && typeof c === 'object' && c.type === 'text' && /\bhit your\b.*\blimit\b/i.test(String(c.text)));
}

/** Base64 images in a tool result (Read of a png/jpg returns one), so the owner can see them too. */
export function toolResultImages(content: unknown): { media_type: string; data: string }[] {
  if (!Array.isArray(content)) return [];
  return content.flatMap((c) => {
    const src = c && typeof c === 'object' && c.type === 'image' ? (c as { source?: { type?: string; media_type?: string; data?: string } }).source : undefined;
    return src?.type === 'base64' && src.data && src.media_type && src.data.length <= MAX_IMAGE_B64 ? [{ media_type: src.media_type, data: src.data }] : [];
  });
}

export class ClaudeRunner implements AgentRunner {
  readonly sessionId: number;
  private spec: StartSpec;
  private deps: RunnerDeps;
  private opts: RunnerOptions;
  private input = new InputQueue((file) => this.deps.rpc('get_chat_image', { file }) as Promise<{ mime: string; data: string }>);
  private q: Query | null = null;
  private waiting = new Map<string, (a: InputAnswer | null) => void>();
  private idleTimer: NodeJS.Timeout | null = null;
  private closed = false;
  private sentSdkId: string | null = null;
  /** the model Claude says this session runs on, from its init message (DISP-117) */
  private runModel: string | null = null;
  /** Set after a turn result; the next model output means a new turn started (e.g. a queued message). */
  private betweenTurns = false;
  /** The last turn was reported idle: a message now starts a turn the server does not know runs (DISP-202). */
  private idleSent = false;
  /** Live background tasks (shell, subagents) that are real work; the turn can end while they run. */
  private bgTasks = 0;
  /** Every live background task is a shell, listed here; empty when any is not (a subagent works). */
  private bgShells: { id: string; name: string }[] = [];
  private shellTimer: NodeJS.Timeout | null = null;
  /** A ScheduleWakeup the agent set: keep the process alive until then. */
  private wakeAt = 0;
  private bgIdleTimer: NodeJS.Timeout | null = null;
  /** counts the messages sent to Claude: a check that ends after a newer message speaks for no turn */
  private sent = 0;
  /** Names this Claude process to the server: the cost a result reports is a total per process (DISP-89). */
  private run = randomUUID();
  /** When the account's usage limit resets, from Claude's last "rejected" report (ms; 0: not known). */
  private limitResetsAt = 0;
  /** The turn that runs now stopped on the usage limit (DISP-108). */
  private limitHit = false;
  /** Set while the session waits for the usage limit to reset: it then goes on by itself. */
  private limitTimer: NodeJS.Timeout | null = null;
  /** Why the last turn did not end cleanly (null: it did): the server holds auto-merge back then. */
  private unclean: string | null = null;

  constructor(spec: StartSpec, deps: RunnerDeps, opts: RunnerOptions) {
    this.sessionId = spec.session_id;
    this.spec = spec;
    this.deps = deps;
    this.opts = opts;
  }

  start(text: string) {
    this.input.push(text);
    const planner = this.spec.kind === 'planner';
    const assistant = this.spec.kind === 'assistant';
    const discuss = this.spec.kind === 'discuss';
    const chat = assistant || discuss;
    const orchestrator = this.spec.kind === 'orchestrator';
    const plan = this.spec.kind === 'plan';
    const append = orchestrator ? orchestratorPrompt(this.spec, this.deps.context ?? [])
      : plan ? planPrompt(this.spec, this.deps.context ?? [])
      : assistant ? assistantPrompt(this.opts.assistantReadDirs)
      : discuss ? discussPrompt(this.spec, this.deps.context ?? [])
      : planner ? plannerPrompt(this.spec, this.deps.context ?? [])
      : this.spec.kind === 'release' ? releasePrompt(this.spec, this.deps.context ?? []) : workPrompt(this.spec);
    const optional = chat ? { dirs: [], env: {}, disabled: [] } : optionalPluginsFor(this.opts.optionalPlugins ?? [], this.spec.kind, this.spec.options.plugins ?? []);
    const settingSources = chat ? [] : this.opts.settingSources;
    const settings = {
      // an optional plugin the user settings enable stays off where the batch did not turn it on (DISP-222)
      ...(settingSources.includes('user') && optional.disabled.length ? { enabledPlugins: Object.fromEntries(optional.disabled.map((id) => [id, false])) } : {}),
      ...(plan ? { disableClaudeAiConnectors: true } : {}),
    };
    const env = this.opts.sessionEnv || Object.keys(optional.env).length
      ? { ...(this.opts.sessionEnv ? this.opts.sessionEnv(this.spec) : process.env), ...optional.env } : undefined;
    this.q = query({
      prompt: this.input,
      options: {
        cwd: this.deps.cwd,
        resume: this.spec.resume ?? undefined,
        model: assistant ? this.chatModel() : discuss ? this.opts.discussModel
          // the server names it (DISP-117); a spec without one never gets here (`ServerLink.refusal`)
          : this.spec.options.model,
        ...(this.spec.options.effort !== 'default' && !chat ? { effort: this.spec.options.effort } : {}),
        // chats are small helpers: no project settings or hooks, no plugins, only read tools
        settingSources,
        plugins: chat ? [] : [...resolvePluginDirs(this.opts.pluginDirs), ...optional.dirs].map((path) => ({ type: 'local' as const, path })),
        ...(Object.keys(settings).length ? { settings } : {}),
        // a planning session gets Dispatch's own tools only (DISP-317): a server from the settings, a plugin or
        // claude.ai could change the tracker or publish code. Skills and plugins still load
        ...(plan ? { strictMcpConfig: true } : {}),
        ...(this.opts.agentSkillsDir && !chat ? { additionalDirectories: [this.opts.agentSkillsDir] } : {}),
        ...(chat ? { tools: ASSISTANT_TOOLS } : {}),
        systemPrompt: { type: 'preset', preset: 'claude_code', append },
        permissionMode: this.spec.force_plan && !this.spec.resume ? 'plan' : 'default',
        // a scheduled run has nobody to answer a question
        // an orchestrator reads and plans, as a planner does: it changes no files and runs no commands
        disallowedTools: orchestrator ? PLANNER_TOOLS_DENIED : planner ? [...PLANNER_TOOLS_DENIED, ...(this.spec.schedule ? ['AskUserQuestion'] : [])] : [...(this.spec.options.subagents === 'none' && !chat ? ['Task', 'Agent'] : []), ...(plan ? ['RemoteTrigger'] : [])],
        mcpServers: { dispatch: dispatchMcp(this.spec.kind, this.deps.rpc, (p) => this.readAllowed(p), (p, name) => this.listAllowed(p, name), !!this.spec.schedule, { ownKey: this.spec.project_key, ask: (req) => this.askCrossProject(req) }, this.deps.cwd, !!this.spec.agents_edit_items, this.spec.neighbours ?? [], !!this.spec.github_check, !!this.spec.run, !!this.spec.orchestration?.plan_phase) },
        canUseTool: this.canUseTool,
        ...(discuss ? { hooks: { PreToolUse: [{ matcher: 'Read|Glob', hooks: [discussPathHook(this.deps.cwd, this.extraDirs())] }] } } : {}),
        ...(env ? { env } : {}),
        stderr: (d) => process.stderr.write(`[session ${this.sessionId}] ${d}`),
      },
    });
    void this.loop();
  }

  /** Discuss: the readable folders that are not the checkout itself (the repo's extra folders). */
  private extraDirs() {
    const cwd = this.deps.cwd;
    return (this.deps.readDirs ?? []).filter((d) => !insideDirs(cwd, [d], '/') && !insideDirs(d, [cwd], '/'));
  }

  private readDirs() {
    return this.spec.kind === 'discuss' ? this.deps.readDirs ?? [] : this.opts.assistantReadDirs;
  }

  /** File reads for chat tools, limited to the chat's folders. */
  private async readAllowed(path: string): Promise<string> {
    return readFile(this.allowedPath(path), 'utf8');
  }

  /** Folder listings for the assistant, limited to the chat's folders. */
  private async listAllowed(path: string, name?: string) {
    return listFolder(this.allowedPath(path), name);
  }

  private allowedPath(path: string) {
    if (!insideDirs(path, this.readDirs(), this.deps.cwd)) {
      throw new Error(`Reading ${path} is not allowed. Allowed folders: ${this.readDirs().join(', ') || 'none'}.`);
    }
    return resolve(this.deps.cwd, path.replace(/^~(?=$|\/)/, homedir()));
  }

  /** What the Assistant chat answers on: its owner's pick, or the worker's own chat model. */
  private chatModel() {
    return this.spec.chat_model ?? this.opts.assistantModel;
  }

  setChatModel(model: string | undefined) {
    if (this.spec.kind !== 'assistant' || model === this.spec.chat_model) return;
    this.spec = { ...this.spec, chat_model: model };
    // sent before the message that comes with it: that one is answered on the new model
    void this.q?.setModel(this.chatModel()).catch(() => undefined);
  }

  push(text: string) {
    if (this.closed) return; // its slot is free and nothing reads the text: the caller starts a new runner
    this.clearIdle();
    // a retry after signing in again: a login that fails again is news again (DISP-60)
    for (const k of this.noticed) if (k.startsWith('login-')) this.noticed.delete(k);
    this.betweenTurns = false;
    // the server marked the session running when it sent this, but the last turn's idle may reach it
    // after that: say again that it runs, so the idle is not the last word (DISP-202)
    if (this.idleSent) {
      this.idleSent = false;
      this.deps.emit({ t: 'status', session_id: this.sessionId, status: 'running' });
    }
    this.sent++;
    // a message during the wait for the usage limit: try now. If the limit still holds, it waits again
    this.clearLimitWait();
    this.input.push(text);
  }

  waitingOn() {
    return [...this.waiting.keys()];
  }

  answer(localId: string, answer: InputAnswer) {
    const resolve = this.waiting.get(localId);
    if (!resolve) return;
    this.waiting.delete(localId);
    resolve(answer);
  }

  async interrupt() {
    for (const resolve of this.waiting.values()) resolve(null);
    this.waiting.clear();
    if (this.limitTimer) {
      // the owner ended the wait for the usage limit: the work is not done, so this is no clean turn end
      this.clearLimitWait();
      this.unclean = 'it stopped on the usage limit, and the wait for the reset was interrupted';
      this.event({ kind: 'system', text: 'Interrupted: the session no longer waits for the usage limit. Send a message to go on.' });
      this.deps.emit({ t: 'status', session_id: this.sessionId, status: 'idle', unclean: this.unclean });
      this.idleSent = true;
      this.armIdle();
      return;
    }
    await this.q?.interrupt().catch(() => undefined);
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.clearIdle();
    this.clearLimitWait();
    if (this.bgIdleTimer) clearTimeout(this.bgIdleTimer);
    this.clearShellIdle();
    for (const resolve of this.waiting.values()) resolve(null);
    this.waiting.clear();
    this.input.end();
    this.q?.close();
    this.deps.onClosed();
  }

  activity(): string | null {
    if (this.closed) return null;
    if (this.waiting.size) return 'waits for an answer';
    // shells left after a turn that was reported done (a dev server): nothing the owner waits for
    if (this.bgTasks > 0 && !(this.idleSent && this.bgShells.length)) return 'has background tasks running';
    // it waits for the usage limit: after a restart it is resumed and waits again
    if (this.limitTimer) return null;
    if (!this.betweenTurns) return 'is working';
    // its background tasks just ended: Claude starts a turn on that news in a moment
    if (this.bgIdleTimer) return 'has background tasks that just ended';
    // a wake-up the agent set would be lost with the process; the turn it starts shows a moment after its time
    if (this.wakeAt && Date.now() < this.wakeAt + WAKE_MARGIN_MS) return 'has a wake-up set';
    return null;
  }

  private canUseTool: CanUseTool = async (name, input, { signal }) => {
    if ((this.spec.kind === 'assistant' || this.spec.kind === 'discuss') && ASSISTANT_TOOLS.includes(name)) {
      const dirs = this.readDirs();
      const path = String(input.file_path ?? input.path ?? '');
      if ((path || this.spec.kind === 'discuss') && !insideDirs(path || this.deps.cwd, dirs, this.deps.cwd)) {
        const allowed = dirs.join(', ') || 'none';
        return { behavior: 'deny', message: `Reading ${path} is not allowed. Allowed folders: ${allowed}.` };
      }
      return { behavior: 'allow', updatedInput: input };
    }
    if (name !== 'AskUserQuestion' && name !== 'ExitPlanMode') return { behavior: 'allow', updatedInput: input };
    const payload: PendingInputPayload = name === 'AskUserQuestion'
      ? { kind: 'question', questions: (input.questions as Question[]).map((q) => ({ ...q, multiSelect: !!q.multiSelect })) }
      : { kind: 'plan_approval', plan: String(input.plan ?? '') };
    const { answer } = await this.ask(payload, signal);
    if (!answer) return { behavior: 'deny', message: 'The question was cancelled.', interrupt: true };
    if (answer.kind === 'question') return { behavior: 'allow', updatedInput: { ...input, answers: answer.answers } };
    if (answer.kind !== 'plan_approval') return { behavior: 'deny', message: 'The answer did not match the question.' };
    if (answer.approve) {
      void this.q?.setPermissionMode('default').catch(() => undefined);
      return { behavior: 'allow', updatedInput: input };
    }
    return { behavior: 'deny', message: `The owner did not approve the plan.${answer.feedback ? ` Feedback: ${answer.feedback}` : ''}` };
  };

  /** Send the owner a question or approval and wait for the answer (null: cancelled). */
  private async ask(payload: PendingInputPayload, signal?: AbortSignal) {
    const localId = randomUUID();
    const answer = await new Promise<InputAnswer | null>((resolve) => {
      this.waiting.set(localId, resolve);
      signal?.addEventListener('abort', () => resolve(null), { once: true });
      this.deps.emit({ t: 'input_request', session_id: this.sessionId, local_id: localId, payload });
    });
    this.waiting.delete(localId);
    return { localId, answer };
  }

  /** A chat's request to reach another project (DISP-55), approved or not by the owner. */
  private async askCrossProject(req: CrossProjectRequest & { reason?: string }) {
    const { localId, answer } = await this.ask({ kind: 'cross_project', ...req });
    if (!answer || answer.kind !== 'cross_project') return null;
    return { approved: answer.approve, local_id: localId };
  }

  /** read_session calls whose result is not stored (DISP-257) */
  private unstored = new Set<string>();

  private noticed = new Set<string>();

  /** Tell the owner once per kind: shown in the session and sent as a push. */
  private noticeOnce(key: string, n: { title: string; body: string; login?: LoginHelp }) {
    if (this.noticed.has(key)) return;
    this.noticed.add(key);
    this.deps.emit({ t: 'notice', session_id: this.sessionId, ...n });
  }

  private event(body: SessionEventBody) {
    this.deps.emit({ t: 'event', session_id: this.sessionId, body });
  }

  private async loop() {
    try {
      for await (const m of this.q!) this.handle(m);
      if (!this.closed) {
        // the Claude process ended without being asked to (crash, kill): say so, or the session
        // would show "running" forever with nothing behind it
        this.deps.emit({
          t: 'status', session_id: this.sessionId, status: 'failed',
          error: 'The Claude process stopped unexpectedly. Your work in the worktree is kept; send a message to resume where it stopped.',
        });
        this.close();
      }
    } catch (e) {
      if (this.closed) return;
      this.deps.emit({ t: 'status', session_id: this.sessionId, status: 'failed', error: (e as Error).message });
      this.close();
    }
  }

  private handle(m: SDKMessage) {
    if (m.type === 'system' && m.subtype === 'background_tasks_changed') {
      const before = this.bgTasks;
      const live = m.tasks.filter((t) => !t.ambient);
      this.bgTasks = live.length;
      this.bgShells = live.every((t) => t.task_type === 'local_bash') ? live.map((t) => ({ id: t.task_id, name: t.description })) : [];
      // a planning session's are gone because its turn ended: Claude starts no turn on that
      if (this.betweenTurns && before > 0 && this.bgTasks === 0 && !(this.spec.kind === 'plan' && this.idleSent)) {
        // tasks done; Claude normally starts a new turn on their notification. If it does not, it is idle.
        this.clearShellIdle();
        if (this.bgIdleTimer) clearTimeout(this.bgIdleTimer);
        this.bgIdleTimer = setTimeout(() => {
          this.bgIdleTimer = null;
          if (this.betweenTurns && this.bgTasks === 0 && !this.idleSent) void this.endTurn();
        }, 30_000);
      }
      return;
    }
    if (m.type === 'system' && m.subtype === 'init') {
      this.runModel = m.model;
      if (this.sentSdkId !== m.session_id) {
        this.sentSdkId = m.session_id;
        this.deps.emit({ t: 'status', session_id: this.sessionId, status: 'running', sdk_session_id: m.session_id, model: m.model });
      }
      return;
    }
    if (m.type === 'rate_limit_event') {
      const info = m.rate_limit_info;
      if (info.status === 'rejected') this.limitResetsAt = info.resetsAt ? resetMs(info.resetsAt) : 0;
      if (info.status !== 'allowed') this.noticeOnce(`rate-${info.status}-${info.rateLimitType ?? ''}`, rateLimitNotice(this.opts.accountLabel?.(this.spec.claude_account) ?? 'default', info, this.runModel));
      return;
    }
    if (m.type === 'assistant') {
      if (m.error && LOGIN_ERRORS.has(m.error)) {
        const label = this.opts.accountLabel?.(this.spec.claude_account) ?? 'Claude';
        // Claude's own words ("Failed to authenticate: …"), kept for support
        const detail = m.message.content.flatMap((c) => (c.type === 'text' ? [c.text] : [])).join('\n').trim();
        this.noticeOnce(`login-${m.error}`, this.opts.loginFailed
          ? loginNotice(this.opts.loginFailed(this.spec.claude_account, m.error, detail))
          : { title: `${label} account needs attention (${m.error.replace(/_/g, ' ')})`, body: 'Log in again on the worker machine.' });
      }
      if (this.bgIdleTimer) clearTimeout(this.bgIdleTimer);
      this.bgIdleTimer = null;
      this.clearShellIdle();
      // the usage limit stopped this turn: its end is not "done", the session waits for the reset (DISP-108)
      const limit = !m.parent_tool_use_id && isLimitHit(m);
      if (limit) this.limitHit = true;
      if (this.betweenTurns) {
        this.betweenTurns = false;
        this.idleSent = false;
        // a turn that a background task started during the wait, and that the limit stopped again: still waiting
        if (!(limit && this.limitTimer)) this.deps.emit({ t: 'status', session_id: this.sessionId, status: 'running' });
      }
      if (m.parent_tool_use_id) return; // subagent internals stay out of the transcript
      for (const c of m.message.content) {
        if (c.type === 'text' && c.text.trim()) this.event({ kind: 'assistant', text: c.text });
        if (c.type === 'tool_use') {
          const input = (c.input ?? {}) as Record<string, unknown>;
          if (c.name === 'ScheduleWakeup' && typeof input.delaySeconds === 'number') this.wakeAt = Date.now() + input.delaySeconds * 1000;
          if (c.name === 'mcp__dispatch__read_session') this.unstored.add(c.id);
          this.event({ kind: 'tool_use', tool_use_id: c.id, name: c.name, summary: summarizeToolInput(c.name, input), input: c.name === 'Write' ? { file_path: input.file_path } : input });
        }
      }
      return;
    }
    if (m.type === 'user' && !m.parent_tool_use_id && Array.isArray(m.message.content)) {
      for (const c of m.message.content) {
        if (typeof c === 'object' && c.type === 'tool_result') {
          // a session transcript the owner let the assistant read stays in its context only, not in this chat's log (DISP-257)
          // (a denial or an error is plain text, and is kept)
          const full = toolResultText(c.content);
          const text = this.unstored.delete(c.tool_use_id) && full.startsWith('{') ? 'Read (the transcript is not kept in this chat).' : full.slice(0, MAX_TOOL_TEXT);
          const body: SessionEventBody = { kind: 'tool_result', tool_use_id: c.tool_use_id, is_error: !!c.is_error, text };
          const images = toolResultImages(c.content);
          this.deps.emit({ t: 'event', session_id: this.sessionId, body, ...(images.length ? { images } : {}) });
        }
      }
      return;
    }
    if (m.type === 'result') {
      this.event({ kind: 'result', subtype: m.subtype, cost_usd: m.total_cost_usd, turns: m.num_turns, duration_ms: m.duration_ms, run: this.run });
      if (m.subtype !== 'success' && 'errors' in m && Array.isArray(m.errors) && m.errors.length) {
        this.event({ kind: 'error', text: m.errors.join('\n') });
      }
      this.betweenTurns = true;
      this.unclean = m.subtype === 'success' && !m.is_error ? null : `its last turn ended with an error (${m.subtype.replace(/_/g, ' ')})`;
      if (this.limitHit) {
        this.limitHit = false;
        return this.waitForLimit();
      }
      if (this.limitTimer) {
        // a turn ran during the wait (a background task's news) and the limit did not stop it: the limit is gone
        this.clearLimitWait();
        return this.resumeAfterLimit();
      }
      // a message sent during this turn is not answered yet: its turn runs next, so this is no idle,
      // and an idle now would name that message's turn as ended (DISP-234)
      if ((m.queued_turn_count ?? 0) > 0 || this.input.unread > 0) return;
      if (this.spec.kind === 'plan' && this.bgShells.length) {
        // the servers it started to look at a screen: its turn is over, so they stop (DISP-317)
        for (const s of this.bgShells) void this.q?.stopTask(s.id).catch((e) => console.warn('session %s: could not stop %s: %s', this.sessionId, s.name, (e as Error).message));
        void this.endTurn(true);
        return;
      }
      if (this.bgTasks > 0) {
        // the turn ended but work goes on in the background: not the owner's turn yet, and never idle-close
        this.event({ kind: 'system', text: `Waiting for ${this.bgTasks} background task${this.bgTasks === 1 ? '' : 's'} to finish.` });
        this.deps.emit({ t: 'status', session_id: this.sessionId, status: 'running' });
        this.armShellIdle();
        return;
      }
      void this.endTurn();
    }
  }

  /**
   * Only shells are left after the turn (`npm run dev`, forgotten): after SHELL_IDLE_MS the turn is
   * reported done with a note, so the session does not look busy for good (DISP-239 #29). The
   * shells keep running until the session closes.
   */
  private armShellIdle() {
    this.clearShellIdle();
    this.shellTimer = setTimeout(() => {
      this.shellTimer = null;
      if (this.closed || !this.betweenTurns || this.idleSent || !this.bgShells.length || this.bgTasks !== this.bgShells.length) return;
      const n = this.bgShells.length;
      this.event({ kind: 'system', text: `The turn counts as done: only ${n === 1 ? 'a background command runs' : `${n} background commands run`} (${this.bgShells.map((s) => s.name).join(', ')}). ${n === 1 ? 'It keeps' : 'They keep'} running until the session closes.` });
      void this.endTurn(true);
    }, SHELL_IDLE_MS);
  }

  private clearShellIdle() {
    if (this.shellTimer) clearTimeout(this.shellTimer);
    this.shellTimer = null;
  }

  /** The turn is over: report it done, unless the check before that sends the agent back to work. `shells`: background shells may run. */
  private async endTurn(shells = false) {
    if (this.limitTimer) return; // it waits for the usage limit: the turn is not over
    if (this.deps.beforeIdle) {
      const turn = this.sent;
      const fix = await this.deps.beforeIdle().catch((e) => {
        this.event({ kind: 'error', text: `The check before reporting the turn done could not run: ${(e as Error).message}` });
        return null;
      });
      // closed, or the owner sent a message meanwhile: that turn runs now
      if (this.closed || turn !== this.sent || !this.betweenTurns || (this.bgTasks > 0 && !shells) || this.limitTimer) return;
      if (fix) {
        this.betweenTurns = false;
        this.sent++;
        this.input.push(fix);
        return;
      }
    }
    this.deps.emit({ t: 'status', session_id: this.sessionId, status: 'idle', ...(this.unclean ? { unclean: this.unclean } : {}) });
    this.idleSent = true;
    this.armIdle();
  }

  /**
   * The usage limit stopped the turn (DISP-108): the session is not done and not the owner's turn. It
   * stays "running" with the reset time, and goes on by itself after the reset.
   */
  private waitForLimit() {
    const now = Date.now();
    const at = this.limitResetsAt > now ? this.limitResetsAt : 0;
    if (!this.limitTimer) {
      const when = at ? ` (${new Date(at).toLocaleString('sv-SE', { hour: '2-digit', minute: '2-digit', day: 'numeric', month: 'short' })})` : '';
      this.event({ kind: 'system', text: at ? `The usage limit stopped this turn. The session waits until the limit resets${when} and goes on by itself then.` : 'The usage limit stopped this turn. The reset time is not known: the session tries again every 15 minutes.' });
    }
    this.clearLimitWait();
    this.clearIdle();
    this.deps.emit({ t: 'status', session_id: this.sessionId, status: 'running', limit: { resets_at: at ? new Date(at).toISOString() : null } });
    // setTimeout takes at most 2^31-1 ms
    this.limitTimer = setTimeout(() => this.resumeAfterLimit(), Math.min(at ? at - now + LIMIT_MARGIN_MS : LIMIT_RETRY_MS, 2 ** 31 - 1));
  }

  private resumeAfterLimit() {
    this.limitTimer = null;
    if (this.closed) return;
    // a limit that holds again is news again
    for (const k of this.noticed) if (k.startsWith('rate-rejected')) this.noticed.delete(k);
    this.limitResetsAt = 0;
    this.event({ kind: 'system', text: 'The wait for the usage limit is over: the session goes on.' });
    this.betweenTurns = false;
    this.sent++;
    this.deps.emit({ t: 'status', session_id: this.sessionId, status: 'running' });
    this.input.push(LIMIT_RESUME);
  }

  private clearLimitWait() {
    if (this.limitTimer) clearTimeout(this.limitTimer);
    this.limitTimer = null;
  }

  private armIdle() {
    this.clearIdle();
    const until = Math.max(this.opts.idleCloseMs, this.wakeAt ? this.wakeAt - Date.now() + WAKE_MARGIN_MS : 0);
    this.idleTimer = setTimeout(() => {
      // never close under running background work or before a scheduled wakeup
      if (this.bgTasks > 0 || this.wakeAt > Date.now()) return this.armIdle();
      this.close();
    }, until);
  }

  private clearIdle() {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = null;
  }
}
