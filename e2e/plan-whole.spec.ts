// DISP-317, the whole way on the phone: plan three phases over two projects, finish, merge, build the first one,
// and see that what was said about the last one meanwhile is still there.
import { expect, test } from './fixtures.ts';
import { git, mergeDocuments, planRepos, say, signIn, startPlan, tooSmall } from './plan-seed.ts';
import { shot } from './shots.ts';

test('a plan from the first word to its second phase', async ({ page }) => {
  test.setTimeout(90_000);
  page.on('dialog', (d) => void d.accept());
  await signIn(page);
  const [shop, admin] = await planRepos(page, { WHA: 'Shop', WHB: 'Admin' });

  // the talk: a page, the phases, and a remark about the last one while the first is discussed
  const session = await startPlan(page, ['WHA', 'WHB']);
  await say(page, 'Make a mockup');
  await expect(page.getByText('(fake) I published "Sign in" version 1.')).toBeVisible();
  await say(page, 'Please write the phases down');
  await expect(page.getByText('(fake) The plan has three phases.')).toBeVisible();
  await say(page, 'Put a note on phase 3: The export still reads the old table');
  await expect(page.getByText('(fake)').last()).not.toContainText('three phases');
  const plan = (await (await page.request.get(`/api/sessions/${session}`)).json()).plan as { id: number };
  const phase = (n: number) => page.getByRole('listitem').filter({ has: page.locator('details') }).nth(n - 1);

  await page.getByRole('link', { name: 'Projects' }).click();
  await page.getByRole('link', { name: /Shared sign-in.*Draft · 3 phases/ }).click();
  await expect(phase(3)).toContainText('The export still reads the old table');
  await shot(page, 'whole-draft');

  // Finish: only the button makes something
  await page.getByRole('button', { name: 'Finish plan' }).click();
  await page.getByRole('button', { name: 'See what it makes' }).click();
  expect([git(shop, 'branch', '--list'), git(admin, 'branch', '--list')]).toEqual(['* main', '* main']);
  const sheet = page.getByRole('dialog', { name: 'Finish plan' });
  await sheet.getByRole('button', { name: 'Create', exact: true }).click();
  await expect(sheet.getByText('Everything is made')).toBeVisible();
  await sheet.getByRole('button', { name: 'Close' }).last().click();

  // the documents are merged: the whole plan is in the main repo, its part and nothing else in the other
  await mergeDocuments(page, plan.id);
  await expect(page.getByRole('link', { name: /local\/whb.*merged/ })).toBeVisible();
  const files = (dir: string) => git(dir, 'ls-tree', '-r', '--name-only', 'main').split('\n').filter((f) => f !== 'README.md');
  expect(files(shop).map((f) => f.split('/').slice(3).join('/'))).toEqual(['README.md', 'pages/sign-in.html']);
  expect(files(admin)).toHaveLength(1);
  const main = git(shop, 'show', `main:${files(shop)[0]}`);
  for (const t of ['### 1. Sign-in service', '### 2. Move both apps', '### 3. Remove the old path', 'The export still reads the old table']) expect(main).toContain(t);

  // phase 1, with its items in both projects
  await expect(phase(1)).toContainText('WHA-1Sign-in page');
  await expect(phase(1)).toContainText('WHB-1Check the token');
  await phase(1).getByRole('button', { name: 'Start phase 1' }).click();
  await page.getByRole('dialog', { name: 'Start phase 1' }).getByRole('button', { name: 'Start planning' }).click();
  await expect(page).toHaveURL(/\/s\/\d+$/);
  const work = page.getByRole('region', { name: 'Orchestration' });
  await expect(work.getByText('(fake) WHA work')).toBeVisible();
  await expect(work.getByText('(fake) WHB work')).toBeVisible();

  // it ends with a step skipped: Dispatch says so, and does not call the phase done
  const orchestration = Number(page.url().split('/').at(-1));
  const { steps } = await (await page.request.get(`/api/orchestrations/${orchestration}`)).json() as { steps: { id: number }[] };
  const post = async (path: string, data = {}) => expect((await page.request.post(`/api${path}`, { data })).ok(), path).toBe(true);
  await post(`/orchestration-steps/${steps[1].id}/skip`);
  await post(`/orchestrations/${orchestration}/approve`);
  type Step = { child: { id: number; status: string } | null };
  const child = async () => (await (await page.request.get(`/api/orchestrations/${orchestration}`)).json() as { steps: Step[] }).steps[0].child;
  await expect.poll(async () => (await child())?.status).toMatch(/idle|waiting_input/);
  await post(`/sessions/${(await child())!.id}/finish`, { status: 'completed' });
  await page.goto(`/plans/${plan.id}`);
  await expect(phase(1)).toContainText('the goal is not fully met: step 2 skipped');
  await expect(page.getByText('1 of 3 · running')).toBeVisible();
  await shot(page, 'whole-phase-ended');
  expect(await tooSmall(page)).toEqual([]);
  await phase(1).getByRole('button', { name: 'Mark phase done' }).click();

  // the next one is ready, in Needs you; the last one still has its note
  await expect(page.getByText('2 of 3 · ready to start')).toBeVisible();
  await expect(phase(3)).toContainText('The export still reads the old table');
  await shot(page, 'whole-second-phase');
  await page.getByRole('link', { name: 'Inbox' }).click();
  await page.getByRole('link', { name: /Phase 2 is ready to start: Move both apps/ }).click();
  await expect(phase(2).getByRole('button', { name: 'Start phase 2' })).toBeVisible();
});
