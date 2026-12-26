// A plan's documents (DISP-317): their text, made from the record in Dispatch, and their paths.
// Pure: the server writes what comes out of here to a branch, and the app shows it before that.
import type { Plan } from './types.ts';

/** A repo's documents: the body the agent wrote, and the approved pages that go with it. */
export interface DocPart {
  repo: string;
  /** the plan itself; the others have their own part of it */
  main: boolean;
  folder: string;
  body_md: string;
  pages: { name: string; title: string; path: string }[];
}

/** The document in the folder; GitHub shows this one when the folder is opened. */
export const DOC_FILE = 'README.md';

/**
 * Why a path that came from an agent may not be used for a document, or null: relative to the repo or
 * the plan's folder, never above it, and no part that is git's own.
 */
export function docPathProblem(path: string): string | null {
  const bad = (why: string) => `The path ${JSON.stringify(path.slice(0, 120))} ${why}.`;
  if (!path) return bad('is empty');
  if (path.length > 500) return bad('is too long');
  if (/[\\\u0000-\u001f\u007f]/.test(path)) return bad('has a character that a path may not have');
  if (path.startsWith('/')) return bad('must be relative');
  for (const part of path.split('/')) {
    if (!part) return bad('has an empty part');
    if (part === '.' || part === '..') return bad('must not have . or .. in it');
    if (part.toLowerCase() === '.git') return bad('is in git\'s own folder');
    if (part !== part.trim()) return bad('has a part that starts or ends with a space');
    if (part.length > 200) return bad('has a part that is too long');
  }
  return null;
}

/** Where a plan's documents go when the repo's instructions say nothing else, with the date in the server's time zone (DISP-325). */
export function docsFolder(at: Date, title: string): string {
  const slug = title.toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 50).replace(/-$/, '');
  const two = (n: number) => String(n).padStart(2, '0');
  return `docs/plans/${at.getFullYear()}-${two(at.getMonth() + 1)}-${two(at.getDate())}-${slug || 'plan'}`;
}

const line = (s: string) => s.replace(/\s+/g, ' ').trim();
const linkTo = (text: string, url: string) => `[${line(text).replace(/[\\[\]]/g, '\\$&')}](${/[\s()<>]/.test(url) ? `<${url.replace(/[<>]/g, encodeURIComponent)}>` : url})`;
/** Blocks with an empty line between them; empty ones are left out. */
const blocks = (parts: string[]) => `${parts.map((p) => p.trim()).filter(Boolean).join('\n\n')}\n`;

const pageList = (part: DocPart) => (part.pages.length ? `## Pages\n\n${part.pages.map((p) => `- ${linkTo(p.title, p.path)}`).join('\n')}` : '');

/**
 * What stands above every document that Dispatch writes. It is not in the text that tells whether a document
 * is behind the plan: those that were written before it was there would all be behind for this alone.
 */
export const withWarning = (text: string) => `> Dispatch writes this whole file again each time the plan's documents are updated. Change the plan in Dispatch, not this file: a change made here stops the next update until the plan's owner decides about it.\n\n${text}`;

/** The repo's own document of the plan: the body, the pages, the other parts, and the phases as Dispatch has them. */
export function mainDocument(plan: Plan, parts: DocPart[]): string {
  const main = parts.find((p) => p.main)!;
  const others = parts.filter((p) => !p.main);
  return blocks([
    `# ${line(plan.title)}`,
    plan.summary_md,
    main.body_md,
    pageList(main),
    others.length ? `## Parts in other repos\n\n${others.map((p) => `- ${line(p.repo)}: \`${p.folder}/${DOC_FILE}\``).join('\n')}` : '',
    '## Phases',
    '> Dispatch keeps this list. A change made here is lost the next time the plan is finished.',
    ...plan.phases.flatMap((p) => {
      // only what an ended phase says: a phase that starts must not make a new document
      const ended = p.status === 'done' || p.status === 'dropped' ? ` (${p.status})` : '';
      const notes = p.notes.filter((n) => !n.done);
      const left = p.status === 'done' ? p.handover : null;
      return [
        `### ${p.position}. ${line(p.title)}${ended}`,
        p.dropped_reason ? `Dropped: ${line(p.dropped_reason)}` : '',
        p.goal,
        p.outline_md,
        p.done_when ? `**Done when:** ${p.done_when}` : '',
        left?.built ? `**What was built:** ${left.built}` : '',
        left?.differs ? `**What differs from the plan:** ${left.differs}` : '',
        left?.next ? `**What the next phase must know:** ${left.next}` : '',
        left?.left ? `**Left undone:** ${left.left}` : '',
        notes.length ? `**Notes for this phase:**\n\n${notes.map((n) => `- ${line(n.text)}`).join('\n')}` : '',
      ];
    }),
  ]);
}

/** Another repo's part of the plan. `mainAddress`: where the plan itself is, a URL or in words. */
export function partDocument(plan: Plan, project: { key: string; name: string }, part: DocPart, mainAddress: string): string {
  return blocks([
    `# ${line(plan.title)}: ${line(project.name)}`,
    `This is the part of this repo. ${/^https?:\/\//.test(mainAddress) ? `See ${linkTo('the main plan', mainAddress)}` : `The main plan is in \`${line(mainAddress)}\``} for the reasons and the phases.`,
    part.body_md,
    pageList(part),
  ]);
}
