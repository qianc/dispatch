// For the manual tests' specs (DISP-314): a session whose turn ended, and a text selection in it.
import { expect, type Page } from './fixtures.ts';

/** Signs in and takes a new session of a new project to the end of its turn; its page is open. */
export async function idleSession(page: Page, key: string): Promise<{ id: number }> {
  await page.goto('/');
  await page.getByLabel('Password').fill('e2e-pass');
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page.getByRole('heading', { name: 'Inbox' })).toBeVisible();
  await page.request.post('/api/projects', { data: { key, name: `Manual ${key}` } });
  await page.request.post(`/api/projects/${key}/repos`, { data: { github_owner: 'me', github_name: `mt-${key.toLowerCase()}` } });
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
  return session;
}

/** Select part of the page's text with a real range: from the start of `from` to the end of `to`, each inside one of Claude's messages. */
export async function select(page: Page, from: string, to = from) {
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
