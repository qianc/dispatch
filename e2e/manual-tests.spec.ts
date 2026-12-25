// DISP-314: note a manual test by selecting text in one of Claude's messages, and move the session on.
import { expect, test, type Page } from './fixtures.ts';
import { idleSession, select } from './idle-session.ts';

/** Where a text of the page starts and ends on the screen. */
async function edges(page: Page, text: string) {
  const at = page.getByText(text).last();
  const box = (await at.boundingBox())!;
  return { left: box.x + 1, right: box.x + box.width, top: box.y + 6, bottom: box.y + box.height };
}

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

  test(`${name}: a selection that runs past the message quotes the message`, async ({ page }) => {
    if (size) await page.setViewportSize(size);
    const session = await idleSession(page, `MP${name[0].toUpperCase()}`);
    await page.request.post(`/api/sessions/${session.id}/messages`, { data: { text: 'yes\n\n- sort by date\n- sort by name' } });
    await expect(page.getByText('(fake) You said: yes')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Mark as complete' })).toBeVisible();
    const later = page.getByRole('button', { name: 'Test later' });
    const quoted = async () => {
      await later.click();
      const sheet = page.getByRole('dialog', { name: 'Test later' });
      const text = await sheet.locator('blockquote').innerText();
      await sheet.getByRole('button', { name: 'Close' }).click();
      return text.replace(/\n+/g, '\n');
    };

    // a drag from its first word to below its time
    await page.getByText('sort by name').last().scrollIntoViewIfNeeded();
    const [from, to] = [await edges(page, '(fake) You said: yes'), await edges(page, 'sort by name')];
    await page.mouse.move(from.left, from.top);
    await page.mouse.down();
    await page.mouse.move(to.left + 40, to.bottom + 10, { steps: 5 });
    await page.mouse.move(to.right - 5, to.bottom + 40, { steps: 5 });
    await page.mouse.up();
    expect(await page.evaluate(() => getSelection()!.toString())).toMatch(/turn finished|\d\d:\d\d/);
    expect(await quoted()).toBe('(fake) You said: yes\nsort by date\nsort by name');

    // all of a one-line message: a triple click ends its selection in what comes after
    await page.getByText('(fake) Done with').scrollIntoViewIfNeeded();
    const one = await edges(page, '(fake) Done with');
    await page.mouse.click(one.left + 20, one.top, { clickCount: 3 });
    expect(await quoted()).toMatch(/^\(fake\) Done with "Refactor"[^\n]*$/);

    // all of the message with its time, as "Select all" can take it
    await page.evaluate(() => getSelection()!.selectAllChildren([...document.querySelectorAll('[data-event-id]')].at(-1)!.parentElement!));
    expect(await page.evaluate(() => getSelection()!.toString())).toMatch(/sort by name\s+\S+/);
    expect(await quoted()).toBe('(fake) You said: yes\nsort by date\nsort by name');

    // everything on the page: more than one of Claude's messages
    await page.evaluate(() => getSelection()!.selectAllChildren(document.querySelector('main')!));
    await expect(later).toHaveCount(0);
  });
}
