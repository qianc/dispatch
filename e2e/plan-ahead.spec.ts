// DISP-317: a phase ends with a look at the later ones. The owner answers what it says of them, and where the rest goes.
import { renameSync } from 'node:fs';
import { expect, test } from './fixtures.ts';
import { buildPhase, finishPlan, git, mergeDocuments, planRepos, proposedPlan, say, signIn, startPhase, startPlan, tooSmall } from './plan-seed.ts';
import { shot } from './shots.ts';

test.describe('at the desk', () => {
  test.use({ viewport: { width: 1280, height: 900 }, isMobile: false, hasTouch: false });

  test('a phase wants to change a later one, and only the owner does that', async ({ page }) => {
    test.setTimeout(90_000);
    await signIn(page);
    await planRepos(page, { AHA: 'Shop', AHB: 'Admin' });
    const session = await startPlan(page, ['AHA', 'AHB']);
    const plan = await proposedPlan(page, session);
    await finishPlan(page, plan.id);
    const phase = (n: number) => page.getByRole('listitem').filter({ has: page.locator('details') }).nth(n - 1);
    const orchestration = await startPhase(page, plan.id);
    await buildPhase(page, orchestration);

    // refused once: it had not said a word on the later ones
    await page.goto(`/s/${orchestration}`);
    await expect(page.getByText(/^Phase 2 "Move both apps" \(id \d+\) is not in your look ahead\./)).toBeVisible();
    await shot(page, 'orchestration-changes');
    await page.getByRole('link', { name: '1 change to a later phase waits for you' }).click();

    // the change, next to what the phase says now; nothing of it is in the plan yet
    const card = page.getByRole('group', { name: 'Change of phase 3' });
    await expect(card).toContainText('Claude proposes to change phase 3 "Remove the old path"');
    await expect(card).toContainText('The export still reads the old table');
    await expect(card).toContainText('Move the export to the service');
    await expect(card.getByText('Remove the code and its tables')).toBeHidden();
    await card.getByText('What it says now').first().click();
    await expect(card.getByText('Remove the code and its tables')).toBeVisible();
    await expect(phase(3)).toContainText('A change waits for you');
    await expect(phase(3)).not.toContainText('Move the export to the service');
    await shot(page, 'phase-change');

    // the owner writes in the same place first: the card says so before a yes takes it away
    const { version, phases } = await (await page.request.get(`/api/plan-records/${plan.id}`)).json() as { version: number; phases: { id: number }[] };
    expect((await page.request.patch(`/api/plan-records/${plan.id}/phases/${phases[2].id}`, { data: { version, done_when: 'My own words.' } })).ok()).toBe(true);
    await expect(card.getByText('This changed after Claude proposed it.')).toBeVisible();
    await shot(page, 'phase-change-moved');
    await card.getByRole('button', { name: 'Change phase 3' }).click();
    await expect(card).toHaveCount(0);
    await expect(phase(3)).toContainText('Move the export to the service');
    await expect(phase(3)).not.toContainText('My own words.');
    await expect(phase(3)).not.toContainText('A change waits for you');

    // the phase ends as its owner says, and keeps what it handed over
    await phase(1).getByRole('button', { name: 'Mark phase done' }).click();
    await expect(page.getByRole('main').getByText('2 of 3 · ready to start')).toBeVisible();
    await expect(phase(1)).toContainText('Ask the service for its key at /keys; do not copy it.');
    await expect(phase(1)).toContainText('Phase 2 stays: (fake) What was built fits it.');
    await expect(phase(1)).toContainText('Phase 3 was changed: (fake) The export still reads the old table');
    await shot(page, 'phase-handover');
  });
});

test('a phase that is not met: what is left goes to a later phase', async ({ page }) => {
  test.setTimeout(90_000);
  page.on('dialog', (d) => void d.accept());
  await signIn(page);
  await planRepos(page, { AHC: 'Shop' });
  const plan = await proposedPlan(page, await startPlan(page, ['AHC']));
  await finishPlan(page, plan.id);
  const phase = (n: number) => page.getByRole('listitem').filter({ has: page.locator('details') }).nth(n - 1);
  const orchestration = await startPhase(page, plan.id, '[fake:left]');
  await buildPhase(page, orchestration);

  // Needs you: its summary first, then the choice, which no Later puts away
  await page.goto('/');
  await page.getByRole('link', { name: /choose on its plan what happens with phase 1/ }).click();
  await expect(page.getByRole('link', { name: 'Choose what happens with phase 1' })).toBeVisible();
  await shot(page, 'orchestration-not-met');
  expect((await page.request.post(`/api/sessions/${orchestration}/finish`, { data: { status: 'completed' } })).ok()).toBe(true);
  const card = page.getByRole('link', { name: /Phase 1 ended, but its goal is not fully met: choose what happens/ });
  await page.goto('/');
  await expect(card).toBeVisible();
  // the other card here is of the plan in the test before
  await expect(card.locator('..').getByRole('link', { name: 'Open the plan' })).toBeVisible();
  await expect(card.locator('..').getByRole('button', { name: 'Later' })).toHaveCount(0);
  await shot(page, 'inbox-choose');
  await card.click();
  await expect(phase(1)).toContainText('The page for a forgotten password');
  await expect(phase(1).getByRole('button', { name: 'Mark phase done' })).toHaveCount(0);
  await shot(page, 'phase-not-met');
  expect(await tooSmall(page)).toEqual([]);

  await phase(1).getByRole('button', { name: 'Move the rest to a later phase' }).click();
  const sheet = page.getByRole('dialog', { name: 'Move the rest to a later phase' });
  await expect(sheet.getByRole('radio')).toHaveCount(3);
  await sheet.getByRole('radio', { name: 'Phase 3: Remove the old path' }).check();
  await shot(page, 'phase-move-rest');
  expect(await tooSmall(page)).toEqual([]);
  await sheet.getByRole('button', { name: 'Move it to phase 3' }).click();
  await expect(sheet).toHaveCount(0);
  await expect(page.getByRole('main').getByText('2 of 3 · ready to start')).toBeVisible();
  await expect(phase(3)).toContainText('The page for a forgotten password');
  await expect(phase(1).getByRole('button', { name: 'Call it done' })).toHaveCount(0);

  // the change of phase 3 waits still, and the start of phase 2 does not wait for it
  await page.getByRole('link', { name: 'Inbox' }).click();
  await expect(page.getByText('Phase 2 is ready: Move both apps. Claude proposes 1 change.')).toBeVisible();
  await shot(page, 'inbox-next-phase-changes');
  await page.goto(plan.path);
  await expect(phase(2).getByRole('button', { name: 'Start phase 2' })).toBeVisible();
  // but that of phase 3 does, once it is its turn
  await phase(2).getByRole('button', { name: 'Drop phase' }).click();
  const drop = page.getByRole('dialog', { name: 'Drop phase 2' });
  await drop.getByRole('textbox').fill('Both apps moved already');
  await drop.getByRole('button', { name: 'Drop phase' }).click();
  await expect(phase(3)).toContainText("Answer Claude's change to phase 3 first.");
  await expect(page.getByRole('button', { name: 'Start phase 3' })).toHaveCount(0);
  await shot(page, 'phase-waits-for-answer');
  await page.getByRole('group', { name: 'Change of phase 3' }).getByRole('button', { name: 'Keep it as it is' }).click();
  await expect(phase(1)).toContainText('Phase 3 stays, you kept it as it was');
  await expect(phase(3).getByRole('button', { name: 'Start phase 3' })).toBeVisible();
});

test('the whole way: phase 1 goes on once, changes phase 3, and phase 2 starts by itself from what it left', async ({ page }) => {
  test.setTimeout(120_000);
  page.on('dialog', (d) => void d.accept());
  await signIn(page);
  const [shop] = await planRepos(page, { AHD: 'Shop', AHE: 'Admin' });
  const session = await startPlan(page, ['AHD', 'AHE']);
  const plan = await proposedPlan(page, session);
  await finishPlan(page, plan.id);
  const phase = (n: number) => page.getByRole('listitem').filter({ has: page.locator('details') }).nth(n - 1);
  const orchestration = await startPhase(page, plan.id, '[fake:left]');
  await buildPhase(page, orchestration);

  // it ends with something left, refused once for the phases it had said nothing of; the owner lets it go on
  await page.goto(`/s/${orchestration}`);
  await expect(page.getByText(/^Phase 2 "Move both apps" \(id \d+\) is not in your look ahead\./)).toBeVisible();
  await page.getByRole('link', { name: 'Choose what happens with phase 1' }).click();
  await phase(1).getByRole('button', { name: 'Go on with it' }).click();
  await expect(phase(1).getByText('Its orchestration reached the goal.')).toBeVisible({ timeout: 15_000 });

  // its change of phase 3, and the end of phase 1 with that of its orchestration
  await page.getByRole('group', { name: 'Change of phase 3' }).getByRole('button', { name: 'Change phase 3' }).click();
  await expect(phase(3)).toContainText('Move the export to the service');
  expect((await page.request.post(`/api/sessions/${orchestration}/finish`, { data: { status: 'completed' } })).ok()).toBe(true);
  await expect(page.getByRole('main').getByText('2 of 3 · ready to start')).toBeVisible();

  // the documents first, and phase 2 by itself after that, with what is picked here
  await phase(2).getByRole('button', { name: 'Start phase 2' }).click();
  const form = page.getByRole('dialog', { name: 'Start phase 2' });
  await expect(form.getByLabel('Goal')).toHaveValue(/Ask the service for its key at `\/keys`/);
  await form.getByRole('radio', { name: '3', exact: true }).click();
  await form.getByPlaceholder('No limit').fill('7');
  await shot(page, 'phase-start-update');
  await form.getByRole('button', { name: 'Start without' }).scrollIntoViewIfNeeded();
  await shot(page, 'phase-start-update-end');
  const update = form.getByRole('button', { name: 'Update the documents and start' });
  for (const b of [update, form.getByRole('button', { name: 'Start without' })]) expect((await b.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  await update.click();
  await expect(form).toHaveCount(0);
  await expect(page.getByRole('main').getByText('2 of 3 · running')).toBeVisible({ timeout: 30_000 });
  await shot(page, 'phase-started-from-handover');

  // on main: how phase 1 ended, and phase 3 as it is now
  const files = git(shop, 'ls-tree', '-r', '--name-only', 'main').split('\n');
  const main = git(shop, 'show', `main:${files.find((f) => f.startsWith('docs/plans/') && f.endsWith('README.md'))}`);
  for (const t of ['A token lives one hour, not a day.', 'Move the export to the service']) expect(main).toContain(t);
  expect(main).not.toContain('Remove the code and its tables');

  await page.getByRole('listitem').getByRole('link', { name: 'Open its orchestration' }).last().click();
  await expect(page.getByRole('region', { name: 'Orchestration' })).toBeVisible();
  const o = await (await page.request.get(`/api/orchestrations/${page.url().split('/').at(-1)}`)).json() as { goal: string; max_children: number; cost_limit_usd: number };
  expect(o).toMatchObject({ max_children: 3, cost_limit_usd: 7 });
  expect(o.goal).toContain('Phase 2 of 3');
  expect(o.goal).toContain('Ask the service for its key');
});

test('a closed plan: its documents say how it ended, also when writing them stops halfway', async ({ page }) => {
  test.setTimeout(90_000);
  await signIn(page);
  const [dir] = await planRepos(page, { AHF: 'Shop' });
  const plan = await proposedPlan(page, await startPlan(page, ['AHF']));
  await finishPlan(page, plan.id);
  for (let i = 0; i < 3; i++) {
    const p = await (await page.request.get(`/api/plan-records/${plan.id}`)).json() as { version: number; phases: { id: number }[] };
    const r = await page.request.post(`/api/plan-records/${plan.id}/phases/${p.phases[i].id}/status`, { data: { version: p.version, to: 'dropped', reason: 'Another team did it' } });
    expect(r.ok(), await r.text()).toBe(true);
  }
  await expect(page.getByText('The documents in local/ahf do not say yet how the plan ended.')).toBeVisible();
  await shot(page, 'closed-documents-behind');
  expect(await tooSmall(page)).toEqual([]);

  // the repo is not where it was
  renameSync(dir, `${dir}-away`);
  await page.getByRole('button', { name: 'Update the documents' }).click();
  const card = page.getByRole('group', { name: 'Update the documents' });
  await expect(card).toContainText('Writing the documents stopped halfway', { timeout: 20_000 });
  await shot(page, 'documents-stopped');

  // the plan moves on: it cannot go on as it was, and there are two ways out
  const { version } = await (await page.request.get(`/api/plan-records/${plan.id}`)).json() as { version: number };
  expect((await page.request.patch(`/api/plan-records/${plan.id}`, { data: { version, summary_md: 'Another team took it over.' } })).ok()).toBe(true);
  await expect(card.getByRole('button', { name: 'Update the documents' })).toBeVisible();
  await shot(page, 'documents-stopped-old');
  expect(await tooSmall(page)).toEqual([]);
  await card.getByRole('button', { name: 'Put it away' }).click();
  await expect(card).toHaveCount(0);
  await page.getByRole('button', { name: 'Update the documents' }).click();
  await expect(card).toContainText('Writing the documents stopped halfway', { timeout: 20_000 });
  renameSync(`${dir}-away`, dir);
  await card.getByRole('button', { name: 'See why, and go on' }).click();
  const sheet = page.getByRole('dialog', { name: 'Update the documents' });
  await shot(page, 'documents-stopped-open');
  await sheet.getByRole('button', { name: 'Continue' }).click();
  await expect(sheet.getByText('Everything is made')).toBeVisible({ timeout: 20_000 });
  await sheet.getByRole('button', { name: 'Close' }).last().click();
  await expect(page.getByRole('link', { name: /local\/ahf.*to review/ })).toBeVisible();
  await mergeDocuments(page, plan.id);
  await expect(page.getByRole('link', { name: /local\/ahf.*to review/ })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Update the documents' })).toHaveCount(0);
  const file = git(dir, 'ls-tree', '-r', '--name-only', 'main').split('\n').find((f) => f.startsWith('docs/plans/'));
  expect(git(dir, 'show', `main:${file}`)).toMatch(/^> Dispatch writes this whole file again[^]*Another team took it over\.[^]*Another team did it/);
});
