// DISP-328: somebody changed a document of the plan by hand in the repo. The next update stops, shows that change, and
// its owner chooses. The repo is a real one, so what is lost and what is not is read from git.
import { readFileSync, writeFileSync } from 'node:fs';
import { expect, test } from './fixtures.ts';
import { finishPlan, git, mergeDocuments, planRepos, proposedPlan, signIn, startPlan, tooSmall } from './plan-seed.ts';
import { shot } from './shots.ts';

test('a change made by hand in a document stops the update, until the owner takes it into the plan or gives it up', async ({ page }) => {
  test.setTimeout(90_000);
  await signIn(page);
  const [shop] = await planRepos(page, { EDA: 'Shop' });
  const plan = await proposedPlan(page, await startPlan(page, ['EDA']));
  await finishPlan(page, plan.id);
  const file = git(shop, 'ls-files', 'docs').split('\n').find((f) => f.endsWith('README.md'))!;
  const read = async () => await (await page.request.get(`/api/plan-records/${plan.id}`)).json() as { version: number };
  /** a line added by hand on main; then the plan changes, and Dispatch writes its documents again */
  const change = async (line: string) => {
    writeFileSync(`${shop}/${file}`, `${readFileSync(`${shop}/${file}`, 'utf8')}\n${line}\n`);
    git(shop, 'commit', '--quiet', '-am', 'mine');
    expect((await page.request.patch(`/api/plan-records/${plan.id}`, { data: { version: (await read()).version, summary_md: `Changed after: ${line}` } })).ok()).toBe(true);
    const r = await page.request.post(`/api/plan-records/${plan.id}/documents`, { data: { version: (await read()).version } });
    expect(r.ok(), await r.text()).toBe(true);
  };
  const sheet = page.getByRole('dialog', { name: 'Update the documents' });
  const edit = sheet.getByRole('group', { name: 'Changed by hand: README.md' });

  // it stops, and shows the change
  await change('Call the shop before you switch it over.');
  await page.goto(plan.path);
  const card = page.getByRole('group', { name: 'Update the documents' });
  await expect(card).toContainText('was changed by hand since Dispatch wrote it');
  await card.getByRole('button', { name: 'See why, and go on' }).click();
  await expect(edit).toContainText('+Call the shop before you switch it over.');
  await expect(sheet.getByRole('button', { name: 'Continue' })).toHaveCount(0);
  await sheet.getByRole('button', { name: 'Write over it' }).scrollIntoViewIfNeeded();
  await shot(page, 'document-changed-by-hand');
  expect(await tooSmall(page)).toEqual([]);

  // into the plan: Claude proposes the documents with it
  await sheet.getByRole('button', { name: 'Take it into the plan' }).click();
  await expect(sheet).toHaveCount(0);
  await page.getByRole('button', { name: 'See what it makes' }).click();
  await finishPlan(page, plan.id);
  expect(git(shop, 'show', `main:${file}`)).toContain('Changed after: Call the shop');

  // given up: written over, and only in the history
  await change('Another line.');
  await page.goto(plan.path);
  await card.getByRole('button', { name: 'See why, and go on' }).click();
  await expect(edit).toContainText('+Another line.');
  await sheet.getByRole('button', { name: 'Write over it' }).click();
  await expect(sheet.getByText('Everything is made')).toBeVisible();
  await mergeDocuments(page, plan.id);
  expect(git(shop, 'show', `main:${file}`)).toContain('Changed after: Another line.');
  expect(git(shop, 'show', `main:${file}`)).not.toContain('\nAnother line.');
});
