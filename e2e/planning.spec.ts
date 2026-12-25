// DISP-317: plan a change on the phone: start it, click through a mockup, comment on it, send the comments.
import { expect, test, type Page } from './fixtures.ts';

async function signIn(page: Page) {
  await page.goto('/');
  await page.getByLabel('Password').fill('e2e-pass');
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page.getByRole('heading', { name: 'Inbox' })).toBeVisible();
}

test('plan a change over two projects, and comment on its mockup', async ({ page }) => {
  await signIn(page);
  await page.evaluate(async () => {
    for (const [key, name] of [['PLA', 'Shop'], ['PLB', 'Admin']]) {
      await fetch('/api/projects', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ key, name }) });
    }
  });

  // a worker that never connected cannot take a planning session
  await expect.poll(() => page.evaluate(async () => (await (await fetch('/api/workers')).json()).workers[0].connected)).toBe(true);

  // the start form
  await page.getByRole('link', { name: 'Activity' }).click();
  await page.getByRole('button', { name: 'Plan a change' }).click();
  const form = page.getByRole('dialog', { name: 'Plan a change' });
  await expect(form.getByRole('button', { name: 'Say what you want to plan.' })).toBeDisabled();
  await form.getByLabel('What do you want to plan?').fill('One sign-in for both apps');
  await expect(form.getByRole('button', { name: 'Pick at least one project.' })).toBeDisabled();
  await form.getByRole('checkbox', { name: /PLA/ }).click();
  await form.getByRole('checkbox', { name: /PLB/ }).click();
  await form.getByRole('button', { name: 'Start', exact: true }).click();
  await expect(page).toHaveURL(/\/s\/\d+$/);
  await expect(page.getByText('PLA · PLB · planning session')).toBeVisible();
  await expect(page.getByText('(fake) What should it look like?')).toBeVisible();

  // a mockup comes in the Pages tab
  await expect(page.getByRole('radio', { name: 'Pages' })).toBeVisible();
  await page.getByPlaceholder('Message Claude').fill('Please make a mockup');
  await page.getByRole('button', { name: 'Send' }).click();
  await expect(page.getByText('(fake) I published "Sign in" version 1.')).toBeVisible();
  const chat = page.url();
  await page.getByRole('radio', { name: 'Pages (1)' }).click();
  await expect(page.getByPlaceholder('Message Claude')).toHaveCount(0);
  await page.getByRole('link', { name: /Sign in.*Version 1/ }).click();

  // Use: the page works, and nothing is asked
  const mockup = page.frameLocator('iframe[title="Sign in"]');
  await expect(mockup.getByRole('heading', { name: 'Sign in' })).toBeVisible();
  // nothing to say under the page yet: the page has that room
  const under = () => page.evaluate(() => window.innerHeight - document.querySelector('iframe')!.getBoundingClientRect().bottom);
  expect(await under()).toBeLessThan(2);
  await mockup.getByRole('button', { name: 'Continue' }).tap();
  await expect(mockup.getByRole('heading', { name: 'Welcome back' })).toBeVisible();
  await expect(page.getByRole('dialog')).toHaveCount(0);

  // Comment: a tap writes a draft, and the page does not react
  await page.reload();
  await page.getByRole('radio', { name: 'Comment' }).click();
  await mockup.getByRole('button', { name: 'Continue' }).tap();
  const box = page.getByRole('dialog', { name: 'Comment' });
  await expect(box.getByText('login · button "Continue"')).toBeVisible();
  await box.getByLabel('Comment', { exact: true }).fill('Make this blue');
  await box.getByRole('button', { name: 'Save' }).click();
  await expect(box).toHaveCount(0);
  await expect(mockup.getByRole('heading', { name: 'Sign in' })).toBeVisible();
  await mockup.getByRole('textbox').tap();
  await expect(box.getByText('login · field "you@example.com"')).toBeVisible();
  await box.getByLabel('Comment', { exact: true }).fill('Remember it next time');
  await box.getByRole('button', { name: 'Save' }).click();
  await expect(page.getByText('2 comments not sent')).toBeVisible();

  // both are still there after a reload; one is changed; then they go together
  await page.reload();
  await expect(page.getByText('2 comments not sent')).toBeVisible();
  // a pin opens its comment, also in Use mode
  await mockup.locator('dispatch-pins').waitFor({ state: 'attached' });
  await page.getByRole('button', { name: 'Send' }).click();
  const send = page.getByRole('dialog', { name: 'Send comments' });
  await send.getByRole('button', { name: 'Edit' }).first().click();
  await send.getByLabel('Comment', { exact: true }).fill('Make this dark blue');
  await send.getByRole('button', { name: 'Save' }).click();
  await expect(send.getByText('Make this dark blue')).toBeVisible();
  await send.getByLabel('Anything else? (optional)').fill('The rest is fine.');
  await send.getByRole('button', { name: 'Send 2 comments' }).click();
  await expect(page.getByText('Sent.', { exact: true })).toBeVisible();

  // the viewer shows them as sent
  await page.getByRole('button', { name: 'Comments (2)' }).click();
  const list = page.getByRole('dialog', { name: 'Comments' });
  await expect(list.getByText('Make this dark blue')).toBeVisible();
  await expect(list.getByText('Sent', { exact: true })).toHaveCount(2);
  await list.getByRole('button', { name: 'Close' }).click();

  // and the chat has one message with both (the fake runner repeats its first line)
  await page.getByRole('link', { name: 'Open the chat' }).click();
  await expect(page).toHaveURL(chat);
  const message = page.getByText(/^Comments on the pages:/);
  await expect(message).toHaveCount(1);
  await expect(page.getByText('Make this dark blue')).toBeVisible();
  await expect(page.getByText('Remember it next time')).toBeVisible();
  await expect(page.getByText('The rest is fine.')).toBeVisible();
});

test('it ends only after you said so, with what is lost, and goes on when you write to it', async ({ page }) => {
  await signIn(page);
  const id = await page.evaluate(async () => (await (await fetch('/api/sessions?kind=plan')).json())[0].id);
  await page.goto(`/s/${id}`);
  const asked: string[] = [];
  let answer = false;
  page.on('dialog', (d) => {
    asked.push(d.message());
    void (answer ? d.accept() : d.dismiss());
  });
  await page.getByRole('button', { name: 'Mark as complete' }).click();
  await page.getByRole('button', { name: 'Session actions' }).click();
  const menu = page.getByRole('dialog', { name: 'Session' });
  await menu.getByRole('button', { name: 'Mark complete' }).click();
  await menu.getByRole('button', { name: 'Stop session' }).click();
  expect(asked).toHaveLength(3);
  for (const text of asked) {
    expect(text).toMatch(/published pages stay.*not published are deleted/);
    expect(text).not.toContain('Todo');
  }
  await expect(page.getByText('Your turn')).toBeVisible();
  // from the Inbox as well
  await page.goto('/');
  await page.getByRole('button', { name: 'Mark as complete' }).first().click();
  expect(asked).toHaveLength(4);
  await page.goto(`/s/${id}`);
  answer = true;
  await page.getByRole('button', { name: 'Mark as complete' }).click();
  await expect(page.getByText('Done', { exact: true })).toBeVisible();
  await page.getByPlaceholder('Message to reopen the session').fill('One more thing');
  await page.getByRole('button', { name: 'Send' }).click();
  await expect(page.getByText('(fake) You said: One more thing')).toBeVisible();
});

test('every control for the thumb is at least 44 px high', async ({ page }) => {
  await signIn(page);
  await page.goto('/activity');
  await page.getByRole('button', { name: 'Plan a change' }).click();
  const small = () => page.evaluate(() => [...document.querySelectorAll<HTMLElement>('[role=dialog] form :is(button, textarea), .fixed.z-30 :is(button, select)')].filter((b) => b.offsetHeight < 44).map((b) => b.textContent || b.getAttribute('aria-label')));
  await expect(page.getByRole('dialog').getByRole('checkbox').first()).toBeVisible();
  expect(await small()).toEqual([]);
  // the page of the test before
  const { id, page: p } = await page.evaluate(async () => {
    const [s] = await (await fetch('/api/sessions?kind=plan')).json();
    return { id: s.id, page: (await (await fetch(`/api/sessions/${s.id}/pages`)).json()).pages[0].id };
  });
  await page.goto(`/s/${id}/pages/${p}`);
  await expect(page.getByRole('button', { name: 'Comments (2)' })).toBeVisible();
  expect(await small()).toEqual([]);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
});

test('what you type is not lost: a tap beside the sheet, opening a page, and an open edit when you send', async ({ page }) => {
  await signIn(page);
  const { id, page: p } = await page.evaluate(async () => {
    const [s] = await (await fetch('/api/sessions?kind=plan')).json();
    return { id: s.id, page: (await (await fetch(`/api/sessions/${s.id}/pages`)).json()).pages[0].id };
  });
  // the chat keeps its text while you look at a page, until it is sent
  await page.goto(`/s/${id}`);
  const chat = page.getByPlaceholder('Message Claude');
  await chat.fill('Not sent yet');
  await page.getByRole('radio', { name: /Pages/ }).click();
  await page.getByRole('link', { name: /Sign in.*Version 1/ }).click();
  await expect(page.locator('iframe[title="Sign in"]')).toBeVisible();
  await page.goto(`/s/${id}`);
  await expect(chat).toHaveValue('Not sent yet');
  await page.getByRole('button', { name: 'Send' }).click();
  await expect(page.getByText('(fake) You said: Not sent yet')).toBeVisible();
  await page.reload();
  await expect(chat).toHaveValue('');

  // a comment keeps its text when the sheet closes by a tap beside it; Cancel drops it
  await page.goto(`/s/${id}/pages/${p}`);
  const mockup = page.frameLocator('iframe[title="Sign in"]');
  const box = page.getByRole('dialog', { name: 'Comment' });
  const field = box.getByLabel('Comment', { exact: true });
  const beside = () => page.touchscreen.tap(195, 20);
  const start = async () => {
    await mockup.getByRole('textbox').tap();
    await expect(box).toBeVisible();
  };
  await page.getByRole('radio', { name: 'Comment' }).click();
  await start();
  await field.fill('A long thought');
  await beside();
  await expect(box).toHaveCount(0);
  await start();
  await expect(field).toHaveValue('A long thought');
  await box.getByRole('button', { name: 'Cancel' }).click();
  await start();
  await expect(field).toHaveValue('');
  await field.fill('First text');
  await box.getByRole('button', { name: 'Save' }).click();
  await start();
  await expect(field).toHaveValue('');
  await box.getByRole('button', { name: 'Cancel' }).click();

  // the send sheet: its remark and an open edit are still there
  const send = page.getByRole('dialog', { name: 'Send comments' });
  await page.getByRole('button', { name: 'Send' }).click();
  await send.getByRole('button', { name: 'Edit' }).click();
  await send.getByLabel('Comment', { exact: true }).fill('Second text');
  await send.getByLabel('Anything else? (optional)').fill('My remark');
  await beside();
  await expect(send).toHaveCount(0);
  await page.getByRole('button', { name: 'Send' }).click();
  await expect(send.getByLabel('Comment', { exact: true })).toHaveValue('Second text');
  await expect(send.getByLabel('Anything else? (optional)')).toHaveValue('My remark');

  // the edit cannot be saved: nothing is sent, and the text stays
  await page.route('**/api/page-comments/*', (r) => r.fulfill({ status: 500, contentType: 'application/json', body: '{"error":"The disk is full."}' }));
  await send.getByRole('button', { name: 'Send 1 comment' }).click();
  await expect(send.getByText('The disk is full.')).toBeVisible();
  await expect(send.getByLabel('Comment', { exact: true })).toHaveValue('Second text');
  const states = () => page.evaluate(async (sid) => (await (await fetch(`/api/sessions/${sid}/pages`)).json()).comments.map((c: { text: string; state: string }) => `${c.text}: ${c.state}`), id);
  expect(await states()).toContain('First text: draft');
  await page.unroute('**/api/page-comments/*');

  // an open edit goes with it
  await send.getByRole('button', { name: 'Send 1 comment' }).click();
  await expect(page.getByText('Sent.', { exact: true })).toBeVisible();
  expect(await states()).toContain('Second text: sent');
  await start();
  await field.fill('Another one');
  await box.getByRole('button', { name: 'Save' }).click();
  await page.getByRole('button', { name: 'Send' }).click();
  await expect(send.getByLabel('Anything else? (optional)')).toHaveValue('');
});

test('a page that the server does not give to this browser says why', async ({ page }) => {
  await signIn(page);
  const { id, page: p } = await page.evaluate(async () => {
    const [s] = await (await fetch('/api/sessions?kind=plan')).json();
    return { id: s.id, page: (await (await fetch(`/api/sessions/${s.id}/pages`)).json()).pages[0].id };
  });
  // as over plain http, and before iOS 16.4: the browser does not say that a frame asks
  await page.route('**/api/page-versions/*/content', (r) => r.fulfill({ status: 403, contentType: 'application/json', body: '{"error":"Open this page in Dispatch."}' }));
  await page.goto(`/s/${id}/pages/${p}`);
  await expect(page.getByRole('alert')).toContainText(/https.*localhost.*iOS 16\.4 or newer/);
});
