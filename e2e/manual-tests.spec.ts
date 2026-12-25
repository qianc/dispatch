// DISP-314: note a manual test by selecting text in one of Claude's messages, and move the session on.
import { expect, test, type Page } from './fixtures.ts';

/** Select part of the page's text with a real range: from the start of `from` to the end of `to`, each inside one of Claude's messages. */
async function select(page: Page, from: string, to = from) {
  await page.evaluate(([a, b]) => {
    const find = (text: string) => {
      for (const el of document.querySelectorAll('[data-event-id]')) {
        const walk = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
        for (let n = walk.nextNode(); n; n = walk.nextNode()) {
          const at = n.textContent!.indexOf(text);
          if (at >= 0) return { node: n, at };
        }
      }
      throw new Error(`no message says "${text}"`);
    };
    const [start, end] = [find(a), find(b)];
    const range = document.createRange();
    range.setStart(start.node, start.at);
    range.setEnd(end.node, end.at + b.length);
    getSelection()!.removeAllRanges();
    getSelection()!.addRange(range);
  }, [from, to]);
}

for (const [name, size] of [['phone', null], ['desktop', { width: 1280, height: 800 }]] as const) {
  test(`${name}: select, note a test, move the session to Finalize`, async ({ page }) => {
    if (size) await page.setViewportSize(size);
    await page.goto('/');
    await page.getByLabel('Password').fill('e2e-pass');
    await page.getByRole('button', { name: 'Sign in' }).click();
    await expect(page.getByRole('heading', { name: 'Inbox' })).toBeVisible();
    const key = `MT${name[0].toUpperCase()}`;
    await page.request.post('/api/projects', { data: { key, name: `Manual ${name}` } });
    await page.request.post(`/api/projects/${key}/repos`, { data: { github_owner: 'me', github_name: `mt-${name}` } });
    const item = await (await page.request.post(`/api/projects/${key}/items`, { data: { title: 'Import flow' } })).json();
    const session = await (await page.request.post(`/api/projects/${key}/batches`, { data: { item_ids: [item.id] } })).json();
    await page.goto(`/s/${session.id}`);
    await page.getByRole('button', { name: /Refactor/ }).click();
    await page.getByRole('button', { name: 'Send answer' }).click();
    await expect(page.getByText('(fake) Done with "Refactor"')).toBeVisible();
    await page.getByLabel('Message').fill('looks good');
    await page.getByRole('button', { name: 'Send' }).click();
    await expect(page.getByText('(fake) You said: looks good')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Mark as complete' })).toBeVisible();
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
