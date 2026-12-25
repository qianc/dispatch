// DISP-317: finish a plan on the phone: the summary, a failure halfway, and Continue. The repos are real ones on this
// machine, so what "nothing is made twice" means is read from git.
import { chmodSync, rmSync, writeFileSync } from 'node:fs';
import { expect, test } from './fixtures.ts';
import { git, planRepos, say, signIn, startPlan, tooSmall } from './plan-seed.ts';
import { shot } from './shots.ts';

const branches = (dir: string) => git(dir, 'for-each-ref', '--format=%(refname:short)', 'refs/heads').split('\n').filter((b) => b !== 'main');

test('Finish shows what it makes, stops where it cannot go on, and Continue makes the rest once', async ({ page }) => {
  test.setTimeout(60_000);
  await signIn(page);
  const [shop, admin] = await planRepos(page, { FNA: 'Shop', FNB: 'Admin' });
  const hook = `${admin}/.git/hooks/pre-commit`;
  writeFileSync(hook, '#!/bin/sh\necho "The docs check is broken today" >&2\nexit 1\n');
  chmodSync(hook, 0o755);
  const id = await startPlan(page, ['FNA', 'FNB']);
  await say(page, 'Make a mockup');
  await expect(page.getByText('(fake) I published "Sign in" version 1.')).toBeVisible();
  await say(page, 'Please write the phases down');
  await expect(page.getByText('(fake) The plan has three phases.')).toBeVisible();

  const plan = `/plans/${(await (await page.request.get(`/api/sessions/${id}`)).json()).plan.id}`;

  // ask for it in the chat; Claude proposes, and nothing is made
  await page.getByRole('button', { name: 'Finish plan' }).click();
  const card = page.getByRole('group', { name: 'Finish plan' });
  await expect(card).toContainText('2 documents, 2 items');
  expect([branches(shop), branches(admin)]).toEqual([[], []]);
  await shot(page, 'chat-finish-ready');
  await page.getByRole('link', { name: 'Inbox' }).click();
  await expect(page.getByText('The plan is ready to finish: look at what it makes, then press Create.')).toBeVisible();
  await shot(page, 'inbox-finish-ready', ['phone']);

  await page.goto(plan);
  await card.getByRole('button', { name: 'See what it makes' }).click();
  const sheet = page.getByRole('dialog', { name: 'Finish plan' });
  await expect(sheet).toContainText('main plan → local/fna · part → local/fnb');
  await expect(sheet).toContainText('2 items, 2 projects');
  await expect(sheet.getByText('Dispatch merges the documents when their checks pass, and then starts the phase.')).toBeVisible();
  await shot(page, 'finish-summary');
  // each document and item opens
  await sheet.locator('summary', { hasText: 'local/fna: main plan' }).click();
  await expect(sheet.getByRole('heading', { name: '3. Remove the old path' })).toBeVisible();
  await sheet.locator('summary', { hasText: 'Check the token' }).click();
  await expect(sheet.getByText('Accept a token of the service.')).toBeVisible();
  // the smallest effort there is, in the project's own word
  await expect(sheet.getByText('Effort XS', { exact: true })).toBeVisible();
  await shot(page, 'finish-opened');
  expect(await tooSmall(page)).toEqual([]);

  // one item is left out; the second repo refuses the commit
  await sheet.getByRole('checkbox', { name: 'Make Check the token' }).uncheck();
  await sheet.getByRole('button', { name: 'Create', exact: true }).click();
  await expect(sheet.getByText('The docs check is broken today')).toBeVisible();
  await expect(sheet).toContainText('It stopped: 1 of 3 made');
  await expect(sheet.getByRole('listitem').filter({ hasText: 'local/fna: main plan' })).toContainText('Made');
  await expect(sheet.getByRole('listitem').filter({ hasText: 'Check the token' })).toContainText('Left out');
  await shot(page, 'finish-stopped');
  await sheet.getByRole('button', { name: 'Close' }).click();
  await expect(card).toContainText('It stopped halfway');
  await shot(page, 'plan-finish-stopped');
  await page.getByRole('link', { name: 'Inbox' }).click();
  await expect(page.getByText(/Finishing the plan stopped halfway/)).toBeVisible();

  // the owner repairs it, and goes on
  rmSync(hook);
  await page.goto(plan);
  await card.getByRole('button', { name: 'See why, and go on' }).click();
  await sheet.getByRole('button', { name: 'Continue' }).click();
  await expect(sheet.getByText('Everything is made')).toBeVisible();
  await expect(sheet).toContainText('Phase 1 "Sign-in service" is ready.');
  await shot(page, 'finish-made');
  await sheet.getByRole('button', { name: 'Close' }).last().click();
  await expect(card).toHaveCount(0);
  await expect(page.getByText('1 of 3 · ready to start')).toBeVisible();
  await expect(page.getByRole('link', { name: /local\/fna.*to review/ })).toBeVisible();
  await shot(page, 'plan-finished');
  expect(await tooSmall(page)).toEqual([]);

  // one branch with one commit in each repo, and one item
  for (const dir of [shop, admin]) {
    const [branch, ...more] = branches(dir);
    expect(more).toEqual([]);
    expect(git(dir, 'rev-list', '--count', `main..${branch}`)).toBe('1');
    expect(git(dir, 'show', '--name-only', '--format=', branch)).toMatch(/^docs\/plans\/\d{4}-\d\d-\d\d-shared-sign-in\/README\.md/);
  }
  const titles = async (key: string) => (await (await page.request.get(`/api/projects/${key}/items`)).json()).map((i: { title: string }) => i.title);
  expect([await titles('FNA'), await titles('FNB')]).toEqual([['Sign-in page'], []]);

  // finishing again offers what was left out, and only that
  await page.getByRole('button', { name: 'Finish plan' }).click();
  await expect(card).toContainText('0 documents, 1 item');
  await card.getByRole('button', { name: 'See what it makes' }).click();
  await expect(sheet).toContainText('nothing new');
  await sheet.getByRole('button', { name: 'Keep planning' }).click();
  await expect(sheet).toHaveCount(0);
  await expect(card).toHaveCount(0);
  await page.getByRole('link', { name: /local\/fna.*to review/ }).click();
  await expect(page.getByText('README.md').first()).toBeVisible();
  await shot(page, 'documents-review');
});
