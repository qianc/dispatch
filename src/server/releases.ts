// Releases: which connected worker can release which of a project's repos (from the releases
// in each worker's own config), and labelling the items a release holds.
import { compareVersions, highestLabelVersion, isReleaseDate, labelDate, lastLabelDate, MANY_RELEASE_ITEMS, maxVersion, parseVersion, proposeChannelVersion, unreleased } from '../shared/release.ts';
import type { Item, Project, ReleaseCapability, ReleaseChannel, Repo } from '../shared/types.ts';
import type { Store } from './store.ts';
import type { WorkerHub } from './workerHub.ts';
import type { Workers } from './workers.ts';

export interface ReleaseOption {
  worker_id: number;
  worker: string;
  repo_id: number;
  /** owner/name, or the folder name of a local repo */
  repo: string;
  cap_repo: string;
  label_prefix: string;
  command: string | null;
  notes: string | null;
  /** the release line's tags and version file (DISP-309); null: vX.Y.Z tags and VERSION */
  tag_prefix: string | null;
  version_file: string | null;
  /** release channels (DISP-279); empty: one release line */
  channels: ReleaseChannel[];
}

const trimSlash = (s: string) => s.replace(/\/+$/, '');

/** Does a worker's capability name this repo? owner/name, a local path on that worker, or a repo name unique in the project. */
export function matchesRepo(cap: ReleaseCapability, repo: Repo, workerId: number, projectRepos: Repo[]): boolean {
  if (repo.kind === 'hosted') return false;
  const want = cap.repo.trim();
  if (repo.kind === 'local') {
    // that worker's own copy (DISP-45)
    const copy = repo.placements ? repo.placements.find((p) => p.worker_id === workerId)?.local_path : repo.worker_id === workerId ? repo.local_path : null;
    if (!copy) return false;
    if (want.startsWith('/')) return trimSlash(copy) === trimSlash(want);
  } else if (want.toLowerCase() === `${repo.github_owner}/${repo.github_name}`.toLowerCase()) return true;
  if (want.includes('/')) return false;
  const same = projectRepos.filter((r) => r.kind !== 'hosted' && r.github_name.toLowerCase() === want.toLowerCase());
  return same.length === 1 && same[0].id === repo.id;
}

export function releaseOptions(deps: { store: Store; hub: WorkerHub; workers: Workers }, project: Project, owner?: string): ReleaseOption[] {
  const repos = deps.store.repos(project.id);
  const out: ReleaseOption[] = [];
  for (const workerId of deps.hub.connectedIds()) {
    const worker = deps.workers.get(workerId);
    if (!worker || worker.revoked_at) continue;
    // only workers of whoever releases (DISP-63)
    if (owner !== undefined && worker.owner !== owner) continue;
    for (const cap of deps.hub.facts(workerId)?.releases ?? []) {
      for (const repo of repos) {
        if (!matchesRepo(cap, repo, workerId, repos)) continue;
        // one repo can have several release lines (server and skill), told apart by their label prefix
        if (out.some((o) => o.worker_id === workerId && o.repo_id === repo.id && o.label_prefix === cap.label_prefix)) continue;
        out.push({
          worker_id: workerId, worker: worker.name, repo_id: repo.id,
          repo: repo.kind === 'local' ? repo.github_name : `${repo.github_owner}/${repo.github_name}`,
          cap_repo: cap.repo, label_prefix: cap.label_prefix, command: cap.command, notes: cap.notes,
          tag_prefix: cap.tag_prefix ?? null, version_file: cap.version_file ?? null, channels: cap.channels ?? [],
        });
      }
    }
  }
  return out;
}

/** The items to label when no keys are given: unreleased since `since`, else since the last release in the labels. With no date, only a short list. */
function unreleasedTargets(all: Item[], prefix: string, version: string, since?: string): Item[] {
  if (since !== undefined && !isReleaseDate(since)) throw new Error(`since "${since}" is not a date. Use YYYY-MM-DD or an ISO date and time.`);
  const date = since ?? lastLabelDate(all, prefix, version);
  const targets = unreleased(all, prefix, date);
  if (!date && targets.length > MANY_RELEASE_ITEMS) {
    throw new Error(`${targets.length} done items have no release label and no ${prefix} label dates a last release, so all of them would be labelled. Pass since (the date of the last release) or the keys of the items.`);
  }
  return targets;
}

/** Add <prefix><version> to these items (default: the done items since the last release, see unreleasedTargets). Returns the items released. */
export function labelReleased(store: Store, projectId: number, prefix: string, version: string, items?: Item[], emit?: (it: Item) => void, since?: string): Item[] {
  const tag = `${prefix}${version}`;
  const targets = items?.length ? items : unreleasedTargets(store.items(projectId), prefix, version, since);
  for (const it of targets) {
    if (it.labels.includes(tag)) continue;
    const up = store.updateItem(it.id, { labels: [...it.labels, tag] });
    emit?.(up);
  }
  return targets;
}

type Release = { version: string; from: 'tag' | 'file' | 'label'; date: string | null };
type Commit = { sha: string; date: string; subject: string };

export interface ReleaseProposal {
  /** the newest version of any kind, which a new one must be above; date: when that release was made, null when it cannot be found */
  last: Release | null;
  /** the release the items start after: the newest that labelled items, so not a pre-release tag or VERSION (DISP-278) */
  since: Release | null;
  proposed: string;
  bump: 'minor' | 'patch' | 'first' | 'release' | 'pre';
  items: Pick<Item, 'id' | 'key' | 'type' | 'title'>[];
  /** done items with no label that are not in this release */
  older: number;
  label_prefix: string;
  command: string | null;
  notes: string | null;
  /** a release on a channel (DISP-279): which, the commit it packages, and the commits of the default branch it may package instead */
  channel: ReleaseChannel | null;
  commit: string | null;
  commits: Commit[];
  warning?: string;
}

const refused = (message: string) => Object.assign(new Error(message), { status: 400 });

/** Items a release of this repo can hold: not released yet, and not merged only into other repos of the project. */
export function releasable(store: Store, projectId: number, all: Item[], opt: Pick<ReleaseOption, 'repo_id' | 'label_prefix'>, since?: string | null): Item[] {
  const merged = store.mergedRepos(projectId);
  return unreleased(all, opt.label_prefix, since).filter((i) => merged.get(i.id)?.includes(opt.repo_id) ?? true);
}

/** What a worker says about a repo's last version. Older workers send only tag and file. */
interface FoundVersion {
  tag: string | null;
  tag_date?: string | null;
  file: string | null;
  file_date?: string | null;
  /** the version in the VERSION file has a tag on the worker */
  file_tagged?: boolean;
  fetch_error?: string | null;
  /** every version tag on the default branch, with its commit; and that branch's commit */
  tags?: { name: string; commit: string; date: string }[];
  head?: string;
}

/** The newest of these releases, with the first date any of them has. */
function newest(list: Release[]): Release | null {
  const v = maxVersion(list.map((r) => r.version));
  if (!v) return null;
  const same = list.filter((r) => compareVersions(r.version, v) === 0);
  return { version: v, from: same[0].from, date: same.map((r) => r.date).find(Boolean) ?? null };
}

/**
 * The last release (newest of the repo's version tag, its VERSION file and the project's release
 * labels, so a version already used is never proposed again), the next version, and the items
 * done since the newest release that labelled items. On a channel (DISP-279, DISP-280): the commit it
 * packages and the items whose work is in that package.
 */
export async function releaseProposal(deps: { store: Store; hub: WorkerHub }, project: Project, opt: ReleaseOption, pick: { channel?: string; commit?: string } = {}): Promise<ReleaseProposal> {
  const repo = deps.store.repo(opt.repo_id)!;
  const all = deps.store.items(project.id);
  const channel = opt.channels.length ? (pick.channel ? opt.channels.find((c) => c.name === pick.channel) : opt.channels.find((c) => c.default) ?? opt.channels[0]) : null;
  if (pick.channel && !channel) throw refused(`${opt.repo} has no release channel "${pick.channel}"`);
  let found: FoundVersion = { tag: null, file: null };
  const warnings: string[] = [];
  try {
    const res = await deps.hub.cmd<Partial<FoundVersion>>(opt.worker_id, {
      c: 'release_version', repo, ...(opt.tag_prefix ? { tag_prefix: opt.tag_prefix } : {}), ...(opt.version_file ? { version_file: opt.version_file } : {}),
    }, 60_000);
    found = { ...res, tag: res?.tag ?? null, file: res?.file ?? null };
  } catch (e) {
    if (channel) throw new Error(`Could not read the version tags of ${opt.repo} on ${opt.worker}: ${(e as Error).message}`);
    warnings.push(`Could not read the version tags of ${opt.repo} on ${opt.worker}: ${(e as Error).message}`);
  }
  if (found.fetch_error) warnings.push(`Could not fetch the tags of ${opt.repo} on ${opt.worker}, so they can be behind the repo: ${found.fetch_error}`);
  const plain = (v: string) => !parseVersion(v)?.pre;
  const seen: Release[] = [];
  if (found.tag) seen.push({ version: found.tag, from: 'tag', date: found.tag_date ?? null });
  const plainTag = maxVersion((found.tags ?? []).map((t) => t.name).filter(plain));
  if (plainTag) seen.push({ version: plainTag, from: 'tag', date: found.tags!.find((t) => t.name === plainTag)!.date });
  if (found.file) seen.push({ version: found.file, from: 'file', date: found.file_date ?? null });
  const label = highestLabelVersion(all, opt.label_prefix);
  if (label) seen.push({ version: label, from: 'label', date: labelDate(all, opt.label_prefix, label) });
  const last = newest(seen);
  // a pre-release tag or VERSION (a Bleeding edge build) labelled no items: they start at the newest release that did (DISP-278)
  const since = newest(seen.filter((r) => r.from === 'label' || plain(r.version)));
  if (isBest(found.file, last) && found.file_tagged === false) warnings.push(`The ${opt.version_file ?? 'VERSION'} file says ${found.file}, but ${opt.worker} has no tag for it.`);
  const unlabelled = releasable(deps.store, project.id, all, opt);
  let items: Item[];
  let commit: string | null = null;
  let commits: Commit[] = [];
  if (!channel) {
    if (since && !since.date) warnings.push(`Could not find the date of ${since.version}, so this list holds every done item with no release label.`);
    items = releasable(deps.store, project.id, all, opt, since?.date);
  } else {
    if (!found.tags || !found.head) throw new Error(`${opt.worker} is too old for release channels: update it.`);
    // the previous plain release's commit bounds both channels; its newest pre-release after it is the default commit of the next
    const tags = found.tags.filter((t) => !plainTag || compareVersions(t.name, plainTag) > 0);
    const from = found.tags.find((t) => t.name === plainTag)?.commit ?? null;
    const lead = maxVersion(tags.map((t) => t.name));
    const upTo = channel.pre ? found.head : tags.find((t) => t.name === lead)?.commit ?? found.head;
    const shas = deps.store.mergedShas(project.id, opt.repo_id);
    const range = await deps.hub.cmd<{ commits: Commit[]; keys: string[] | null }>(opt.worker_id, {
      c: 'release_range', repo, from, list_to: upTo, to: (!channel.pre && pick.commit) || upTo,
      items: unlabelled.map((i) => ({ key: i.key, shas: shas.get(i.id) ?? [] })),
    }, 60_000);
    // no keys: `to` is not listed, or there are no commits since the previous release
    if (!range.keys && !channel.pre && pick.commit) throw refused(`${pick.commit} is not a commit of ${repo.default_branch} after ${plainTag ?? 'the start'} and up to ${upTo.slice(0, 10)}`);
    const keys = new Set(range.keys ?? []);
    items = unlabelled.filter((i) => keys.has(i.key));
    commits = channel.pre ? [] : range.commits;
    commit = channel.pre ? found.head : range.commits.find((c) => c.sha.startsWith(pick.commit || upTo))?.sha ?? upTo;
  }
  const next = proposeChannelVersion(last?.version ?? null, channel?.pre ?? null, items);
  return {
    last, since, proposed: next.version, bump: next.bump,
    items: items.map((i) => ({ id: i.id, key: i.key, type: i.type, title: i.title })),
    older: unlabelled.length - items.length,
    label_prefix: opt.label_prefix, command: channel?.command ?? opt.command, notes: opt.notes,
    channel: channel ?? null, commit, commits,
    ...(warnings.length ? { warning: warnings.join(' ') } : {}),
  };
}

const isBest = (v: string | null, best: Release | null) => !!v && !!best && compareVersions(v, best.version) === 0;
