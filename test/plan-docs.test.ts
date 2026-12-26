// DISP-317: the text of a plan's documents, and which paths they may have.
import { describe, expect, it, vi } from 'vitest';
import type { Plan, PlanPhase } from '../src/shared/types.ts';
import { docPathProblem, docsFolder, mainDocument, partDocument, type DocPart } from '../src/shared/planDocs.ts';

const phase = (position: number, title: string, extra: Partial<PlanPhase> = {}): PlanPhase => ({
  id: 10 + position, plan_id: 1, position, title, goal: '', outline_md: '', done_when: '', status: 'outline', dropped_reason: null, notes: [], item_ids: [], items: [], orchestration_id: null, start_when_merged: false, start_note: null, next_up: false, ended: null, handover: null, looked: [], ...extra,
});
const plan = (phases: PlanPhase[]): Plan => ({
  id: 1, session_id: 5, title: 'Shared sign-in', summary_md: 'One account for all apps.', project_keys: ['APP', 'API'], main_repo_id: 1, state: 'draft', version: 1, phases, documents: [], removal: null, can_edit: true,
} as unknown as Plan);
const part = (extra: Partial<DocPart> = {}): DocPart => ({ repo: 'acme/app', main: true, folder: 'docs/plans/2026-03-14-shared-sign-in', body_md: '## Why\n\nTwo accounts are one too many.', pages: [], ...extra });

describe('the main document', () => {
  const doc = mainDocument(plan([
    phase(1, 'Sign-in service', { goal: 'One service.', outline_md: '- tokens', done_when: 'A user signs in.', status: 'ready' }),
    phase(2, 'Move both apps', { notes: [{ id: 1, text: 'Keep the old cookie', author: 'agent', done: false, created_at: '' }, { id: 2, text: 'Answered', author: 'owner', done: true, created_at: '' }] }),
    phase(3, 'Old path', { status: 'dropped', dropped_reason: 'nobody uses it' }),
  ]), [part({ pages: [{ name: 'sign-in', title: 'Sign-in screen', path: 'pages/sign-in.html' }] }), part({ repo: 'acme/api', main: false })]);

  it('has the body, the pages, and then the phase list below the line that says who keeps it', () => {
    const at = (t: string) => { expect(doc).toContain(t); return doc.indexOf(t); };
    const order = ['# Shared sign-in', 'One account for all apps.', 'Two accounts are one too many.', '[Sign-in screen](pages/sign-in.html)', 'acme/api', '## Phases', 'Dispatch keeps this list', '### 1. Sign-in service', 'One service.', '- tokens', 'A user signs in.', '### 2. Move both apps', 'Keep the old cookie', '### 3. Old path (dropped)', 'nobody uses it'].map(at);
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(doc).not.toContain('Answered');
  });

  it('says of a phase that is done what it left, each part only when there is something', () => {
    const left = (handover: PlanPhase['handover'], status: PlanPhase['status'] = 'done') => mainDocument(plan([phase(1, 'One', { goal: 'One service.', status, handover })]), [part()]);
    const all = left({ built: 'The service', differs: 'No tables', next: 'Use the token', left: 'The second app' });
    const order = ['### 1. One (done)', 'One service.', '**What was built:** The service', '**What differs from the plan:** No tables', '**What the next phase must know:** Use the token', '**Left undone:** The second app'].map((t) => { expect(all).toContain(t); return all.indexOf(t); });
    expect(order).toEqual([...order].sort((a, b) => a - b));
    const some = left({ built: 'The service', differs: '', next: '', left: '' });
    expect(some).toContain('**What was built:**');
    for (const t of ['What differs', 'must know', 'Left undone']) expect(some).not.toContain(t);
    // without a handover as before; and one that is not done yet says nothing of it
    expect(left(null)).not.toContain('What was built');
    expect(left({ built: 'x', differs: '', next: '', left: 'y' }, 'running')).toBe(left(null, 'running'));
  });

  it('is the same for a phase that starts: that alone makes no new document', () => {
    const at = (status: PlanPhase['status']) => mainDocument(plan([phase(1, 'One', { status })]), [part()]);
    expect(at('ready')).toBe(at('outline'));
    expect(at('running')).toBe(at('outline'));
    expect(at('done')).not.toBe(at('outline'));
  });
});

it('a part has its body, its pages and the address of the main plan', () => {
  const doc = partDocument(plan([phase(1, 'One')]), { key: 'API', name: 'The API' }, part({ repo: 'acme/api', main: false, pages: [{ name: 'flow', title: 'Flow', path: 'flow.html' }] }), 'https://github.com/acme/app/blob/main/docs/x/README.md');
  for (const t of ['# Shared sign-in: The API', '[the main plan](https://github.com/acme/app/blob/main/docs/x/README.md)', 'Two accounts are one too many.', '[Flow](flow.html)']) expect(doc).toContain(t);
  expect(doc).not.toContain('## Phases');
  // an address in Dispatch's own words is no link
  expect(partDocument(plan([]), { key: 'API', name: 'The API' }, part(), 'app: docs/x/README.md')).toContain('`app: docs/x/README.md`');
});

it('a title or a page name cannot break the document', () => {
  const doc = mainDocument({ ...plan([phase(1, 'One\n# Two')]), title: 'A\n# B' }, [part({ pages: [{ name: 'x', title: 'a](http://example.com) [b', path: 'a b.html' }] })]);
  expect(doc.split('\n').filter((l) => l.startsWith('# '))).toEqual(['# A # B']);
  expect(doc).toContain('[a\\](http://example.com) \\[b](<a b.html>)');
});

it('the default folder', () => {
  const day = new Date(2026, 2, 4, 10);
  expect(docsFolder(day, 'Shared sign-in: è, 2nd try!')).toBe('docs/plans/2026-03-04-shared-sign-in-e-2nd-try');
  expect(docsFolder(day, '???')).toBe('docs/plans/2026-03-04-plan');
  expect(docsFolder(day, `${'-'.repeat(50_000)}x`)).toBe('docs/plans/2026-03-04-x');
  expect(docPathProblem(docsFolder(day, 'x'.repeat(500)))).toBeNull();
});

// DISP-325: a plan made at 00:31 was filed under the day before
it.each([['Europe/Stockholm', '2026-12-26'], ['UTC', '2026-12-25'], ['America/New_York', '2026-12-25']])('the default folder has the date of the server\'s time zone: %s', (zone, date) => {
  vi.stubEnv('TZ', zone);
  try {
    expect(docsFolder(new Date('2026-12-25T23:31:00Z'), 'Late')).toBe(`docs/plans/${date}-late`);
  } finally {
    vi.unstubAllEnvs();
  }
});

describe('a path', () => {
  it.each(['README.md', 'pages/sign-in.html', '.docs/plan.md', 'a.git/x', 'Översikt/första sidan.md'])('%s is fine', (p) => expect(docPathProblem(p)).toBeNull());
  it.each(['', '.', '..', './a', '../x', 'a/..', '/x', 'a/', 'a//b', '.git', '.git/x', 'a/.Git/x', 'a\\b', 'C:\\x', 'a\0b', 'a\nb', ' a', 'a ', 'a/ b', 'x'.repeat(256), `${'a/'.repeat(300)}b`])('%j is not', (p) => expect(docPathProblem(p)).toMatch(/path/));
});
