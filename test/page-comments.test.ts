// DISP-317: comments on the pages of a planning session: drafts of its starter, sent together, answered by the agent.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { LiveEvent, PageComment } from '../src/shared/types.ts';
import { exe } from './browser-helpers.ts';
import { as, startMultiUser } from './helpers.ts';
import { planned, type Server } from './plan-helpers.ts';

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
const PAGE = '<!doctype html><section data-screen="login"><button id="go">Continue</button></section>';
const PIN = { selector: '#go', text: 'button "Continue"', view: 'login', x: 0.5, y: 0.5, width: 390 };

describe('comments on pages', () => {
  let s: Server;
  let p: Awaited<ReturnType<typeof planned>>;
  let v1: number;
  const alice = as('alice');
  const bob = as('bob');
  beforeEach(async () => {
    s = await startMultiUser({ DATA_DIR: mkdtempSync(join(tmpdir(), 'dsp-data-')) });
    p = await planned(s, alice);
    v1 = (await p.publish('Sign in', PAGE)).id;
  });
  afterEach(async () => {
    await p.w.close();
    await s.app.close();
  });

  const add = (text: string, pin: Record<string, unknown> = PIN, version = v1, who = alice) => s.call('POST', `/page-versions/${version}/comments`, { pin, text }, who);
  const comments = async (who = alice): Promise<PageComment[]> => (await s.call('GET', `/sessions/${p.id}/pages`, undefined, who)).data.comments;
  const send = (body: unknown = {}, who = alice) => s.call('POST', `/sessions/${p.id}/page-comments/send`, body, who);
  const messages = () => s.ctx.store.events(p.id).flatMap((e) => (e.body.kind === 'user' ? [e.body.text] : []));
  const idle = () => s.ctx.store.updateSession(p.id, { status: 'idle' });

  it('keeps drafts on the server, for the starter only', async () => {
    const told: LiveEvent[] = [];
    s.ctx.bus.on((e) => void told.push(e));
    const { status, data } = await add('  Make this blue.  ');
    expect([status, data]).toEqual([200, {
      id: expect.any(Number), version_id: v1, pin: PIN, text: 'Make this blue.', state: 'draft', reply: null, handled_version_id: null, created_at: expect.any(String),
    }]);
    expect(told).toContainEqual({ t: 'pages', session_id: p.id });
    expect(await comments()).toEqual([data]);
    // others read the pages, not what is still being written
    expect(await comments(bob)).toEqual([]);
    expect((await add('Mine', PIN, v1, bob)).status).toBe(403);
    expect((await s.call('PATCH', `/page-comments/${data.id}`, { text: 'x' }, bob)).status).toBe(403);
    expect((await s.call('DELETE', `/page-comments/${data.id}`, undefined, bob)).status).toBe(403);
    expect((await send({}, bob)).status).toBe(403);
    // the starter changes and drops them
    expect((await s.call('PATCH', `/page-comments/${data.id}`, { text: 'Make this green.' }, alice)).data.text).toBe('Make this green.');
    expect((await s.call('PATCH', `/page-comments/${data.id}`, { text: ' ' }, alice)).status).toBe(400);
    expect((await s.call('DELETE', `/page-comments/${data.id}`, undefined, alice)).status).toBe(200);
    expect(await comments()).toEqual([]);
    expect((await add('', PIN)).status).toBe(400);
    expect((await add('x', PIN, 999)).status).toBe(404);
  });

  it('sends all drafts as one message', async () => {
    const { id: v2 } = await p.publish('Sign in', PAGE);
    const { data: c } = await add('Make this blue.', PIN, v2);
    expect((await send({ remark: 'And move the logo up.' })).status).toBe(200);
    expect(messages().at(-1)).toBe([
      'Comments on the pages:',
      '',
      `1. (comment ${c.id}) "Sign in" version 2, screen "login", at phone width, on button "Continue":`,
      'Make this blue.',
      '',
      'And move the logo up.',
      '',
      'Use page_comments to see them with pictures. Say what you did with each: publish_page (handled) or answer_comment.',
    ].join('\n'));
    expect(await comments()).toMatchObject([{ id: c.id, state: 'sent' }]);
    // sent: everyone reads it, nobody changes it
    expect(await comments(bob)).toMatchObject([{ id: c.id, state: 'sent' }]);
    expect((await s.call('PATCH', `/page-comments/${c.id}`, { text: 'x' }, alice)).status).toBe(409);
    expect((await s.call('DELETE', `/page-comments/${c.id}`, undefined, alice)).status).toBe(409);
    // and it goes once
    idle();
    expect((await send()).status).toBe(400);
  });

  it('says where each comment is: on an image, and at a width of its own', async () => {
    const image = await p.publish('Flow', PNG);
    await add('Wider.', { ...PIN, view: '', width: 1280 });
    await add('What is this?', { selector: null, text: '', view: '', x: 0.4, y: 0.254, width: 390 }, image.id);
    await add('Odd.', { ...PIN, text: '', width: 700 });
    await send();
    expect(messages().at(-1)!.split('\n').filter((l) => /^\d\./.test(l)).map((l) => l.replace(/\(comment \d+\) /, ''))).toEqual([
      '1. "Sign in" version 1, at desktop width, on button "Continue":',
      '2. "Flow" version 1, 40% from the left and 25% from the top:',
      '3. "Sign in" version 1, screen "login", at 700 px width:',
    ]);
  });

  it('keeps the drafts when the message cannot go', async () => {
    await add('Make this blue.');
    s.ctx.store.updateSession(p.id, { status: 'waiting_input' });
    const r = await send({ remark: 'x' });
    expect([r.status, r.data.error]).toEqual([409, 'Answer the open question first.']);
    expect(await comments()).toMatchObject([{ state: 'draft' }]);
    // also when the server itself fails halfway
    idle();
    const real = s.ctx.sessions.send;
    s.ctx.sessions.send = () => {
      throw new Error('no');
    };
    const error = console.error;
    console.error = () => undefined;
    expect((await send()).status).toBe(500);
    console.error = error;
    s.ctx.sessions.send = real;
    expect(await comments()).toMatchObject([{ state: 'draft' }]);
    // its worker is away: the message waits on the server, so the comments are sent
    await p.w.close();
    expect((await send()).status).toBe(200);
    expect(await comments()).toMatchObject([{ state: 'sent' }]);
    expect(s.ctx.store.session(p.id)!.pending_prompt).toContain('Make this blue.');
  });

  it('sends nothing without drafts or a remark', async () => {
    expect((await send()).status).toBe(400);
    expect((await send({ remark: '  ' })).status).toBe(400);
    expect(messages()).toEqual([]);
    // a remark on its own is a message like any other
    await send({ remark: 'Go on.' });
    expect(messages().at(-1)).toBe('Go on.');
  });

  it('a new version lists the comments it handled', async () => {
    const { data: a } = await add('Make this blue.');
    const { data: b } = await add('Move it up.');
    await send();
    const v2 = await p.publish('Sign in', PAGE, { handled: [{ comment_id: a.id, reply: 'It is blue now.' }] });
    await p.rpc('answer_comment', { comment_id: b.id, done: false, note: 'The logo is there.' });
    expect(await comments()).toMatchObject([
      { id: a.id, state: 'handled', reply: 'It is blue now.', handled_version_id: v2.id },
      { id: b.id, state: 'declined', reply: 'The logo is there.', handled_version_id: null },
    ]);
    const { data: c } = await add('Third');
    idle();
    await send();
    await p.rpc('answer_comment', { comment_id: c.id, done: true, note: 'Done.' });
    expect((await comments()).at(-1)).toMatchObject({ state: 'handled', reply: 'Done.' });
  });

  it('refuses to answer a comment of another session, or a draft', async () => {
    const other = await planned(s, alice);
    const theirs = await other.publish('Other', PAGE);
    const { data: c } = await add('Theirs', PIN, theirs.id);
    await s.call('POST', `/sessions/${other.id}/page-comments/send`, {}, alice);
    const { data: draft } = await add('Not sent');
    for (const id of [c.id, draft.id, 999]) {
      await expect(p.rpc('answer_comment', { comment_id: id, done: true, note: 'x' })).rejects.toThrow(`No comment ${id} was sent in this session.`);
      // and nothing is published with it
      await expect(p.publish('Sign in', PAGE, { handled: [{ comment_id: id, reply: 'x' }] })).rejects.toThrow(`No comment ${id} was sent`);
    }
    expect((await s.call('GET', `/sessions/${p.id}/pages`, undefined, alice)).data.pages[0].versions).toHaveLength(1);
    expect((await comments())[0].state).toBe('draft');
    // the agent does not read drafts either
    expect(await p.rpc('page_comments', { all: true })).toEqual([]);
    await other.w.close();
  });

  it('cuts what a page says about itself', async () => {
    const { data } = await add('x', { selector: `#a${'b'.repeat(900)}`, text: `button "one\n\ntwo‮${'x'.repeat(400)}`, view: `a\r\nb${'c'.repeat(300)}`, x: -3, y: 7, width: 1e9, extra: 'no' });
    expect(data.pin).toEqual({ selector: `#a${'b'.repeat(198)}`, text: expect.stringMatching(/^button "one two x+$/), view: expect.stringMatching(/^a bc+$/), x: 0, y: 1, width: 10_000 });
    expect([data.pin.text.length, data.pin.view.length]).toEqual([200, 100]);
    expect((await add('x', { ...PIN, x: 'left' })).status).toBe(400);
    expect((await add('x'.repeat(4001))).status).toBe(400);
  });

  it.skipIf(!exe)('shows the agent its open comments with pictures', async () => {
    await add('Make this blue.');
    await add('And this?', { ...PIN, selector: '#gone' });
    const { data: done } = await add('Old');
    await send();
    await p.rpc('answer_comment', { comment_id: done.id, done: true, note: 'Done.' });
    const open = await p.use('page_comments');
    expect(open.failed).toBe(false);
    expect(open.content.map((c) => c.type)).toEqual(['text', 'image', 'text']);
    expect(open.text).toMatch(/Make this blue\.[\s\S]*And this\?/);
    expect(open.text).not.toContain('Old');
    expect(open.content[2].text).toContain('no picture');
    expect((await p.use('page_comments', { all: true })).text).toContain('Old');
    const answer = await p.use('answer_comment', { comment_id: (await comments())[0].id, done: true, note: 'Blue.' });
    expect(answer.failed).toBe(false);
    expect((await comments())[0]).toMatchObject({ state: 'handled', reply: 'Blue.' });
  });
});
