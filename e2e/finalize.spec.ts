// DISP-314: the Finalize page: tests of ended sessions, ticked off or failed later.
import { expect, test, type Page } from './fixtures.ts';
import { idleSession, select } from './idle-session.ts';

const note = (page: Page, id: number, data: { quote?: string; note?: string }) => page.request.post(`/api/sessions/${id}/manual-tests`, { data });

for (const [name, size] of [['phone', null], ['desktop', { width: 1280, height: 800 }]] as const) {
  test.describe(name, () => {
    const key = (k: string) => `${k}${name[0].toUpperCase()}`;
    test.beforeEach(async ({ page }) => {
      if (size) await page.setViewportSize(size);
    });

    test('note a test, move the session, tick it off', async ({ page }) => {
      const s = await idleSession(page, key('FA'));
      await select(page, 'You said: looks');
      await page.getByRole('button', { name: 'Test later' }).click();
      const sheet = page.getByRole('dialog', { name: 'Test later' });
      await sheet.getByLabel('Note (optional)').fill('also on the iPad');
      await sheet.getByRole('button', { name: 'Save' }).click();
      await page.getByRole('button', { name: 'Move to Finalize' }).click();
      await expect(page.getByRole('button', { name: 'Move to Finalize' })).toHaveCount(0);

      // off Needs you, and on the page behind the quiet count
      await page.goto('/');
      const way = (size ? page.getByLabel('Menu') : page.getByRole('main')).getByRole('link', { name: 'Finalize 1' });
      await expect(way).toBeVisible();
      await expect(page.locator(`main a[href="/s/${s.id}"]`)).toHaveCount(0);
      await way.click();
      await expect(page).toHaveURL(/\/finalize$/);
      const row = page.getByRole('main').getByRole('listitem');
      await expect(row).toHaveText(/You said: looks.*also on the iPad/);
      await expect(page.locator(`main a[href="/s/${s.id}"]`)).toBeVisible();

      await row.getByRole('checkbox', { name: 'You said: looks' }).click();
      await expect(page.getByRole('heading', { name: 'All caught up' })).toBeVisible();
      await expect(page.getByRole('link', { name: 'Finalize 1' })).toHaveCount(0);
      // ticked by mistake: its session still has it
      await page.goto(`/s/${s.id}`);
      await page.getByRole('checkbox', { name: 'You said: looks' }).click();
      await expect(page.getByRole('checkbox', { name: 'You said: looks' })).not.toBeChecked();
      await page.getByRole('checkbox', { name: 'You said: looks' }).click();
    });

    test('it failed: the session reopens with what the owner saw', async ({ page }) => {
      const s = await idleSession(page, key('FB'));
      await note(page, s.id, { quote: 'Upload a CSV' });
      await page.request.post(`/api/sessions/${s.id}/finalize`);
      await page.goto('/finalize');
      await page.getByRole('main').getByRole('button', { name: 'It failed' }).click();
      const sheet = page.getByRole('dialog', { name: 'It failed' });
      await sheet.getByLabel('What did you see?').fill('The bar stays at 0%');

      // refused: the reason shows, and nothing typed is lost
      await page.route('**/api/manual-tests/*/fail', (r) => r.fulfill({ status: 409, json: { error: 'Connect GitHub first.' } }));
      await sheet.getByRole('button', { name: 'Reopen the session' }).click();
      await expect(sheet.getByText('Connect GitHub first.')).toBeVisible();
      await expect(sheet.getByLabel('What did you see?')).toHaveValue('The bar stays at 0%');
      await page.unroute('**/api/manual-tests/*/fail');

      await sheet.getByRole('button', { name: 'Reopen the session' }).click();
      await expect(page).toHaveURL(new RegExp(`/s/${s.id}$`));
      await expect(page.getByText('What I saw: The bar stays at 0%').first()).toBeVisible();
      await page.goto('/finalize');
      await expect(page.getByRole('heading', { name: 'All caught up' })).toBeVisible();
    });

    test('it failed: what is typed stays when the session is reopened elsewhere meanwhile', async ({ page }) => {
      const s = await idleSession(page, key('FE'));
      const t = await (await note(page, s.id, { quote: 'Upload a CSV' })).json();
      await page.request.post(`/api/sessions/${s.id}/finalize`);
      await page.goto('/finalize');
      await page.getByRole('main').getByRole('button', { name: 'It failed' }).click();
      const sheet = page.getByRole('dialog', { name: 'It failed' });
      await sheet.getByLabel('What did you see?').fill('The bar stays at 0%');
      await page.request.post(`/api/manual-tests/${t.id}/fail`, { data: { how: 'reopen', saw: 'From the phone' } });
      await expect(page.getByRole('heading', { name: 'All caught up' })).toBeVisible();
      await expect(sheet.getByLabel('What did you see?')).toHaveValue('The bar stays at 0%');
      await sheet.getByRole('button', { name: 'Reopen the session' }).click();
      await expect(page).toHaveURL(new RegExp(`/s/${s.id}$`));
      await expect(page.getByText('What I saw: The bar stays at 0%').first()).toBeVisible();
    });

    test('a tap on the text ticks the test, and a deleted bug gives it back', async ({ page }) => {
      const s = await idleSession(page, key('FG'));
      const t = await (await note(page, s.id, { note: 'Sign out' })).json();
      const row = page.getByRole('region', { name: 'Manual tests' }).getByRole('listitem');
      const target = await row.locator('label').boundingBox();
      expect(target!.height).toBeGreaterThanOrEqual(44);
      await row.getByText('Sign out').click();
      await expect(row.getByRole('checkbox', { name: 'Sign out' })).toBeChecked();
      await row.getByText('Sign out').click();
      await expect(row.getByRole('checkbox', { name: 'Sign out' })).not.toBeChecked();

      const failed = await (await page.request.post(`/api/manual-tests/${t.id}/fail`, { data: { how: 'bug', saw: '', title: 'Not a bug' } })).json();
      await expect(row.getByText('Failed:')).toBeVisible();
      await page.request.delete(`/api/items/${failed.item.id}`);
      await page.reload();
      await row.getByRole('button', { name: 'Test again' }).click();
      await expect(row.getByRole('checkbox', { name: 'Sign out' })).not.toBeChecked();
      await expect(row.getByRole('button', { name: 'It failed' })).toBeVisible();
    });

    test('it failed: a bug takes the test over', async ({ page }) => {
      const s = await idleSession(page, key('FC'));
      await note(page, s.id, { quote: 'Upload a CSV' });
      await note(page, s.id, { note: 'Sign out during an import' });
      await page.request.post(`/api/sessions/${s.id}/finalize`);
      await page.goto('/finalize');
      const main = page.getByRole('main');
      await main.getByRole('listitem').filter({ hasText: 'Upload a CSV' }).getByRole('button', { name: 'It failed' }).click();
      const sheet = page.getByRole('dialog', { name: 'It failed' });
      await sheet.getByLabel('What did you see?').fill('The bar stays at 0%\nand then a white page');
      await sheet.getByRole('button', { name: 'File a bug' }).click();
      await expect(sheet.getByLabel('Title of the bug')).toHaveValue('The bar stays at 0%');
      await sheet.getByRole('button', { name: 'File the bug' }).click();
      await expect(sheet).toHaveCount(0);

      await main.getByText('Done (1)').click();
      const bug = main.getByRole('link', { name: `${key('FC')}-2` });
      await expect(bug).toBeVisible();
      await expect(main.getByRole('checkbox')).toHaveCount(1);
      await bug.click();
      await expect(page).toHaveURL(/\/items\/\d+$/);
      await expect(page.getByText('and then a white page').first()).toBeVisible();
      // the other test is done, so the next viewport starts with none
      await page.goto('/finalize');
      await main.getByRole('checkbox', { name: 'Sign out during an import' }).click();
      await expect(page.getByRole('heading', { name: 'All caught up' })).toBeVisible();
    });

    test("the same on the session's own page: edit, tick, fail, delete", async ({ page }) => {
      const s = await idleSession(page, key('FD'));
      await note(page, s.id, { quote: 'Upload a CSV' });
      await note(page, s.id, { note: 'Sign out' });
      const tests = page.getByRole('region', { name: 'Manual tests' });
      const row = (text: string) => tests.getByRole('listitem').filter({ hasText: text });
      await row('Upload a CSV').getByRole('button', { name: 'Edit' }).click();
      const edit = page.getByRole('dialog', { name: 'Edit test' });
      await edit.getByLabel('Note (optional)').fill('over 10 MB');
      await edit.getByRole('button', { name: 'Save' }).click();
      await expect(row('Upload a CSV')).toContainText('over 10 MB');

      await row('Sign out').getByRole('checkbox').click();
      await expect(row('Sign out').getByRole('checkbox')).toBeChecked();
      await expect(row('Sign out').getByRole('button', { name: 'It failed' })).toHaveCount(0);

      await row('Upload a CSV').getByRole('button', { name: 'It failed' }).click();
      const sheet = page.getByRole('dialog', { name: 'It failed' });
      await sheet.getByRole('button', { name: 'File a bug' }).click();
      await expect(sheet.getByRole('button', { name: 'File the bug' })).toBeDisabled();
      await sheet.getByLabel('Title of the bug').fill('Large files fail');
      await sheet.getByRole('button', { name: 'File the bug' }).click();
      await expect(row('Upload a CSV').getByRole('link', { name: `${key('FD')}-2` })).toBeVisible();

      page.on('dialog', (d) => void d.accept());
      await row('Sign out').getByRole('button', { name: 'Delete' }).click();
      await expect(row('Sign out')).toHaveCount(0);

      // saying it failed here stays on this page
      await note(page, s.id, { note: 'Sort by date' });
      await row('Sort by date').getByRole('button', { name: 'It failed' }).click();
      await sheet.getByLabel('What did you see?').fill('Oldest first');
      await sheet.getByRole('button', { name: 'Reopen the session' }).click();
      await expect(sheet).toHaveCount(0);
      await expect(page.getByText('What I saw: Oldest first').first()).toBeVisible();
    });
  });
}
