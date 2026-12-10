// Release versions: parsing, the proposed next version, and which items a release holds.
// Shared by the server and the web app.
import type { Item } from './types.ts';

/** v1.2.3, 1.2.3, 1.2.3-rc.1: what a release version may look like. */
export const VERSION_RE = /^v?\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/;

export interface ParsedVersion { v: boolean; nums: [number, number, number]; pre: string | null }

export function parseVersion(s: string): ParsedVersion | null {
  const m = s.trim().match(/^(v?)(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/);
  if (!m) return null;
  return { v: m[1] === 'v', nums: [Number(m[2]), Number(m[3]), Number(m[4])], pre: m[5] ?? null };
}

/** Numeric, field by field; a pre-release sorts before its release (semver order, DISP-215). Unparsable sorts lowest. */
export function compareVersions(a: string, b: string): number {
  const pa = parseVersion(a), pb = parseVersion(b);
  if (!pa || !pb) return (pa ? 1 : 0) - (pb ? 1 : 0);
  for (let i = 0; i < 3; i++) if (pa.nums[i] !== pb.nums[i]) return pa.nums[i] - pb.nums[i];
  if (pa.pre === pb.pre) return 0;
  if (pa.pre === null) return 1;
  if (pb.pre === null) return -1;
  return comparePre(pa.pre, pb.pre);
}

/** Semver pre-release order: dot by dot, numbers as numbers and below words, fewer parts first when equal so far. */
function comparePre(a: string, b: string): number {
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

export function maxVersion(list: (string | null | undefined)[]): string | null {
  let best: string | null = null;
  for (const s of list) if (s && parseVersion(s) && (best === null || compareVersions(s, best) > 0)) best = s.trim();
  return best;
}

export function bump(version: string, part: 'minor' | 'patch'): string {
  const p = parseVersion(version);
  if (!p) throw new Error(`Not a version: ${version}`);
  const [major, minor, patch] = p.nums;
  const next = part === 'minor' ? `${major}.${minor + 1}.0` : `${major}.${minor}.${patch + 1}`;
  return `${p.v ? 'v' : ''}${next}`;
}

/** Trim, and add the leading v when the last release had one and the input does not. */
export function normalizeVersion(input: string, last: string | null): string {
  const s = input.trim();
  return last?.startsWith('v') && /^\d/.test(s) ? `v${s}` : s;
}

/** A release that would label more items than this asks the owner first. */
export const MANY_RELEASE_ITEMS = 36;

/** rel:v1.2.3, convert:0.3.0: a label that says a release of some line holds the item. A `-` or `_` before the version is part of a tag name (electron-33.0.1), not a release. */
const RELEASE_LABEL_RE = /^\S*[^\sA-Za-z0-9._-]v?\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/;

/** Done items not in a release of this line or of another; with `since`, only those done from that moment on. */
export function unreleased(items: Item[], prefix: string, since?: string | null): Item[] {
  const from = since ? Date.parse(since) : NaN;
  return items.filter((i) => i.status === 'done' && !i.labels.some((l) => l.startsWith(prefix) || RELEASE_LABEL_RE.test(l))
    && (Number.isNaN(from) || !i.done_at || Date.parse(i.done_at) >= from));
}

export function highestLabelVersion(items: Item[], prefix: string): string | null {
  return maxVersion(items.flatMap((i) => i.labels.filter((l) => l.startsWith(prefix)).map((l) => l.slice(prefix.length))));
}

/** When a labelled release was made: labelling is its last step, and a later edit moves only some of its items. */
export function labelDate(items: Item[], prefix: string, version: string): string | null {
  const dates = items.filter((i) => i.labels.some((l) => l.startsWith(prefix) && compareVersions(l.slice(prefix.length), version) === 0)).map((i) => i.updated_at);
  return dates.length ? dates.reduce((a, b) => (Date.parse(b) < Date.parse(a) ? b : a)) : null;
}

/**
 * The date of the last release of this line, from the labels; null when it has no label. With `labelling`, that
 * version does not count: its own date would leave out the rest of its items when labelling it is retried.
 */
export function lastLabelDate(items: Item[], prefix: string, labelling?: string): string | null {
  const others = labelling ? items.filter((i) => !i.labels.some((l) => l.startsWith(prefix) && compareVersions(l.slice(prefix.length), labelling) === 0)) : items;
  const last = highestLabelVersion(others, prefix);
  return last ? labelDate(others, prefix, last) : null;
}

/** A release date given by hand. ISO only: Date.parse reads "1" as 2001, and that would bound nothing. */
export function isReleaseDate(s: string): boolean {
  return /^\d{4}-\d{2}-\d{2}(T.+)?$/.test(s) && !Number.isNaN(Date.parse(s));
}

/** Minor when the release holds backlog work, patch for fixes only; after a pre-release, its release. */
export function proposeVersion(last: string | null, items: Pick<Item, 'type'>[]): { version: string; bump: 'minor' | 'patch' | 'first' | 'release' } {
  if (!last) return { version: 'v0.1.0', bump: 'first' };
  const p = parseVersion(last);
  if (p?.pre) return { version: `${p.v ? 'v' : ''}${p.nums.join('.')}`, bump: 'release' };
  const part = items.some((i) => i.type === 'backlog') ? 'minor' : 'patch';
  return { version: bump(last, part), bump: part };
}

/** Is this a version of a channel (DISP-279)? With `pre`, X.Y.Z-<pre>.N; without, a plain X.Y.Z. */
export function isChannelVersion(version: string, pre: string | null): boolean {
  const p = parseVersion(version);
  return !!p && (pre ? new RegExp(`^${pre}\\.\\d+$`).test(p.pre ?? '') : p.pre === null);
}

/**
 * The next version of a channel after `last` (the newest version of any channel). A plain channel:
 * as proposeVersion, so after X.Y.Z-edge.N it is X.Y.Z. A pre channel: X.Y.Z-<pre>.N+1 after its own
 * pre-release, else .1 of the release that would come next.
 */
export function proposeChannelVersion(last: string | null, pre: string | null, items: Pick<Item, 'type'>[]): { version: string; bump: 'minor' | 'patch' | 'first' | 'release' | 'pre' } {
  if (!pre) return proposeVersion(last, items);
  const p = last ? parseVersion(last) : null;
  const n = p?.pre?.match(new RegExp(`^${pre}\\.(\\d+)$`));
  if (p && n) return { version: `${p.v ? 'v' : ''}${p.nums.join('.')}-${pre}.${Number(n[1]) + 1}`, bump: 'pre' };
  const next = proposeVersion(last, items);
  return { version: `${next.version}-${pre}.1`, bump: next.bump };
}
