// DISP-314: note a manual test by selecting text in one of Claude's messages, and move the session on.
import { expect, test } from './fixtures.ts';
import { idleSession, select } from './idle-session.ts';

for (const [name, size] of [['phone', null], ['desktop', { width: 1280, height: 800 }]] as const) {
  test(`${name}: select, note a test, move the session to Finalize`, async ({ page }) => {
    if (size) await page.setViewportSize(size);
    const session = await idleSession(page, `MT${name[0].toUpperCase()}`);
    await expect(page.getByRole('button', { name: 'Move to Finalize' })).toHaveCount(0);

    // from one message into the next: nothing to quote
    const later = page.getByRole('button', { name: 'Test later' });
    await select(page, 'Refactor', 'You said');
    await page.waitForTimeout(200);
    await expect(later).toHaveCount(0);

    // text inside one message
    await select(page, 'You said: looks');
    await expect(later).toBeVisible();
    await (size ? later.click() : later.tap());
    const sheet = page.getByRole('dialog', { name: 'Test later' });
    await expect(sheet.locator('blockquote')).toHaveText('You said: looks');
    await sheet.getByLabel('Note (optional)').fill('also on the iPad');
    await sheet.getByRole('button', { name: 'Save' }).click();
    await expect(sheet).toHaveCount(0);
    const tests = page.getByRole('region', { name: 'Manual tests' });
    await expect(tests.getByRole('listitem')).toHaveText(/You said: looks.*also on the iPad/);

    // and one written by hand
    await page.getByRole('button', { name: 'Add a test' }).click();
    await sheet.getByLabel('What to test').fill('Sign out during an import');
    await sheet.getByRole('button', { name: 'Save' }).click();
    await expect(tests.getByRole('listitem')).toHaveCount(2);

    // from its Inbox card: it leaves Needs you, and keeps its tests
    await page.goto('/');
    const card = page.getByRole('main').locator('div').filter({ has: page.locator(`a[href="/s/${session.id}"]`) }).filter({ has: page.getByRole('button', { name: 'Move to Finalize' }) }).last();
    await card.getByRole('button', { name: 'Move to Finalize' }).click();
    await expect(page.locator(`main a[href="/s/${session.id}"]`)).toHaveCount(0);
    await page.goto(`/s/${session.id}`);
    await expect(page.getByText('Done', { exact: true }).first()).toBeVisible();
    await expect(tests.getByRole('listitem')).toHaveCount(2);
  });
}
