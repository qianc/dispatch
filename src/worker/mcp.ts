// The in-process `dispatch` MCP server: tracker tools for the agent, backed by server RPC.
import { createSdkMcpServer, tool, type SdkMcpToolDefinition } from '@anthropic-ai/claude-agent-sdk';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { mkdir, readFile as readBytes, readdir, realpath, stat, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { z } from 'zod';
import { checkPage, crops, findBrowser, look, sessionFile } from './browser.ts';
import { pageKind, pageProblem, pageTooLarge } from '../shared/pages.ts';
import { MAX_IMAGE_BYTES, sniffImage } from '../shared/chatImages.ts';
import { PLAN_DIR } from './workspace.ts';
import { groupCounts, parseSections } from '../shared/markdownSections.ts';
import type { RpcMethod } from '../shared/protocol.ts';
import { CHECK_LEVELS, FIX_TOUCHES, ITEM_STATUSES, MINOR_CHANGES, crossProjectSummary, type CrossProjectRequest, type PagePin, type SessionKind } from '../shared/types.ts';

export type Rpc = (method: RpcMethod, params: unknown) => Promise<unknown>;

const ok = (data: unknown) => ({ content: [{ type: 'text' as const, text: typeof data === 'string' ? data : JSON.stringify(data, null, 2) }] });
const fail = (e: unknown) => ({ content: [{ type: 'text' as const, text: `Error: ${(e as Error).message}` }], isError: true });
const call = (rpc: Rpc, method: RpcMethod) => async (params: unknown) => {
  try {
    return ok(await rpc(method, params));
  } catch (e) {
    return fail(e);
  }
};

/** An item image as an image block, so Claude sees it (the server sends it base64). */
const viewImage = (rpc: Rpc) =>
  tool('view_image', 'Look at an image attached to an item (ids from get_item → images).', { id: z.number().int() }, async ({ id }) => {
    try {
      const img = (await rpc('get_image', { id })) as { name: string; mime: string; data: string };
      return { content: [{ type: 'text' as const, text: img.name }, { type: 'image' as const, data: img.data, mimeType: img.mime }] };
    } catch (e) {
      return fail(e);
    }
  });

const inside = (root: string, path: string) => path === root || path.startsWith(root.endsWith(sep) ? root : root + sep);
const MAX_MB = MAX_IMAGE_BYTES / (1024 * 1024);

/**
 * An image file in the session's checkout, read for attach_image (DISP-74). Only a file inside
 * the checkout (also after following symlinks), a PNG, JPEG, GIF or WebP by its content, and no
 * larger than a pasted image. Each refusal says which rule failed and what to do.
 */
export async function checkoutImage(cwd: string, path: string): Promise<{ path: string; data: Buffer; mime: string }> {
  const root = await realpath(cwd);
  const asked = resolve(root, path);
  const rel = relative(root, asked);
  if (!path.trim() || !inside(root, asked) || isAbsolute(rel)) throw new Error(`${path} is outside the session checkout. Save the image inside the checkout and give its path from the checkout root, e.g. screenshots/shot.png.`);
  let real: string;
  try {
    real = await realpath(asked);
  } catch {
    throw new Error(`File not found: ${rel} is not in the session checkout. Check the path; give it from the checkout root, e.g. screenshots/shot.png.`);
  }
  if (!inside(root, real)) throw new Error(`${rel} is a symlink to a file outside the session checkout. Copy the image into the checkout and attach the copy.`);
  const st = await stat(real);
  if (!st.isFile()) throw new Error(`File not found: ${rel} is not a file. Give the path of the image file.`);
  if (st.size > MAX_IMAGE_BYTES) throw new Error(`${rel} is too large: ${(st.size / (1024 * 1024)).toFixed(1)} MB, and the limit is ${MAX_MB} MB. Save a smaller image (lower resolution, or JPEG/WebP) and attach that.`);
  const data = await readBytes(real);
  const mime = sniffImage(data);
  if (!mime) throw new Error(`${rel} is not an image: only PNG, JPEG, GIF and WebP files can be attached. Save it in one of these formats and attach that.`);
  return { path: rel.split(sep).join('/'), data, mime };
}

/**
 * Images go onto an item: one the agent created or changes. Either one the owner pasted into this
 * chat (DISP-34), or an image file the session made in its checkout (DISP-74), which the worker
 * reads and checks here and sends to the server.
 */
export const attachImage = (rpc: Rpc, cwd?: string) =>
  tool('attach_image', `Attach an image to an item, e.g. a screenshot for a bug you filed or an item you changed. The image is either one the owner pasted into this chat: give \`image\`, the file in its "[pasted image <file>]" marker; or an image file in your session checkout, e.g. a screenshot, rendered slide or chart you saved: give \`path\`, relative to the checkout root (PNG, JPEG, GIF or WebP, at most ${MAX_MB} MB, inside the checkout). Give one of the two. Attach only when the owner asks, or when the image documents the item.`, {
    key: z.string().describe('Item key, e.g. HC-42'),
    image: z.string().optional().describe('A pasted image: the file from its marker, e.g. 3f2c…-….png'),
    path: z.string().optional().describe('An image file in the session checkout, relative to its root, e.g. .superpowers/screenshots/hc-42.png'),
    name: z.string().optional().describe('File name to show on the item, e.g. "login-error.png"'),
    comment_id: z.number().int().optional().describe('Put it on this comment of the item (id from add_comment or get_item)'),
  }, async (p) => {
    if (!p.path) return call(rpc, 'attach_image')(p);
    try {
      if (p.image) throw new Error('Give either image (a pasted image) or path (a file in the checkout), not both.');
      if (!cwd) throw new Error('This session has no checkout to attach a file from. Attach a pasted image with image instead.');
      const img = await checkoutImage(cwd, p.path);
      const { path: _p, ...rest } = p;
      return ok(await rpc('attach_image', { ...rest, path: img.path, data: img.data.toString('base64') }));
    } catch (e) {
      return fail(e);
    }
  });

const itemShape = {
  type: z.enum(['backlog', 'bug']).describe('bug = defect, backlog = improvement or feature'),
  title: z.string().describe('Short title, max 200 chars'),
  body_md: z.string().describe('Markdown description with context'),
  importance: z.number().int().min(1).max(4).describe('1–4, see the project importance scale'),
  effort: z.number().int().min(0).nullable().describe('Index into the project effort scale, or null if unknown'),
};

export type Neighbour = { key: string; name: string; importance_scale: string[]; effort_scale: string[] };

/**
 * create_item; with neighbours (DISP-126) it may also file into one of them, by `project_key`.
 * Such an item lands in that project's triage, linked to this session.
 */
function createItem(rpc: Rpc, description: string, neighbours: Neighbour[]) {
  if (!neighbours.length) return tool('create_item', description, itemShape, call(rpc, 'create_item'));
  const list = neighbours
    .map((n) => `${n.key} (${n.name}; importance 1–${n.importance_scale.length}: ${n.importance_scale.join(', ')}; effort: ${n.effort_scale.map((e, i) => `${i} ${e}`).join(', ')})`)
    .join('; ');
  return tool('create_item', `${description} When the work belongs to a neighbour project, give its project_key: the item is filed there, in its triage, for the owner to review. Neighbours: ${list}. Importance and effort then follow that project's scales.`, {
    ...itemShape,
    project_key: z.enum(neighbours.map((n) => n.key) as [string, ...string[]]).optional().describe('Key of a neighbour project to file the item in; leave out for this project'),
  }, call(rpc, 'create_item'));
}

const githubFindings = (rpc: Rpc) => tool('github_findings', "Read what GitHub reports for the repos: open code scanning (security and code quality), Dependabot and secret scanning alerts, the failed GitHub Actions runs on the default branch and on open pull requests (the latest run per workflow, with the end of each failed job's log), and the open pull requests (author, draft, checks, days since the last update). `not_read` names what GitHub did not give (a feature that is off, or no access).", {}, call(rpc, 'github_findings'));

/** The title and description of an item: only where the project lets agents change them (DISP-93). */
const textFields = (edit: boolean): Record<string, z.ZodType> => (edit
  ? {
      title: z.string().min(1).max(200).optional().describe('A new title'),
      body_md: z.string().optional().describe('The full new description (markdown). It replaces the whole description: start from the current text (get_item) and keep what is still true.'),
    }
  : {});
const TEXT_NOTE = ' You may also change its title and description, where the project allows it.';

export interface FolderEntry { name: string; path: string; type: 'folder' | 'file'; git_repo?: true }

const MAX_ENTRIES = 500;

/**
 * One level of a folder: its folders (marked when they are git repos) and files, by name.
 * Glob only matches files, so the assistant needs this to find a project folder by name.
 */
export async function listFolder(dir: string, name?: string): Promise<{ path: string; entries: FolderEntry[]; more?: number }> {
  const want = name?.toLowerCase();
  const all = (await readdir(dir, { withFileTypes: true }))
    .filter((e) => !e.name.startsWith('.') && (!want || e.name.toLowerCase().includes(want)))
    .sort((a, b) => a.name.localeCompare(b.name));
  const entries = await Promise.all(all.slice(0, MAX_ENTRIES).map(async (e): Promise<FolderEntry> => {
    const path = join(dir, e.name);
    // follow symlinks: a linked project folder is still a folder
    const folder = e.isDirectory() || (e.isSymbolicLink() && (await stat(path).then((st) => st.isDirectory(), () => false)));
    if (!folder) return { name: e.name, path, type: 'file' };
    return existsSync(join(path, '.git')) ? { name: e.name, path, type: 'folder', git_repo: true } : { name: e.name, path, type: 'folder' };
  }));
  return all.length > MAX_ENTRIES ? { path: dir, entries, more: all.length - MAX_ENTRIES } : { path: dir, entries };
}

/** The fields create_schedule and update_schedule share. */
const scheduleFields = () => ({
  name: z.string().optional(),
  at_time: z.string().optional().describe('HH:MM, 24-hour, in the server\'s time zone'),
  days: z.array(z.number().int().min(0).max(6)).optional().describe('Weekdays it runs on, 0 = Sunday … 6 = Saturday; default every day'),
  scope_md: z.string().optional().describe('What the planner may pick, in prose: types, efforts, tags, modules, e.g. "Bugs of effort XS to M, and backlog items of effort XS to S. Start them without a plan."'),
  max_batches: z.number().int().min(1).max(10).optional().describe('The most batches one run may start (default 1)'),
  run_kind: z.string().nullable().optional().describe('A run kind instead of the batch planner: "github-review" (daily GitHub review: merges safe bot PRs, starts fixes, files the rest), "audit" (a report to pick work from), or "prompt" (an orchestration of `prompt` over `project_keys`, finished as `finish` says); null = the batch planner. For github-review and audit the scope says what the run covers.'),
  prompt: z.string().nullable().optional().describe('run_kind "prompt": the whole goal, in the owner\'s words (markdown). Each run files items for the work it finds, plans and starts the batches without a plan approval, and stops and notifies the owner if the goal is unclear'),
  project_keys: z.array(z.string()).nullable().optional().describe('run_kind "prompt": the projects it works in: this project and its neighbour projects'),
  finish: z.enum(['review', 'merge', 'deploy']).nullable().optional().describe('run_kind "prompt": how its batches finish: review (PR left for the owner, the default), merge (merged by itself; options.auto_merge "local" for a local merge, else on GitHub), deploy (merged, then the repo\'s deploy command)'),
  repos: z.array(z.string()).optional().describe('A run kind\'s repos, "owner/name", also of other projects (one run per project); empty = this project\'s repos'),
  options: z.object({
    model: z.string().optional(),
    effort: z.string().optional(),
    subagents: z.enum(['auto', 'prefer', 'none']).optional(),
    start: z.enum(['now', 'after']).optional().describe('after = wait for the project\'s running agents'),
    auto_merge: z.enum(['off', 'github', 'local']).optional(),
    check_level: z.enum(['full', 'quick', 'none']).optional(),
    worker_id: z.number().int().nullable().optional(),
  }).optional().describe('Run options for the batches it starts'),
});

type ListFolder = (path: string, name?: string) => ReturnType<typeof listFolder>;

const assistantTools = (rpc: Rpc, readFile: (path: string) => Promise<string>, list: ListFolder, cwd?: string, ask?: AskCrossProject): SdkMcpToolDefinition<any>[] => {
  const label = z.union([z.number(), z.string()]);
  const newItem = z.object({
    type: z.enum(['backlog', 'bug']).default('backlog'),
    title: z.string(),
    body_md: z.string().default(''),
    importance: label.optional().describe('1–4 or a label from the project importance scale'),
    effort: label.nullable().optional().describe('A label from the project effort scale, e.g. "M"'),
    tags: z.array(z.string()).optional().describe('Reuse the project\'s existing tags where they fit (see list_projects)'),
    modules: z.array(z.string()).optional().describe('Areas of the code/product, e.g. "charts"; reuse existing ones'),
  });
  return [
    tool('inspect_github_repo', 'Check a GitHub repo exists and get its default branch and description.', {
      repo: z.string().describe('owner/name or a github.com URL'),
    }, call(rpc, 'inspect_github_repo')),
    tool('list_projects', 'List all projects with key, repos, scales and open counts.', {}, call(rpc, 'list_projects')),
    tool('create_project', 'Create a project. Key is generated from the name if omitted. Repos are verified on GitHub and added with their real default branch.', {
      name: z.string(),
      key: z.string().optional().describe('2–10 capitals/digits, starts with a letter'),
      description: z.string().optional(),
      importance_scale: z.array(z.string()).length(4).optional().describe('Exactly 4 labels, LEAST important first, most severe/urgent last (e.g. ["Low","Medium","High","Critical"])'),
      effort_scale: z.array(z.string()).optional(),
      default_force_plan: z.boolean().optional(),
      repos: z.array(z.string()).optional().describe('owner/name or github.com URLs'),
    }, call(rpc, 'create_project')),
    tool('update_project', 'Change a project name, description, scales or plan-first default.', {
      key: z.string(),
      name: z.string().optional(),
      description: z.string().optional(),
      importance_scale: z.array(z.string()).length(4).optional().describe('Exactly 4 labels, LEAST important first, most severe/urgent last (e.g. ["Low","Medium","High","Critical"])'),
      effort_scale: z.array(z.string()).optional(),
      default_force_plan: z.boolean().optional(),
    }, call(rpc, 'update_project')),
    tool('set_project_state', 'Lock (disable) or unlock (enable) a project, as the switch in its Settings does. A disabled project is read-only: its items cannot change, its schedules pause and its queued sessions wait. Enabling restores its schedules and starts its queued sessions.', {
      key: z.string().describe('Project key'),
      disabled: z.boolean().describe('true = lock (read-only), false = unlock'),
    }, call(rpc, 'set_project_state')),
    tool('list_folder', 'List the folders and files directly in a folder (one level, not recursive), e.g. ~/projects. Folders that are git repos are marked git_repo. Use it to find a project folder by name: Glob matches only files, never folders.', {
      path: z.string().describe('Folder path, e.g. ~/projects'),
      name: z.string().optional().describe('Only entries whose name contains this text (any case), e.g. "dispatch"'),
    }, async (p) => {
      try {
        return ok(await list(p.path, p.name));
      } catch (e) {
        return fail(e);
      }
    }),
    tool('add_repo', 'Add a repo to a project: a GitHub repo (verified, default branch looked up), or a local git folder on this machine (absolute or ~/ path, e.g. the path list_folder gives; must be inside LOCAL_REPO_DIRS). Agents push their branches into a local repo and the owner reviews and merges them in Dispatch.', {
      project_key: z.string(),
      repo: z.string().describe('owner/name, a github.com URL, or a local path like ~/projects/x'),
      default_branch: z.string().optional(),
      check_command: z.string().optional().describe('Command that must pass before a local merge, e.g. "npm test"'),
    }, call(rpc, 'add_repo')),
    tool('edit_repo', "Change a repo's settings, as its Settings form does. Give only the settings to change; null clears a command.", {
      project_key: z.string(),
      repo: z.string().describe('owner/name, a github.com URL, the repo name, or its local path'),
      default_branch: z.string().optional().describe('The branch work branches start from and merge into'),
      check_command: z.string().nullable().optional().describe('Must pass before a merge, and runs after each turn, e.g. "npm test"'),
      quick_check_command: z.string().nullable().optional().describe('A faster check for a turn\'s end where GitHub CI runs the full one'),
      quick_test_command: z.string().nullable().optional().describe('Runs after the quick check with the changed paths\' test files appended, e.g. "npx vitest run"'),
      quick_test_map: z.array(z.string()).optional().describe('Rules `<regex> => <test file>` from a changed path to its tests'),
      setup_command: z.string().nullable().optional().describe('Runs in each new session worktree before the agent starts, e.g. "npm ci"'),
      deploy_command: z.string().nullable().optional().describe('Runs after Dispatch merges into the default branch'),
      generate_command: z.string().nullable().optional().describe('Runs in the merge checkout after the merge, before the check'),
      generated_paths: z.array(z.string()).optional().describe('Files only the generate command writes'),
      worktree_from: z.enum(['repo', 'clone']).nullable().optional().describe('Local repos: make session worktrees in the repo itself or in a separate clone'),
      read_dirs: z.array(z.string()).optional().describe('Local repos: folders inside the repo that Discuss may read'),
      upstream: z.string().nullable().optional().describe('Repos hosted by Dispatch: the GitHub repo (owner/name) it mirrors'),
    }, call(rpc, 'edit_repo')),
    tool('remove_repo', 'Remove a repo from a project.', { project_key: z.string(), repo: z.string().describe('owner/name, the repo name, or its local path') }, call(rpc, 'remove_repo')),
    tool('list_schedules', "A project's schedules: recurring planner runs (e.g. nightly) that pick items in their scope and start batches. With id, time, days, scope, options, on or off, owner, next run and last run.", {
      project_key: z.string(),
    }, call(rpc, 'list_schedules')),
    tool('create_schedule', "Make a schedule: at the time on the days it runs a planner on the project, which picks items that fit the scope and starts up to max_batches batches with the options. It runs as the owner, and starts with its next slot.", {
      project_key: z.string(),
      ...scheduleFields(),
      name: z.string().describe('e.g. "Nightly"'),
      at_time: z.string().describe('HH:MM, 24-hour, in the server\'s time zone (list_schedules names it)'),
    }, call(rpc, 'create_schedule')),
    tool('update_schedule', 'Change a schedule (ids from list_schedules). Give only what changes. enabled false pauses it, true resumes it. options given in part keep the others.', {
      id: z.number().int(),
      ...scheduleFields(),
      enabled: z.boolean().optional().describe('false = pause, true = resume'),
    }, call(rpc, 'update_schedule')),
    tool('delete_schedule', 'Delete a schedule (ids from list_schedules).', { id: z.number().int() }, call(rpc, 'delete_schedule')),
    tool('get_item', 'Read one item (any project) with its description, comments and image list.', { key: z.string().describe('e.g. HC-42') }, call(rpc, 'get_item')),
    viewImage(rpc),
    tool('add_comment', 'Add a comment (markdown) to an item in any project.', { key: z.string().describe('e.g. HC-42'), body: z.string() }, call(rpc, 'add_comment')),
    attachImage(rpc, cwd),
    tool('list_items', 'List open items in a project.', {
      project_key: z.string(),
      status: z.array(z.string()).optional(),
      type: z.enum(['backlog', 'bug']).optional(),
    }, call(rpc, 'list_items')),
    tool('create_items', 'Create backlog items or bugs in a project, optionally linked to a source.', {
      project_key: z.string(),
      items: z.array(newItem).min(1),
      source_id: z.number().int().optional().describe('From create_source, to link items to a retro/report'),
    }, call(rpc, 'create_items')),
    tool('update_item', 'Change an item: status, importance, effort, title or description.', {
      key: z.string().describe('e.g. HC-42'),
      status: z.string().optional(),
      importance: label.optional(),
      effort: label.nullable().optional(),
      title: z.string().optional(),
      body_md: z.string().optional(),
      tags: z.array(z.string()).optional().describe('Replaces the item\'s tags'),
      modules: z.array(z.string()).optional().describe('Replaces the item\'s modules'),
    }, call(rpc, 'update_item')),
    tool('create_source', 'Store a retro, skill-run report or user report (full text kept) so items can link to it.', {
      project_key: z.string(),
      kind: z.enum(['retro', 'skill_run', 'user_report', 'manual']).default('retro'),
      title: z.string(),
      body_md: z.string(),
      reporter: z.string().nullable().optional(),
      version_tag: z.string().nullable().optional(),
      skill_name: z.string().nullable().optional(),
    }, call(rpc, 'create_source')),
    tool('import_markdown', 'Import a markdown backlog/retro file: each heading at the item level becomes one item with its section text kept word for word, linked to a source holding the whole file. Importance and effort are read from the project scale labels in the text. Run with dry_run first to see the groups, then import the groups the owner wants. Never retype items by hand.', {
      project_key: z.string(),
      path: z.string().describe('File path, e.g. ~/projects/x/backlog.md'),
      dry_run: z.boolean().default(false).describe('Only report heading level and item counts per group'),
      only_under: z.array(z.string()).optional().describe('Import only sections under headings containing one of these texts, e.g. ["Open work"]'),
      heading_level: z.number().int().min(1).max(6).optional().describe('Heading level of the items (default: detected)'),
      type: z.enum(['backlog', 'bug']).default('backlog'),
      status: z.string().optional().describe('Status for the items, e.g. canceled for a "won\'t fix" group, hold for parked work'),
      source_title: z.string().optional(),
      reporter: z.string().optional(),
      version_tag: z.string().optional(),
    }, async (p) => {
      try {
        const text = await readFile(p.path);
        const { level, sections } = parseSections(text, p.heading_level);
        const filters = (p.only_under ?? []).map((f: string) => f.toLowerCase());
        const picked = filters.length ? sections.filter((s) => s.ancestors.some((a) => filters.some((f: string) => a.toLowerCase().includes(f)))) : sections;
        if (p.dry_run) return ok({ heading_level: level, total: sections.length, selected: picked.length, groups: groupCounts(sections), sample_titles: picked.slice(0, 5).map((s) => s.title) });
        if (!picked.length) return fail(new Error('No sections matched'));
        return ok(await rpc('import_sections', {
          project_key: p.project_key, type: p.type, status: p.status, sections: picked,
          // dir: the folder linked files of the source are read from (DISP-131)
          source: { title: p.source_title ?? p.path, body_md: text, reporter: p.reporter ?? null, version_tag: p.version_tag ?? null, dir: dirname(resolve(cwd ?? '.', p.path.replace(/^~(?=$|\/)/, homedir()))) },
        }));
      } catch (e) {
        return fail(e);
      }
    }),
    tool('list_sessions', 'Show running and waiting agent sessions across projects.', {}, call(rpc, 'list_sessions')),
    // DISP-267: which notices went out, or were held back, and why
    tool('list_notices', "The notices (pushes) Dispatch sent the owner or held back, newest first: when, the title, the code path that sent it (source), and what happened (pushed to which devices, shown in the open app only, or held back and why). Give a session number for that session's notices; an orchestration's include its batches'. Use it when the owner asks about notices they got or missed.", {
      session_id: z.number().optional().describe('A session or orchestration number, e.g. 584 for /s/584; leave out for the latest notices'),
    }, call(rpc, 'list_notices')),
    // DISP-257: the owner approves each session; the server checks that approval again before it reads
    tool('read_session', 'Read the transcript of one session (its messages and tool calls, the newest part when it is long), to answer what it did and why. Only when the owner asks about that session: they approve it on a card first, and you wait for their answer. Say which session you read. Keep the transcript to this chat: do not write it into items, sources or other sessions unless the owner asks.', {
      session_id: z.number().describe('The session number, e.g. 503 for /s/503'),
      reason: z.string().optional().describe('Why you want to read it, in one line for the owner'),
    }, async (p) => {
      try {
        if (!ask) throw new Error('Reading sessions is not available here.');
        const req = { action: 'transcript' as const, project_key: '', session_id: p.session_id };
        const answer = await ask({ ...req, ...(p.reason?.trim() ? { reason: p.reason.trim() } : {}) });
        if (!answer) return ok(`The request was cancelled. Session #${p.session_id} was not read.`);
        if (!answer.approved) return ok(`The owner denied reading session #${p.session_id}. It was not read. Do not ask again unless the owner asks you to.`);
        return ok(await rpc('read_session', { session_id: p.session_id, approval: answer.local_id }));
      } catch (e) {
        return fail(e);
      }
    }),
    tool('propose_session', 'Propose starting an agent session. The owner sees a card and starts it. type batch = work on items (one branch, one PR); planner = a planning chat for the project; orchestration = an orchestrator for a larger goal that takes several batches, also over several projects: it plans the goal as steps with the owner and then runs them (give goal and project_keys).', {
      type: z.enum(['batch', 'planner', 'orchestration']),
      project_key: z.string().optional().describe('For batch and planner: the project'),
      goal: z.string().optional().describe('For orchestration: what should be true at the end, in the owner\'s words'),
      project_keys: z.array(z.string()).optional().describe('For orchestration: the projects it may work in'),
      item_keys: z.array(z.string()).optional().describe('For batch: item keys like HC-3'),
      title: z.string().optional(),
      prompt: z.string().optional().describe('Extra instructions for the session'),
      force_plan: z.boolean().optional(),
    }, call(rpc, 'propose_session')),
  ];
};

/** Ask the owner to approve one cross-project request: the input's local id when approved, null when not. */
export type AskCrossProject = (req: CrossProjectRequest & { reason?: string }) => Promise<{ approved: boolean; local_id: string } | null>;

/**
 * Planner and discussion chats reach other projects (DISP-55). Every call waits for the owner's
 * approval of exactly this request; the server checks that approval again before it runs.
 * A denial comes back as the tool result, and nothing from the other project is read or written.
 */
export function crossProjectTools(rpc: Rpc, ownKey: string, ask: AskCrossProject): SdkMcpToolDefinition<any>[] {
  const run = async (req: CrossProjectRequest, reason?: string) => {
    try {
      req.project_key = req.project_key.trim().toUpperCase();
      if (!/^[A-Z][A-Z0-9]*$/.test(req.project_key)) throw new Error(`"${req.project_key}" is not a project key`);
      if (req.project_key === ownKey.toUpperCase()) throw new Error(`${ownKey} is this chat's own project: use list_items and get_item, which need no approval.`);
      const answer = await ask({ ...req, ...(reason?.trim() ? { reason: reason.trim() } : {}) });
      if (!answer) return ok(`The request was cancelled: ${crossProjectSummary(req)}. Nothing was read or written.`);
      if (!answer.approved) return ok(`The owner denied this request: ${crossProjectSummary(req)}. Nothing from project ${req.project_key} was read or written. Do not ask again for the same thing unless the owner asks you to.`);
      return ok(await rpc('cross_project', { ...req, approval: answer.local_id }));
    } catch (e) {
      return fail(e);
    }
  };
  const itemKey = z.string().describe('Item key in the other project, e.g. HC-42');
  const reason = z.string().describe('One line for the owner: why you need this');
  const projectOf = (key: string) => key.trim().toUpperCase().split('-')[0];
  return [
    tool('search_other_project', `Search the items of ANOTHER project (not ${ownKey}) for words in their key, title, description or tags. The owner must approve the query first; nothing runs until they do. Returns matching items with a short excerpt.`, {
      project_key: z.string().describe('Key of the other project, e.g. HC'),
      query: z.string().min(1).describe('Words to look for; "a quoted phrase" is one word'),
      reason,
    }, async (p) => run({ action: 'search', project_key: p.project_key, query: p.query.trim() }, p.reason)),
    tool('read_other_item', `Read one item of ANOTHER project (not ${ownKey}) with its description and comments. The owner must approve it first.`, {
      key: itemKey,
      reason,
    }, async (p) => run({ action: 'read', project_key: projectOf(p.key), key: p.key.trim().toUpperCase() }, p.reason)),
    tool('comment_on_other_item', `Add a comment to an item of ANOTHER project (not ${ownKey}), e.g. to link it to an item here ("Related: ${ownKey}-12 …"). The owner sees the exact text and must approve it; it is written only then.`, {
      key: itemKey,
      body: z.string().min(1).describe('The comment (markdown), exactly as it will be added'),
      reason,
    }, async (p) => run({ action: 'comment', project_key: projectOf(p.key), key: p.key.trim().toUpperCase(), body: p.body }, p.reason)),
  ];
}

/** Keep a thought on a phase: for the planning session, and for the orchestrator of an earlier phase. */
const notePhase = (rpc: Rpc) => tool('note_phase', 'Keep a thought on a phase, the moment it comes up: a decision, a risk, something the owner said about it. The owner sees it in the chat.', {
  phase: z.number().int().describe('The id of the phase, not its number'),
  text: z.string().min(1).describe('The thought, so that it makes sense months from now'),
}, call(rpc, 'note_phase'));

/** An orchestrator: the tracker of the projects in its scope, its plan, and the batches of its steps. `phase`: it builds a phase of a plan (DISP-317). */
export function orchestratorTools(rpc: Rpc, editItems: boolean, phase = false): SdkMcpToolDefinition<any>[] {
  const project_key = z.string().describe('Key of a project in your scope, e.g. HC');
  const planSteps = z.array(z.object({
    id: z.number().int().optional().describe('The step_id of a step that stays from the plan before; leave out for a new step'),
    title: z.string().describe('Short name of the step'),
    project_key,
    prompt: z.string().default('').describe("Everything the batch's agent needs beyond its items"),
    item_keys: z.array(z.string()).default([]).describe('Keys of the items this step works on, all in its project'),
    after: z.array(z.number().int().min(1)).default([]).describe('Places in this list (from 1) of the steps that must be merged first'),
    optional: z.boolean().default(false).describe('You may skip it later without asking (nice to have, not needed for the goal)'),
    worker: z.string().optional().describe("The worker its batch runs on, by name, when the owner wants one; leave out for the project's default"),
    check_level: z.enum(CHECK_LEVELS).optional().describe("How much Dispatch tests after each turn of its batch: full (the repo's check), quick (its quick check), none. Leave out for the repo's default (see Repo checks in the plan)"),
    needs: z.array(z.object({
      path: z.string().describe('The file by its repo path, e.g. data/model.csv; never a workspace or absolute path'),
      step: z.number().int().min(1).describe('Place in this list (from 1) of the step that commits it; that step must be in this step\'s `after` chain'),
    })).default([]).describe('Files this step needs from earlier steps. Workspaces do not last: a file reaches a later step only through the merged commit of the step that made it'),
  })).min(1);
  const step_id = z.number().int().describe('The step_id from "The plan now" (not its place in the list)');
  return [
    tool('list_projects', 'The projects in your scope, with repos and scales.', {}, call(rpc, 'list_projects')),
    tool('list_items', 'List open tracker items of a project in your scope (key, title, type, status, importance, effort).', {
      project_key,
      status: z.array(z.string()).optional().describe('Filter by status; default: all open statuses (not hold, done or canceled)'),
      type: z.enum(['backlog', 'bug']).optional(),
    }, call(rpc, 'list_items')),
    tool('get_item', 'Read one item with its description, comments, source and image list.', { key: z.string().describe('Item key with its project, e.g. HC-42') }, call(rpc, 'get_item')),
    viewImage(rpc),
    tool('add_comment', 'Add a comment (markdown) to an item.', { key: z.string(), body: z.string() }, call(rpc, 'add_comment')),
    tool('create_item', 'File a new backlog item or bug in a project in your scope. It starts only as part of a step.', { project_key, ...itemShape }, call(rpc, 'create_item')),
    tool('update_item', `Change an item: give only the fields that change, and a comment that says why. You cannot take an item off hold. An item of a step of your plan that is done, and that is still open: set it to \`done\` yourself when its work is complete and you verified it, or to \`in_review\` or \`hold\` when the owner must look at it or decide; the comment says what completed it or what they must look at.${editItems ? TEXT_NOTE : ''}`, {
      key: z.string().describe('Item key, e.g. HC-42'),
      ...textFields(editItems),
      item_type: z.enum(['backlog', 'bug']).optional(),
      status: z.enum(['triage', 'backlog', 'todo', 'hold', 'canceled', 'in_review', 'done']).optional().describe('`done` and `in_review`: only for an item of a done step of your plan'),
      importance: z.union([z.number(), z.string()]).optional().describe('1-4 or a label of the project importance scale'),
      effort: z.union([z.number(), z.string()]).nullable().optional().describe('A label of the project effort scale, or null'),
      tags: z.array(z.string()).optional().describe('The full new tag list; reuse existing tags'),
      modules: z.array(z.string()).optional().describe('The full new module list'),
      comment: z.string().optional().describe('A comment to add (markdown): why you changed it'),
    }, call(rpc, 'update_item')),
    tool('set_plan', 'Propose the plan, or a change of the approved plan that needs the owner: the whole list of steps, in order. The owner sees it and approves it with a button. Before the first approval nothing starts; a change of a running plan holds only the steps it changes, and the others go on. One step = one batch (one session, one branch, one PR per changed repo) in one project.', {
      plan_md: z.string().describe('The reasoning the owner should read: why these steps, in this order (markdown)'),
      steps: planSteps,
    }, call(rpc, 'set_plan')),
    tool('amend_plan', 'Change the approved plan by yourself, without asking, for a minor change only: a step that fixes a blocker you diagnosed (touching only dependency pins, lockfiles, CI config or test config), another order of steps that have not started, new wording, a step split in parts, or other test levels (check_level). It applies at once and goes in the plan\'s history for the owner. Dispatch refuses a change that is not minor and says why: then propose it with set_plan.', {
      plan_md: z.string().default('').describe('The reasoning, if it changes; empty keeps it'),
      steps: planSteps,
      change: z.object({
        kind: z.enum(MINOR_CHANGES).describe('fix_blocker: add one step that fixes a blocker. reorder: steps that have not started in another order, the same steps waiting for the same steps. reword: titles or prompts, the scope the same. split: one step that has not started in two or more parts that share out its items. checks: other check_level of steps, also of a running step (from its next turn)'),
        reason: z.string().describe('Why: the blocker and its cause, or what was wrong'),
        verification: z.string().optional().describe("fix_blocker: the check that proves the fix (e.g. `npm audit --audit-level=high` passes). The fix step's batch runs it and it must pass"),
        touches: z.array(z.enum(FIX_TOUCHES)).optional().describe('fix_blocker: all that the fix changes'),
        unblocks: z.number().int().optional().describe('fix_blocker: the step_id of the blocked step. Only that step and the steps that already wait for it may wait for the fix'),
      }),
    }, call(rpc, 'amend_plan')),
    tool('release_from_batch', 'Give back an item that a step\'s batch took and that stopped (failed, or a plan you cancel): it leaves that batch, goes back to the status it had before (normally todo), and gets your reason as a comment. Not for done items, or a batch that still runs.', {
      key: z.string().describe('Item key, e.g. AA-12'),
      reason: z.string().min(1).describe('Why: the blocker, and what you saw, for the next session'),
    }, call(rpc, 'release_from_batch')),
    tool('start_step', 'Start a step as a batch now. Dispatch refuses it when the plan is not approved, a step before it is not finished, or too many run at once; the answer says why. After it, end your turn.', { step_id }, call(rpc, 'start_step')),
    tool('retry_step', 'Run a failed step again as a new batch, once per step, without asking: when the failure looks passing (a flaky check, a worker that went away). Then start it with start_step. A second failure is the owner\'s.', {
      step_id,
      reason: z.string().describe('Why a new run should pass'),
    }, call(rpc, 'retry_step')),
    tool('update_step', 'Skip a step that has not started and that the plan marks optional, or close a step whose batch ended with nothing to merge. A merged batch closes its step by itself. Skipping a step that is not optional is the owner\'s.', {
      step_id,
      state: z.enum(['done', 'skipped']),
      note: z.string().optional().describe('Why, in one line'),
    }, call(rpc, 'update_step')),
    tool('get_session', "Read the state of one of your steps' batches: status, what it waits for, its whole last message and its pull requests with their branches. With diff: also the changes of each pull request (files and patches), merged or not: to check a step against its items' \"Done when\".", {
      session_id: z.number().int().describe('The session number from "The plan now"'),
      diff: z.boolean().optional().describe('Also give the changes of its pull requests'),
    }, call(rpc, 'get_session')),
    tool('answer_session', "Answer a question or a plan approval that one of your batches asked you (Dispatch gives you its input_id). Only when the plan, the items or what the owner told you settle it. The owner sees your answer in the batch's chat and can overrule it.", {
      input_id: z.number().int().describe('The input_id from the message that told you about it'),
      answer: z.string().optional().describe('Your answer, when there is one question: an option label, or your own words'),
      answers: z.record(z.string(), z.string()).optional().describe('For several questions: each question text with its answer'),
      approve: z.boolean().optional().describe("For a plan approval: true approves the batch's plan, false sends it back"),
      feedback: z.string().optional().describe('With approve false: what to change in the plan'),
    }, call(rpc, 'answer_session')),
    tool('hand_to_owner', 'Give a question one of your batches asked you to the owner, when only they can answer it. They get a notice and answer it in the batch.', {
      input_id: z.number().int(),
      reason: z.string().optional().describe('One line for the owner: why this is theirs'),
    }, call(rpc, 'hand_to_owner')),
    tool('send_to_session', 'Write to one of your batches: how to fix a stopped merge, or what is missing. A batch whose turn ended gets it at once. A batch that works reads it during its turn, after its current tool step. Only when that cannot be done (its worker is away) is it queued: the batch gets it when its turn ends, and you are told if it closed or asked a question first. The answer says which happened. At most 3 messages per step, queued ones too. Not for a batch that waits for an answer or is closed.', {
      session_id: z.number().int().describe('The session number of the batch'),
      text: z.string().describe('What it should do, complete enough to act on'),
    }, call(rpc, 'send_to_session')),
    tool('wake_me_in', 'Set a timer: Dispatch wakes you again after that time, with your reason. For something that takes a while and that nothing else will tell you about (a nightly build, a release, a date). Not for your steps: Dispatch wakes you for those. At most 3 timers at once.', {
      minutes: z.number().describe('From 5 to 10080 (7 days)'),
      reason: z.string().describe('What to look at when the timer wakes you'),
    }, call(rpc, 'wake_me_in')),
    tool('cannot_run', 'Only in a scheduled run nobody watches, before any plan: stop because the goal is unclear or needs work outside your projects. The owner is told; they may reply to you.', {
      reason: z.string().describe('What is unclear or out of scope, and what you would need'),
    }, call(rpc, 'cannot_run')),
    tool('finish', 'End the orchestration when every step is done, failed or skipped (in a scheduled run, also when there is nothing to do). Write your full summary in the chat first. The owner then marks it complete, or writes to you to re-plan; a scheduled run that changed nothing closes by itself.', {
      result: z.string().describe('Short form of your summary: what was done, what failed or was left out and why, and whether the goal is met (a few lines)'),
      ...(phase ? {
        handover: z.object({
          built: z.string().describe('What is there now: what was built and where'),
          differs: z.string().optional().describe('What came out otherwise than the plan and its documents say, and why'),
          next: z.string().optional().describe('What the next phase must know: decisions, names, traps'),
          left: z.string().optional().describe('What is left undone of this phase. Leave out when its goal is met'),
        }).describe('For whoever goes on: they have not seen this chat. At most 4000 characters each'),
        look_ahead: z.array(z.object({
          phase: z.number().int().describe('The id of the phase, not its number'),
          keep: z.boolean().describe('True: it stays as it is. False: it should change, and you give the new text'),
          why: z.string().describe('Why, from what was built'),
          title: z.string().optional(),
          goal: z.string().optional(),
          outline: z.string().optional().describe('The whole new outline (markdown)'),
          done_when: z.string().optional(),
          close_notes: z.array(z.number().int()).optional().describe('With keep false: ids of its notes that the new text deals with'),
        })).describe('Every phase that has not started, one entry each. The owner answers each change; you change nothing yourself'),
      } : {}),
    }, call(rpc, 'finish')),
    ...(phase ? [notePhase(rpc)] : []),
  ];
}

const withBrowserHere = () => {
  const exe = findBrowser(process.env);
  if (!exe) throw new Error('This worker has no Chrome or Chromium any more. Tell the owner: install one there, or set BROWSER_PATH.');
  return exe;
};

/** At most this many pictures in one answer; the newest comments get them. */
const MAX_PICTURES = 20;

/** Pictures of what comments on HTML pages are about, by comment. None is no reason to keep the comments back. */
async function pagePictures(rpc: Rpc, list: { comment_id: number; page: string; version: number; kind: string; pin: PagePin }[]): Promise<Map<number, Buffer>> {
  const out = new Map<number, Buffer>();
  const exe = findBrowser(process.env);
  if (!exe) return out;
  const byVersion = new Map<string, typeof list>();
  for (const c of list.filter((x) => x.kind === 'html' && x.pin.selector).slice(-MAX_PICTURES)) {
    const key = `${c.version} ${c.page}`;
    byVersion.set(key, [...(byVersion.get(key) ?? []), c]);
  }
  for (const group of byVersion.values()) {
    try {
      const page = (await rpc('page_content', { name: group[0].page, version: group[0].version })) as { data: string };
      const made = await crops(exe, Buffer.from(page.data, 'base64').toString('utf8'), group.map((c) => c.pin));
      made.forEach((b, i) => b && out.set(group[i].comment_id, b));
    } catch (e) {
      console.warn('no pictures for comments on a page:', (e as Error).message);
    }
  }
  return out;
}

/** A planning session (DISP-317): it reads the trackers of its projects, and looks at screens. `dir`: its folder. */
export function planTools(rpc: Rpc, dir: string): SdkMcpToolDefinition<any>[] {
  return [
    tool('list_projects', 'The projects of this plan, with repos and scales.', {}, call(rpc, 'list_projects')),
    tool('list_items', 'List open tracker items of a project of this plan (key, title, type, status, importance, effort).', {
      project_key: z.string().describe('Project key, e.g. HC'),
      status: z.array(z.string()).optional().describe('Filter by status; default: all open statuses (not hold, done or canceled)'),
      type: z.enum(['backlog', 'bug']).optional(),
    }, call(rpc, 'list_items')),
    tool('get_item', 'Read one item with its description, comments, source and image list.', { key: z.string().describe('Item key with its project, e.g. HC-42') }, call(rpc, 'get_item')),
    viewImage(rpc),
    tool('look', 'Open a screen in a browser and look at it: screenshots at phone and desktop width, and the errors on the page. For an app you started on this machine, or an HTML file in your folder. It opens a new page each time.', {
      target: z.string().describe('An http address on this machine, e.g. http://localhost:5173/items, or the path of a file from the session folder, e.g. _plan/mockup.html'),
      widths: z.array(z.enum(['phone', 'desktop'])).optional().describe('Default: both'),
      steps: z.array(z.object({
        do: z.enum(['click', 'type', 'press', 'wait']),
        selector: z.string().optional().describe('A CSS selector, or a Playwright one such as text=Continue'),
        text: z.string().optional().describe('type: the text. press: the key, e.g. Enter'),
        ms: z.number().int().min(0).max(10_000).optional().describe('wait without a selector: how long'),
      })).max(30).optional().describe('What to do before the screenshot, in order'),
      api: z.string().optional().describe("A JSON file in your folder that answers the app's API calls with made-up data: [{ \"url\": \"**/api/items\", \"method\": \"GET\", \"status\": 200, \"json\": [] }]. The first entry that fits answers; other calls go to the app's server"),
    }, async (p) => {
      try {
        const { shots, errors } = await look(withBrowserHere(), dir, p);
        return {
          content: [
            ...shots.flatMap((s) => [{ type: 'text' as const, text: `At ${s.width} width:` }, { type: 'image' as const, data: s.jpeg.toString('base64'), mimeType: 'image/jpeg' }]),
            { type: 'text' as const, text: errors.length ? `Errors on the page:\n${errors.map((e) => `- ${e}`).join('\n')}` : 'No errors on the page.' },
          ],
        };
      } catch (e) {
        return fail(e);
      }
    }),
    tool('publish_page', 'Show the owner a page in the Dispatch app: a mockup, a diagram, a document. The same name again makes the next version of that page. The page is opened first the way the owner sees it, and is refused when something breaks: the answer says what.', {
      name: z.string().describe('What the owner sees in the list of pages, e.g. "Sign in"'),
      path: z.string().describe('The file, from the session folder, e.g. _plan/sign-in.html: one HTML file with everything inside it, or an image (PNG, JPEG, GIF, WebP). At most 10 MB'),
      note: z.string().optional().describe('What is new in this version, in one line'),
      handled: z.array(z.object({
        comment_id: z.number().int(),
        reply: z.string().describe('What you did, in one line'),
      })).optional().describe('The comments of the owner that this version deals with'),
    }, async ({ path, ...p }) => {
      try {
        const file = await sessionFile(dir, path);
        const large = pageTooLarge((await stat(file)).size);
        if (large) throw new Error(large);
        const data = await readBytes(file);
        const problem = pageProblem(data);
        if (problem) throw new Error(problem);
        const errors = pageKind(data) === 'html' ? await checkPage(withBrowserHere(), data.toString('utf8')) : [];
        if (errors.length) throw new Error(`the page is not published, because it has errors when it is sealed off (no network, no storage, no other files). Fix them and publish it again:\n${errors.map((e) => `- ${e}`).join('\n')}`);
        return ok(await rpc('publish_page', { ...p, data: data.toString('base64') }));
      } catch (e) {
        return fail(e);
      }
    }),
    tool('page_comments', "The owner's comments on your pages that you have not answered yet: where each one is, with a picture when the element is on the page's first screen.", {
      all: z.boolean().optional().describe('Also the ones you answered'),
    }, async (p) => {
      try {
        const list = (await rpc('page_comments', p)) as { comment_id: number; page: string; version: number; kind: 'html' | 'image'; where: string; pin: PagePin; text: string; state: string; reply: string | null }[];
        if (!list.length) return ok(p.all ? 'No comments.' : 'No open comments.');
        const pictures = await pagePictures(rpc, list);
        return {
          content: list.flatMap((c) => {
            const picture = pictures.get(c.comment_id);
            const text = [
              `Comment ${c.comment_id} on ${c.where}${c.state === 'sent' ? '' : ` (${c.state}: ${c.reply})`}:`, c.text,
              c.pin.selector && `Element: ${c.pin.selector}`,
              !picture && c.kind === 'html' && '(no picture: the element is not on the first screen of the page, or could not be found)',
            ].filter(Boolean).join('\n');
            return [{ type: 'text' as const, text }, ...(picture ? [{ type: 'image' as const, data: picture.toString('base64'), mimeType: 'image/jpeg' }] : [])];
          }),
        };
      } catch (e) {
        return fail(e);
      }
    }),
    tool('answer_comment', 'Say what you did with a comment of the owner that no new version deals with, or why you did not do it. The owner sees it at the comment.', {
      comment_id: z.number().int(),
      done: z.boolean().describe('False when you did not do what it asks'),
      note: z.string().min(1).describe('What you did, or why not, in a line or two'),
    }, call(rpc, 'answer_comment')),
    tool('set_plan_info', "Name the plan, sum it up, and say which repo its main document goes to. Give only what changes.", {
      title: z.string().optional().describe('What the change is, in a few words'),
      summary: z.string().optional().describe('Why, the decisions with their reasons, and the architecture so far (markdown)'),
      main_repo: z.string().optional().describe('The folder of the repo, e.g. acme-api'),
    }, call(rpc, 'set_plan_info')),
    tool('set_phases', 'Write down the phases of the plan: always the whole list, in order. A phase you leave out is not removed: the list is refused. Phases that run, are done or were dropped stay as they are, in their place.', {
      phases: z.array(z.object({
        id: z.number().int().optional().describe('Its id in the plan; a phase without one is new'),
        title: z.string(),
        goal: z.string().optional().describe('What is true when it is done, in a line or two. Left out: stays as it is'),
        outline: z.string().optional().describe('What it changes, in a list (markdown). Left out: stays as it is'),
        done_when: z.string().optional().describe('How one sees that it is done. Left out: stays as it is'),
      })).min(1),
    }, call(rpc, 'set_phases')),
    notePhase(rpc),
    tool('close_note', 'Mark a note on a phase as dealt with, when its phase now says it.', { note_id: z.number().int() }, call(rpc, 'close_note')),
    tool('propose_phase_removal', 'Ask the owner to drop a phase, or to merge it into another one. They see a card; the phase stays until they say yes.', {
      phase: z.number().int().describe('The id of the phase'),
      into: z.number().int().optional().describe('The id of the phase that takes over its goal, outline and notes'),
      reason: z.string().min(1).describe('Why, in a line or two'),
    }, call(rpc, 'propose_phase_removal')),
    tool('propose_finish', 'Propose what is made of the plan: the documents for the repos, and the items of the phase that is built first. The owner sees a summary and presses Create; nothing is made before that. Always give the whole set: Dispatch leaves out what is made already.', {
      documents: z.array(z.object({
        repo: z.string().describe('The folder of the repo, e.g. acme-api'),
        folder: z.string().optional().describe("Only when the repo's own instructions say where plans go. Default: docs/plans/<date>-<name>/"),
        body: z.string().min(1).describe("Markdown, without a title. The main repo: why, the decisions with their reasons, the architecture. Another repo: what changes there. Do not list the phases or the pages: Dispatch adds those from its record"),
        pages: z.array(z.object({
          name: z.string().describe('A page you published'),
          version: z.number().int().optional().describe('The version the owner approved. Default: the newest'),
          path: z.string().optional().describe('Its file in the folder. Default: pages/<name>.html'),
        })).optional(),
      })).min(1).describe('One for the main repo, and one for each other repo that the plan changes'),
      items: z.array(z.object({
        project_key: z.string(),
        type: z.enum(['backlog', 'bug']),
        title: z.string().describe('Short, at most 200 characters'),
        description: z.string().describe('In full, for somebody who was not here (markdown)'),
        importance: z.union([z.string(), z.number()]).describe("One of the project's importance scale"),
        effort: z.union([z.string(), z.number()]).optional().describe("One of the project's effort scale"),
        tags: z.array(z.string()).optional(),
        modules: z.array(z.string()).optional(),
        page: z.string().optional().describe('The page that shows what it builds'),
      })).optional().describe('The items of the phase that is built first: needed while no phase has started. After that the orchestrator of each phase files its own, and you leave this out unless the owner asks for them. Later phases stay outlines'),
    }, call(rpc, 'propose_finish')),
    tool('restore_page', 'Get a published page back as a file in _plan, to go on from it: for a version you no longer have.', {
      name: z.string().describe('The name of the page'),
      version: z.number().int().optional().describe('Default: the newest'),
    }, async (p) => {
      try {
        const page = (await rpc('page_content', p)) as { page: string; version: number; ext: string; data: string };
        const slug = page.page.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'page';
        const path = `${PLAN_DIR}/${slug}-v${page.version}.${page.ext}`;
        await mkdir(join(dir, PLAN_DIR), { recursive: true });
        await writeFile(join(dir, path), Buffer.from(page.data, 'base64'), { flag: 'wx' }).catch((e: NodeJS.ErrnoException) => {
          throw e.code === 'EEXIST' ? new Error(`${path} is there already. Use it, or move it away first.`) : e;
        });
        return ok(`"${page.page}" version ${page.version} is in ${path}.`);
      } catch (e) {
        return fail(e);
      }
    }),
  ];
}

const noFiles = async () => {
  throw new Error('File reading is not available here');
};

/**
 * `scheduled`: a scheduled planner run (DISP-13), which starts batches and changes items itself.
 * `cross`: planner (not scheduled: nobody is there to approve) and discussion chats get the
 * cross-project tools (DISP-55). `cwd`: the session checkout, where attach_image may take files from (DISP-74).
 * `editItems`: the project lets agents change item titles and descriptions (DISP-93).
 * `neighbours`: the projects work sessions and scheduled runs may also file items into (DISP-126).
 * `githubCheck`: a planner that reads GitHub's findings and files items for them itself (DISP-258).
 * `run`: a scheduled run of a run kind (DISP-296): it also reads GitHub, merges bot PRs and writes a report.
 * `phase`: an orchestrator that builds a phase of a plan (DISP-317).
 */
export function dispatchMcp(kind: SessionKind, rpc: Rpc, readFile: (path: string) => Promise<string> = noFiles, list: ListFolder = noFiles, scheduled = false, cross?: { ownKey: string; ask: AskCrossProject }, cwd?: string, editItems = false, neighbours: Neighbour[] = [], githubCheck = false, run = false, phase = false) {
  const crossTools = cross && !scheduled && (kind === 'planner' || kind === 'discuss') ? crossProjectTools(rpc, cross.ownKey, cross.ask) : [];
  if (kind === 'assistant') return createSdkMcpServer({ name: 'dispatch', version: '1.0.0', tools: assistantTools(rpc, readFile, list, cwd, cross?.ask) });
  if (kind === 'orchestrator') return createSdkMcpServer({ name: 'dispatch', version: '1.0.0', tools: orchestratorTools(rpc, editItems, phase) });
  if (kind === 'plan') return createSdkMcpServer({ name: 'dispatch', version: '1.0.0', tools: planTools(rpc, cwd!) });
  if (kind === 'discuss') {
    return createSdkMcpServer({
      name: 'dispatch',
      version: '1.0.0',
      tools: [
        tool('get_item', 'Read one item with its description, comments, source and image list.', { key: z.string().describe('e.g. HC-42') }, call(rpc, 'get_item')),
        viewImage(rpc),
        tool('list_items', 'List open items in this project.', { status: z.array(z.string()).optional(), type: z.enum(['backlog', 'bug']).optional() }, call(rpc, 'list_items')),
        tool(
          'propose_item_update',
          'Suggest a change to an item: its fields and/or a new comment. The owner sees a card with the old and new values and applies it or not; nothing changes until they do. Use it when the owner asks to add or change something on an item. Give only the fields that change. body_md replaces the whole description: start from the current text (get_item) and keep what is still true.',
          {
            key: z.string().describe('Item key, e.g. HC-42'),
            title: z.string().optional(),
            body_md: z.string().optional().describe('The full new description (markdown)'),
            item_type: z.enum(['backlog', 'bug']).optional(),
            status: z.enum(ITEM_STATUSES).optional(),
            importance: z.union([z.number(), z.string()]).optional().describe('1-4 or a label of the project importance scale'),
            effort: z.union([z.number(), z.string()]).nullable().optional().describe('A label of the project effort scale, or null'),
            tags: z.array(z.string()).optional().describe('The full new tag list; reuse existing tags'),
            modules: z.array(z.string()).optional().describe('The full new module list'),
            comment: z.string().optional().describe('A comment to add (markdown), e.g. a design note from this discussion'),
            reason: z.string().optional().describe('One line on why, shown on the card'),
          },
          async (p) => call(rpc, 'propose')({ type: 'item_update', ...p }),
        ),
        ...crossTools,
      ],
    });
  }
  const tools: SdkMcpToolDefinition<any>[] = [
    tool('list_items', 'List open tracker items in this project (key, title, type, status, importance, effort).', {
      status: z.array(z.string()).optional().describe('Filter by status; default: all open statuses (not hold, done or canceled)'),
      type: z.enum(['backlog', 'bug']).optional(),
    }, call(rpc, 'list_items')),
    tool('get_item', 'Read one item with its description, comments, source (retro/report) and image list.', {
      key: z.string().describe('Item key, e.g. HC-42'),
    }, call(rpc, 'get_item')),
    viewImage(rpc),
    tool('add_comment', 'Add a comment to an item.', {
      key: z.string(),
      body: z.string(),
    }, call(rpc, 'add_comment')),
  ];
  if (kind !== 'release') tools.push(attachImage(rpc, cwd));
  if (kind === 'release') {
    tools.push(
      tool('release_items', 'Label these items as released, with the version of this release. Call it only after the release succeeded (the release command exited 0, and the commit and tag are pushed); never after a failure.', {
        keys: z.array(z.string()).min(1).describe('Keys of the done items in this release, e.g. ["HC-3"]'),
      }, call(rpc, 'release_items')),
      createItem(rpc, 'File a new backlog item or bug you found during this release (a follow-up, a leftover, a problem). It is linked to this session.', []),
    );
  } else if (kind === 'work') {
    tools.push(
      tool('add_to_batch', 'Add existing items to this batch: when the owner asks you to also work on them (e.g. "also look at 100"), or, with found: true, when you fix a bug you found. Dispatch then tracks them with this session and closes them when the branch merges.', {
        keys: z.array(z.string()).min(1).describe('Item keys, e.g. ["HC-3"]'),
        found: z.boolean().optional().describe('True when you found the bug yourself; leave it out when the owner asked for the item'),
      }, call(rpc, 'add_to_batch')),
      tool('release_from_batch', 'Give back an item of this batch that you cannot work on (blocked, or not yours to do): it leaves the batch, goes back to the status it had before (normally todo) or the status you give, so another session can take it, and gets your reason as a comment. Not for done items.', {
        key: z.string().describe('Item key, e.g. HC-42'),
        reason: z.string().min(1).describe('Why: the blocker, and what you saw, for the next session'),
        status: z.enum(['backlog', 'todo', 'hold']).optional().describe('Where it goes: hold when it waits for the owner (a decision, a secret), backlog when it waits for something else. Default: the status it had before'),
      }, call(rpc, 'release_from_batch')),
      tool('end_session', 'End this session when your turn ends, because you changed nothing in the repos: done (nothing to change, its items go to review with your last message) or aborted (a blocker: its items go back to their old status with your reason). It then does not wait in the owner\'s review list. If the repos have changes when the turn ends, it goes to review as usual. Release blocked items with their own status first.', {
        outcome: z.enum(['done', 'aborted']),
        reason: z.string().min(1).describe('What you found, or the blocker'),
      }, call(rpc, 'end_session')),
      createItem(rpc, 'File a new backlog item or bug you found. It is linked to this session. To fix it here, add it with add_to_batch (found: true) before you start.', neighbours),
    );
    if (editItems) {
      tools.push(
        tool('update_item', 'Change the title or the description of an item in this project, when your work made them wrong or incomplete. Give only what changes. Status, importance, effort and tags are not yours to change.', {
          key: z.string().describe('Item key, e.g. HC-42'),
          ...textFields(true),
          comment: z.string().optional().describe('A comment to add (markdown): why you changed it'),
        }, call(rpc, 'update_item')),
      );
    }
  } else if (scheduled) {
    tools.push(
      tool('propose_batch', 'Start a batch now (this is a scheduled run: nobody approves it). A batch = one session, one branch, one PR. The answer says whether it started.', {
        title: z.string().describe('Short name for the batch'),
        item_ids: z.array(z.number().int()).describe('Numeric ids (from list_items) of existing items in the batch'),
        new_items: z.array(z.object(itemShape)).default([]).describe('New items to create as part of the batch'),
        prompt: z.string().describe('Extra instructions for the session that will do the work'),
        force_plan: z.boolean().default(false).describe('True if the work needs a written plan, approved by the owner, before code'),
        worker: z.string().optional().describe('Name of the worker to run it on (see "Where work runs" in your instructions)'),
        worker_reason: z.string().optional().describe('One line: why that worker'),
      }, async (p) => call(rpc, 'propose')({ type: 'batch', ...p })),
      tool('update_item', `Change an item now, e.g. to triage it: give only the fields that change, and a comment that says why. You cannot take an item off hold or close it.${editItems ? TEXT_NOTE : ''}`, {
        key: z.string().describe('Item key, e.g. HC-42'),
        ...textFields(editItems),
        item_type: z.enum(['backlog', 'bug']).optional(),
        status: z.enum(['triage', 'backlog', 'todo', 'hold', 'canceled']).optional(),
        importance: z.union([z.number(), z.string()]).optional().describe('1-4 or a label of the project importance scale'),
        effort: z.union([z.number(), z.string()]).nullable().optional().describe('A label of the project effort scale, or null'),
        tags: z.array(z.string()).optional().describe('The full new tag list; reuse existing tags'),
        modules: z.array(z.string()).optional().describe('The full new module list'),
        comment: z.string().optional().describe('A comment to add (markdown): why you changed it'),
      }, call(rpc, 'update_item')),
      createItem(rpc, 'File a new backlog item or bug you found. It is not started unless you put it in a batch.', neighbours),
    );
    if (run) {
      tools.push(
        githubFindings(rpc),
        tool('merge_pr', "Merge a dependency bot's pull request (Dependabot, Renovate) in a repo of this run. Dispatch reads it again and merges only a bot's open, ready pull request whose checks all passed, when this run's settings allow merging; otherwise it refuses and says why. The merge is filed as a done item.", {
          repo: z.string().describe('"owner/name" of the repo'),
          number: z.number().int().describe('Pull request number'),
          reason: z.string().min(1).describe('Why it is safe to merge, e.g. "patch bump of lodash 4.17.20 → 4.17.21, checks pass"'),
        }, call(rpc, 'merge_pr')),
        tool('report_findings', 'Show the owner a report of your findings, as a card in this session: they tick the findings that become items, or a batch. Call it once, with every finding, most severe first.', {
          title: z.string().describe('Short title, e.g. "Security audit of api"'),
          summary_md: z.string().describe('A few lines: what you audited and the main points'),
          findings: z.array(z.object({
            title: z.string().describe('The item title it becomes, max 200 chars'),
            repo: z.string().describe('"owner/name"'),
            severity: z.enum(['critical', 'high', 'medium', 'low']),
            evidence_md: z.string().describe('Where and why: file and line, a short quote, the reasoning'),
            action_md: z.string().describe('What you suggest doing'),
            type: itemShape.type,
            importance: itemShape.importance,
            effort: itemShape.effort,
          })).min(1),
        }, call(rpc, 'report_findings')),
      );
    }
  } else {
    tools.push(
      tool('propose_batch', 'Show the owner a proposed batch as a card they can edit and start. A batch = one session, one branch, one PR.', {
        title: z.string().describe('Short name for the batch'),
        item_ids: z.array(z.number().int()).describe('Numeric ids (from list_items) of existing items in the batch'),
        new_items: z.array(z.object(itemShape)).default([]).describe('New items to create as part of the batch'),
        prompt: z.string().describe('Extra instructions for the session that will do the work'),
        force_plan: z.boolean().default(false).describe('True if the work needs a written plan before code'),
        worker: z.string().optional().describe('Name of the worker to run it on (see "Where work runs" in your instructions)'),
        worker_reason: z.string().optional().describe('One line: why that worker'),
      }, async (p) => call(rpc, 'propose')({ type: 'batch', ...p })),
      tool('propose_items', 'Show the owner a list of new items (e.g. split from a retro) as a card they can edit and create.', {
        source_id: z.number().int().nullable().describe('Source the items come from, if any'),
        items: z.array(z.object(itemShape)).min(1),
      }, async (p) => call(rpc, 'propose')({ type: 'items', ...p })),
    );
    if (githubCheck) {
      tools.push(
        githubFindings(rpc),
        createItem(rpc, 'File a tracker item for a GitHub finding, with your diagnosis and the link to the alert or run in its description. It is not started unless the owner starts it from your batch card.', []),
      );
    }
  }
  tools.push(...crossTools);
  return createSdkMcpServer({ name: 'dispatch', version: '1.0.0', tools });
}
