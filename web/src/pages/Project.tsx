import { PROJECT_ICON_PATHS, ProjectBadge, lookColor } from '../components/ProjectBadge.tsx';
import { PROJECT_COLORS, PROJECT_COLOR_NAMES, PROJECT_ICONS } from '../../../src/shared/projectLook.ts';
import { Icon } from '../components/icons.tsx';
import { useEffect, useRef, useState } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router';
import { useMutation, useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query';
import { SOURCE_KINDS, type ItemType } from '../../../src/shared/types.ts';
import { api, type Item, type ProjectSummary, type ReleaseOption, type ReleaseProposal, type Repo, type Session, type SourceSummary } from '../api.ts';
import { MANY_RELEASE_ITEMS, normalizeVersion, VERSION_RE } from '../../../src/shared/release.ts';
import { Page } from '../components/Layout.tsx';
import { ItemRow, NewItemForm, SessionRow, useFacets } from '../components/items.tsx';
import { BatchForm } from '../components/batch.tsx';
import { Schedules } from '../components/schedules.tsx';
import { ProjectPrs, useProjectPrs } from '../components/projectPrs.tsx';
import { GithubAccessPanel, GithubConnectBanner } from '../components/githubAccess.tsx';
import { useAccounts } from '../accounts.ts';
import { useWorkers, workerName } from '../workers.ts';
import { DEFAULT_ITEM_SORT, ITEM_SORT_GROUPS, itemSortOption, sortItems, type ItemSort } from '../itemSort.ts';
import { fetchItems, itemsKey, toggleMarked } from '../itemsCache.ts';
import { useVeryWide, useWide } from '../wide.ts';
import { messageTime } from '../time.ts';
import { ItemDetail } from './ItemDetail.tsx';
import { Button, Card, Chip, CloseButton, Empty, ErrorText, Field, Section, Segmented, Sheet, cx, inputCls, loadingText, timeAgo } from '../components/ui.tsx';

type Tab = 'backlog' | 'bugs' | 'sessions' | 'prs' | 'sources' | 'settings';

export function Project() {
  const { key = '' } = useParams();
  const [params, setParams] = useSearchParams();
  const tab = (params.get('tab') as Tab) ?? 'backlog';
  const nav = useNavigate();
  const [sheet, setSheet] = useState<null | 'item' | 'batch' | 'planner' | 'release'>(null);
  const [selectMode, setSelectMode] = useState(false);
  const wide = useWide();
  const veryWide = useVeryWide();
  const openItem = Number(params.get('item')) || null;
  const setOpenItem = (id: number | null) => {
    const next = new URLSearchParams(params);
    next.delete('new');
    if (id) next.set('item', String(id));
    else {
      next.delete('item');
      next.delete('discuss');
    }
    setParams(next, { replace: true });
  };
  /** desktop: the new-item form opens in the side panel (?new=1) */
  const openNew = () => {
    const next = new URLSearchParams(params);
    next.delete('item');
    next.delete('discuss');
    next.set('new', '1');
    setParams(next, { replace: true });
  };
  const { data: project, error: loadError } = useQuery({ queryKey: ['project', key], queryFn: () => api.get<ProjectSummary>(`/projects/${key}`) });
  // the open items only: done and canceled ones load when the list's Closed section is shown (DISP-161)
  const { data: items = [] } = useQuery({
    queryKey: itemsKey(project?.id, 'open'),
    queryFn: () => fetchItems(key, 'open'),
    enabled: !!project,
  });
  // the workers that can release one of this project's repos now
  const { data: releases = [] } = useQuery({
    queryKey: ['releases', key],
    queryFn: () => api.get<ReleaseOption[]>(`/projects/${key}/releases`),
    enabled: !!project,
    staleTime: 15_000,
  });
  // the open pull requests of its GitHub repos: their count is in the tab's label (DISP-111)
  const openPrs = useProjectPrs(key, !!project).data?.prs.length ?? 0;
  const qc = useQueryClient();
  const toggle = useMutation(toggleMarked(qc));
  if (!project) return <Page title={key} back="/projects"><Empty>{loadingText(loadError)}</Empty></Page>;

  const marked = items.filter((i) => i.marked);
  const type: ItemType = tab === 'bugs' ? 'bug' : 'backlog';
  // desktop has room for the checkboxes all the time
  const selecting = wide || selectMode || marked.length > 0;
  const listTab = tab === 'backlog' || tab === 'bugs';
  const creating = wide && listTab && params.get('new') === '1';
  const drawer = wide && listTab && openItem && !creating;
  // item | chat side by side in the drawer when there is room; the list gets narrower
  const discussing = veryWide && params.get('discuss') === '1';
  // a new Assistant chat with this project tagged (DISP-84); on a phone the icon only
  const ask = (
    <Button small variant="ghost" onClick={() => nav(`/assistant?project=${encodeURIComponent(project.key)}`)} aria-label={`Ask the Assistant about ${project.key}`}>
      <Icon name="assistant" size={16} />{wide && ' Ask'}
    </Button>
  );

  return (
    <div className="flex-1 min-h-0 flex">
    <div className="flex-1 min-w-0 flex flex-col">
    <Page
      wide={!drawer}
      icon={<ProjectBadge project={project} size={32} />}
      title={project.name}
      subtitle={<span style={{ color: lookColor(project) }} className="font-semibold">{project.key}</span>}
      back="/projects"
      // locking is deliberate (DISP-76): only in Settings; the header only shows that it is locked.
      // Ask opens a new Assistant chat with this project tagged (DISP-84), locked or not: the Assistant can unlock it.
      actions={project.disabled ? (
        <>
        {ask}
        <span role="status" aria-label="Project locked" title="Locked: read-only, schedules paused" className="flex items-center gap-1 px-2 text-[13px] font-medium text-wait"><Icon name="lock" size={16} /> Locked</span>
        </>
      ) : (
        <>
          {releases.length > 0 && <Button small variant="ghost" onClick={() => setSheet('release')} aria-label="Create release">Release</Button>}
          <Button small variant="ghost" onClick={() => setSheet('planner')} aria-label="Plan with Claude"><Icon name="discuss" size={16} /> Plan</Button>
          {ask}
          {listTab && (wide ? (
            <Button small variant="primary" className="ml-1 pl-2" onClick={openNew}><Icon name="plus" size={18} strokeWidth={2} /> {tab === 'bugs' ? 'New bug' : 'New item'}</Button>
          ) : (
            <button onClick={() => setSheet('item')} aria-label="New item" className="size-10 flex items-center justify-center rounded-lg text-fg active:bg-raised"><Icon name="plus" size={24} strokeWidth={2} /></button>
          ))}
        </>
      )}
      footer={marked.length > 0 && (tab === 'backlog' || tab === 'bugs') ? (
        <div className="flex items-center gap-2 px-3 py-2">
          <span className="flex-1 text-[14px]">{marked.length} marked for the agent</span>
          <Button small onClick={() => { marked.forEach((m) => toggle.mutate(m)); setSelectMode(false); }}>Clear</Button>
          <Button small variant="primary" onClick={() => setSheet('batch')}>Start batch</Button>
        </div>
      ) : undefined}
    >
      {project.disabled && <DisabledBanner project={project} />}
      {!project.disabled && <GithubConnectBanner projectKey={project.key} />}
      <div className="px-3 pt-3 overflow-x-auto">
        <Segmented<Tab>
          row
          value={tab}
          onChange={(t) => setParams(openItem ? { tab: t, item: String(openItem) } : { tab: t }, { replace: true })}
          options={[
            { value: 'backlog', label: 'Backlog' },
            { value: 'bugs', label: 'Bugs' },
            { value: 'sessions', label: 'Sessions' },
            { value: 'prs', label: openPrs ? `PRs · ${openPrs}` : 'PRs' },
            { value: 'sources', label: 'Sources' },
            { value: 'settings', label: 'Settings' },
          ]}
        />
      </div>

      {(tab === 'backlog' || tab === 'bugs') && (
        <ItemList
          key={project.key}
          items={items.filter((i) => i.type === type)}
          type={type}
          project={project}
          onToggle={(it) => toggle.mutate(it)}
          selectMode={selecting}
          wide={wide}
          openItem={drawer ? openItem : null}
          onOpen={wide ? (it) => setOpenItem(it.id) : undefined}
          setSelectMode={(v) => {
            setSelectMode(v);
            if (!v) marked.forEach((m) => toggle.mutate(m));
          }}
        />
      )}
      {tab === 'sessions' && <ProjectSessions project={project} />}
      {tab === 'prs' && <ProjectPrs project={project} />}
      {tab === 'sources' && <Sources project={project} />}
      {tab === 'settings' && <ProjectSettings key={project.key} project={project} />}

      <Sheet open={sheet === 'item'} onClose={() => setSheet(null)} title={tab === 'bugs' ? 'New bug' : 'New backlog item'}>
        <NewItemForm project={project} type={type} onDone={() => setSheet(null)} />
      </Sheet>
      <Sheet open={sheet === 'batch'} onClose={() => setSheet(null)} title="Start batch">
        <GithubConnectBanner projectKey={project.key} className="mb-3" />
        <BatchForm project={project} items={marked} onStarted={(s) => nav(`/s/${s.id}`)} />
      </Sheet>
      <Sheet open={sheet === 'planner'} onClose={() => setSheet(null)} title="Plan with Claude">
        <GithubConnectBanner projectKey={project.key} className="mb-3" />
        <PlannerForm project={project} onStarted={(s) => nav(`/s/${s.id}`)} />
      </Sheet>
      <Sheet open={sheet === 'release'} onClose={() => setSheet(null)} title="Create release">
        {sheet === 'release' && <ReleaseForm project={project} options={releases} onStarted={(s) => nav(`/s/${s.id}`)} />}
      </Sheet>
    </Page>
    </div>
    {creating && (
      <aside className="w-[min(560px,46%)] shrink-0 min-h-0 flex flex-col border-l border-line bg-bg" aria-label="New item">
        <Page title={tab === 'bugs' ? 'New bug' : 'New backlog item'} subtitle={project.name} keepScroll={false} actions={<CloseButton onClick={() => setOpenItem(null)} label="Close" />}>
          <div className="px-4 pt-4">
            <NewItemForm key={type} project={project} type={type} onDone={(it) => setOpenItem(it.id)} />
          </div>
        </Page>
      </aside>
    )}
    {drawer && (
      <aside className={cx('shrink-0 min-h-0 flex flex-col border-l border-line bg-bg', discussing ? 'w-[min(1000px,68%)]' : 'w-[min(560px,46%)]')} aria-label="Item">
        <ItemDetail key={openItem} itemId={openItem} onClose={() => setOpenItem(null)} />
      </aside>
    )}
    </div>
  );
}

interface ListFilter { q: string; tags: string[]; modules: string[]; importance: number[]; wrap: boolean; sort: ItemSort }
const NO_FILTER = { q: '', tags: [], modules: [], importance: [] };
const LIST_DEFAULTS: ListFilter = { ...NO_FILTER, wrap: false, sort: DEFAULT_ITEM_SORT };

/** Filter, sort + display settings, remembered per project on this device. */
function useListFilter(projectKey: string) {
  const storageKey = `dispatch:list:${projectKey}`;
  const [f, setF] = useState<ListFilter>(() => {
    try {
      const saved = { ...LIST_DEFAULTS, ...JSON.parse(localStorage.getItem(storageKey) ?? '{}') };
      return { ...saved, sort: itemSortOption(saved.sort).value };
    } catch {
      return LIST_DEFAULTS;
    }
  });
  const update = (patch: Partial<ListFilter>) => {
    const next = { ...f, ...patch };
    setF(next);
    localStorage.setItem(storageKey, JSON.stringify(next));
  };
  return [f, update] as const;
}

function matches(it: Item, f: ListFilter) {
  const lower = (xs: string[]) => xs.map((x) => x.toLowerCase());
  if (f.q.trim()) {
    const words = f.q.toLowerCase().split(/\s+/).filter(Boolean);
    const hay = [it.key, it.title, it.body_md, ...it.labels, ...it.modules].join(' ').toLowerCase();
    if (!words.every((w) => hay.includes(w))) return false;
  }
  if (f.tags.length && !lower(it.labels).some((t) => lower(f.tags).includes(t))) return false;
  if (f.modules.length && !lower(it.modules).some((m) => lower(f.modules).includes(m))) return false;
  if (f.importance.length && !f.importance.includes(it.importance)) return false;
  return true;
}

const chipCls = (on: boolean) => cx('rounded-md border text-[13px] min-h-8 px-2.5 py-1 text-left', on ? 'border-accent bg-accent/15 text-fg' : 'border-line text-muted');

function ToggleChips({ label, options, value, onChange }: { label: string; options: { value: string | number; label: string }[]; value: (string | number)[]; onChange: (v: (string | number)[]) => void }) {
  if (!options.length) return null;
  return (
    <div className="mb-4" role="group" aria-label={label}>
      <div className="text-[13px] text-muted mb-1.5">{label}</div>
      <div className="flex flex-wrap gap-1.5">
        {options.map((o) => {
          const on = value.includes(o.value);
          return (
            <button
              key={String(o.value)}
              type="button"
              aria-pressed={on}
              onClick={() => onChange(on ? value.filter((v) => v !== o.value) : [...value, o.value])}
              className={chipCls(on)}
            >
              {o.label}
            </button>
          );
        })}
      </div>
    </div>
  );
}

function ItemList({ items, type, project, onToggle, selectMode, setSelectMode, wide, openItem, onOpen }: {
  items: Item[];
  type: ItemType;
  project: ProjectSummary;
  onToggle: (it: Item) => void;
  selectMode: boolean;
  setSelectMode: (v: boolean) => void;
  wide: boolean;
  openItem: number | null;
  onOpen?: (it: Item) => void;
}) {
  const [showClosed, setShowClosed] = useState(false);
  const { data: closedItems } = useQuery({
    queryKey: itemsKey(project.id, 'closed'),
    queryFn: () => fetchItems(project.key, 'closed'),
    enabled: showClosed,
  });
  const [filterOpen, setFilterOpen] = useState(false);
  const [sortOpen, setSortOpen] = useState(false);
  const [f, setF] = useListFilter(project.key);
  const { data: facets } = useFacets(project.key);
  const active = f.tags.length + f.modules.length + f.importance.length;
  const sort = itemSortOption(f.sort);
  const shown = sortItems(items.filter((i) => matches(i, f)), sort.value);
  const held = shown.filter((i) => i.status === 'hold');
  const closed = sortItems((closedItems ?? []).filter((i) => i.type === type && matches(i, f)), sort.value);
  const groups = [
    { title: 'In review', items: shown.filter((i) => i.status === 'in_review') },
    { title: 'In progress', items: shown.filter((i) => i.status === 'in_progress') },
    { title: 'Todo', items: shown.filter((i) => i.status === 'todo') },
    { title: 'Triage', items: shown.filter((i) => i.status === 'triage') },
    { title: 'Backlog', items: shown.filter((i) => i.status === 'backlog') },
  ].filter((g) => g.items.length);
  const row = (it: Item, markable = true) => (
    <ItemRow
      key={it.id}
      item={it}
      project={project}
      wrap={f.wrap}
      selectMode={markable && selectMode}
      onToggle={onToggle}
      onOpen={onOpen}
      active={it.id === openItem}
      roomy={!openItem}
      onLongPress={markable ? (x) => { setSelectMode(true); if (!x.marked) onToggle(x); } : undefined}
    />
  );
  return (
    <>
      <div className="flex items-center gap-2 px-3 pt-3">
        <div className="relative flex-1">
          <input
            type="search"
            className={cx(inputCls, 'h-9 py-1 pl-8')}
            placeholder="Search"
            value={f.q}
            onChange={(e) => setF({ q: e.target.value })}
            aria-label="Search items"
          />
          <svg className="absolute left-2.5 top-1/2 -translate-y-1/2 text-faint" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><circle cx="11" cy="11" r="7" /><path d="M20 20l-4-4" /></svg>
        </div>
        <Button small onClick={() => setFilterOpen(true)} aria-label="Filter and view">
          Filter{active > 0 && <span className="ml-0.5 min-w-4 h-4 px-1 rounded-full bg-accent-strong text-on-accent text-[10px] leading-4">{active}</span>}
        </Button>
        <Button small className="whitespace-nowrap" onClick={() => setSortOpen(true)} aria-label={`Sort: ${sort.label}`}>
          <Icon name="sort" size={14} /> {sort.short}
        </Button>
        {!wide && <Button small variant={selectMode ? 'primary' : 'secondary'} onClick={() => setSelectMode(!selectMode)}>{selectMode ? 'Done' : 'Select'}</Button>}
      </div>
      {(active > 0 || f.q) && (
        <div className="px-4 pt-2 text-[12px] text-muted flex items-center gap-2">
          {shown.length} of {items.length} shown
          <button className="text-accent" onClick={() => setF(NO_FILTER)}>Clear</button>
        </div>
      )}
      {!groups.length && !held.length && <Empty>{items.length ? 'Nothing matches.' : 'Nothing open. Tap + to add one.'}</Empty>}
      {groups.map((g) => (
        <Section key={g.title} title={`${g.title} · ${g.items.length}`}>
          <Card>{g.items.map((it) => row(it))}</Card>
        </Section>
      ))}
      {held.length > 0 && (
        <Section title={`On hold · ${held.length}`}>
          <Card>{held.map((it) => row(it))}</Card>
        </Section>
      )}
      <Section title={closedItems ? `Closed · ${closed.length}` : 'Closed'} action={<button className="text-[12px] text-accent" onClick={() => setShowClosed(!showClosed)}>{showClosed ? 'Hide' : 'Show'}</button>}>
        {showClosed && (!closedItems ? <Empty>Loading…</Empty> : closed.length ? <Card>{closed.map((it) => row(it, false))}</Card> : <Empty>Nothing closed.</Empty>)}
      </Section>
      <Sheet open={filterOpen} onClose={() => setFilterOpen(false)} title="Filter and view">
        <ToggleChips
          label="Importance"
          options={project.importance_scale.map((l, i) => ({ value: i + 1, label: l })).reverse()}
          value={f.importance}
          onChange={(v) => setF({ importance: v as number[] })}
        />
        <ToggleChips label="Modules" options={(facets?.modules ?? []).map((m) => ({ value: m.name, label: `${m.name} · ${m.count}` }))} value={f.modules} onChange={(v) => setF({ modules: v as string[] })} />
        <ToggleChips label="Tags" options={(facets?.tags ?? []).map((t) => ({ value: t.name, label: `#${t.name} · ${t.count}` }))} value={f.tags} onChange={(v) => setF({ tags: v as string[] })} />
        {!facets?.tags.length && !facets?.modules.length && <p className="text-[13px] text-faint mb-4">No tags or modules yet. Add them on an item, or ask the assistant to tag the backlog.</p>}
        <label className="flex items-center justify-between text-[14px] py-2 border-t border-line">
          Show full titles, tags and modules
          <input type="checkbox" checked={f.wrap} onChange={(e) => setF({ wrap: e.target.checked })} className="size-5 accent-[var(--color-accent-strong)]" />
        </label>
        <div className="flex gap-2 mt-3">
          <Button className="flex-1" onClick={() => setF(NO_FILTER)}>Clear filters</Button>
          <Button variant="primary" className="flex-1" onClick={() => setFilterOpen(false)}>Show {shown.length}</Button>
        </div>
      </Sheet>
      <Sheet open={sortOpen} onClose={() => setSortOpen(false)} title="Sort">
        {ITEM_SORT_GROUPS.map((g) => (
          <div key={g.label} className="mb-4 last:mb-0" role="group" aria-label={g.label}>
            <div className="text-[13px] text-muted mb-1.5">{g.label}</div>
            <div className="flex flex-wrap gap-1.5">
              {g.options.map((o) => (
                <button
                  key={o.value}
                  type="button"
                  aria-pressed={o.value === sort.value}
                  onClick={() => { setF({ sort: o.value }); setSortOpen(false); }}
                  className={chipCls(o.value === sort.value)}
                >
                  {o.label}
                </button>
              ))}
            </div>
          </div>
        ))}
      </Sheet>
    </>
  );
}

function PlannerForm({ project, onStarted }: { project: ProjectSummary; onStarted: (s: Session) => void }) {
  const [prompt, setPrompt] = useState('');
  const start = useMutation({ mutationFn: () => api.post<Session>(`/projects/${project.key}/planner`, { prompt }), onSuccess: onStarted });
  return (
    <form onSubmit={(e) => { e.preventDefault(); start.mutate(); }}>
      <p className="text-[13px] text-muted mb-3">Claude reads the code and the tracker (no changes) and proposes the next batch as a card you can edit and start.</p>
      <Field label="What do you want to focus on? (optional)">
        <textarea className={cx(inputCls, 'min-h-24')} value={prompt} onChange={(e) => setPrompt(e.target.value)} placeholder="e.g. quick wins before the release" />
      </Field>
      <ErrorText error={start.error} />
      <Button variant="primary" className="w-full" disabled={start.isPending}>Start planning chat</Button>
    </form>
  );
}

const FROM = { tag: 'git tag', file: 'VERSION file', label: 'Dispatch labels' };

/** Review the proposed version, edit it, and start the release on the worker that offers it. */
function ReleaseForm({ project, options, onStarted }: { project: ProjectSummary; options: ReleaseOption[]; onStarted: (s: Session) => void }) {
  const [pick, setPick] = useState(0);
  const opt = options[Math.min(pick, options.length - 1)];
  // a repo with release channels (DISP-279): Beta first, the default; a Beta can package an older commit
  const channels = [...(opt?.channels ?? [])].sort((a, b) => Number(b.default) - Number(a.default));
  const [channel, setChannel] = useState('');
  const [commit, setCommit] = useState('');
  useEffect(() => { setChannel(''); setCommit(''); }, [opt?.worker_id, opt?.repo_id, opt?.label_prefix]);
  useEffect(() => setCommit(''), [channel]);
  const query = `worker_id=${opt?.worker_id}&repo_id=${opt?.repo_id}&label_prefix=${encodeURIComponent(opt?.label_prefix ?? '')}${channel ? `&channel=${channel}` : ''}${commit ? `&commit=${commit}` : ''}`;
  const { data: proposal, error, isFetching } = useQuery({
    queryKey: ['release-proposal', project.key, opt?.worker_id, opt?.repo_id, opt?.label_prefix, channel, commit],
    queryFn: () => api.get<ReleaseProposal>(`/projects/${project.key}/releases/proposal?${query}`),
    enabled: !!opt,
  });
  const [version, setVersion] = useState('');
  useEffect(() => setVersion(proposal?.proposed ?? ''), [proposal?.proposed, opt?.worker_id, opt?.repo_id, opt?.label_prefix]);
  const [confirmMany, setConfirmMany] = useState(false);
  useEffect(() => setConfirmMany(false), [opt?.worker_id, opt?.repo_id, opt?.label_prefix]);
  const start = useMutation({
    mutationFn: () => api.post<Session>(`/projects/${project.key}/releases`, {
      worker_id: opt.worker_id, repo_id: opt.repo_id, label_prefix: opt.label_prefix, version, confirm_many: confirmMany,
      ...(proposal?.channel ? { channel: proposal.channel.name, ...(proposal.commits.length ? { commit: proposal.commit } : {}) } : {}),
    }),
    onSuccess: onStarted,
  });
  if (!opt) return <Empty>No worker offers a release of this project now.</Empty>;
  const final = normalizeVersion(version, proposal?.last?.version ?? proposal?.proposed ?? null);
  const valid = VERSION_RE.test(final);
  const items = proposal?.items ?? [];
  const labels = proposal?.channel?.labels ?? true;
  const many = labels && items.length > MANY_RELEASE_ITEMS;
  return (
    <form onSubmit={(e) => { e.preventDefault(); start.mutate(); }}>
      <p className="text-[13px] text-muted mb-3">Claude writes the changelog from the done items, runs the release on the worker, and labels the items once the release succeeded.</p>
      {options.length > 1 ? (
        <Field label="Release">
          <select className={inputCls} value={pick} onChange={(e) => setPick(Number(e.target.value))}>
            {options.map((o, i) => <option key={`${o.worker_id}-${o.repo_id}-${o.label_prefix}`} value={i}>{o.repo} · {o.worker} ({o.label_prefix})</option>)}
          </select>
        </Field>
      ) : (
        <div className="text-[14px] mb-3"><span className="font-medium">{opt.repo}</span> <span className="text-muted">on worker {opt.worker}</span></div>
      )}
      {channels.length > 0 && (
        <Field label="Channel">
          <select className={inputCls} value={channel || proposal?.channel?.name || channels[0].name} onChange={(e) => setChannel(e.target.value)}>
            {channels.map((c) => <option key={c.name} value={c.name}>{c.name}{c.pre ? ` (X.Y.Z-${c.pre}.N, the tip of the default branch)` : ''}</option>)}
          </select>
        </Field>
      )}
      {!!proposal?.commits.length && (
        <Field label="Commit">
          <select className={cx(inputCls, 'font-mono')} value={commit || proposal.commit || ''} onChange={(e) => setCommit(e.target.value)}>
            {proposal.commits.map((c) => <option key={c.sha} value={c.sha}>{c.sha.slice(0, 10)} {c.subject}</option>)}
          </select>
        </Field>
      )}
      <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-[13px] mb-3">
        <dt className="text-muted">Last release</dt>
        <dd>{proposal ? (proposal.last ? `${proposal.last.version} (${FROM[proposal.last.from]})${proposal.last.date ? `, ${messageTime(proposal.last.date)}` : ''}` : 'none found') : isFetching ? 'reading…' : '—'}</dd>
        {proposal?.commit && proposal.channel?.pre && <><dt className="text-muted">Commit</dt><dd className="font-mono">{proposal.commit.slice(0, 10)} (tip)</dd></>}
        <dt className="text-muted">Runs</dt>
        <dd className="font-mono break-all">{(proposal?.command ?? opt.command) ?? "the repo's own release steps"}</dd>
        {opt.notes && <><dt className="text-muted">Notes</dt><dd>{opt.notes}</dd></>}
      </dl>
      {proposal?.warning && <p className="text-[13px] text-wait mb-3">{proposal.warning}</p>}
      <ErrorText error={error} />
      <Field label={`Version${proposal ? ` (proposed: ${proposal.proposed})` : ''}`}>
        <input className={cx(inputCls, 'font-mono')} value={version} onChange={(e) => setVersion(e.target.value)} placeholder="v1.2.3" aria-label="Version" />
      </Field>
      <p className={cx('text-[12px] -mt-2 mb-3', valid || !version ? 'text-muted' : 'text-bad')}>
        {valid ? (labels ? <>Items get the label <span className="font-mono">{opt.label_prefix}{final}</span></> : 'This channel labels no items: the release that ships them does.') : version ? 'A version looks like v1.2.3' : ''}
      </p>
      <Section title={`${proposal?.channel ? 'In this package' : `Done since ${proposal?.since ? proposal.since.version : 'the last release'}`} · ${items.length}`}>
        {items.length ? (
          <Card>
            {items.map((it) => (
              <div key={it.id} className="flex items-center gap-2 px-3 py-2 border-b border-line last:border-b-0 text-[14px]">
                <span className="text-muted font-mono text-[12px]">{it.key}</span>
                <span className="flex-1 min-w-0 truncate">{it.title}</span>
                {it.type === 'bug' && <Chip tone="bad">bug</Chip>}
              </div>
            ))}
          </Card>
        ) : <Empty>{proposal ? 'Nothing done since the last release.' : 'Loading…'}</Empty>}
      </Section>
      {!!proposal?.older && <p className="text-[12px] text-muted mt-2">{proposal.older} other done {proposal.older === 1 ? 'item has' : 'items have'} no release label. {proposal.older === 1 ? 'It is' : 'They are'} not in this release.</p>}
      {many && (
        <label className="flex items-start gap-2 text-[13px] text-wait mt-3">
          <input type="checkbox" checked={confirmMany} onChange={(e) => setConfirmMany(e.target.checked)} className="mt-0.5 size-4 accent-[var(--color-accent-strong)]" />
          <span>This release labels {items.length} items. Confirm that they all belong in it.</span>
        </label>
      )}
      <ErrorText error={start.error} />
      <Button variant="primary" className="w-full mt-3" disabled={!proposal || (labels && !items.length) || !valid || (many && !confirmMany) || start.isPending}>Create release {valid ? final : ''}</Button>
    </form>
  );
}

function ProjectSessions({ project }: { project: ProjectSummary }) {
  const { data = [] } = useQuery({ queryKey: ['sessions', 'project', project.key], queryFn: () => api.get<Session[]>(`/sessions?project=${project.key}`) });
  return (
    <>
      <Schedules project={project} />
      <Section title="Sessions" action={<Link to={`/p/${project.key}/costs`} className="text-[13px] font-medium text-accent">Cost and time</Link>}>
        {data.length ? <Card>{data.map((s) => <SessionRow key={s.id} s={s} />)}</Card> : <Empty>No sessions yet.</Empty>}
      </Section>
    </>
  );
}

function Sources({ project }: { project: ProjectSummary }) {
  const nav = useNavigate();
  const [adding, setAdding] = useState(false);
  const { data = [] } = useQuery({ queryKey: ['sources', project.id], queryFn: () => api.get<SourceSummary[]>(`/projects/${project.key}/sources`) });
  return (
    <>
      <div className="px-3 mt-3"><Button className="w-full" onClick={() => setAdding(true)}>+ Capture retro or report</Button></div>
      {!data.length && <Empty>Sources are retros, skill-run reports and user reports. Items split from them link back here.</Empty>}
      {data.length > 0 && (
        <Card className="mt-3">
          {data.map((s) => (
            <Link key={s.id} to={`/sources/${s.id}`} className="block px-3 py-2.5 border-b border-line last:border-b-0 active:bg-raised">
              <div className="flex items-center gap-2">
                <span className="flex-1 min-w-0 truncate font-medium">{s.title}</span>
                <Chip>{s.kind.replace('_', ' ')}</Chip>
              </div>
              <div className="text-[13px] text-muted mt-0.5">
                {[s.reporter, s.version_tag, s.skill_name].filter(Boolean).join(' · ') || '—'} · {s.item_count} items · {timeAgo(s.created_at)}
              </div>
            </Link>
          ))}
        </Card>
      )}
      <Sheet open={adding} onClose={() => setAdding(false)} title="Capture source">
        <NewSourceForm project={project} onDone={(id) => nav(`/sources/${id}`)} />
      </Sheet>
    </>
  );
}

function NewSourceForm({ project, onDone }: { project: ProjectSummary; onDone: (id: number) => void }) {
  const qc = useQueryClient();
  const [f, setF] = useState({ kind: 'retro', title: '', body_md: '', reporter: '', version_tag: '', skill_name: '' });
  const create = useMutation({
    mutationFn: () => api.post<{ id: number }>(`/projects/${project.key}/sources`, {
      ...f, reporter: f.reporter || null, version_tag: f.version_tag || null, skill_name: f.skill_name || null,
    }),
    onSuccess: (s) => {
      qc.invalidateQueries({ queryKey: ['sources', project.id] }); // the list has it when you go back (DISP-248)
      onDone(s.id);
    },
  });
  const set = (k: keyof typeof f) => (e: { target: { value: string } }) => setF({ ...f, [k]: e.target.value });
  return (
    <form onSubmit={(e) => { e.preventDefault(); create.mutate(); }}>
      <Field label="Kind">
        <select className={inputCls} value={f.kind} onChange={set('kind')}>
          {SOURCE_KINDS.filter((k) => k !== 'agent_session').map((k) => <option key={k} value={k}>{k.replace('_', ' ')}</option>)}
        </select>
      </Field>
      <Field label="Title"><input className={inputCls} value={f.title} onChange={set('title')} autoFocus /></Field>
      <div className="grid grid-cols-2 gap-x-2">
        <Field label="Reporter"><input className={inputCls} value={f.reporter} onChange={set('reporter')} placeholder="who" /></Field>
        <Field label="Version tag"><input className={inputCls} value={f.version_tag} onChange={set('version_tag')} placeholder="v1.4.2" /></Field>
      </div>
      <Field label="Skill (if from a skill run)"><input className={inputCls} value={f.skill_name} onChange={set('skill_name')} /></Field>
      <Field label="Retro / report text (markdown)"><textarea className={cx(inputCls, 'min-h-48 font-mono text-[14px]')} value={f.body_md} onChange={set('body_md')} /></Field>
      <ErrorText error={create.error} />
      <Button variant="primary" className="w-full" disabled={!f.title || create.isPending}>Save source</Button>
    </form>
  );
}

/** Where this project's work runs: its default worker, and prose the planner reads to choose. */
function ProjectWorkers({ project, onSave, text, onText, onBlur }: { project: ProjectSummary; onSave: (patch: object) => void; text: string; onText: (text: string) => void; onBlur: () => void }) {
  const { data } = useWorkers();
  const local = project.repos.find((r) => r.kind === 'local' && r.worker_id);
  return (
    <Section title="Where work runs">
      <Card className="p-3">
        <Field label="Default worker" hint={local ? 'Its local repos are on this worker, so every session runs there.' : undefined}>
          <select className={inputCls} disabled={!!local} value={String(local?.worker_id ?? project.worker_id ?? '')} onChange={(e) => onSave({ worker_id: e.target.value ? Number(e.target.value) : null })} aria-label="Default worker">
            <option value="">The global default ({workerName(data?.workers, data?.default_worker_id)})</option>
            {data?.workers.map((w) => <option key={w.id} value={w.id}>{w.name}</option>)}
          </select>
        </Field>
        <Field label="Rules for the planner" hint="When to use which worker, and what no worker can do yet. The planner reads this with each worker's description.">
          <textarea className={cx(inputCls, 'min-h-20')} value={text} onChange={(e) => onText(e.target.value)} onBlur={onBlur} placeholder="e.g. Use the desktop only for work that runs PowerPoint. Everything else runs on linux." aria-label="Where work runs" />
        </Field>
      </Card>
    </Section>
  );
}

/** The project's own settings: each saves when it changes, and Revert restores them all (DISP-96). */
const SETTING_KEYS = ['name', 'description', 'importance_scale', 'effort_scale', 'color', 'icon', 'worker_id', 'placement_md', 'default_force_plan', 'agents_edit_items', 'github_project_only', 'neighbours', 'muted', 'github_account', 'claude_allowed', 'claude_account', 'disabled'] as const;
type ProjectValues = Pick<ProjectSummary, (typeof SETTING_KEYS)[number]>;
const valuesOf = (p: ProjectSummary) => Object.fromEntries(SETTING_KEYS.map((k) => [k, p[k]])) as ProjectValues;
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/** The text fields as typed. They save when typing stops or the field is left, not per keystroke. */
type Drafts = { name: string; description: string; importance: string; effort: string; placement_md: string };
const draftsOf = (p: Pick<ProjectSummary, 'name' | 'description' | 'importance_scale' | 'effort_scale' | 'placement_md'>): Drafts =>
  ({ name: p.name, description: p.description, importance: p.importance_scale.join(', '), effort: p.effort_scale.join(', '), placement_md: p.placement_md });
/** After a failed save: what was sent goes back to what was sent before, unless a newer send replaced it. */
export function unsend<T extends object>(sent: T, tried: Partial<T>, prev: T): T {
  const back = (Object.keys(tried) as (keyof T)[]).filter((k) => same(sent[k], tried[k]));
  return { ...sent, ...Object.fromEntries(back.map((k) => [k, prev[k]])) };
}

/**
 * A project save. `patch` shows at once, so a second quick toggle builds on the first (DISP-245);
 * the server's answer is kept only from the last save started, as an earlier one lacks the later
 * change. A failed save reads the project again.
 */
export async function saveProject(qc: QueryClient, key: string, last: { seq: number }, patch: object | null, work: () => Promise<ProjectSummary>) {
  if (patch) qc.setQueryData<ProjectSummary>(['project', key], (p) => p && { ...p, ...patch });
  const seq = ++last.seq;
  try {
    const p = await work();
    if (seq === last.seq) qc.setQueryData(['project', key], p);
  } catch (e) {
    void qc.invalidateQueries({ queryKey: ['project', key] });
    throw e;
  }
}

const labels = (s: string) => s.split(',').map((l) => l.trim()).filter(Boolean);
const draftValues = (d: Drafts) => ({ name: d.name, description: d.description, importance_scale: labels(d.importance), effort_scale: labels(d.effort), placement_md: d.placement_md });
type TextKey = keyof ReturnType<typeof draftValues>;
/** saved while you type; the scales wait until their field is left, so a half-typed list is never saved */
const TYPING_KEYS: TextKey[] = ['name', 'description', 'placement_md'];
const TYPING_PAUSE_MS = 800;
const SAVED_SHOWN_MS = 3000;

/**
 * The projects this project's work sessions and scheduled runs may file items into (DISP-126).
 * One way: ticking ECAI here does not let ECAI's sessions file into this project.
 */
function ProjectNeighbours({ project, onSave }: { project: ProjectSummary; onSave: (patch: object) => void }) {
  const { data: projects = [] } = useQuery({ queryKey: ['projects'], queryFn: () => api.get<ProjectSummary[]>('/projects') });
  const others = projects.filter((p) => p.key !== project.key && (!p.disabled || project.neighbours.includes(p.key)));
  const toggle = (key: string, on: boolean) => onSave({ neighbours: on ? [...project.neighbours, key] : project.neighbours.filter((k) => k !== key) });
  return (
    <Section title="Neighbour projects" intro={`Work sessions and scheduled runs of ${project.key} may file items into the projects ticked here. The items land in that project's Triage, linked to the session. One way only.`}>
      <Card className="p-3 space-y-3">
        {others.length === 0 && <p className="text-[14px] text-muted">No other projects.</p>}
        {others.map((p) => (
          <label key={p.key} className="flex items-center justify-between gap-3 text-[14px]">
            <span className="flex items-center gap-2 min-w-0">
              <ProjectBadge project={p} size={20} />
              <span className="truncate">{p.name} <span className="text-muted">{p.key}{p.disabled ? ' · disabled' : ''}</span></span>
            </span>
            <input type="checkbox" checked={project.neighbours.includes(p.key)} onChange={(e) => toggle(p.key, e.target.checked)} className="size-5 shrink-0 accent-[var(--color-accent-strong)]" />
          </label>
        ))}
      </Card>
    </Section>
  );
}

function ProjectSettings({ project }: { project: ProjectSummary }) {
  const qc = useQueryClient();
  const refresh = () => {
    qc.invalidateQueries({ queryKey: ['project', project.key] });
    qc.invalidateQueries({ queryKey: ['projects'] }); // colours and icons elsewhere
  };
  const url = `/projects/${project.key}`;
  // what the page showed when it opened: Revert goes back to this, whatever was saved or refetched since
  const [loaded] = useState(() => valuesOf(project));
  const [drafts, setDrafts] = useState(() => draftsOf(project));
  const [saving, setSaving] = useState(0);
  const [saveError, setSaveError] = useState<unknown>(null);
  const [savedShown, setSavedShown] = useState(false);
  const live = useRef({ project, drafts, sent: draftValues(drafts), typing: 0, saved: 0, last: { seq: 0 } });
  live.current.project = project;
  live.current.drafts = drafts;

  /** One save: the page shows that it runs, that it is saved, or why it failed. False when it failed. */
  const run = async (work: () => Promise<ProjectSummary>, patch?: object): Promise<boolean> => {
    setSaving((n) => n + 1);
    setSaveError(null);
    try {
      await saveProject(qc, project.key, live.current.last, patch ?? null, work);
      qc.invalidateQueries({ queryKey: ['projects'] }); // colours and icons elsewhere
      setSavedShown(true);
      clearTimeout(live.current.saved);
      live.current.saved = window.setTimeout(() => setSavedShown(false), SAVED_SHOWN_MS);
      return true;
    } catch (e) {
      setSaveError(e);
      return false;
    } finally {
      setSaving((n) => n - 1);
    }
  };
  const save = (patch: object) => run(() => api.patch<ProjectSummary>(url, patch), patch);
  const lock = async (disabled: boolean) => {
    const p = await api.post<ProjectSummary>(`${url}/${disabled ? 'disable' : 'enable'}`, {});
    qc.invalidateQueries({ queryKey: ['schedules', project.key] });
    qc.invalidateQueries({ queryKey: ['sessions'] });
    return p;
  };

  /** Saves the text fields that differ from what was last sent. */
  const saveText = (keys?: TextKey[]) => {
    const now = draftValues(live.current.drafts);
    const changed = (Object.keys(now) as TextKey[]).filter((k) => (!keys || keys.includes(k)) && !same(now[k], live.current.sent[k]));
    if (!changed.length) return;
    const prev = live.current.sent;
    const tried = Object.fromEntries(changed.map((k) => [k, now[k]])) as Partial<ReturnType<typeof draftValues>>;
    live.current.sent = { ...prev, ...tried };
    // not saved: sent again when the field is next left (DISP-245)
    void save(tried).then((ok) => { if (!ok) live.current.sent = unsend(live.current.sent, tried, prev); });
  };
  const type = (k: keyof Drafts) => (e: { target: { value: string } }) => {
    setDrafts((d) => ({ ...d, [k]: e.target.value }));
    clearTimeout(live.current.typing);
    live.current.typing = window.setTimeout(() => saveText(TYPING_KEYS), TYPING_PAUSE_MS);
  };
  const leave = () => {
    clearTimeout(live.current.typing);
    saveText();
  };
  // leaving the page with a field still focused saves it too
  useEffect(() => () => {
    clearTimeout(live.current.typing);
    clearTimeout(live.current.saved);
    saveText();
  }, []);

  const current: ProjectValues = { ...valuesOf(project), ...draftValues(drafts) };
  const edited = SETTING_KEYS.some((k) => !same(current[k], loaded[k]));
  const revert = () => {
    clearTimeout(live.current.typing);
    setDrafts(draftsOf(loaded));
    live.current.sent = draftValues(draftsOf(loaded));
    const { disabled, ...values } = loaded;
    const patch = Object.fromEntries(Object.entries(values).filter(([k, v]) => !same(v, project[k as keyof ProjectValues])));
    const fields = Object.keys(patch).length > 0;
    if (!fields && disabled === project.disabled) return setSaveError(null); // only a text that was never saved
    void run(async () => {
      let p = project;
      // a disabled project takes no changes except mute: unlock it for them, and lock it again after
      if (p.disabled && (!disabled || Object.keys(patch).some((k) => k !== 'muted'))) p = await lock(false);
      if (fields) p = await api.patch<ProjectSummary>(url, patch);
      if (disabled && !p.disabled) p = await lock(true);
      return p;
    });
  };
  const [repo, setRepo] = useState({ full: '', default_branch: '', check_command: '', worker_id: '' });
  const [hostedForm, setHostedForm] = useState<{ on: boolean; name: string; import: string; upstream: string }>({ on: false, name: '', import: '', upstream: '' });
  const addHosted = useMutation({
    mutationFn: () => api.post('/projects/' + project.key + '/repos', { hosted: { name: hostedForm.name.trim(), import: hostedForm.import.trim() || undefined, upstream: hostedForm.upstream.trim() || undefined, default_branch: repo.default_branch || undefined } }),
    onSuccess: () => { setHostedForm({ on: false, name: '', import: '', upstream: '' }); refresh(); },
  });
  const isPath = /^(\/|~\/|\.\.?\/)/.test(repo.full.trim());
  const { data: workerList } = useWorkers();
  const workers = workerList?.workers ?? [];
  const [repoNote, setRepoNote] = useState<string | null>(null);
  const addRepo = useMutation({
    mutationFn: () => {
      if (isPath) {
        return api.post<{ note?: string | null }>(`/projects/${project.key}/repos`, { local_path: repo.full.trim(), default_branch: repo.default_branch || undefined, check_command: repo.check_command || null, worker_id: repo.worker_id ? Number(repo.worker_id) : null });
      }
      // checked on GitHub, its default branch looked up when none is given (DISP-271)
      return api.post<{ note?: string | null }>(`/projects/${project.key}/repos`, { repo: repo.full.trim(), default_branch: repo.default_branch || undefined, check_command: repo.check_command || null });
    },
    onSuccess: (r) => { setRepo({ full: '', default_branch: '', check_command: '', worker_id: '' }); setRepoNote(r.note ?? null); refresh(); },
  });
  const delRepo = useMutation({ mutationFn: (r: Repo) => api.del(`/repos/${r.id}`), onSuccess: refresh });
  const [editing, setEditing] = useState<Repo | null>(null);
  return (
    <>
      <div className="sticky top-0 z-10 px-3 pt-3 pb-1 bg-bg">
        <div className="flex items-center gap-3 rounded-xl bg-panel border border-line px-3 py-2">
          <div className="flex-1 min-w-0 text-[13px]">
            <div className="text-muted">Changes are saved automatically</div>
            {saveError
              ? <div role="alert" className="text-bad break-words">Not saved: {(saveError as Error).message}</div>
              : <div role="status" className={cx('h-[18px] text-[12px]', saving ? 'text-muted' : 'text-ok')}>{saving ? 'Saving…' : savedShown ? 'Saved' : ''}</div>}
          </div>
          <Button small disabled={!edited || saving > 0} onClick={revert} title="Back to the settings as they were when you opened this page">Revert</Button>
        </div>
      </div>
      <Section title="Repos">
        <Card>
          {project.repos.map((r) => (
            <div key={r.id} className="flex items-center gap-2 px-3 py-2.5 border-b border-line">
              <div className="flex-1 min-w-0">
                <div className="truncate">
                  {r.kind === 'hosted' ? <><Chip className="mr-1.5">hosted</Chip>{r.github_name}{r.upstream_owner && <span className="text-muted"> → {r.upstream_owner}/{r.upstream_name}</span>}</>
                    : r.local_path ? <><Chip className="mr-1.5">local</Chip>{r.local_path}</>
                    : <><span role="img" aria-label="GitHub repo" title="GitHub repo" className="inline-flex align-text-bottom mr-1.5 text-muted"><Icon name="github" size={15} /></span>{r.github_owner}/{r.github_name}</>}
                </div>
                <div className="text-[12px] text-muted truncate">
                  base {r.default_branch}
                  {r.kind === 'local' && workers.length > 1 && ` · on ${(r.placements ?? []).map((pl) => workerName(workers, pl.worker_id) + (pl.status === 'ok' ? '' : ` (${pl.status})`)).join(', ') || workerName(workers, r.worker_id)}`}
                  {r.local_path && (r.worktree_from === 'clone' ? ' · separate clone' : ' · worktrees in the repo')}
                  {r.setup_command ? ` · setup: ${r.setup_command}` : ''}
                  {r.read_dirs?.length ? ` · Discuss also reads: ${r.read_dirs.join(', ')}` : ''}
                  {r.check_command ? ` · check: ${r.check_command}` : ''}
                  {r.deploy_command ? ` · deploy: ${r.deploy_command}` : ''}
                  {r.generate_command ? ` · generates ${(r.generated_paths ?? []).join(', ') || 'files'} at merge` : ''}
                </div>
              </div>
              <Button small variant="ghost" onClick={() => setEditing(r)}>Edit</Button>
            </div>
          ))}
          <label className="flex items-center gap-2 px-3 pt-3 text-[14px]">
            <input type="checkbox" checked={hostedForm.on} onChange={(e) => setHostedForm({ ...hostedForm, on: e.target.checked })} className="size-4 accent-[var(--color-accent-strong)]" />
            Keep the repo in Dispatch (hosted)
          </label>
          {hostedForm.on ? (
            <form className="p-3 space-y-2" onSubmit={(e) => { e.preventDefault(); addHosted.mutate(); }}>
              <p className="text-[12px] text-muted">Dispatch keeps the repo itself. Workers clone and push to it, and you review and merge here. Optionally copy an existing GitHub repo, and push merges on to a GitHub repo.</p>
              <input className={inputCls} placeholder="name, e.g. app" value={hostedForm.name} onChange={(e) => setHostedForm({ ...hostedForm, name: e.target.value })} aria-label="Hosted repo name" />
              <input className={inputCls} placeholder="copy from GitHub (optional): owner/name" value={hostedForm.import} onChange={(e) => setHostedForm({ ...hostedForm, import: e.target.value })} aria-label="Copy from GitHub" />
              <input className={inputCls} placeholder="push merges to GitHub (optional): owner/name" value={hostedForm.upstream} onChange={(e) => setHostedForm({ ...hostedForm, upstream: e.target.value })} aria-label="Push merges to GitHub" />
              <input className={inputCls} placeholder="base branch (main)" value={repo.default_branch} onChange={(e) => setRepo({ ...repo, default_branch: e.target.value })} aria-label="Base branch" />
              <ErrorText error={addHosted.error} />
              <Button variant="primary" className="w-full" disabled={!hostedForm.name.trim() || addHosted.isPending}>{addHosted.isPending ? 'Making the repo…' : 'Add hosted repo'}</Button>
            </form>
          ) : (
          <form className="p-3 space-y-2" onSubmit={(e) => { e.preventDefault(); addRepo.mutate(); }}>
            <input className={inputCls} placeholder="owner/repo, or a local folder like ~/projects/x" value={repo.full} onChange={(e) => setRepo({ ...repo, full: e.target.value })} aria-label="Repository" />
            {isPath && <p className="text-[12px] text-muted">Local repo: agents push their branches into this folder, and you review and merge them here. No GitHub needed.</p>}
            {isPath && workers.length > 1 && (
              <>
                <select className={inputCls} value={repo.worker_id || String(project.worker_id ?? workerList?.default_worker_id ?? '')} onChange={(e) => setRepo({ ...repo, worker_id: e.target.value })} aria-label="Worker that has this folder">
                  {workers.map((w) => <option key={w.id} value={w.id}>On worker {w.name}</option>)}
                </select>
                {project.repos.some((r) => r.kind === 'local') && <p className="text-[12px] text-muted">If this project already has this repo on another worker, the folder becomes its copy on this worker.</p>}
              </>
            )}
            <div className="grid grid-cols-2 gap-2">
              <input className={inputCls} placeholder={isPath ? 'base (auto)' : 'base branch (main)'} value={repo.default_branch} onChange={(e) => setRepo({ ...repo, default_branch: e.target.value })} aria-label="Base branch" />
              <input className={inputCls} placeholder="check cmd (optional)" value={repo.check_command} onChange={(e) => setRepo({ ...repo, check_command: e.target.value })} aria-label="Check command" />
            </div>
            <ErrorText error={addRepo.error} />
            {repoNote && <p className="text-[12px] text-wait">{repoNote}</p>}
            <Button variant="primary" className="w-full" disabled={!repo.full.includes('/') || addRepo.isPending}>Add repo</Button>
          </form>
          )}
        </Card>
      </Section>
      <Sheet open={!!editing} onClose={() => setEditing(null)} title={editing ? `Repo ${editing.github_name}` : 'Repo'}>
        {editing && (
          <RepoForm
            repo={editing}
            onDone={() => { setEditing(null); refresh(); }}
            onRemove={() => { if (confirm(`Remove ${editing.github_name} from this project?`)) { delRepo.mutate(editing); setEditing(null); } }}
          />
        )}
      </Sheet>
      <ProjectLook project={project} onSave={save} />
      <ProjectAccounts project={project} onSave={save} />
      <GithubAccessPanel projectKey={project.key} />
      <ProjectWorkers project={project} onSave={save} text={drafts.placement_md} onText={(placement_md) => type('placement_md')({ target: { value: placement_md } })} onBlur={leave} />
      <Section title="Agent & notifications">
        <Card className="p-3 space-y-3">
          <label className="flex items-center justify-between text-[14px]">
            Plan first by default
            <input type="checkbox" checked={project.default_force_plan} onChange={(e) => save({ default_force_plan: e.target.checked })} className="size-5 accent-[var(--color-accent-strong)]" />
          </label>
          <label className="flex items-center justify-between gap-3 text-[14px]">
            <span>
              Agents may edit item titles and descriptions
              <span className="block text-[12px] text-muted">Work sessions, scheduled runs and orchestrators. Off: they only comment.</span>
            </span>
            <input type="checkbox" checked={project.agents_edit_items} onChange={(e) => save({ agents_edit_items: e.target.checked })} className="size-5 shrink-0 accent-[var(--color-accent-strong)]" />
          </label>
          <label className="flex items-center justify-between gap-3 text-[14px]">
            <span>
              Sessions act only as the project's GitHub account
              <span className="block text-[12px] text-muted">Never as their starter's own connection. Use a token without admin rights (no Administration), so a session cannot change branch rules.</span>
            </span>
            <input type="checkbox" checked={project.github_project_only} onChange={(e) => save({ github_project_only: e.target.checked })} className="size-5 shrink-0 accent-[var(--color-accent-strong)]" />
          </label>
          <label className="flex items-center justify-between text-[14px]">
            Mute push notifications
            <input type="checkbox" checked={project.muted} onChange={(e) => save({ muted: e.target.checked })} className="size-5 accent-[var(--color-accent-strong)]" />
          </label>
        </Card>
      </Section>
      <ProjectNeighbours project={project} onSave={save} />
      <ProjectState project={project} onChange={(disabled) => void run(() => lock(disabled))} />
      <Section title="Project">
        <div className="mx-3">
          <Field label="Name"><input className={inputCls} value={drafts.name} onChange={type('name')} onBlur={leave} /></Field>
          <Field label="Description"><textarea className={inputCls} value={drafts.description} onChange={type('description')} onBlur={leave} /></Field>
          <Field label="Importance scale" hint="Exactly 4 labels, lowest first"><input className={inputCls} value={drafts.importance} onChange={type('importance')} onBlur={leave} /></Field>
          <Field label="Effort scale" hint="Smallest first. Existing items keep their index."><input className={inputCls} value={drafts.effort} onChange={type('effort')} onBlur={leave} /></Field>
        </div>
      </Section>
    </>
  );
}

const disabledLine = (p: ProjectSummary) => `Disabled${p.disabled_by ? ` by ${p.disabled_by}` : ''}${p.disabled_at ? `, ${messageTime(p.disabled_at)}` : ''}.`;

/** At the top of a disabled project: what it means, who did it, and where to unlock it (DISP-76). */
function DisabledBanner({ project }: { project: ProjectSummary }) {
  return (
    <div className="mx-3 mt-3 rounded-xl border border-wait/40 bg-wait/10 px-3 py-2.5" role="status">
      <div className="flex items-center gap-2">
        <Icon name="lock" size={16} className="shrink-0 text-wait" />
        <div className="flex-1 min-w-0">
          <div className="text-[14px] font-medium">Read-only</div>
          <div className="text-[12px] text-muted">{disabledLine(project)} Nothing changes, schedules are paused and queued sessions wait until it is unlocked. To unlock it, set its state to Active in <Link to={`/p/${project.key}?tab=settings`} className="text-accent underline underline-offset-2">Settings</Link>, or ask the <Link to="/assistant" className="text-accent underline underline-offset-2">Assistant</Link> to unlock it.</div>
        </div>
      </div>
    </div>
  );
}

/** Settings: the project's state, active or disabled (read-only, DISP-59): one click either way. */
function ProjectState({ project, onChange }: { project: ProjectSummary; onChange: (disabled: boolean) => void }) {
  return (
    <Section title="State">
      <Card className="p-3 space-y-2">
        <Segmented<'active' | 'disabled'>
          value={project.disabled ? 'disabled' : 'active'}
          onChange={(v) => { if ((v === 'disabled') !== project.disabled) onChange(v === 'disabled'); }}
          options={[{ value: 'active', label: 'Active' }, { value: 'disabled', label: 'Disabled (read-only)' }]}
        />
        <p className="text-[12px] text-muted">
          {project.disabled ? disabledLine(project) : 'Disabled: nothing writes to the project, its schedules pause and queued sessions wait. A running session goes on until you stop it.'}
        </p>
      </Card>
    </Section>
  );
}

/** Colour and icon, so projects are easy to tell apart in lists. */
function ProjectLook({ project, onSave }: { project: ProjectSummary; onSave: (patch: { color?: string | null; icon?: string | null }) => void }) {
  const current = lookColor(project);
  return (
    <Section title="Look">
      <Card className="p-3">
        <div className="flex items-center gap-3 mb-3">
          <ProjectBadge project={project} size={40} />
          <div className="text-[13px] text-muted">Colour and icon for this project in lists, the menu and the inbox.</div>
        </div>
        <div className="text-[13px] text-muted mb-1.5">Colour</div>
        <div className="flex flex-wrap gap-2 mb-4" role="radiogroup" aria-label="Colour">
          {PROJECT_COLOR_NAMES.map((c) => (
            <button
              key={c}
              type="button"
              role="radio"
              aria-checked={project.color === c}
              aria-label={c}
              onClick={() => onSave({ color: c })}
              className={cx('size-8 rounded-full border-2', PROJECT_COLORS[c] === current && project.color === c ? 'border-fg' : 'border-transparent')}
              style={{ background: PROJECT_COLORS[c] }}
            />
          ))}
          <button type="button" role="radio" aria-checked={!project.color} onClick={() => onSave({ color: null })} className={cx('h-8 px-2.5 rounded-full border text-[12px]', !project.color ? 'border-fg text-fg' : 'border-line text-muted')}>Auto</button>
        </div>
        <div className="text-[13px] text-muted mb-1.5">Icon</div>
        <div className="flex flex-wrap gap-1.5" role="radiogroup" aria-label="Icon">
          <button type="button" role="radio" aria-checked={!project.icon} aria-label="First letter of the key" onClick={() => onSave({ icon: null })}
            className={cx('size-10 rounded-lg border flex items-center justify-center font-bold', !project.icon ? 'border-fg' : 'border-line')} style={{ color: current }}>
            {project.key.charAt(0)}
          </button>
          {PROJECT_ICONS.map((icon) => (
            <button key={icon} type="button" role="radio" aria-checked={project.icon === icon} aria-label={icon} onClick={() => onSave({ icon })}
              className={cx('size-10 rounded-lg border flex items-center justify-center', project.icon === icon ? 'border-fg' : 'border-line')} style={{ color: current }}>
              <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinejoin="round" strokeLinecap="round"><path d={PROJECT_ICON_PATHS[icon]} /></svg>
            </button>
          ))}
        </div>
      </Card>
    </Section>
  );
}

function RepoForm({ repo, onDone, onRemove }: { repo: Repo; onDone: () => void; onRemove: () => void }) {
  const [f, setF] = useState({
    default_branch: repo.default_branch,
    check_command: repo.check_command ?? '',
    quick_check_command: repo.quick_check_command ?? '',
    quick_test_command: repo.quick_test_command ?? '',
    quick_test_map: (repo.quick_test_map ?? []).join('\n'),
    deploy_command: repo.deploy_command ?? '',
    generate_command: repo.generate_command ?? '',
    generated_paths: (repo.generated_paths ?? []).join('\n'),
    setup_command: repo.setup_command ?? '',
    worktree_from: repo.worktree_from ?? 'repo',
    read_dirs: (repo.read_dirs ?? []).join('\n'),
    upstream: repo.upstream_owner ? `${repo.upstream_owner}/${repo.upstream_name}` : '',
  });
  const save = useMutation({
    mutationFn: () => api.patch(`/repos/${repo.id}`, {
      default_branch: f.default_branch,
      check_command: f.check_command.trim() || null,
      quick_check_command: f.quick_check_command.trim() || null,
      quick_test_command: f.quick_test_command.trim() || null,
      quick_test_map: f.quick_test_map.split('\n').map((d) => d.trim()).filter(Boolean),
      deploy_command: f.deploy_command.trim() || null,
      generate_command: f.generate_command.trim() || null,
      generated_paths: f.generated_paths.split('\n').map((d) => d.trim()).filter(Boolean),
      setup_command: f.setup_command.trim() || null,
      ...(repo.local_path ? { worktree_from: f.worktree_from, read_dirs: f.read_dirs.split('\n').map((d) => d.trim()).filter(Boolean) } : {}),
      ...(repo.kind === 'hosted' ? { upstream: f.upstream.trim() || null } : {}),
    }),
    onSuccess: onDone,
  });
  return (
    <form onSubmit={(e) => { e.preventDefault(); save.mutate(); }}>
      <p className="text-[13px] text-muted mb-3 break-all">{repo.kind === 'hosted' ? `${repo.github_name} · hosted by Dispatch` : repo.local_path ?? `${repo.github_owner}/${repo.github_name}`}</p>
      <Field label="Base branch"><input className={inputCls} value={f.default_branch} onChange={(e) => setF({ ...f, default_branch: e.target.value })} /></Field>
      {repo.kind === 'hosted' && (
        <Field label="GitHub repo to push merges to (optional)" hint="After a merge in Dispatch, the base branch is pushed there, with the project's GitHub account. You can also open PRs there instead of merging in Dispatch.">
          <input className={inputCls} value={f.upstream} onChange={(e) => setF({ ...f, upstream: e.target.value })} placeholder="owner/name" aria-label="Upstream GitHub repo" />
        </Field>
      )}
      {repo.local_path && (
        <Field
          label="Session worktrees"
          group
          hint={f.worktree_from === 'repo'
            ? 'Worktrees of your repo itself: its own tools see your checkout as main (venv, test cache, current main). Branches appear in your repo at once.'
            : 'A separate Dispatch clone: fully isolated, but tools that expect a worktree of your checkout will not find its venv or caches.'}
        >
          <Segmented value={f.worktree_from} onChange={(worktree_from) => setF({ ...f, worktree_from })} options={[{ value: 'repo', label: 'From the repo itself' }, { value: 'clone', label: 'Separate clone' }]} />
        </Field>
      )}
      <Field label="Setup command (optional)" hint="Runs in each new session worktree before the agent starts, e.g. a venv setup or npm ci.">
        <input className={cx(inputCls, 'font-mono text-[14px]')} value={f.setup_command} onChange={(e) => setF({ ...f, setup_command: e.target.value })} placeholder="bash tools/setup.sh" />
      </Field>
      {repo.kind === 'local' && <RepoCopies repo={repo} />}
      {repo.local_path && (
        <Field
          label="Extra folders Discuss may read (optional)"
          hint="One per line, inside the repo. For material git does not track, so sessions do not have it (e.g. reference renders). Discuss chats can then read these folders in your checkout, and show images from them. Leave empty to keep them out."
        >
          <textarea className={cx(inputCls, 'min-h-16 font-mono text-[14px]')} value={f.read_dirs} onChange={(e) => setF({ ...f, read_dirs: e.target.value })} placeholder="reference-decks/library-work" />
        </Field>
      )}
      <Field label="Check command (optional)" hint="The full check. Must pass before a merge in Dispatch, unless GitHub CI passed on the same tree. Runs after each turn too where no GitHub CI runs it.">
        <input className={cx(inputCls, 'font-mono text-[14px]')} value={f.check_command} onChange={(e) => setF({ ...f, check_command: e.target.value })} placeholder="npm test" />
      </Field>
      <Field label="Quick check command (optional)" hint="Runs after each turn where GitHub CI runs the full check on the PR, e.g. lint plus a smoke set. Without one, such a turn runs no check.">
        <input className={cx(inputCls, 'font-mono text-[14px]')} value={f.quick_check_command} onChange={(e) => setF({ ...f, quick_check_command: e.target.value })} placeholder="npm run lint" aria-label="Quick check command" />
      </Field>
      <Field label="Tests for the changed paths (optional)" hint="With the quick check, this command also runs, with the test files that the rules below find for the paths a turn changed appended. Nothing runs when no test file is found.">
        <input className={cx(inputCls, 'font-mono text-[14px]')} value={f.quick_test_command} onChange={(e) => setF({ ...f, quick_test_command: e.target.value })} placeholder="npx vitest run" aria-label="Test command for changed paths" />
      </Field>
      <Field label="Test rules" hint="One per line: a regex for a whole changed path => its test file, with $1 for a group. Test files that do not exist are skipped.">
        <textarea className={cx(inputCls, 'min-h-16 font-mono text-[14px]')} value={f.quick_test_map} onChange={(e) => setF({ ...f, quick_test_map: e.target.value })} placeholder={'src/(.+)\\.ts => test/$1.test.ts\n(test/.+\\.test\\.ts) => $1'} aria-label="Test rules" />
      </Field>
      <Field
        label="Generate command (optional)"
        hint="Runs in the merge checkout after the merge, before the check. DISPATCH_ITEMS is a JSON file of the project's items, with the merging batch's items done. What it changes in the files below goes into the merge commit; a failure blocks the merge."
      >
        <input className={cx(inputCls, 'font-mono text-[14px]')} value={f.generate_command} onChange={(e) => setF({ ...f, generate_command: e.target.value })} placeholder={'python3 tools/backlog_gen.py render --items "$DISPATCH_ITEMS"'} aria-label="Generate command" />
      </Field>
      <Field label="Generated files" hint="One per line. Only the generate command writes them: a branch that edits one by hand is refused at merge.">
        <textarea className={cx(inputCls, 'min-h-16 font-mono text-[14px]')} value={f.generated_paths} onChange={(e) => setF({ ...f, generated_paths: e.target.value })} placeholder="backlog.md" aria-label="Generated files" />
      </Field>
      <Field
        label="Deploy command (optional)"
        hint={`Runs on the session's worker after Dispatch merges into ${f.default_branch || 'the base branch'} (auto-merge or your merge), ${repo.local_path ? 'in the repo folder' : 'in a fresh checkout of it'}. DISPATCH_DEPLOY_SHA holds the merged commit. A failure is shown in the session and pushed to you.`}
      >
        <input className={cx(inputCls, 'font-mono text-[14px]')} value={f.deploy_command} onChange={(e) => setF({ ...f, deploy_command: e.target.value })} placeholder="./deploy.sh" aria-label="Deploy command" />
      </Field>
      <ErrorText error={save.error} />
      <Button variant="primary" className="w-full" disabled={save.isPending}>Save</Button>
      <Button type="button" variant="danger" className="w-full mt-2" onClick={onRemove}>Remove repo</Button>
    </form>
  );
}

/**
 * A local repo's copy on each worker (DISP-45): its path there and what the worker last found.
 * Sessions run only on a worker whose copy is ok, and merges land in the copy where the session ran.
 */
function RepoCopies({ repo: initial }: { repo: Repo }) {
  const qc = useQueryClient();
  const { data: workerList } = useWorkers();
  const workers = workerList?.workers ?? [];
  const [repo, setRepo] = useState(initial);
  const [add, setAdd] = useState({ worker_id: '', local_path: '' });
  const done = (r: Repo) => { setRepo(r); qc.invalidateQueries({ queryKey: ['project'] }); };
  const put = useMutation({
    mutationFn: () => api.put<Repo>(`/repos/${repo.id}/placements/${add.worker_id}`, { local_path: add.local_path.trim() }),
    onSuccess: (r) => { setAdd({ worker_id: '', local_path: '' }); done(r); },
  });
  const del = useMutation({ mutationFn: (workerId: number) => api.del<Repo>(`/repos/${repo.id}/placements/${workerId}`), onSuccess: done });
  const copies = repo.placements ?? [];
  return (
    <Field label="Copies on workers" group hint="The same repo can sit at a different path on each worker. Sessions run only on a worker whose copy is ok, and Dispatch merges into the copy on the worker where the session ran: keep the copies in step through a shared remote.">
      <div className="space-y-1.5 mb-2">
        {copies.map((c) => (
          <div key={c.worker_id} className="flex items-start gap-2 text-[13px]">
            <div className="flex-1 min-w-0">
              <div className="break-all">
                <span className="font-medium">{workerName(workers, c.worker_id)}</span>
                {c.worker_id === repo.worker_id && <Chip className="ml-1.5">home</Chip>}
                {c.status !== 'ok' && <Chip className="ml-1.5 text-wait">{c.status}</Chip>}
                <span className="text-muted"> · {c.local_path}</span>
              </div>
              {c.detail && <div className="text-[12px] text-wait break-all">{c.detail}</div>}
            </div>
            {copies.length > 1 && <Button small type="button" variant="ghost" disabled={del.isPending} onClick={() => confirm(`Forget the copy on ${workerName(workers, c.worker_id)}? The folder stays.`) && del.mutate(c.worker_id)}>Remove</Button>}
          </div>
        ))}
      </div>
      {workers.length > 1 && (
        <div className="space-y-1.5">
          <select className={inputCls} value={add.worker_id} onChange={(e) => setAdd({ ...add, worker_id: e.target.value, local_path: copies.find((c) => String(c.worker_id) === e.target.value)?.local_path ?? '' })} aria-label="Worker for a copy">
            <option value="">Add a copy, or change a path, on worker…</option>
            {workers.map((w) => <option key={w.id} value={w.id}>{w.name}{copies.some((c) => c.worker_id === w.id) ? ' (change path)' : ''}</option>)}
          </select>
          {add.worker_id && (
            <div className="flex gap-2">
              <input className={cx(inputCls, 'font-mono text-[14px]')} value={add.local_path} onChange={(e) => setAdd({ ...add, local_path: e.target.value })} placeholder="~/projects/x" aria-label="Path on that worker" />
              <Button small type="button" variant="primary" disabled={!add.local_path.trim() || put.isPending} onClick={() => put.mutate()}>Save</Button>
            </div>
          )}
          <ErrorText error={put.error ?? del.error} />
        </div>
      )}
    </Field>
  );
}

function ProjectAccounts({ project, onSave }: { project: ProjectSummary; onSave: (patch: object) => void }) {
  const { data: accounts } = useAccounts();
  if (!accounts || (accounts.claude.length < 2 && accounts.github.length < 2)) return null;
  const allowed = project.claude_allowed ?? accounts.claude.map((a) => a.name);
  const toggle = (name: string) => {
    const next = allowed.includes(name) ? allowed.filter((n) => n !== name) : [...allowed, name];
    if (!next.length) return;
    const all = accounts.claude.every((a) => next.includes(a.name));
    onSave({ claude_allowed: all ? null : next, ...(project.claude_account && !next.includes(project.claude_account) ? { claude_account: next[0] } : {}) });
  };
  return (
    <Section title="Accounts">
      <Card className="p-3">
        {accounts.github.length > 1 && (
          <Field label="GitHub account" group hint="Its repos are cloned, pushed and merged with this account, and commits carry its identity.">
            <Segmented value={project.github_account ?? accounts.github[0].name} onChange={(v) => onSave({ github_account: v })} options={accounts.github.map((a) => ({ value: a.name, label: a.login ? `${a.name} (@${a.login})` : a.name }))} />
          </Field>
        )}
        {accounts.claude.length > 1 && (
          <>
            <Field label="Allowed Claude accounts" group hint="A sensitive project can be limited to the work account; batches cannot start on others.">
              <div className="flex flex-wrap gap-1.5">
                {accounts.claude.map((a) => (
                  <button key={a.name} type="button" aria-pressed={allowed.includes(a.name)} onClick={() => toggle(a.name)}
                    className={cx('rounded-md border text-[13px] h-8 px-2.5', allowed.includes(a.name) ? 'border-accent bg-accent/15 text-fg' : 'border-line text-muted')}>
                    {a.label}
                  </button>
                ))}
              </div>
            </Field>
            <Field label="Default Claude account" group>
              <Segmented
                value={project.claude_account && allowed.includes(project.claude_account) ? project.claude_account : allowed[0]}
                onChange={(v) => onSave({ claude_account: v })}
                options={accounts.claude.filter((a) => allowed.includes(a.name)).map((a) => ({ value: a.name, label: a.label }))}
              />
            </Field>
          </>
        )}
      </Card>
    </Section>
  );
}
