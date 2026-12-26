// Projects with a git repo of their own on this machine, and a planning session over them (DISP-317).
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { expect, type Page } from './fixtures.ts';
import { E2E_REPOS } from './setup.ts';

export const git = (dir: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=e2e', '-c', 'user.email=e2e@example.com', ...args], { cwd: dir }).toString().trim();

export async function signIn(page: Page) {
  await page.goto('/');
  await page.getByLabel('Password').fill('e2e-pass');
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page.getByRole('heading', { name: 'Inbox' })).toBeVisible();
}

/** `projects`: key to name. Each gets a repo named after its key; the answer is where they are. */
export async function planRepos(page: Page, projects: Record<string, string>): Promise<string[]> {
  // the worker is asked about each folder
  await expect.poll(async () => (await (await page.request.get('/api/workers')).json()).workers[0].connected).toBe(true);
  const dirs: string[] = [];
  for (const [key, name] of Object.entries(projects)) {
    const dir = `${E2E_REPOS}/${key.toLowerCase()}`;
    mkdirSync(dir, { recursive: true });
    writeFileSync(`${dir}/README.md`, `# ${name}\n`);
    git(dir, 'init', '--quiet', '-b', 'main');
    // main is checked out here, and Dispatch merges into it
    git(dir, 'config', 'receive.denyCurrentBranch', 'updateInstead');
    git(dir, 'add', '.');
    git(dir, 'commit', '--quiet', '-m', 'init');
    expect((await page.request.post('/api/projects', { data: { key, name } })).ok()).toBe(true);
    expect((await page.request.post(`/api/projects/${key}/repos`, { data: { local_path: dir } })).ok()).toBe(true);
    dirs.push(dir);
  }
  return dirs;
}

/** A planning session over these projects, open on its chat. */
export async function startPlan(page: Page, project_keys: string[]): Promise<number> {
  const { id } = await (await page.request.post('/api/plans', { data: { topic: 'One sign-in for both apps', project_keys } })).json();
  await page.goto(`/s/${id}`);
  await expect(page.getByText('(fake) What should it look like?')).toBeVisible();
  return id;
}

export async function say(page: Page, text: string) {
  await page.getByPlaceholder('Message Claude').fill(text);
  await page.getByRole('button', { name: 'Send' }).click();
}

/** Controls lower than a finger needs, in the page or in an open sheet. */
export const tooSmall = (page: Page) => page.evaluate(() => [...document.querySelectorAll<HTMLElement>('main :is(button, summary, a, label), [role=dialog] .overflow-y-auto :is(button, summary, a, label)')]
  .filter((b) => b.offsetHeight > 0 && b.offsetHeight < 44 && !b.closest('.md')).map((b) => `${b.offsetHeight} ${b.textContent || b.getAttribute('aria-label')}`));

/** The plan that Claude wrote down in this session, with its proposal to finish it; the answer is its page. */
export async function proposedPlan(page: Page, session: number): Promise<{ path: string; id: number }> {
  await say(page, 'Please write the phases down');
  await expect(page.getByText('(fake) The plan has three phases.')).toBeVisible();
  const { id } = (await (await page.request.get(`/api/sessions/${session}`)).json()).plan;
  await page.goto(`/plans/${id}`);
  await page.getByRole('button', { name: 'Finish plan' }).click();
  await page.getByRole('button', { name: 'See what it makes' }).click();
  return { path: `/plans/${id}`, id };
}

/** Merge the plan's documents that are still to review, as their pages do. */
export async function mergeDocuments(page: Page, planId: number) {
  const plan = await (await page.request.get(`/api/plan-records/${planId}`)).json() as { documents: { prs: { id: number; state: string }[] }[] };
  for (const pr of plan.documents.flatMap((d) => d.prs).filter((x) => x.state === 'open')) {
    const r = await page.request.post(`/api/prs/${pr.id}/merge`, { data: { how: 'local', method: 'merge' } });
    expect(await r.json(), await r.text()).toMatchObject({ ok: true });
  }
}

/** Start phase 1 of a finished plan as its form does, with `goal` after its own, and wait for the steps to approve; the answer is its orchestration. */
export async function startPhase(page: Page, planId: number, goal = ''): Promise<number> {
  const plan = await (await page.request.get(`/api/plan-records/${planId}`)).json() as { project_keys: string[]; start: { goal: string }; phases: { id: number; status: string }[] };
  const r = await page.request.post('/api/orchestrations', { data: { phase_id: plan.phases.find((p) => p.status === 'ready')!.id, goal: `${plan.start.goal}${goal && `\n\n${goal}`}`, project_keys: plan.project_keys, max_children: 2, answer_children: true, notify_owner: 'needs_you', cost_limit_usd: null } });
  expect(r.ok(), await r.text()).toBe(true);
  return ((await r.json()) as { session_id: number }).session_id;
}

/** Approve what an orchestration proposes, and complete each batch, until it says that it is done. */
export async function buildPhase(page: Page, orchestration: number) {
  type Orchestration = { phase: string; steps: { state: string; child: { id: number; status: string } | null }[] };
  const now = async () => await (await page.request.get(`/api/orchestrations/${orchestration}`)).json() as Orchestration;
  await expect.poll(async () => (await now()).steps.length, { timeout: 15_000 }).toBeGreaterThan(0);
  expect((await page.request.post(`/api/orchestrations/${orchestration}/approve`, { data: {} })).ok()).toBe(true);
  await expect.poll(async () => {
    const o = await now();
    const child = o.steps.map((x) => x.child).find((c) => c && /^(idle|waiting_input)$/.test(c.status));
    if (child) await page.request.post(`/api/sessions/${child.id}/finish`, { data: { status: 'completed' } });
    return o.phase;
  }, { timeout: 30_000 }).toBe('done');
}

/** All of a proposed plan made and merged, from the open sheet that says what it makes. */
export async function finishPlan(page: Page, planId: number) {
  const sheet = page.getByRole('dialog', { name: 'Finish plan' });
  await sheet.getByRole('button', { name: 'Create', exact: true }).click();
  await expect(sheet.getByText('Everything is made')).toBeVisible();
  await sheet.getByRole('button', { name: 'Close' }).last().click();
  await mergeDocuments(page, planId);
}
