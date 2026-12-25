import { ProjectBadge, ProjectKey } from './ProjectBadge.tsx';
import type { ReactNode } from 'react';
import { Link, Outlet, useLocation, useNavigate, useParams, useRouteError, type RouteObject } from 'react-router';
import { Fragment, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type PointerEvent } from 'react';
import { savedScroll, saveScroll, tabTarget, trackLocation, type Tab } from '../nav.ts';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, type AssistantChat, type Inbox, type Me, type ProjectSummary, type Session } from '../api.ts';
import { useVeryWide, useWide } from '../wide.ts';
import { Icon, icons } from './icons.tsx';
import { cx } from './ui.tsx';
import { Notices } from './Notices.tsx';
import { usePlans } from '../planData.ts';
import { openTestCount, useFinalizeGroups } from './manualTests.tsx';
import type { Orchestration } from '../../../src/shared/types.ts';
import { liveGroups, OPEN_STATUSES, waitingCount } from '../activity.ts';
import { planLine } from '../planRecord.ts';
import { byName } from '../projectOrder.ts';
import { clampSidebar, saveSidebarWidth, savedSidebarWidth, SIDEBAR_DEFAULT, SIDEBAR_MAX, SIDEBAR_MIN, sidebarKeyWidth } from '../sidebarWidth.ts';


const BADGE = {
  wait: { bg: 'bg-wait text-on-status', label: 'waiting' },
  run: { bg: 'bg-run text-on-status', label: 'running' },
  unread: { bg: 'bg-accent-strong text-on-accent', label: 'unread' },
};

function TabLink({ tab, current, label, icon, badge, badgeTone = 'wait' }: { tab: Tab; current: Tab; label: string; icon: ReactNode; badge?: number; badgeTone?: keyof typeof BADGE }) {
  const nav = useNavigate();
  const loc = useLocation();
  const active = tab === current;
  return (
    <a
      href={tab}
      onClick={(e) => {
        e.preventDefault();
        nav(tabTarget(tab, loc.pathname + loc.search), { state: { tab } });
      }}
      aria-current={active ? 'page' : undefined}
      className={cx('tab', active ? 'text-fg' : 'text-faint')}
    >
      <span className="relative">
        <svg width="21" height="21" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={active ? 1.9 : 1.6} strokeLinejoin="round" strokeLinecap="round">{icon}</svg>
        {!!badge && (
          <span
            className={cx('absolute -top-1 -right-2 min-w-4 h-4 px-1 rounded-full text-[10px] font-bold leading-4 text-center', BADGE[badgeTone].bg)}
            aria-label={`${badge} ${BADGE[badgeTone].label}`}
          >
            {badge}
          </span>
        )}
      </span>
      {label}
    </a>
  );
}

/**
 * The app's pages inside the Layout. A page that throws while it renders (or loads) shows
 * PageError in the Layout's place for pages, so the tab bar and the menu stay (DISP-223). The
 * Layout's own errorElement is for an error in the Layout itself.
 */
export const layoutRoute = (pages: RouteObject[]): RouteObject => ({
  element: <Layout />,
  errorElement: <PageError />,
  children: [{ errorElement: <PageError />, children: pages.map((p) => (p.path?.includes(':') ? { ...p, element: <ByParams>{p.element}</ByParams> } : p)) }],
});

/**
 * A page made anew for each id in its path (DISP-245): /s/A to /s/B would otherwise keep A's
 * half-typed reply and images, and Send would post them to B.
 */
export function ByParams({ children }: { children: ReactNode }) {
  return <Fragment key={Object.values(useParams()).join('/')}>{children}</Fragment>;
}

/** What a page shows instead of itself when it threw. */
export function PageError() {
  const error = useRouteError();
  const nav = useNavigate();
  const message = error instanceof Error ? error.message : typeof error === 'string' ? error : null;
  return (
    <div role="alert" className="p-4 max-w-xl">
      <h1 className="text-[17px] font-semibold mb-1">This page could not be shown</h1>
      <p className="text-muted text-[14px]">Something on it broke the page. The other tabs still work.</p>
      {message && <p className="text-bad text-sm my-2 break-words">{message}</p>}
      <button type="button" className="text-accent font-medium underline text-[14px]" onClick={() => nav(-1)}>Back</button>
    </div>
  );
}

export function Layout() {
  const { data: inbox } = useQuery({ queryKey: ['inbox'], queryFn: () => api.get<Inbox>('/inbox') });
  // a session whose checks and merge still run does not need you
  const waiting = waitingCount(inbox);
  // same query as the Activity page, so they share one cache entry
  const { data: live = [] } = useQuery({ queryKey: ['sessions', 'live'], queryFn: () => api.get<Session[]>(`/sessions?status=${OPEN_STATUSES}`) });
  const running = live.filter((s) => s.status === 'running').length;
  // same query as the Assistant page, which marks the replies read
  const { data: assistant } = useQuery({ queryKey: ['assistant'], queryFn: () => api.get<AssistantChat>('/assistant') });
  const loc = useLocation();
  // keyed on loc.key too: navigating to the same path is still a navigation (tab change).
  // The one source for the highlighted tab, in the tab bar and the desktop menu alike.
  const current = useMemo(
    () => trackLocation(loc.pathname, loc.search, { key: loc.key, tab: (loc.state as { tab?: Tab } | null)?.tab }),
    [loc.pathname, loc.search, loc.key, loc.state],
  );
  const tabs = (
    <>
      <TabLink tab="/" current={current} label="Inbox" icon={icons.inbox} badge={waiting} />
      <TabLink tab="/activity" current={current} label="Activity" icon={icons.activity} badge={running} badgeTone="run" />
      <TabLink tab="/assistant" current={current} label="Assistant" icon={icons.assistant} badge={assistant?.unread} badgeTone="unread" />
      <TabLink tab="/projects" current={current} label="Projects" icon={icons.projects} />
      <TabLink tab="/settings" current={current} label="Settings" icon={icons.settings} />
    </>
  );
  return (
    <>
      <div className="flex-1 min-h-0 flex">
        <Sidebar inbox={inbox} live={live} tabs={tabs} />
        <div className="flex-1 min-w-0 min-h-0 flex flex-col">
          <Outlet />
        </div>
      </div>
      <nav className="tabbar" aria-label="Main">{tabs}</nav>
      <Notices />
    </>
  );
}

/** Desktop: the tabs as a left menu, with what waits on you, what runs, and every project. */
function Sidebar({ inbox, live, tabs }: { inbox?: Inbox; live: Session[]; tabs: ReactNode }) {
  const loc = useLocation();
  const wide = useWide();
  const { data: projects = [] } = useQuery({ queryKey: ['projects'], queryFn: () => api.get<ProjectSummary[]>('/projects'), enabled: wide });
  // same query as the Activity page: tells a paused orchestrator from one that waits for its steps
  const { data: orchestrations = [] } = useQuery({ queryKey: ['orchestrations'], queryFn: () => api.get<Orchestration[]>('/orchestrations'), enabled: wide });
  const testsLeft = openTestCount(useFinalizeGroups(wide).data);
  const plans = (usePlans(wide).data ?? []).filter((p) => p.state !== 'closed');
  const [width, setWidth] = useState(savedSidebarWidth);
  if (!wide) return null;
  const { needs, running: runningNow, waiting: waitingNow, queued: queuedNow } = liveGroups(live, inbox, orchestrations);
  // every project, in the projects page's order; the open one is marked, not moved (DISP-79)
  const projectList = byName(projects);
  const here = loc.pathname;
  const row = (to: string, children: ReactNode, key: string | number, size = 'h-8') => (
    <Link key={key} to={to} aria-current={here === to ? 'page' : undefined} className={cx('flex items-center gap-2 px-2 rounded-md text-[13px] hover:bg-raised', size, here === to ? 'bg-raised text-fg' : 'text-muted')}>{children}</Link>
  );
  return (
    <aside className="sidebar" aria-label="Menu" style={{ width }}>
      <ResizeHandle width={width} onChange={setWidth} />
      <div className="px-4 h-[52px] flex items-center font-semibold tracking-tight">Dispatch</div>
      <nav className="side-tabs px-2" aria-label="Main">{tabs}</nav>
      <div className="flex-1 min-h-0 overflow-y-auto px-2 pb-4">
        {/* manual tests for later (DISP-314): a quiet count, not something that needs you now */}
        <div className="mt-2">{row('/finalize', <><span className="flex-1">Finalize</span>{testsLeft > 0 && <span className="text-[11px] text-faint">{testsLeft}</span>}</>, 'finalize')}</div>
        {needs.length > 0 && (
          <SideGroup title="Needs you">
            {needs.slice(0, 10).map((n) => row(n.to ?? `/s/${n.id}`, <>
              <span className={cx('size-1.5 rounded-full shrink-0', n.tone === 'bad' ? 'bg-bad' : n.tone === 'ok' ? 'bg-ok' : 'bg-wait')} />
              <ProjectKey k={n.key} className="text-[11px]" />
              {n.reason
                // a failed session: its title, and why it failed below (DISP-81)
                ? <span className="min-w-0 flex flex-col leading-tight"><span className="truncate">{n.title}</span><span className="truncate text-[11px] text-bad" title={n.reason}>{n.reason}</span></span>
                : <span className="truncate">{n.title}</span>}
            </>, `n-${n.to ?? n.id}`, n.reason ? 'h-auto min-h-8 py-1' : undefined))}
          </SideGroup>
        )}
        {runningNow.length > 0 && (
          <SideGroup title="Running">
            {runningNow.slice(0, 10).map(({ session: s }) => row(`/s/${s.id}`, <>
              <span className="size-1.5 rounded-full shrink-0 bg-run animate-pulse" />
              <ProjectKey k={s.project_key} className="text-[11px]" />
              <span className="truncate">{s.title}</span>
            </>, `r-${s.id}`))}
          </SideGroup>
        )}
        {waitingNow.length > 0 && (
          // in progress, but needs nothing from you and runs no turn: says what it waits for (DISP-312)
          <SideGroup title="Waiting">
            {waitingNow.slice(0, 10).map(({ session: s, reason, text }) => row(`/s/${s.id}`, <>
              <span className="size-1.5 rounded-full shrink-0 border border-faint" />
              <ProjectKey k={s.project_key} className="text-[11px]" />
              <span className="truncate flex-1" title={text}>{s.title}</span>
              <span className="shrink-0 text-[11px] text-faint" title={text}>{reason}</span>
            </>, `w-${s.id}`))}
          </SideGroup>
        )}
        {queuedNow.length > 0 && (
          <SideGroup title="Queued">
            {queuedNow.slice(0, 10).map((s) => row(`/s/${s.id}`, <>
              <span className="size-1.5 rounded-full shrink-0 bg-faint" />
              <ProjectKey k={s.project_key} className="text-[11px]" />
              <span className="truncate" title={s.waiting_reason ?? undefined}>{s.title}</span>
            </>, `q-${s.id}`))}
          </SideGroup>
        )}
        {plans.length > 0 && (
          <SideGroup title="Plans">
            {plans.map((p) => row(`/plans/${p.id}`, <span className="min-w-0 flex flex-col leading-tight"><span className="truncate">{p.title}</span><span className="truncate text-[11px] text-faint">{planLine(p)}</span></span>, `plan-${p.id}`, 'h-auto min-h-8 py-1'))}
          </SideGroup>
        )}
        {projectList.length > 0 && (
          <SideGroup title="Projects">
            {projectList.map((p) => row(`/p/${p.key}`, <>
              <ProjectBadge project={p} size={20} />
              <ProjectKey k={p.key} className="text-[11px]" />
              <span className="truncate flex-1">{p.name}</span>
              {p.disabled && <span title="Disabled (read-only)" aria-label="read-only" className="text-wait"><Icon name="lock" size={13} /></span>}
              {!!p.counts?.waiting && <span className="text-[11px] text-wait">{p.counts.waiting}</span>}
            </>, `p-${p.key}`))}
          </SideGroup>
        )}
      </div>
      <SignedInAs />
    </aside>
  );
}

/**
 * The menu's right edge (DISP-283): drag it, or focus it and use the arrow keys, to change the
 * menu's width; a double-click (or Enter) goes back to the default. The width is saved when it settles.
 */
function ResizeHandle({ width, onChange }: { width: number; onChange: (w: number) => void }) {
  const drag = useRef<{ x: number; w: number } | null>(null);
  const set = (w: number) => {
    onChange(w);
    saveSidebarWidth(w);
  };
  const move = (e: PointerEvent<HTMLDivElement>) => {
    if (drag.current) onChange(clampSidebar(drag.current.w + e.clientX - drag.current.x));
  };
  const end = (e: PointerEvent<HTMLDivElement>) => {
    if (!drag.current) return;
    set(clampSidebar(drag.current.w + e.clientX - drag.current.x));
    drag.current = null;
    document.body.classList.remove('resizing');
  };
  return (
    <div
      role="separator"
      aria-orientation="vertical"
      aria-label="Resize menu"
      aria-valuenow={width}
      aria-valuemin={SIDEBAR_MIN}
      aria-valuemax={SIDEBAR_MAX}
      tabIndex={0}
      title="Drag to resize, double-click to reset"
      className="sidebar-handle"
      onPointerDown={(e) => {
        if (e.button !== 0) return;
        e.preventDefault();
        e.currentTarget.setPointerCapture(e.pointerId);
        drag.current = { x: e.clientX, w: width };
        document.body.classList.add('resizing');
      }}
      onPointerMove={move}
      onPointerUp={end}
      onPointerCancel={end}
      onDoubleClick={() => set(SIDEBAR_DEFAULT)}
      onKeyDown={(e: KeyboardEvent<HTMLDivElement>) => {
        const w = sidebarKeyWidth(width, e.key, e.shiftKey);
        if (w === null) return;
        e.preventDefault();
        set(w);
      }}
    />
  );
}

/** The foot of the menu: who is signed in, and Log out (the same as Settings' Sign out). */
function SignedInAs() {
  const qc = useQueryClient();
  // same query as App and Settings
  const { data: me } = useQuery({ queryKey: ['me'], queryFn: () => api.get<Me>('/me') });
  const logout = useMutation({ mutationFn: () => api.post('/logout'), onSuccess: () => qc.invalidateQueries() });
  // no sign-in to end when auth is off
  if (!me?.authed || me.auth_disabled) return null;
  return (
    <div className="shrink-0 flex items-center gap-2 h-11 px-4 border-t border-line text-[13px]">
      <span className="flex-1 min-w-0 truncate text-muted" title={me.user ?? undefined}>{me.user}</span>
      <button type="button" className="shrink-0 text-accent hover:underline underline-offset-2 disabled:opacity-50" disabled={logout.isPending} onClick={() => logout.mutate()}>Log out</button>
    </div>
  );
}

function SideGroup({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="mt-4">
      <div className="px-2 mb-1 text-[11px] font-semibold uppercase tracking-wide text-faint">{title}</div>
      {children}
    </div>
  );
}

/** A screen: sticky header + the one scrolling area. */
/**
 * A screen: sticky header + the one scrolling area. The scroll position is remembered per screen
 * (path + query) and restored on return, retrying briefly while cached content renders.
 * `keepScroll={false}` for screens that manage scrolling themselves (chats pin to the bottom).
 */
/**
 * A screen: header, scrolling content, optional footer (chat input). On desktop, `wide` lets the
 * content use more of the screen (pages lay out columns from `lg`), and `aside` adds a side panel
 * from `xl` (the page shows the same content inline below that width).
 */
export function Page({ title, subtitle, icon, back, actions, children, footer, keepScroll = true, wide, aside }: { title: ReactNode; subtitle?: ReactNode; icon?: ReactNode; back?: string | true; actions?: ReactNode; children: ReactNode; footer?: ReactNode; keepScroll?: boolean; wide?: boolean; aside?: ReactNode }) {
  const nav = useNavigate();
  const loc = useLocation();
  // the side panel exists only where it shows (no hidden copy for screen readers and tests)
  const sidePanel = useVeryWide();
  const key = loc.pathname + loc.search;
  const main = useRef<HTMLElement>(null);

  useLayoutEffect(() => {
    const el = main.current;
    if (!el || !keepScroll) return;
    const target = savedScroll(key);
    if (!target) return;
    let tries = 0;
    let frame = 0;
    const restore = () => {
      el.scrollTop = target;
      if (Math.abs(el.scrollTop - target) > 2 && tries++ < 60) frame = requestAnimationFrame(restore); // content still loading
    };
    restore();
    return () => cancelAnimationFrame(frame);
  }, [key, keepScroll]);

  useEffect(() => {
    const el = main.current;
    if (!el || !keepScroll) return;
    // remember the position as it changes: by cleanup time the element is detached and reads 0
    let last = el.scrollTop;
    let t: number | undefined;
    const onScroll = () => {
      last = el.scrollTop;
      clearTimeout(t);
      t = window.setTimeout(() => saveScroll(key, last), 120);
    };
    el.addEventListener('scroll', onScroll, { passive: true });
    return () => {
      clearTimeout(t);
      saveScroll(key, last);
      el.removeEventListener('scroll', onScroll);
    };
  }, [key, keepScroll]);

  /** Back goes back in history when we came from inside the app, so the list keeps its place. */
  const goBack = () => {
    const idx = (window.history.state as { idx?: number } | null)?.idx ?? 0;
    if (idx > 0) nav(-1);
    else nav(back === true ? '/' : (back as string), { replace: true });
  };

  return (
    <>
      <header className="shell-head">
        <div className="flex items-center gap-1 h-full px-2">
          {back && (
            <button
              onClick={goBack}
              className="h-10 w-9 flex items-center justify-center text-muted shrink-0"
              aria-label="Back"
            >
              <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round"><path d="M15 5l-7 7 7 7" /></svg>
            </button>
          )}
          {icon && <span className={cx('shrink-0 mr-1', !back && 'pl-2')}>{icon}</span>}
          <div className={cx('min-w-0 flex-1', !back && !icon && 'pl-2')}>
            <h1 className="font-semibold truncate leading-tight">{title}</h1>
            {subtitle && <div className="text-[12px] text-muted truncate leading-tight">{subtitle}</div>}
          </div>
          <div className="flex items-center gap-1 shrink-0">{actions}</div>
        </div>
      </header>
      <div className="flex flex-1 min-h-0">
        <div className="flex flex-col flex-1 min-w-0">
          <main ref={main} className="scroll-area">
            <div className={cx('mx-auto pb-8', wide ? 'max-w-3xl lg:max-w-6xl lg:px-3' : 'max-w-3xl')}>{children}</div>
          </main>
          {/* the input lines up with the conversation above it */}
          {footer && <div className="shrink-0 border-t border-line bg-panel"><div className="mx-auto max-w-3xl">{footer}</div></div>}
        </div>
        {aside && sidePanel && <aside className="flex flex-col w-[340px] shrink-0 min-h-0 overflow-y-auto border-l border-line bg-panel pb-6">{aside}</aside>}
      </div>
    </>
  );
}
