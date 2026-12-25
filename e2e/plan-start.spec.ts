// DISP-317: a phase starts once the plan's documents are merged, and the next one is in Needs you when it is done.
import { writeFileSync } from 'node:fs';
import { expect, test } from './fixtures.ts';
import { git, mergeDocuments, planRepos, proposedPlan, signIn, startPlan, tooSmall } from './plan-seed.ts';
import { shot } from './shots.ts';

test('start a phase, stop it, mark it done, and hear of the next one until Later', async ({ page }) => {
  test.setTimeout(90_000);
  page.on('dialog', (d) => void d.accept());
  await signIn(page);
  await planRepos(page, { STA: 'Shop', STB: 'Admin' });
  const plan = await proposedPlan(page, await startPlan(page, ['STA', 'STB']));
  const sheet = page.getByRole('dialog', { name: 'Finish plan' });
  await sheet.getByRole('button', { name: 'Create', exact: true }).click();
  await expect(sheet.getByText('Everything is made')).toBeVisible();
  await sheet.getByRole('button', { name: 'Close' }).last().click();

  // the documents come first
  await expect(page.getByText("Merge the plan's documents first:")).toBeVisible();
  await expect(page.getByRole('button', { name: 'Start phase 1' })).toHaveCount(0);
  await shot(page, 'phase-documents-first');
  await mergeDocuments(page, plan.id);
  await page.getByRole('button', { name: 'Start phase 1' }).click();

  const form = page.getByRole('dialog', { name: 'Start phase 1' });
  await expect(form.getByLabel('Title')).toHaveValue('Sign-in service');
  await expect(form.getByLabel('Goal')).toHaveValue(/^Phase 1 of 3 of the plan "Shared sign-in": Sign-in service[^]*STA-1 Sign-in page[^]*sta: docs\/plans\//);
  await shot(page, 'phase-start');
  await form.getByRole('button', { name: 'Start planning' }).click();
  await expect(page).toHaveURL(/\/s\/\d+$/);
  await expect(page.getByRole('region', { name: 'Orchestration' }).getByText('Plan ready to approve')).toBeVisible();
  const orchestration = Number(page.url().split('/').at(-1));
  await shot(page, 'phase-orchestration');
  await page.getByRole('link', { name: 'Phase 1 of the plan Shared sign-in' }).click();
  await expect(page.getByText('1 of 3 · running')).toBeVisible();
  await expect(page.getByRole('link', { name: 'Open its orchestration' })).toBeVisible();
  await shot(page, 'phase-running');

  // stopped: it can start again, and nobody has to say so
  expect((await page.request.post(`/api/orchestrations/${orchestration}/stop`, { data: {} })).ok()).toBe(true);
  await expect(page.getByText('1 of 3 · ready to start')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Start phase 1' })).toBeVisible();

  // its items are done, with or without Dispatch
  for (const key of ['STA', 'STB']) {
    for (const i of await (await page.request.get(`/api/projects/${key}/items`)).json() as { id: number }[]) await page.request.patch(`/api/items/${i.id}`, { data: { status: 'done' } });
  }
  await expect(page.getByText('All its items are done.')).toBeVisible();
  await shot(page, 'phase-ended');
  expect(await tooSmall(page)).toEqual([]);
  await page.getByRole('button', { name: 'Mark phase done' }).click();
  await expect(page.getByText('2 of 3 · ready to start')).toBeVisible();
  // its documents do not say that it is done: the start of the next one tells
  await page.getByRole('button', { name: 'Start phase 2' }).click();
  await expect(page.getByRole('dialog', { name: 'Start phase 2' })).toContainText('The documents in local/sta do not say what the plan says now.');
  await shot(page, 'phase-start-behind');
  await page.getByRole('dialog').getByRole('button', { name: 'Close' }).click();

  await page.getByRole('link', { name: 'Inbox' }).click();
  await expect(page.getByText('Phase 2 is ready to start: Move both apps')).toBeVisible();
  await shot(page, 'inbox-next-phase');
  for (const b of [page.getByRole('main').getByRole('link', { name: 'Open the plan' }), page.getByRole('button', { name: 'Later' })]) expect((await b.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  await page.getByRole('button', { name: 'Later' }).click();
  await expect(page.getByText('Phase 2 is ready to start: Move both apps')).toHaveCount(0);
  await page.reload();
  await expect(page.getByRole('heading', { name: 'Inbox' })).toBeVisible();
  await expect(page.getByText('Phase 2 is ready to start: Move both apps')).toHaveCount(0);
  await page.goto(plan.path);
  await expect(page.getByRole('button', { name: 'Start phase 2' })).toBeVisible();
});

test('Create and start waits for the documents, and starts by itself once they are merged', async ({ page }) => {
  test.setTimeout(60_000);
  await signIn(page);
  const [dir] = await planRepos(page, { STC: 'Shop' });
  // the repo keeps its docs out of git: the plan says that its documents are there anyway
  writeFileSync(`${dir}/.gitignore`, 'docs/\n');
  git(dir, 'add', '.');
  git(dir, 'commit', '--quiet', '-m', 'ignore');
  const { repos } = await (await page.request.get('/api/projects/STC')).json() as { repos: { id: number }[] };
  // the check of this repo is red: the documents do not merge by themselves
  expect((await page.request.patch(`/api/repos/${repos[0].id}`, { data: { check_command: 'echo "the check is red"; exit 1' } })).ok()).toBe(true);
  const plan = await proposedPlan(page, await startPlan(page, ['STC']));
  const sheet = page.getByRole('dialog', { name: 'Finish plan' });
  await sheet.getByRole('button', { name: 'Create and start phase 1' }).click();
  await expect(sheet.getByText('Everything is made')).toBeVisible();
  await expect(sheet.getByText(/^This repo ignores docs\/plans\/.*; the documents are added anyway\.$/)).toBeVisible();
  await shot(page, 'finish-made-ignored');
  await sheet.getByRole('button', { name: 'Close' }).last().click();
  await expect(page.getByText('It starts by itself once this is merged:')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Do not start by itself' })).toBeVisible();
  await shot(page, 'phase-waits');
  expect(await tooSmall(page)).toEqual([]);

  // the owner repairs it, and merges by hand
  await page.request.patch(`/api/repos/${repos[0].id}`, { data: { check_command: null } });
  await mergeDocuments(page, plan.id);
  await expect(page.getByText('1 of 3 · running')).toBeVisible();
  expect(git(dir, 'ls-tree', '-r', '--name-only', 'main')).toContain('docs/plans/');
  await page.getByRole('link', { name: 'Open its orchestration' }).click();
  await expect(page.getByRole('region', { name: 'Orchestration' }).getByText('(fake) STC work')).toBeVisible();
});
