// DISP-317: the plan of a planning session, on the phone and on a desktop: its phases, a note, a phase that is dropped.
import { expect, test, type Page } from './fixtures.ts';
import { shot } from './shots.ts';

async function signIn(page: Page) {
  await page.goto('/');
  await page.getByLabel('Password').fill('e2e-pass');
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page.getByRole('heading', { name: 'Inbox' })).toBeVisible();
}

/** A phase of the plan on the screen, by its title. */
const phase = (page: Page, title: string) => page.getByRole('listitem').filter({ has: page.locator('summary', { hasText: title }) });
const chip = (page: Page, title: string) => phase(page, title).locator('summary');

test('Claude writes the phases down, and the owner notes on one and drops one', async ({ page }) => {
  await signIn(page);
  await page.evaluate(async () => {
    for (const [key, name] of [['PHA', 'Shop'], ['PHB', 'Admin']]) {
      await fetch('/api/projects', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ key, name }) });
    }
  });
  await expect.poll(() => page.evaluate(async () => (await (await fetch('/api/workers')).json()).workers[0].connected)).toBe(true);
  const id = await page.evaluate(async () => (await (await fetch('/api/plans', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ topic: 'One sign-in for both apps', project_keys: ['PHA', 'PHB'] }) })).json()).id);
  // a talk without phases is no plan yet
  await page.goto('/projects');
  await expect(page.getByRole('link', { name: /PHA/ }).first()).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Plans' })).toHaveCount(0);

  await page.goto(`/s/${id}`);
  await expect(page.getByText('(fake) What should it look like?')).toBeVisible();
  const say = async (text: string) => {
    await page.getByPlaceholder('Message Claude').fill(text);
    await page.getByRole('button', { name: 'Send' }).click();
  };
  await say('Please write the phases down');
  await expect(page.getByText('Added phase 3: Remove the old path')).toBeVisible();
  await expect(page.getByText('(fake) The plan has three phases.')).toBeVisible();
  await say('Put a note on phase 3: Keep the redirect until June');
  await expect(page.getByText('Noted on phase 3: Keep the redirect until June')).toBeVisible();

  // the Plan tab
  await page.getByRole('radio', { name: 'Plan', exact: true }).click();
  await expect(page.getByText('Draft · 3 phases')).toBeVisible();
  await expect(phase(page, 'Remove the old path').getByText('Keep the redirect until June')).toBeVisible();
  await expect(page.getByPlaceholder('Message Claude')).toHaveCount(0);
  // the chat was at its end; the keyboard that opens for a form does not scroll the plan there
  await page.evaluate(() => window.dispatchEvent(new Event('dispatch:viewport')));
  await page.waitForTimeout(100);
  expect(await page.locator('.scroll-area').evaluate((el) => el.scrollTop)).toBe(0);

  // a note of my own: what I typed is still there after a look elsewhere
  await phase(page, 'Remove the old path').getByRole('button', { name: 'Add a note' }).click();
  const sheet = page.getByRole('dialog', { name: 'Note on phase 3' });
  await sheet.getByLabel('Note').fill('Tell the users first');
  await sheet.getByRole('button', { name: 'Close' }).click();
  await page.getByRole('link', { name: 'Projects' }).click();
  await page.getByRole('link', { name: /Shared sign-in.*Draft · 3 phases.*PHA · PHB/ }).click();
  await expect(page).toHaveURL(/\/plans\/\d+$/);
  await phase(page, 'Remove the old path').getByRole('button', { name: 'Add a note' }).click();
  await expect(sheet.getByLabel('Note')).toHaveValue('Tell the users first');
  await sheet.getByRole('button', { name: 'Save' }).click();
  await expect(sheet).toHaveCount(0);
  await expect(phase(page, 'Remove the old path').getByText('Tell the users first')).toBeVisible();
  await expect(chip(page, 'Remove the old path')).toContainText('2 notes');
  await page.getByRole('checkbox', { name: 'Dealt with: Tell the users first' }).check();
  await expect(chip(page, 'Remove the old path')).toContainText('1 note');

  await shot(page, 'plan-draft');

  // edit a phase
  await phase(page, 'Move both apps').getByRole('button', { name: 'Edit' }).click();
  const edit = page.getByRole('dialog', { name: 'Phase 2' });
  await edit.getByLabel('Title').fill('Move all apps');
  await shot(page, 'phase-edit');
  await edit.getByRole('button', { name: 'Save' }).click();
  await expect(chip(page, 'Move all apps')).toBeVisible();

  // another device changes the phase while the form is open: the form says so, and what I did not touch stays theirs
  await phase(page, 'Move all apps').getByRole('button', { name: 'Edit' }).click();
  await edit.getByLabel('Goal').fill('Mine');
  await page.evaluate(async (session) => {
    const { plan } = await (await fetch(`/api/sessions/${session}`)).json();
    const { version, phases } = await (await fetch(`/api/plan-records/${plan.id}`)).json();
    await fetch(`/api/plan-records/${plan.id}/phases/${phases[1].id}`, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ version, outline_md: 'Their outline', goal: 'Theirs' }) });
  }, id);
  await expect(edit.getByText('This changed while you typed. It now says: Theirs')).toBeVisible();
  await expect(edit.getByLabel('Outline')).toHaveValue('Their outline');
  await shot(page, 'phase-edit-changed', ['phone']);
  await edit.getByRole('button', { name: 'Cancel' }).click();
  await expect(phase(page, 'Move all apps').getByText('Theirs')).toBeVisible();

  // drop one: with a reason, and it stays there
  await phase(page, 'Remove the old path').getByRole('button', { name: 'Drop phase' }).click();
  const drop = page.getByRole('dialog', { name: 'Drop phase 3' });
  await expect(drop.getByRole('button', { name: 'Drop phase' })).toBeDisabled();
  await drop.getByLabel('Why?').fill('The old path stays');
  await drop.getByRole('button', { name: 'Drop phase' }).click();
  await expect(chip(page, 'Remove the old path')).toContainText('Dropped');
  await chip(page, 'Remove the old path').click();
  await expect(page.getByText('The old path stays')).toBeVisible();
  await phase(page, 'Remove the old path').getByRole('button', { name: 'Bring it back' }).click();
  await expect(chip(page, 'Remove the old path')).toContainText('Outline');

  // what Claude wants to drop is asked, in the chat and on the plan
  await page.getByRole('link', { name: 'Open the chat' }).click();
  await say('Now ask to drop phase 3');
  const card = page.getByRole('group', { name: 'Phase to drop' });
  await expect(card).toContainText('Claude proposes to drop phase 3 "Remove the old path"');
  await shot(page, 'chat-removal');
  await page.getByRole('radio', { name: 'Plan', exact: true }).click();
  await expect(chip(page, 'Remove the old path')).toContainText('Outline');
  await shot(page, 'plan-removal', ['phone']);
  await card.getByRole('button', { name: 'Drop phase 3' }).click();
  await expect(chip(page, 'Remove the old path')).toContainText('Dropped');
  await expect(card).toHaveCount(0);
});

test('every control of the plan is at least 44 px high on the phone, and nothing sticks out', async ({ page }) => {
  await signIn(page);
  const id = await page.evaluate(async () => (await (await fetch('/api/plan-records')).json())[0].id);
  await page.goto('/projects');
  await expect(page.getByRole('link', { name: /Shared sign-in/ })).toBeVisible();
  await shot(page, 'projects');
  await page.goto(`/plans/${id}`);
  await expect(chip(page, 'Sign-in service')).toBeVisible();
  const small = () => page.evaluate(() => [...document.querySelectorAll<HTMLElement>('main :is(button, summary, a, label), [role=dialog] form :is(button, input, textarea)')].filter((b) => b.offsetHeight > 0 && b.offsetHeight < 44).map((b) => b.textContent || b.getAttribute('aria-label')));
  expect(await small()).toEqual([]);
  await phase(page, 'Sign-in service').getByRole('button', { name: 'Edit' }).click();
  await expect(page.getByRole('dialog', { name: 'Phase 1' })).toBeVisible();
  expect(await small()).toEqual([]);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
});

test.describe('on a desktop', () => {
  test.use({ viewport: { width: 1440, height: 900 }, isMobile: false, hasTouch: false });

  test('the plan is in the menu, and beside its chat', async ({ page }) => {
    await signIn(page);
    const menu = page.getByRole('complementary', { name: 'Menu' });
    await menu.getByRole('link', { name: /Shared sign-in Draft · 3 phases/ }).click();
    await expect(chip(page, 'Move all apps')).toBeVisible();
    await phase(page, 'Move all apps').getByRole('button', { name: 'Drop phase' }).click();
    await page.getByLabel('Why?').fill('Later');
    await page.getByRole('dialog').getByRole('button', { name: 'Drop phase' }).click();
    await expect(chip(page, 'Move all apps')).toContainText('Dropped');
    await page.getByRole('link', { name: 'Open the chat' }).click();
    await expect(page.getByRole('radio', { name: 'Plan', exact: true })).toHaveCount(0);
    await expect(page.getByRole('link', { name: 'Open the plan' })).toBeVisible();
    // the last one goes: nothing is left of the plan but its history
    const plan = await page.evaluate(async () => (await (await fetch('/api/plan-records')).json())[0]);
    await page.evaluate(async ({ id, version, phase }) => fetch(`/api/plan-records/${id}/phases/${phase}/status`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ to: 'dropped', reason: 'All of it', version }) }), { id: plan.id, version: plan.version, phase: plan.phases[0].id });
    await expect(menu.getByRole('link', { name: /Shared sign-in Draft/ })).toHaveCount(0);
    await menu.getByRole('link', { name: 'Projects' }).click();
    // the chat, which has the plan's name, is still in the menu
    await expect(page.getByRole('main').getByRole('link', { name: /Shared sign-in/ })).toHaveCount(0);
    await page.getByRole('button', { name: 'Show closed (1)' }).click();
    await expect(page.getByRole('link', { name: /Shared sign-in Closed · dropped/ })).toBeVisible();
  });
});
