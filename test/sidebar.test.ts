import { createElement } from 'react';
import { QueryClient } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProjectSummary } from '../web/src/api.ts';
import { renderPage, stubBrowser, textOf } from './web-render.ts';

vi.mock('../web/src/wide.ts', () => ({ useWide: () => true, useVeryWide: () => true }));

let Layout: typeof import('../web/src/components/Layout.tsx').Layout;
let sw: typeof import('../web/src/sidebarWidth.ts');
const stored = new Map<string, string>();
beforeEach(async () => {
  vi.resetModules();
  stubBrowser();
  stored.clear();
  vi.stubGlobal('localStorage', { getItem: (k: string) => stored.get(k) ?? null, setItem: (k: string, v: string) => stored.set(k, v), removeItem: (k: string) => stored.delete(k) });
  ({ Layout } = await import('../web/src/components/Layout.tsx'));
  sw = await import('../web/src/sidebarWidth.ts');
});
afterEach(() => vi.unstubAllGlobals());

const project = (id: number, key: string, name: string, more: Partial<ProjectSummary> = {}): ProjectSummary => ({
  id, key, name, description: '', default_force_plan: false, importance_scale: [], effort_scale: [], github_account: null, claude_account: null, claude_allowed: null,
  color: null, icon: null, worker_id: null, placement_md: '', agents_edit_items: false, github_project_only: false, neighbours: [], disabled: false, disabled_at: null, disabled_by: null,
  created_at: '2026-01-01T00:00:00Z', muted: false, repos: [], ...more,
});
const menu = () => {
  const qc = new QueryClient();
  qc.setQueryData(['projects'], [project(1, 'DISP', 'Dispatch', { disabled: true }), project(2, 'HC', 'Home', { counts: { waiting: 3 } } as Partial<ProjectSummary>)]);
  qc.setQueryData(['sessions', 'live'], []);
  return renderPage(createElement(Layout), { qc, path: '/', route: '*' });
};

describe('the desktop menu shows the project key before the name (DISP-284)', () => {
  it('reads key, then name, and keeps the truncated name, lock and waiting count', () => {
    const rows = [...menu().matchAll(/<a[^>]*href="\/p\/([A-Z]+)"[^>]*>(.*?)<\/a>/g)];
    expect(rows.map((m) => textOf(m[2]))).toEqual(['D DISP Dispatch', 'H HC Home 3']); // badge letter, key, name
    expect(rows[0][2]).toContain('<span class="truncate flex-1">Dispatch</span>');
    expect(rows[0][2]).toContain('aria-label="read-only"');
  });
});

describe('the desktop menu width (DISP-283)', () => {
  it('starts at the default, with a labelled, focusable handle', () => {
    const html = menu();
    expect(html).toContain('style="width:248px"');
    expect(html).toMatch(/<div role="separator" aria-orientation="vertical" aria-label="Resize menu" aria-valuenow="248" aria-valuemin="180" aria-valuemax="420" tabindex="0"/);
  });

  it('restores the saved width, clamped', () => {
    sw.saveSidebarWidth(300);
    expect(menu()).toContain('style="width:300px"');
    stored.set('dispatch:sidebar-width', '9999');
    expect(sw.savedSidebarWidth()).toBe(420);
    stored.set('dispatch:sidebar-width', '12');
    expect(sw.savedSidebarWidth()).toBe(180);
    stored.set('dispatch:sidebar-width', 'junk');
    expect(sw.savedSidebarWidth()).toBe(248);
  });

  it('saving the default forgets the width', () => {
    sw.saveSidebarWidth(300);
    sw.saveSidebarWidth(sw.SIDEBAR_DEFAULT);
    expect(stored.has('dispatch:sidebar-width')).toBe(false);
  });

  it('arrow keys move the edge within the limits; Home, End and Enter jump', () => {
    expect(sw.sidebarKeyWidth(248, 'ArrowRight', false)).toBe(264);
    expect(sw.sidebarKeyWidth(248, 'ArrowLeft', true)).toBe(184);
    expect(sw.sidebarKeyWidth(190, 'ArrowLeft', false)).toBe(180);
    expect(sw.sidebarKeyWidth(410, 'ArrowRight', false)).toBe(420);
    expect(sw.sidebarKeyWidth(300, 'Home', false)).toBe(180);
    expect(sw.sidebarKeyWidth(300, 'End', false)).toBe(420);
    expect(sw.sidebarKeyWidth(300, 'Enter', false)).toBe(248);
    expect(sw.sidebarKeyWidth(300, 'a', false)).toBeNull();
  });
});
