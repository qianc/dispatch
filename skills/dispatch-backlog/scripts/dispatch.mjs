#!/usr/bin/env node
// Dispatch backlog CLI for Claude Code skills. No dependencies; Node 18+.
//
// Server, first match wins: --url, else DISPATCH_URL (an override for one shell or one run), else
// `url:` in the repo's .dispatch.md, else ~/.config/dispatch/default-url (this machine's default),
// else http://localhost:3000. `config` says which one won, and names a url: it overrides.
// Token: DISPATCH_TOKEN, else ~/.config/dispatch/tokens/<host> (host with ':' as '_', e.g.
// localhost_3000), holding the API token from that server's Settings. Tokens never go in a repo.
// A server from a repo's .dispatch.md gets only its token file, never DISPATCH_TOKEN: a cloned repo
// must not send your token to an address it names. Nor does it get any token over plain http,
// unless the host is this machine: anyone on the network path would read it.
// Project: --project KEY, else DISPATCH_PROJECT, else `project:` in the nearest .dispatch.md
// (searched from the current folder upwards). Run `dispatch.mjs help` for the commands.

import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const OPEN = ['triage', 'backlog', 'todo', 'in_progress', 'in_review'];
const STATUSES = [...OPEN, 'hold', 'done', 'canceled'];
const MANY_RELEASE_ITEMS = 36;

const HELP = `dispatch.mjs <command> [args] [--project KEY]
  A value may be given as --flag=value. Words after -- are text, never flags.

Setup
  init [--project KEY] [--url URL]
                                 check the server and token, list the projects, and write
                                 .dispatch.md at the repo root from the example (never overwrites)

Projects (need a token with the admin scope, used on the server's own machine)
  project create NAME [--key KEY] [--description D] [--importance-scale a,b,c,d]
      [--effort-scale a,b,..] [--plan-first] [--repos R1,R2]
                                 prints the key and link. KEY: picked from the name if not given
  repo add REPO [--branch B] [--check CMD]
                                 REPO: a local git folder (absolute or ~/ path, inside the
                                 worker's LOCAL_REPO_DIRS), or a GitHub repo as owner/name or a
                                 github.com URL (checked on GitHub, its default branch looked up)
  repo edit REPO [--branch B] [--check CMD] [--quick-check CMD] [--setup CMD] [--deploy CMD]
                                 change a repo's settings; an empty value (--check=) clears a command
  repo remove REPO               take a repo out of the project (the folder and GitHub repo stay)
  repo list                      the project's repos

Schedules (planner runs at set times that start batches within their scope; run as you)
  schedule list                  the project's schedules, with ids and next runs
  schedule add NAME --at HH:MM [--days mon,tue,..|0-6] [--scope TEXT | --scope-file F]
      [--max N] [--model M] [--effort E] [--auto-merge off|github|local] [--start now|after]
                                 TIME is the server's local time; days default to every day
  schedule edit ID [--name N] [same fields as add]
  schedule pause ID | schedule resume ID | schedule remove ID

Reading
  config                         where the settings come from, whether the server takes the
                                 token, and the project's conventions
  projects                       all projects
  scales                         the project's importance and effort labels
  list [filters]                 open items (one line each). Filters: --status a,b | --all
                                 --type bug|backlog  --tag t  --module m  --q "words"  --json
  show KEY                       one item in full, with comments, images and sessions
  facets                         tags and modules in use, with counts
  unreleased [--since DATE]      done items without a release label, done since the last release
                                 (for the changelog). The date is DATE (YYYY-MM-DD or ISO), else
                                 it comes from the release labels; with no date, it warns

Writing
  add --title T [--type bug|backlog] [--body TEXT | --body-file F] [--importance N|label]
      [--effort label] [--tags a,b] [--modules a,b] [--status S] [--source ID]
      [--images a.png,b.png]     prints the new key
  update KEY [same fields as add] [--add-tags a,b] [--remove-tags a,b]
                                 [--add-modules a,b] [--remove-modules a,b]
  status S KEY [KEY...]          S: ${STATUSES.join(', ')}
  comment KEY TEXT               (or --body-file F) [--images a.png,b.png]
  attach KEY FILE [FILE...]      add images (PNG, JPEG, GIF, WebP) to an item
  images KEY [--save DIR]        download an item's images; prints the file paths to read
  release VERSION KEY [KEY...]   add the release label (prefix from .dispatch.md) to items
  release VERSION --unreleased [--since DATE]
                                 ...to the items unreleased lists. With no date and more than
                                 ${MANY_RELEASE_ITEMS} items it refuses: pass --since or the keys

Sources (retros, reports)
  source add --title T --kind retro|skill_run|user_report|manual [--body-file F]
             [--reporter R] [--version V] [--skill S]      prints the source id
  source show ID                 the source and its items`;

// ---------- args ----------
// `--` ends the flags; `--k=v` takes any value; a word like "--force is needed" is text, not a flag
const BOOL_FLAGS = new Set(['all', 'json', 'unreleased', 'plan-first']);
const FLAG_RE = /^--([a-z][a-z-]*)(?:=([\s\S]*))?$/;
const argv = process.argv.slice(2);
const flags = {};
const pos = [];
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  const m = FLAG_RE.exec(a);
  if (a === '--') {
    pos.push(...argv.slice(i + 1));
    break;
  } else if (!m) pos.push(a);
  else if (m[2] !== undefined) flags[m[1]] = m[2];
  else if (BOOL_FLAGS.has(m[1]) || argv[i + 1] === undefined || argv[i + 1] === '--' || FLAG_RE.test(argv[i + 1])) flags[m[1]] = true;
  else flags[m[1]] = argv[++i];
}
const list = (v) => (typeof v === 'string' ? v.split(',').map((s) => s.trim()).filter(Boolean) : []);
const die = (msg) => {
  console.error(`dispatch: ${msg}`);
  process.exit(1);
};

// ---------- config ----------
function findConfig(from) {
  let dir = resolve(from);
  for (;;) {
    const f = join(dir, '.dispatch.md');
    if (existsSync(f)) return f;
    const up = dirname(dir);
    if (up === dir) return null;
    dir = up;
  }
}

/** .dispatch.md: `key: value` lines between --- fences, then free-text conventions. */
function readConfig(file) {
  if (!file) return { meta: {}, body: '' };
  const text = readFileSync(file, 'utf8');
  const m = text.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  if (!m) return { meta: {}, body: text };
  const meta = {};
  for (const line of m[1].split(/\r?\n/)) {
    const kv = line.match(/^([A-Za-z_][\w-]*):\s*(.*?)\s*$/);
    if (kv) meta[kv[1]] = configValue(kv[2]);
  }
  return { meta, body: m[2].trim() };
}

/** A frontmatter value: quotes removed; an unquoted value loses a trailing ` # comment`. */
function configValue(raw) {
  const quoted = raw.match(/^(["'])(.*)\1(?:\s+#.*)?$/);
  if (quoted) return quoted[2];
  return raw.replace(/(^|\s+)#.*$/, '');
}

/** The git repo's top folder, else the current folder. */
function repoRoot() {
  try {
    return execFileSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    return process.cwd();
  }
}

const cfgFile = findConfig(process.cwd());
const cfg = readConfig(cfgFile);
// this machine's default server, if it has one (~/.config/dispatch/default-url): no address in any repo
const machineDefault = (() => {
  const f = join(homedir(), '.config', 'dispatch', 'default-url');
  return existsSync(f) ? readFileSync(f, 'utf8').trim() : '';
})();
const trimUrl = (u) => u.replace(/\/+$/, '');
// the first of these that is set wins; DISPATCH_URL is an override for one shell or one run
const SERVER = [
  [flags.url, '--url'],
  [process.env.DISPATCH_URL, 'DISPATCH_URL'],
  [cfg.meta.url, '.dispatch.md'],
  [machineDefault, '~/.config/dispatch/default-url'],
  ['http://localhost:3000', 'default'],
].find(([u]) => typeof u === 'string' && u);
const URL_BASE = trimUrl(SERVER[0]);
// one token file per server, named after its host: ~/.config/dispatch/tokens/localhost_3000
const parsedUrl = (() => {
  try {
    return new URL(URL_BASE);
  } catch {
    return die(`"${URL_BASE}" is not a valid Dispatch URL`);
  }
})();
const host = parsedUrl.host.replace(/:/g, '_');
const loopback = (h) => h === 'localhost' || h === '[::1]' || /^127(\.\d{1,3}){3}$/.test(h);
// a repo's url: over http to another machine: the token would cross the network in clear text
const plainHttpFromRepo = SERVER[1] === '.dispatch.md' && parsedUrl.protocol !== 'https:' && !loopback(parsedUrl.hostname);
const tokenFile = join(homedir(), '.config', 'dispatch', 'tokens', host);
// DISPATCH_TOKEN only for a server you chose (--url, DISPATCH_URL, the machine default), never for a repo's url:
const envTokenIgnored = SERVER[1] === '.dispatch.md' && !!process.env.DISPATCH_TOKEN;
const ENV_TOKEN = SERVER[1] === '.dispatch.md' ? '' : process.env.DISPATCH_TOKEN || '';
const TOKEN = plainHttpFromRepo ? '' : ENV_TOKEN || (existsSync(tokenFile) ? readFileSync(tokenFile, 'utf8').trim() : '');
const PROJECT = (flags.project || process.env.DISPATCH_PROJECT || cfg.meta.project || '').toUpperCase();
const RELEASE_PREFIX = cfg.meta.release_label_prefix || 'rel:';
// when Claude should attach example images: always | when_possible (default) | off
const IMAGES = ['always', 'when_possible', 'off'].includes(cfg.meta.images) ? cfg.meta.images : 'when_possible';

// ---------- http ----------
const auth = () => (TOKEN ? { authorization: `Bearer ${TOKEN}` } : {});

/**
 * fetch() against the server, without following redirects: Dispatch never redirects its API, so
 * a redirect means something in front of it (usually a sign-in proxy) answered instead.
 * Throws an Error with a plain message when the server cannot be reached or redirects.
 */
async function send(url, init = {}) {
  let res;
  try {
    res = await fetch(url, { ...init, redirect: 'manual' });
  } catch (e) {
    throw new Error(`cannot reach Dispatch at ${URL_BASE} (${e.cause?.code ?? e.message}). Is it running? Set DISPATCH_URL if it is elsewhere.`);
  }
  if (res.status >= 300 && res.status < 400) {
    const to = res.headers.get('location');
    const where = to ? new URL(to, url).host : 'another page';
    throw new Error(
      `redirected to ${where}: a login proxy is in front of the API at ${URL_BASE}. Is the token valid for this host? ` +
        `Tokens are per server; this one is read from ${ENV_TOKEN ? 'DISPATCH_TOKEN' : tokenFile}.`,
    );
  }
  return res;
}

async function api(method, path, body) {
  let res;
  try {
    res = await send(`${URL_BASE}/api${path}`, {
      method,
      headers: { ...auth(), ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
  } catch (e) {
    die(e.message);
  }
  const data = await res.json().catch(() => null);
  if (res.status === 401 && plainHttpFromRepo) die(`not signed in to ${URL_BASE}: no token is sent over plain http to a url: from .dispatch.md. Use https there, or choose this server with --url or DISPATCH_URL.`);
  if (res.status === 401) die(`not signed in to ${URL_BASE}: make a token in Dispatch → Settings → Tokens (scope "tracker") and put it in ${tokenFile} (chmod 600)${SERVER[1] === '.dispatch.md' ? '' : ', or set DISPATCH_TOKEN'}.`);
  if (res.status === 403 && data?.error) die(`${method} ${path}: ${data.error}`);
  if (!res.ok) die(`${method} ${path}: ${data?.error ?? res.statusText}`);
  return data;
}

/** One cheap call to see whether the server takes the token: valid, rejected (why) or missing. */
async function checkToken() {
  if (!TOKEN) return { state: 'missing' };
  try {
    const res = await send(`${URL_BASE}/api/projects`, { headers: auth(), signal: AbortSignal.timeout(8000) });
    if (res.ok) return { state: 'valid' };
    if (res.status === 401 || res.status === 403) return { state: 'rejected', why: `the server answered ${res.status}` };
    return { state: 'unknown', why: `the server answered ${res.status}` };
  } catch (e) {
    return e.message.startsWith('redirected') ? { state: 'rejected', why: e.message } : { state: 'unknown', why: e.message };
  }
}

/** Upload image files to an item (optionally to one of its comments), signed "claude". */
async function attach(itemId, files, commentId) {
  const out = [];
  for (const f of files) {
    if (!existsSync(f)) die(`no such file: ${f}`);
    const q = new URLSearchParams({ name: basename(f), author: 'claude' });
    if (commentId) q.set('comment_id', String(commentId));
    let res;
    try {
      res = await send(`${URL_BASE}/api/items/${itemId}/images?${q}`, {
        method: 'POST',
        headers: { ...auth(), 'content-type': 'application/octet-stream' },
        body: readFileSync(f),
      });
    } catch (e) {
      die(e.message);
    }
    const data = await res.json().catch(() => null);
    if (!res.ok) die(`${basename(f)}: ${data?.error ?? res.statusText}`);
    out.push(data);
  }
  return out;
}

const needProject = () => PROJECT || die('no project: add `project: KEY` to .dispatch.md in the repo, or pass --project KEY.');
let projectCache;
const project = async () => (projectCache ??= await api('GET', `/projects/${needProject()}`));
/** An item in full (project, comments, sessions) by its key, e.g. HC-42. */
async function item(key) {
  const it = await api('GET', `/items/by-key/${encodeURIComponent(String(key).toUpperCase())}`);
  return api('GET', `/items/${it.id}`);
}

/** Importance: 1-4 or a label of the project's scale. Effort: a label (or index) of its scale. */
async function scaled(field, value) {
  if (value === undefined || value === true) return undefined;
  const p = await project();
  const scale = field === 'importance' ? p.importance_scale : p.effort_scale;
  if (field === 'effort' && ['-', 'none', ''].includes(String(value).toLowerCase())) return null;
  const byLabel = scale.findIndex((l) => l.toLowerCase() === String(value).toLowerCase());
  if (byLabel >= 0) return field === 'importance' ? byLabel + 1 : byLabel;
  const n = Number(value);
  if (field === 'importance' && Number.isInteger(n) && n >= 1 && n <= 4) return n;
  if (field === 'effort' && Number.isInteger(n) && n >= 0 && n < scale.length) return n;
  die(`${field} "${value}" is not on the project's scale: ${scale.join(', ')}`);
}

function bodyFrom() {
  if (typeof flags['body-file'] === 'string') return readFileSync(flags['body-file'], 'utf8');
  if (typeof flags.body === 'string') return flags.body;
  return undefined;
}

async function fields() {
  const out = {};
  if (typeof flags.title === 'string') out.title = flags.title;
  if (typeof flags.type === 'string') out.type = flags.type === 'bug' ? 'bug' : 'backlog';
  const body = bodyFrom();
  if (body !== undefined) out.body_md = body;
  const imp = await scaled('importance', flags.importance);
  if (imp !== undefined) out.importance = imp;
  const eff = await scaled('effort', flags.effort);
  if (eff !== undefined) out.effort = eff;
  if (typeof flags.tags === 'string') out.labels = list(flags.tags);
  if (typeof flags.modules === 'string') out.modules = list(flags.modules);
  if (typeof flags.status === 'string') {
    if (!STATUSES.includes(flags.status)) die(`status must be one of ${STATUSES.join(', ')}`);
    out.status = flags.status;
  }
  if (typeof flags.source === 'string') out.source_id = Number(flags.source);
  return out;
}

function line(it, p) {
  const eff = it.effort === null ? '' : ` ${p.effort_scale[it.effort] ?? it.effort}`;
  const meta = [...it.modules.map((m) => `[${m}]`), ...it.labels.map((t) => `#${t}`)].join(' ');
  return `${it.key.padEnd(8)} ${it.status.padEnd(11)} ${p.importance_scale[it.importance - 1]}${eff}${it.type === 'bug' ? ' bug' : ''}  ${it.title}${meta ? `  ${meta}` : ''}`;
}

// ---------- releases ----------
// The rule of src/shared/release.ts. This script stands alone, so it has its own copy: keep the two in step.
const RELEASE_LABEL_RE = /^\S*[^\sA-Za-z0-9.]v?\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/;

function parseVersion(s) {
  const m = s.trim().match(/^(v?)(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/);
  return m && { nums: [Number(m[2]), Number(m[3]), Number(m[4])], pre: m[5] ?? null };
}

function compareVersions(a, b) {
  const pa = parseVersion(a), pb = parseVersion(b);
  if (!pa || !pb) return (pa ? 1 : 0) - (pb ? 1 : 0);
  for (let i = 0; i < 3; i++) if (pa.nums[i] !== pb.nums[i]) return pa.nums[i] - pb.nums[i];
  if (pa.pre === pb.pre) return 0;
  if (pa.pre === null) return 1;
  if (pb.pre === null) return -1;
  return comparePre(pa.pre, pb.pre);
}

function comparePre(a, b) {
  const pa = a.split('.'), pb = b.split('.');
  for (let i = 0; i < Math.min(pa.length, pb.length); i++) {
    const x = pa[i], y = pb[i];
    if (x === y) continue;
    const nx = /^\d+$/.test(x), ny = /^\d+$/.test(y);
    if (nx && ny) return Number(x) - Number(y) || (x < y ? -1 : 1);
    if (nx !== ny) return nx ? -1 : 1;
    return x < y ? -1 : 1;
  }
  return pa.length - pb.length;
}

const releaseVersions = (i) => i.labels.filter((l) => l.startsWith(RELEASE_PREFIX)).map((l) => l.slice(RELEASE_PREFIX.length));

/** The last release in the labels and its date (see lastLabelDate): the highest version, dated by its first item labelled. */
function lastLabelled(items, labelling) {
  const others = labelling ? items.filter((i) => !releaseVersions(i).some((v) => compareVersions(v, labelling) === 0)) : items;
  const version = others.flatMap(releaseVersions).filter(parseVersion).reduce((best, v) => (best === null || compareVersions(v, best) > 0 ? v : best), null);
  if (version === null) return null;
  const dates = others.filter((i) => releaseVersions(i).some((v) => compareVersions(v, version) === 0)).map((i) => i.updated_at);
  return { version, date: dates.reduce((a, b) => (Date.parse(b) < Date.parse(a) ? b : a)) };
}

/**
 * Done items in no release of any line, done since --since, else since the last release in the labels.
 * `from` names that bound and `older` counts the items it leaves out; with no bound, `date` is null.
 */
async function unreleasedItems(labelling) {
  if (flags.since === true) die('--since needs a date: YYYY-MM-DD or an ISO date and time.');
  // ISO only: Date.parse reads "1" as 2001, and that would bound nothing
  if (flags.since !== undefined && !(/^\d{4}-\d{2}-\d{2}(T.+)?$/.test(flags.since) && !Number.isNaN(Date.parse(flags.since)))) {
    die(`--since "${flags.since}" is not a date. Use YYYY-MM-DD or an ISO date and time.`);
  }
  const p = await project();
  const all = await api('GET', `/projects/${p.key}/items`);
  const last = flags.since ? null : lastLabelled(all, labelling);
  const date = flags.since ?? last?.date ?? null;
  const unlabelled = all.filter((i) => i.status === 'done' && !i.labels.some((l) => l.startsWith(RELEASE_PREFIX) || RELEASE_LABEL_RE.test(l)));
  const from = date ? Date.parse(date) : NaN;
  const items = unlabelled.filter((i) => Number.isNaN(from) || !i.done_at || Date.parse(i.done_at) >= from);
  return { p, items, date, from: flags.since ?? last?.version ?? null, older: unlabelled.length - items.length };
}

const leftOut = (n) => `left out ${n} older done item${n === 1 ? '' : 's'} with no label`;

// ---------- repos ----------
const repoLine = (r) => `${r.kind === 'hosted' ? `${r.github_name} (hosted)` : r.local_path ? `local: ${r.local_path}` : `${r.github_owner}/${r.github_name}`}  [${r.default_branch}]${r.check_command ? `  check: ${r.check_command}` : ''}`;
// a local folder is this machine's: ~ is this user's home
const expandHome = (r) => r.replace(/^~(?=$|\/)/, homedir());
const repoAdded = (r) => `${r.already ? 'already there' : 'added'}: ${repoLine(r)}${r.note ? `\n  note: ${r.note}` : ''}`;

/** A project's repo by owner/name, GitHub URL, name, or local folder (this machine's or a worker's copy). */
function findRepo(p, target) {
  const path = resolve(expandHome(target)).replace(/\/+$/, '');
  const gh = target.trim().match(/^(?:(?:https?:\/\/)?(?:www\.)?github\.com[/:]|git@github\.com:)?([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/);
  const low = (x) => String(x ?? '').toLowerCase();
  const repo = p.repos.find((r) => r.local_path
    ? [r.local_path, ...(r.placements ?? []).map((x) => x.local_path)].includes(path) || low(r.github_name) === low(target)
    : (gh && low(r.github_owner) === low(gh[1]) && low(r.github_name) === low(gh[2])) || low(r.github_name) === low(target));
  if (!repo) die(`${target} is not a repo of ${p.key}. Its repos:\n${p.repos.map(repoLine).join('\n') || '(none)'}`);
  return repo;
}

// ---------- schedules ----------
const DAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
const scheduleLine = (sc) => `#${sc.id}  ${sc.name}  ${sc.at_time} ${sc.days.length === 7 ? 'daily' : sc.days.map((d) => DAYS[d]).join(',')}  ${sc.enabled ? 'on' : 'paused'}` +
  `  max ${sc.max_batches}${sc.next_run ? `  next: ${sc.next_run}` : ''}${sc.owner ? `  (${sc.owner})` : ''}${sc.scope_md ? `\n  scope: ${sc.scope_md.replace(/\s+/g, ' ')}` : ''}`;

/** The schedule fields in the flags; run options are merged into `options` (a schedule's own, when editing). */
function scheduleBody(body, options) {
  if (typeof flags.at === 'string') body.at_time = flags.at;
  if (typeof flags.days === 'string') {
    body.days = list(flags.days).map((d) => {
      const n = /^\d$/.test(d) ? Number(d) : DAYS.indexOf(d.slice(0, 3).toLowerCase());
      if (n < 0 || n > 6) die(`--days: "${d}" is not a weekday (mon..sun, or 0 = Sunday .. 6)`);
      return n;
    });
  }
  if (typeof flags['scope-file'] === 'string') body.scope_md = readFileSync(flags['scope-file'], 'utf8');
  else if (typeof flags.scope === 'string') body.scope_md = flags.scope;
  if (typeof flags.max === 'string') body.max_batches = Number(flags.max);
  const opts = {};
  for (const [flag, field] of [['model', 'model'], ['effort', 'effort'], ['auto-merge', 'auto_merge'], ['start', 'start']]) {
    if (typeof flags[flag] === 'string') opts[field] = flags[flag];
  }
  if (Object.keys(opts).length) body.options = { ...options, ...opts };
  return body;
}

// ---------- commands ----------
const [cmd, ...rest] = pos;
switch (cmd) {
  case undefined:
  case 'help':
    console.log(HELP);
    break;

  case 'config': {
    const from = SERVER[1] === 'default' ? 'default' : `from ${SERVER[1]}`;
    // a repo's url: that loses to --url or DISPATCH_URL is easy to miss, so name it
    const repoUrl = cfg.meta.url ? trimUrl(cfg.meta.url) : '';
    const beaten = repoUrl && SERVER[1] !== '.dispatch.md' && repoUrl !== URL_BASE ? `, overrides url: ${repoUrl} in .dispatch.md` : '';
    console.log(`server:   ${URL_BASE} (${from}${beaten})`);
    const tokenFrom = ENV_TOKEN ? 'from DISPATCH_TOKEN' : tokenFile;
    const t = await checkToken();
    if (plainHttpFromRepo) console.log(`token:    not sent: the url: from .dispatch.md is plain http to another machine (use https, or --url / DISPATCH_URL)`);
    else if (t.state === 'missing') console.log(`token:    missing (expected in ${tokenFile})`);
    else console.log(`token:    ${t.state === 'unknown' ? 'not checked' : t.state} (${tokenFrom})${t.why ? `: ${t.why}` : ''}`);
    if (envTokenIgnored) console.log(`          DISPATCH_TOKEN is ignored: the server comes from .dispatch.md, so only ${tokenFile} is used`);
    console.log(`config:   ${cfgFile ?? '(no .dispatch.md found)'}`);
    console.log(`project:  ${PROJECT || '(none)'}`);
    for (const [k, v] of Object.entries(cfg.meta)) if (!['project', 'url', 'images'].includes(k)) console.log(`${(k + ':').padEnd(10)}${v}`);
    console.log(`images:   ${IMAGES}${cfg.meta.images ? '' : ' (default)'}`);
    if (cfg.body) console.log(`\n--- project conventions ---\n${cfg.body}`);
    break;
  }

  case 'init': {
    const root = repoRoot();
    const target = join(root, '.dispatch.md');
    if (existsSync(target)) die(`${target} already exists; edit it instead (init never overwrites it).`);
    const projects = await api('GET', '/projects');
    console.log(`server:   ${URL_BASE}`);
    console.log(`projects:`);
    for (const p of projects) console.log(`  ${p.key.padEnd(6)} ${p.name}`);
    if (!projects.length) console.log('  (none)');
    const norm = (s) => String(s).toLowerCase().replace(/[^a-z0-9]/g, '');
    const folder = basename(root);
    const match = projects.find((p) => norm(p.key) === norm(folder) || norm(p.name) === norm(folder));
    const create = 'Make one with: dispatch project create NAME --repos .. (or in the Dispatch app), then run init again.';
    if (typeof flags.project !== 'string') {
      die(match
        ? `project ${match.key} matches the folder name "${folder}". If that is the one, run: dispatch init --project ${match.key}`
        : `no project matches the folder name "${folder}". Pick one above and run: dispatch init --project KEY. ${create}`);
    }
    const chosen = projects.find((p) => p.key === PROJECT);
    if (!chosen) die(`there is no project ${PROJECT} on ${URL_BASE}. ${create}`);

    let text = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'dispatch.example.md'), 'utf8');
    text = text.replace(/^project: .*$/m, `project: ${chosen.key}`);
    if (typeof flags.url === 'string') text = text.replace(/^# url: .*\n(?:#\s+#.*\n)*/m, `url: ${URL_BASE}\n`);
    writeFileSync(target, text);
    console.log(`\nwrote ${target} for ${chosen.key} (${chosen.name})`);

    const todo = [];
    const t = await checkToken();
    if (t.state === 'missing') todo.push(`token: none for this server. Make one in Dispatch → Settings → Tokens (scope "tracker") and save it in ${tokenFile} (chmod 600).`);
    if (t.state === 'rejected') todo.push(`token: rejected by ${URL_BASE} (${t.why}). Tokens are per server: make one on this server and save it in ${tokenFile}.`);
    if (!existsSync(join(root, 'CHANGELOG.md'))) todo.push('changelog: there is no CHANGELOG.md. Change or remove `changelog:` and the Changelog section (e.g. if releases use GitHub\'s generated notes).');
    todo.push('conventions: the text after the frontmatter is the example\'s (modules, tags, images, changelog). Rewrite it for this repo.');
    const siblings = (() => {
      try {
        return readdirSync(dirname(root)).map((d) => join(dirname(root), d, '.dispatch.md')).filter((f) => f !== target && existsSync(f));
      } catch {
        return [];
      }
    })();
    if (siblings.length) todo.push(`house style: sibling repos have their own files; read them first:\n    ${siblings.join('\n    ')}`);
    console.log(`\nstill to do:\n${todo.map((x) => `- ${x}`).join('\n')}`);
    break;
  }

  case 'project': {
    if (rest[0] !== 'create') die('project create NAME [...]');
    const name = rest.slice(1).join(' ').trim() || (typeof flags.name === 'string' ? flags.name : '');
    if (!name) die('project create needs a name');
    const body = { name };
    if (typeof flags.key === 'string') body.key = flags.key.toUpperCase();
    if (typeof flags.description === 'string') body.description = flags.description;
    if (typeof flags['importance-scale'] === 'string') body.importance_scale = list(flags['importance-scale']);
    if (typeof flags['effort-scale'] === 'string') body.effort_scale = list(flags['effort-scale']);
    if (flags['plan-first']) body.default_force_plan = true;
    const p = await api('POST', '/projects', body);
    console.log(`${p.key}  ${p.name}  ${URL_BASE}/p/${p.key}`);
    // a repo that fails stops here with its error; the project and the repos before it stay
    for (const r of list(flags.repos)) console.log(repoAdded(await api('POST', `/projects/${p.key}/repos`, { repo: expandHome(r) })));
    break;
  }

  case 'repo': {
    const [sub, target] = rest;
    const p = await project();
    if (sub === 'list') {
      for (const r of p.repos) console.log(repoLine(r));
      if (!p.repos.length) console.log(`(${p.key} has no repos)`);
    } else if (sub === 'add') {
      if (!target) die('repo add REPO [--branch B] [--check CMD]');
      const body = { repo: expandHome(target) };
      if (typeof flags.branch === 'string') body.default_branch = flags.branch;
      if (typeof flags.check === 'string') body.check_command = flags.check;
      console.log(repoAdded(await api('POST', `/projects/${p.key}/repos`, body)));
    } else if (sub === 'remove') {
      if (!target) die('repo remove REPO');
      const repo = findRepo(p, target);
      await api('DELETE', `/repos/${repo.id}`);
      console.log(`removed ${repoLine(repo)} from ${p.key}`);
    } else if (sub === 'edit') {
      if (!target) die('repo edit REPO [--branch B] [--check CMD] [--quick-check CMD] [--setup CMD] [--deploy CMD]');
      const repo = findRepo(p, target);
      const body = {};
      if (typeof flags.branch === 'string') body.default_branch = flags.branch;
      for (const [flag, field] of [['check', 'check_command'], ['quick-check', 'quick_check_command'], ['setup', 'setup_command'], ['deploy', 'deploy_command']]) {
        if (typeof flags[flag] === 'string') body[field] = flags[flag].trim() || null;
      }
      if (!Object.keys(body).length) die('repo edit: nothing to change (--branch, --check, --quick-check, --setup, --deploy)');
      const r = await api('PATCH', `/repos/${repo.id}`, body);
      console.log(`changed: ${repoLine(r)}${r.setup_command ? `\n  setup: ${r.setup_command}` : ''}${r.deploy_command ? `\n  deploy: ${r.deploy_command}` : ''}`);
    } else die('repo add|edit|remove|list');
    break;
  }

  case 'schedule': {
    const [sub, id] = rest;
    const p = await project();
    if (sub === 'list') {
      const all = await api('GET', `/projects/${p.key}/schedules`);
      for (const sc of all) console.log(scheduleLine(sc));
      if (!all.length) console.log(`(${p.key} has no schedules)`);
      else console.log(`times are the server's (${all[0].time_zone})`);
      break;
    }
    if (sub === 'add') {
      const name = rest.slice(1).join(' ').trim() || (typeof flags.name === 'string' ? flags.name : '');
      if (!name || typeof flags.at !== 'string') die('schedule add NAME --at HH:MM [...]');
      console.log(`added: ${scheduleLine(await api('POST', `/projects/${p.key}/schedules`, scheduleBody({ name }, {})))}`);
      break;
    }
    if (!['edit', 'pause', 'resume', 'remove'].includes(sub)) die('schedule list|add|edit|pause|resume|remove');
    if (!/^\d+$/.test(id ?? '')) die(`schedule ${sub} ID (ids from schedule list)`);
    const sc = (await api('GET', `/projects/${p.key}/schedules`)).find((x) => x.id === Number(id));
    if (!sc) die(`${p.key} has no schedule ${id}; see schedule list`);
    if (sub === 'remove') {
      await api('DELETE', `/schedules/${sc.id}`);
      console.log(`removed: ${scheduleLine(sc)}`);
      break;
    }
    const body = sub === 'edit' ? scheduleBody(typeof flags.name === 'string' ? { name: flags.name } : {}, sc.options) : { enabled: sub === 'resume' };
    if (!Object.keys(body).length) die('schedule edit: nothing to change');
    console.log(`changed: ${scheduleLine(await api('PATCH', `/schedules/${sc.id}`, body))}`);
    break;
  }

  case 'projects':
    for (const p of await api('GET', '/projects')) console.log(`${p.key.padEnd(6)} ${p.name}  (${p.counts?.backlog ?? 0} backlog, ${p.counts?.bugs ?? 0} bugs)`);
    break;

  case 'scales': {
    const p = await project();
    console.log(`importance (1-4): ${p.importance_scale.map((l, i) => `${i + 1}=${l}`).join(', ')}`);
    console.log(`effort: ${p.effort_scale.join(', ')}`);
    console.log(`statuses: ${STATUSES.join(', ')}`);
    break;
  }

  case 'list': {
    const p = await project();
    const statuses = flags.all ? null : typeof flags.status === 'string' ? list(flags.status) : OPEN;
    const qs = new URLSearchParams();
    if (statuses) qs.set('status', statuses.join(','));
    if (typeof flags.type === 'string') qs.set('type', flags.type === 'bug' ? 'bug' : 'backlog');
    let items = await api('GET', `/projects/${p.key}/items?${qs}`);
    const low = (xs) => xs.map((x) => x.toLowerCase());
    if (typeof flags.tag === 'string') items = items.filter((i) => low(i.labels).includes(flags.tag.toLowerCase()));
    if (typeof flags.module === 'string') items = items.filter((i) => low(i.modules).includes(flags.module.toLowerCase()));
    if (typeof flags.q === 'string') {
      const words = flags.q.toLowerCase().split(/\s+/).filter(Boolean);
      items = items.filter((i) => words.every((w) => [i.key, i.title, i.body_md, ...i.labels, ...i.modules].join(' ').toLowerCase().includes(w)));
    }
    items.sort((a, b) => STATUSES.indexOf(a.status) - STATUSES.indexOf(b.status) || b.importance - a.importance || a.number - b.number);
    if (flags.json) console.log(JSON.stringify(items, null, 2));
    else {
      for (const it of items) console.log(line(it, p));
      console.log(`(${items.length} item${items.length === 1 ? '' : 's'})`);
    }
    break;
  }

  case 'show': {
    const it = await item(rest[0] ?? die('show KEY'));
    const p = it.project;
    console.log(line(it, p));
    if (it.source) console.log(`source #${it.source.id}: ${it.source.title}${it.source.version_tag ? ` (${it.source.version_tag})` : ''}`);
    console.log(`\n${it.body_md || '(no description)'}`);
    const imgs = (cid) => it.images.filter((i) => i.comment_id === cid).map((i) => `  [image ${i.id}] ${i.name} (${i.author})`);
    if (imgs(null).length) console.log(`\nimages (download with: images ${it.key}):\n${imgs(null).join('\n')}`);
    for (const c of it.comments) console.log(`\n— ${c.author}, ${c.created_at}\n${c.body_md}${imgs(c.id).length ? `\n${imgs(c.id).join('\n')}` : ''}`);
    for (const s of it.sessions) console.log(`\nsession #${s.id} ${s.status}: ${s.title}`);
    break;
  }

  case 'facets': {
    const p = await project();
    const f = await api('GET', `/projects/${p.key}/facets`);
    console.log(`modules: ${f.modules.map((m) => `${m.name} (${m.count})`).join(', ') || '-'}`);
    console.log(`tags:    ${f.tags.map((t) => `${t.name} (${t.count})`).join(', ') || '-'}`);
    break;
  }

  case 'unreleased': {
    const { p, items, date, from, older } = await unreleasedItems();
    if (!date && items.length) console.error(`dispatch: warning: no date bound applied, because no ${RELEASE_PREFIX} label dates a last release. These are all done items with no release label, and many can be in earlier releases. Pass --since DATE to bound them.`);
    if (flags.json) console.log(JSON.stringify(items, null, 2));
    else {
      for (const it of items) console.log(line(it, p));
      const bound = date ? `, done since ${from === date ? date : `${from} (${date})`}${older ? `; ${leftOut(older)}` : ''}` : '';
      console.log(`(${items.length} done item${items.length === 1 ? '' : 's'} not in a release yet${bound})`);
    }
    break;
  }

  case 'add': {
    const p = await project();
    const body = await fields();
    if (!body.title) die('add needs --title');
    const it = await api('POST', `/projects/${p.key}/items`, body);
    if (typeof flags.images === 'string') await attach(it.id, list(flags.images));
    console.log(it.key);
    break;
  }

  case 'update': {
    const it = await item(rest[0] ?? die('update KEY ...'));
    projectCache = it.project;
    const patch = await fields();
    const edit = (cur, add, remove) => {
      const lower = list(remove).map((x) => x.toLowerCase());
      const kept = cur.filter((x) => !lower.includes(x.toLowerCase()));
      for (const a of list(add)) if (!kept.some((x) => x.toLowerCase() === a.toLowerCase())) kept.push(a);
      return kept;
    };
    if (flags['add-tags'] || flags['remove-tags']) patch.labels = edit(patch.labels ?? it.labels, flags['add-tags'], flags['remove-tags']);
    if (flags['add-modules'] || flags['remove-modules']) patch.modules = edit(patch.modules ?? it.modules, flags['add-modules'], flags['remove-modules']);
    if (!Object.keys(patch).length) die('nothing to update');
    const up = await api('PATCH', `/items/${it.id}`, patch);
    console.log(line(up, it.project));
    break;
  }

  case 'status': {
    const [s, ...keys] = rest;
    if (!STATUSES.includes(s) || !keys.length) die(`status S KEY [KEY...], S one of ${STATUSES.join(', ')}`);
    for (const k of keys) {
      const it = await item(k);
      const up = await api('PATCH', `/items/${it.id}`, { status: s });
      console.log(line(up, it.project));
    }
    break;
  }

  case 'comment': {
    const it = await item(rest[0] ?? die('comment KEY TEXT'));
    const text = bodyFrom() ?? rest.slice(1).join(' ');
    if (!text.trim()) die('comment needs text');
    const c = await api('POST', `/items/${it.id}/comments`, { body_md: text, author: 'claude' });
    if (typeof flags.images === 'string') await attach(it.id, list(flags.images), c.id);
    console.log(`commented on ${it.key}`);
    break;
  }

  case 'attach': {
    const [key, ...files] = rest;
    if (!key || !files.length) die('attach KEY FILE [FILE...]');
    const it = await item(key);
    for (const img of await attach(it.id, files)) console.log(`${it.key}: image ${img.id} ${img.name}`);
    break;
  }

  case 'images': {
    const it = await item(rest[0] ?? die('images KEY [--save DIR]'));
    if (!it.images.length) {
      console.log(`${it.key} has no images`);
      break;
    }
    const dir = typeof flags.save === 'string' ? flags.save : join(tmpdir(), 'dispatch-images', it.key);
    mkdirSync(dir, { recursive: true });
    for (const img of it.images) {
      const res = await send(`${URL_BASE}${img.url}`, { headers: auth() }).catch((e) => die(e.message));
      if (!res.ok) die(`image ${img.id}: ${res.statusText}`);
      const file = join(dir, `${img.id}-${img.name.replace(/[^\w.-]+/g, '_')}`);
      writeFileSync(file, Buffer.from(await res.arrayBuffer()));
      console.log(`${file}${img.comment_id ? `  (on comment ${img.comment_id})` : ''}`);
    }
    break;
  }

  case 'release': {
    const [version, ...keys] = rest;
    if (!version) die('release VERSION KEY... | --unreleased');
    const label = `${RELEASE_PREFIX}${version}`;
    let targets;
    let older = 0;
    if (flags.unreleased) {
      const found = await unreleasedItems(version);
      if (!found.date && found.items.length > MANY_RELEASE_ITEMS) {
        die(`${found.items.length} done items have no release label and no ${RELEASE_PREFIX} label dates a last release, so all of them would be labelled. Pass --since DATE (the date of the last release) or the keys of the items.`);
      }
      targets = found.items;
      older = found.older;
    } else {
      if (!keys.length) die('release VERSION KEY... | --unreleased');
      targets = await Promise.all(keys.map(item));
    }
    for (const it of targets) {
      if (!it.labels.includes(label)) await api('PATCH', `/items/${it.id}`, { labels: [...it.labels, label] });
      console.log(`${it.key} → ${label}`);
    }
    if (!targets.length) console.log('nothing to release');
    if (older) console.log(`(${leftOut(older)}: done before the last release)`);
    break;
  }

  case 'source': {
    const [sub, id] = rest;
    if (sub === 'add') {
      const p = await project();
      if (typeof flags.title !== 'string') die('source add needs --title');
      const s = await api('POST', `/projects/${p.key}/sources`, {
        kind: typeof flags.kind === 'string' ? flags.kind : 'manual',
        title: flags.title,
        body_md: bodyFrom() ?? '',
        reporter: typeof flags.reporter === 'string' ? flags.reporter : null,
        version_tag: typeof flags.version === 'string' ? flags.version : null,
        skill_name: typeof flags.skill === 'string' ? flags.skill : null,
      });
      console.log(s.id);
    } else if (sub === 'show') {
      const s = await api('GET', `/sources/${id ?? die('source show ID')}`);
      console.log(`source #${s.id} ${s.kind}: ${s.title}`);
      console.log([s.reporter, s.version_tag, s.skill_name].filter(Boolean).join(' · '));
      for (const it of s.items) console.log(line(it, s.project));
    } else die('source add|show');
    break;
  }

  default:
    die(`unknown command "${cmd}". Run: dispatch.mjs help`);
}
