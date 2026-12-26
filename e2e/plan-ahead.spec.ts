// DISP-317: a phase ends with a look at the later ones. The owner answers what it says of them, and where the rest goes.
import { expect, test } from './fixtures.ts';
import { buildPhase, finishPlan, planRepos, proposedPlan, say, signIn, startPhase, startPlan, tooSmall } from './plan-seed.ts';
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
    await expect(card.getByText('You changed this after Claude proposed it.')).toBeVisible();
    await shot(page, 'phase-change-moved');
    await card.getByRole('button', { name: 'Change phase 3' }).click();
    await expect(card).toHaveCount(0);
    await expect(phase(3)).toContainText('Move the export to the service');
    await expect(phase(3)).not.toContainText('My own words.');
    await expect(phase(3)).not.toContainText('A change waits for you');

    // the phase ends as its owner says, and keeps what it handed over
    await phase(1).getByRole('button', { name: 'Mark phase done' }).click();
    await expect(page.getByText('2 of 3 · ready to start')).toBeVisible();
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
  await expect(page.getByText('2 of 3 · ready to start')).toBeVisible();
  await expect(phase(3)).toContainText('The page for a forgotten password');
  await expect(phase(1).getByRole('button', { name: 'Call it done' })).toHaveCount(0);

  // the change of phase 3 waits still, and the start of phase 2 does not wait for it
  await page.getByRole('link', { name: 'Inbox' }).click();
  await expect(page.getByText('Phase 2 is ready: Move both apps. Claude proposes 1 change.')).toBeVisible();
  await shot(page, 'inbox-next-phase-changes');
  await page.goto(plan.path);
  await expect(phase(2).getByRole('button', { name: 'Start phase 2' })).toBeVisible();
  await page.getByRole('group', { name: 'Change of phase 3' }).getByRole('button', { name: 'Keep it as it is' }).click();
  await expect(phase(1)).toContainText('Phase 3 stays, you kept it as it was');
});
