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
