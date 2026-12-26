import { beforeEach, describe, expect, it, vi } from 'vitest';

// the module keeps the tab memory in module state: load a fresh copy for each test
let nav: typeof import('../web/src/nav.ts');
beforeEach(async () => {
  // Node 25+ has a real sessionStorage, which outlives the module and would carry state over (DISP-323)
  globalThis.sessionStorage?.clear();
  vi.resetModules();
  nav = await import('../web/src/nav.ts');
});

describe('the highlighted menu tab (DISP-23)', () => {
  it('follows Activity when the tab reopens the chat it remembers', () => {
    // open a running session from Activity
    expect(nav.trackLocation('/activity', '', { key: 'a' })).toBe('/activity');
    expect(nav.trackLocation('/s/5', '', { key: 'b' })).toBe('/activity');
    // switch to Assistant
    expect(nav.trackLocation(nav.tabTarget('/assistant', '/s/5'), '', { key: 'c', tab: '/assistant' })).toBe('/assistant');
    // tap Activity again: it reopens the chat, and Activity is the highlighted tab
    const target = nav.tabTarget('/activity', '/assistant');
    expect(target).toBe('/s/5');
    expect(nav.trackLocation(target, '', { key: 'd', tab: '/activity' })).toBe('/activity');
  });

  it('the Assistant tab opens the chat on the first tap after a session opened from it (DISP-277)', () => {
    nav.trackLocation('/assistant', '', { key: 'a', tab: '/assistant' });
    expect(nav.trackLocation('/s/5', '', { key: 'b' })).toBe('/assistant');
    nav.trackLocation(nav.tabTarget('/activity', '/s/5'), '', { key: 'c', tab: '/activity' });
    expect(nav.tabTarget('/assistant', '/activity')).toBe('/assistant');
  });

  it('back and forward keep the tab each screen was opened in', () => {
    nav.trackLocation('/activity', '', { key: 'a' });
    nav.trackLocation('/s/5', '', { key: 'b' });
    nav.trackLocation('/assistant', '', { key: 'c', tab: '/assistant' });
    // back from Assistant to the session opened from Activity
    expect(nav.trackLocation('/s/5', '', { key: 'b' })).toBe('/activity');
    expect(nav.trackLocation('/assistant', '', { key: 'c' })).toBe('/assistant');
  });

  it('a link inside a tab keeps that tab', () => {
    nav.trackLocation('/', '', { key: 'a' });
    expect(nav.trackLocation('/s/7', '', { key: 'b' })).toBe('/');
    expect(nav.trackLocation('/p/HC', '', { key: 'c' })).toBe('/projects');
    // the cost and time screens are part of Projects (DISP-16)
    nav.trackLocation('/', '', { key: 'd' });
    expect(nav.trackLocation('/costs', '', { key: 'e' })).toBe('/projects');
    nav.trackLocation('/', '', { key: 'f' });
    expect(nav.trackLocation('/p/HC/costs', '', { key: 'g' })).toBe('/projects');
    // Finalize is reached from the Inbox (DISP-314)
    expect(nav.trackLocation('/finalize', '')).toBe('/projects'); // TEMP: broken on purpose to show the check turns red
  });
});
