import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { Link, useLocation, useNavigate, useNavigationType, useParams, useSearchParams } from 'react-router';
import { useMutation, useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query';
import { CHAT_KINDS, FINAL_STATUSES } from '../../../src/shared/types.ts';
import { chatDraft, setDraft, useDraft } from '../drafts.ts';
import { api, type PartOf, type SessionDetail } from '../api.ts';
import { EVENT_PAGE, fitWindow, pagedBack, withLive } from '../live.ts';
import { ChatInput } from '../components/ChatInput.tsx';
import { PendingMessages } from '../components/PendingMessages.tsx';
import { reconcile, sendPending, usePending, type Pending } from '../pendingSends.ts';
import { taggedKeys, type MentionProject } from '../mentions.ts';
import { useChatImages } from '../components/chatImages.tsx';
import { Page } from '../components/Layout.tsx';
import { Transcript } from '../components/transcript.tsx';
import { useItemPeek } from '../components/itemPeek.tsx';
import { ItemDetail } from './ItemDetail.tsx';
import { runOptionsSummary } from '../components/batch.tsx';
import { modelName } from '../models.ts';
import { NextSteps, nextStepsOnPage } from '../components/nextSteps.tsx';
import { FailedActions } from '../components/failedActions.tsx';
import { SelectionButton, SessionTests, TestSheet, hasManualTests, useSessionTests } from '../components/manualTests.tsx';
import type { Quote } from '../quote.ts';
import { CheckProgressCard } from '../components/checkProgress.tsx';
import { SessionPrompt } from '../components/sessionPrompt.tsx';
import { OrchestrationPanel } from '../components/orchestration.tsx';
import { PlanOutline, PlanView, RemovalCard } from '../components/planRecord.tsx';
import { FinishCard } from '../components/planFinish.tsx';
import { usePlan } from '../planData.ts';
import { PageList, TOUCH, UnsentBar, sureToEnd, useSessionPages } from '../components/planSession.tsx';
import { NoticeCount } from '../components/noticeLog.tsx';
import { orchBusyLabel, planLink } from '../orchestration.ts';
import { limitWaitText } from '../../../src/shared/attention.ts';
import { busyStatus } from '../activity.ts';
import { PrStateChip } from '../components/PrState.tsx';
import { claudeLabel, useAccounts } from '../accounts.ts';
import { useWorkers, workerName } from '../workers.ts';
import { useVeryWide } from '../wide.ts';
import { canAct, readOnlyText, startedBy } from '../access.ts';
import { Button, Chip, CloseButton, Empty, ErrorText, Segmented, SessionStatusChip, Sheet, cx, inputCls, loadingText } from '../components/ui.tsx';

/** "Part of Auth rework (step 2 of 6)": the orchestration a step's batch belongs to. */
const partOfText = (p: PartOf) => `Part of ${p.title}${p.step_position ? ` (step ${p.step_position} of ${p.step_count})` : ''}`;

/** Where each chat was scrolled to (null: at the newest message), for coming back to it. This app run only. */
const chatScroll = new Map<number, number | null>();

interface ChatMode {
  id: number;
  title: string;
  subtitle: string;
  back?: string;
  onNew: () => void;
  /** in a side panel: a close button instead of back */
  onClose?: () => void;
  /** shown above the conversation (Discuss on a phone: the item itself) */
  intro?: ReactNode;
  /** @ tags these projects in a message (the Assistant, DISP-82) */
  projects?: MentionProject[];
  /** more in the header, before New chat (the Assistant's model, DISP-298) */
  actions?: ReactNode;
}

export { EVENT_PAGE };

/**
 * A session's detail: the last events first; after that, ask only for new events and keep the ones we have.
 * The cache is read again after the request, so a "Show earlier" or live event that landed meanwhile stays (DISP-185).
 * More than a page of new events (a long sleep, a gap refetch) replaces the cache with their last page (DISP-184); the
 * server sends only that page, with `earlier` set (DISP-220).
 */
export async function fetchSession(qc: QueryClient, id: number): Promise<SessionDetail> {
  const prev = qc.getQueryData<SessionDetail>(['session', id]);
  const after = prev?.events.at(-1)?.seq ?? 0;
  const d = await api.get<SessionDetail>(`/sessions/${id}?${after ? `after=${after}&` : ''}limit=${EVENT_PAGE}`);
  if (!prev || !after) return withLive(d);
  const fresh = d.events.filter((e) => e.seq > after);
  if (d.earlier) return withLive({ ...d, events: fresh, earlier: true });
  const now = qc.getQueryData<SessionDetail>(['session', id]) ?? prev;
  const last = now.events.at(-1)?.seq ?? after;
  return fitWindow(withLive({ ...d, events: [...now.events, ...fresh.filter((e) => e.seq > last)], earlier: now.earlier }));
}

/** "Show earlier": the events before the first one loaded, put in front of them. */
export async function fetchEarlier(qc: QueryClient, id: number, beforeAdd?: () => void): Promise<void> {
  const first = qc.getQueryData<SessionDetail>(['session', id])?.events[0]?.seq;
  if (!first) return;
  const page = await api.get<SessionDetail>(`/sessions/${id}?before=${first}&limit=${EVENT_PAGE}`);
  beforeAdd?.();
  pagedBack.add(id);
  qc.setQueryData<SessionDetail>(['session', id], (d) => {
    // the cache was replaced meanwhile (a DISP-184 refetch): the page no longer joins it, drop it (DISP-216)
    if (!d || d.events[0]?.seq !== first) return d;
    return { ...d, events: [...page.events.filter((e) => e.seq < first), ...d.events], earlier: page.earlier };
  });
}

/** A session screen. With `chat` it renders a chat (assistant, discuss) instead of an agent session. */
export function SessionView({ chat }: { chat?: ChatMode } = {}) {
  const params = useParams();
  const id = chat?.id ?? Number(params.id);
  const isAssistant = !!chat;
  const qc = useQueryClient();
  const text = useDraft(chatDraft(id)) ?? '';
  const setText = (t: string) => setDraft(chatDraft(id), t || null);
  const [menu, setMenu] = useState(false);
  const { data: accounts } = useAccounts();
  const { data, error: loadError } = useQuery({
    queryKey: ['session', id],
    queryFn: () => fetchSession(qc, id),
  });
  const refresh = () => qc.invalidateQueries({ queryKey: ['session', id] });
  const images = useChatImages();
  // the message shows at once and the box is free again; the server's copy replaces it (DISP-83)
  const pendingKey = `session:${id}`;
  const pending = usePending(pendingKey);
  const send = () => {
    const project_keys = chat?.projects ? taggedKeys(text, new Set(chat.projects.map((p) => p.key))) : [];
    sendPending(pendingKey, { text, images: images.take(), project_keys }, (b) => api.post(`/sessions/${id}/messages`, b));
    setText('');
  };
  const editAgain = (p: Pending) => {
    setText(text ? `${text}\n${p.text}` : p.text);
    images.restore(p.images);
  };
  useEffect(() => { if (data) reconcile(pendingKey, data.events); }, [data?.events, pendingKey]);
  const interrupt = useMutation({ mutationFn: () => api.post(`/sessions/${id}/interrupt`) });
  const finish = useMutation({
    mutationFn: (b: { status?: 'completed' | 'stopped'; cleanup: boolean }) => api.post(`/sessions/${id}/finish`, b),
    onSuccess: () => { setMenu(false); refresh(); },
  });
  const startNow = useMutation({ mutationFn: () => api.post(`/sessions/${id}/start-now`), onSuccess: refresh });
  const nav = useNavigate();
  const sidePanel = useVeryWide();
  const { data: workerList } = useWorkers();
  const workers = workerList?.workers ?? [];
  const pause = useMutation({ mutationFn: (on: boolean) => api.post(`/sessions/${id}/${on ? 'pause' : 'resume'}`), onSuccess: refresh });
  const move = useMutation({
    mutationFn: (worker_id: number) => api.post<{ id: number }>(`/sessions/${id}/move`, { worker_id }),
    onSuccess: (r) => { setMenu(false); if (r.id !== Number(id)) nav(`/s/${r.id}`); else refresh(); },
  });
  const syncPrs = useMutation({ mutationFn: () => api.post(`/sessions/${id}/sync-prs`), onSuccess: refresh });
  const createPr = useMutation({ mutationFn: (repo_id: number) => api.post(`/sessions/${id}/prs`, { repo_id }), onSuccess: refresh });

  // manual tests (DISP-314): the owner's own, on sessions whose work can be tested by hand
  const testable = !!data && !chat && hasManualTests(data.session) && canAct(data.access, 'drive');
  const { data: manual } = useSessionTests(id, testable);
  const [quote, setQuote] = useState<Quote | null>(null);

  // a planning session's pages (DISP-317): a tab beside the chat; with room, in the side panel
  const plans = data?.session.kind === 'plan';
  const { data: planPages } = useSessionPages(id, plans);
  const [search, setSearch] = useSearchParams();
  const { data: plan } = usePlan(data?.plan?.id);
  const tab = plans && !sidePanel ? (['plan', 'pages'] as const).find((t) => t === search.get('tab')) ?? 'chat' : 'chat';
  const away = tab !== 'chat';

  // keep the view pinned to the bottom while new events arrive, unless the user scrolled up
  const endRef = useRef<HTMLDivElement>(null);
  // "Show earlier" puts events above the ones you read: the chat's height before, to keep them where they are
  const heightBefore = useRef<number | null>(null);
  const earlier = useMutation({
    mutationFn: () => fetchEarlier(qc, id, () => { heightBefore.current = endRef.current?.closest('.scroll-area')?.scrollHeight ?? null; }),
  });
  const pinned = useRef(true);
  const awayNow = useRef(away);
  const [awayFromBottom, setAwayFromBottom] = useState(false);
  const [unseen, setUnseen] = useState(false);
  // Back from an item opened in a card (phone): the chat is where you left it, not at the newest message
  const navType = useNavigationType();
  const placed = useRef(false);
  useEffect(() => {
    const el = endRef.current?.closest('.scroll-area');
    if (!el) return;
    const onScroll = () => {
      if (awayNow.current) return; // the chat is not what scrolls now
      pinned.current = el.scrollHeight - el.scrollTop - el.clientHeight < 120;
      setAwayFromBottom(el.scrollHeight - el.scrollTop - el.clientHeight > 400);
      if (pinned.current) setUnseen(false);
    };
    el.addEventListener('scroll', onScroll, { passive: true });
    // keyboard opening/closing resizes the chat area: stay at the newest message if we were there
    // (asked again in the frame: you may have scrolled up since)
    const onViewport = () => {
      if (pinned.current) requestAnimationFrame(() => { if (pinned.current && !awayNow.current) el.scrollTop = el.scrollHeight; });
    };
    window.addEventListener('dispatch:viewport', onViewport);
    return () => {
      el.removeEventListener('scroll', onScroll);
      window.removeEventListener('dispatch:viewport', onViewport);
    };
  }, [data?.session.id]);
  useLayoutEffect(() => {
    const el = endRef.current?.closest('.scroll-area');
    if (!el) return;
    // a layout effect: its cleanup runs while the chat is still on the page and can be measured.
    // The exact place unless right at the bottom (near it counts as pinned, but Back should not move the card).
    return () => void chatScroll.set(id, el.scrollHeight - el.scrollTop - el.clientHeight < 2 ? null : el.scrollTop);
  }, [data?.session.id]);
  useLayoutEffect(() => {
    // set the chat area's own scrollTop: scrollIntoView() also scrolls the locked page on iOS,
    // which shifts the layout so taps on the tab bar land in the wrong place
    const el = endRef.current?.closest('.scroll-area');
    if (!el || awayNow.current) return;
    if (heightBefore.current !== null) {
      el.scrollTop += el.scrollHeight - heightBefore.current;
      heightBefore.current = null;
      return;
    }
    if (!placed.current) {
      placed.current = true;
      const top = navType === 'POP' ? chatScroll.get(id) : undefined;
      if (typeof top === 'number') {
        let tries = 0;
        let frame = 0;
        const restore = () => {
          el.scrollTop = top;
          pinned.current = el.scrollHeight - el.scrollTop - el.clientHeight < 120;
          if (Math.abs(el.scrollTop - top) > 2 && tries++ < 60) frame = requestAnimationFrame(restore); // content still loading
        };
        restore();
        return () => cancelAnimationFrame(frame);
      }
    }
    if (pinned.current) el.scrollTop = el.scrollHeight;
    else setUnseen(true); // something new arrived below while you read further up
  }, [data?.events.length, data?.inputs.length, pending.length]);
  // the manual tests, Claude's wish to drop a phase and its proposal to finish come after the chat and stand under it: stay at the bottom if we were there
  useLayoutEffect(() => {
    const el = endRef.current?.closest('.scroll-area');
    if (el && placed.current && pinned.current && !awayNow.current) el.scrollTop = el.scrollHeight;
  }, [manual?.tests.length, plan?.removal?.id, plan?.proposal?.id, plan?.proposal?.running]);
  // from another tab back to the chat: where it was, or at the newest message
  const chatTop = useRef<number | null>(null);
  const shownTab = useRef(tab);
  const showTab = (to: typeof tab) => {
    if (!away) chatTop.current = pinned.current ? null : endRef.current?.closest('.scroll-area')?.scrollTop ?? null;
    setSearch(to === 'chat' ? {} : { tab: to }, { replace: true });
  };
  useLayoutEffect(() => {
    const was = shownTab.current;
    shownTab.current = tab;
    awayNow.current = away;
    const el = endRef.current?.closest('.scroll-area');
    if (el && was !== tab) el.scrollTop = away ? 0 : chatTop.current ?? el.scrollHeight;
  }, [tab]);
  // The plan is at the top of the chat (below xl; from xl it is in the side panel). "#plan", from one
  // of its batches, opens the page there and not at the newest message (DISP-100, DISP-101).
  const { hash } = useLocation();
  const toPlan = () => {
    const el = endRef.current?.closest('.scroll-area');
    if (!el) return;
    pinned.current = false;
    el.scrollTop = 0; // its own scrollTop, as above
  };
  useLayoutEffect(() => {
    if (hash === '#plan' && navType !== 'POP' && !sidePanel) toPlan();
  }, [data?.session.id, hash]);
  // desktop: an item opened from a card shows beside the chat; in a narrow side panel, over it
  const { peek, close: closePeek } = useItemPeek();

  // set the chat area's own scrollTop: scrollIntoView() also scrolls the locked page on iOS
  const showInput = (id: number) => {
    const card = document.getElementById(`input-${id}`);
    const area = card?.closest('.scroll-area');
    if (card && area) area.scrollTo({ top: area.scrollTop + card.getBoundingClientRect().top - area.getBoundingClientRect().top - 12, behavior: 'smooth' });
  };

  if (!data) return <Page title="Session" back><Empty>{loadingText(loadError)}</Empty></Page>;
  const { session: s, project } = data;
  // from the server, as the inbox has it: a PR it merges now is no PR to review (DISP-159)
  const { attention } = data;
  const final = FINAL_STATUSES.includes(s.status);
  // the request the session waits on: the reply box points to it
  const openInput = [...data.inputs].reverse().find((i) => !i.answered_at && !i.expired);
  // a chat that has not started yet takes more messages: they go with its first turn (DISP-83)
  const canSend = s.status !== 'waiting_input' && (s.status !== 'queued' || CHAT_KINDS.includes(s.kind));
  // someone else's session: read it, but no replies, answers or proposals (DISP-63)
  const drive = canAct(data.access, 'drive');
  const stop = canAct(data.access, 'stop');
  const starter = startedBy(s);
  // a failed agent session: why, and Mark as ignored / What would fix the issue? / Retry (DISP-81).
  // From xl they sit in the side panel; a login problem keeps them next to the sign-in steps.
  const failed = s.status === 'failed' && !CHAT_KINDS.includes(s.kind) && !!data.failure;
  const failedInChat = failed && (!sidePanel || !!chat || attention.kind === 'login');

  // an orchestrator that only waits for its steps is at work, not "your turn"
  const orchBusy = data.orchestration ? orchBusyLabel(data.orchestration, s.status) : undefined;
  // at its usage limit, or its question is with its orchestrator (DISP-164)
  const statusBusy = busyStatus(s)?.label;

  const peekPanel = peek && <ItemDetail key={peek} itemId={peek} onClose={closePeek} />;
  // one tree whether or not the item shows, so opening it does not rebuild the chat and lose its place
  return (
    <div className="relative flex-1 min-h-0 flex">
    <div className="flex-1 min-w-0 flex flex-col">
    <Page
      aside={chat || peek ? undefined : (
        <div className="px-4 pt-4 space-y-5 text-[13px]">
          {failed && !failedInChat && (
            <div role="status" aria-label="Session failed">
              <h2 className="text-[12px] font-semibold uppercase tracking-wide text-bad mb-1.5">Failed</h2>
              <p className="text-bad">{data.failure!.reason}</p>
              {drive && <div className="mt-2"><FailedActions s={s} failure={data.failure} compact /></div>}
            </div>
          )}
          {data.orchestration && <OrchestrationPanel o={data.orchestration} mine={drive} />}
          {plan && <PlanOutline plan={plan} />}
          {plans && (
            <div>
              <h2 className="text-[12px] font-semibold uppercase tracking-wide text-muted mb-1.5">Pages</h2>
              <PageList sessionId={s.id} />
              {drive && <UnsentBar sessionId={s.id} className="mt-2" />}
            </div>
          )}
          {s.initial_prompt && <SessionPrompt key={s.id} sessionId={s.id} text={s.initial_prompt} />}
          <div>
            <h2 className="text-[12px] font-semibold uppercase tracking-wide text-muted mb-1.5">Details</h2>
            <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1">
              <dt className="text-muted">Status</dt><dd><SessionStatusChip status={s.status} busy={orchBusy ?? statusBusy} /></dd>
              {s.started_by && <><dt className="text-muted">Started by</dt><dd className="truncate">{s.started_by}{s.github_login && <span className="text-muted"> as @{s.github_login}</span>}</dd></>}
              {workers.length > 0 && <><dt className="text-muted">Worker</dt><dd className="truncate">{workerName(workers, s.worker_id)}</dd></>}
              {(accounts?.claude.length ?? 0) > 0 && <><dt className="text-muted">Claude</dt><dd className="truncate">{claudeLabel(accounts, s.claude_account)}</dd></>}
              {project?.github_account && <><dt className="text-muted">GitHub</dt><dd className="truncate">{project.github_account}</dd></>}
              {s.run_model && <><dt className="text-muted">Model</dt><dd className="truncate" title={s.run_model}>{modelName(s.run_model)}</dd></>}
              {s.branch && <><dt className="text-muted">Branch</dt><dd className="font-mono text-[12px] break-all">{s.branch}</dd></>}
              {(s.kind === 'work' || s.kind === 'orchestrator') && runOptionsSummary(s.options).length > 0 && <><dt className="text-muted">Options</dt><dd>{runOptionsSummary(s.options).join(' · ')}</dd></>}
              {data.part_of && <><dt className="text-muted">Orchestration</dt><dd><Link className="text-accent" to={planLink(data.part_of.orchestrator_id)}>{partOfText(data.part_of)}</Link></dd></>}
              {data.phase_of && <><dt className="text-muted">Plan</dt><dd><Link className="text-accent" to={`/plans/${data.phase_of.plan_id}`}>Phase {data.phase_of.position} of {data.phase_of.title}</Link></dd></>}
              {data.documents_of && <><dt className="text-muted">Documents of</dt><dd><Link className="text-accent" to={`/plans/${data.documents_of.id}`}>{data.documents_of.title}</Link></dd></>}
              {s.moved_from && <><dt className="text-muted">Moved from</dt><dd><Link className="text-accent" to={`/s/${s.moved_from}`}>#{s.moved_from}</Link></dd></>}
              {s.retry_of && <><dt className="text-muted">Retry of</dt><dd><Link className="text-accent" to={`/s/${s.retry_of}`}>#{s.retry_of}</Link></dd></>}
              {s.about_session && <><dt className="text-muted">About</dt><dd><Link className="text-accent" to={`/s/${s.about_session}`}>#{s.about_session}</Link> (failed)</dd></>}
              {s.usage?.cost_usd !== undefined && <><dt className="text-muted">Usage</dt><dd>${s.usage.cost_usd.toFixed(2)} · {s.usage.turns ?? 0} turns</dd></>}
              <NoticeCount sessionId={s.id} />
            </dl>
          </div>
          {(data.items.length > 0 || data.source) && (
            <div>
              <h2 className="text-[12px] font-semibold uppercase tracking-wide text-muted mb-1.5">Items</h2>
              <ul className="space-y-1">
                {data.items.map((i) => (
                  <li key={i.id}><Link to={`/items/${i.id}`} className="flex gap-2 rounded-md px-1.5 py-1 -mx-1.5 hover:bg-raised"><span className="text-faint shrink-0">{i.key}</span><span className="min-w-0">{i.title}</span></Link></li>
                ))}
                {data.source && <li><Link to={`/sources/${data.source.id}`} className="block rounded-md px-1.5 py-1 -mx-1.5 hover:bg-raised text-muted">Source: {data.source.title}</Link></li>}
              </ul>
            </div>
          )}
          {data.prs.length > 0 && (
            <div>
              <h2 className="text-[12px] font-semibold uppercase tracking-wide text-muted mb-1.5">Pull requests</h2>
              <ul className="space-y-1.5">
                {data.prs.map((pr) => (
                  <li key={pr.id}><Link to={`/pr/${pr.id}`} className="flex items-center gap-2 rounded-lg border border-line px-2.5 py-2 hover:border-faint">
                    <PrStateChip pr={pr} autoMerge={s.options.auto_merge} />
                    <span className="flex-1 min-w-0 truncate">{pr.title}</span>
                  </Link></li>
                ))}
              </ul>
            </div>
          )}
        </div>
      )}
      title={chat ? chat.title : s.title}
      subtitle={chat ? chat.subtitle : <span className="flex items-center gap-1.5"><span className="truncate">{data.orchestration ? `${data.orchestration.project_keys.join(' · ')} · orchestration` : plans ? [...(data.plan?.project_keys ?? []), 'planning session'].join(' · ') : <>{project?.key} · {s.kind === 'planner' ? 'planning chat' : s.release ? `release ${s.release.version}` : s.branch}</>}{starter && ` · ${starter}`}</span></span>}
      back={chat ? chat.back : true}
      keepScroll={false}
      actions={
        <>
          {!isAssistant && <SessionStatusChip status={s.status} busy={orchBusy ?? statusBusy} />}
          {chat?.actions}
          {chat && <Button small variant="ghost" onClick={chat.onNew}>New chat</Button>}
          {chat?.onClose && <CloseButton onClick={chat.onClose} label="Close chat" />}
          {/* one tap to the plan: up to it on the orchestrator's own page, to the orchestrator's from one of its batches */}
          {data.orchestration && !sidePanel && <Button small onClick={toPlan}>Plan</Button>}
          {data.part_of && <Button small onClick={() => nav(planLink(data.part_of!.orchestrator_id))}>Plan</Button>}
          {!isAssistant && <Button small variant="ghost" onClick={() => setMenu(true)} aria-label="Session actions">•••</Button>}
        </>
      }
      footer={away ? tab === 'pages' && drive && <UnsentBar sessionId={s.id} className="px-4 py-2" /> : drive && (<>
        {testable && <SelectionButton onPick={setQuote} />}
        {s.status === 'waiting_input' && openInput && (
          <button
            type="button"
            className="block w-full px-4 pt-2 text-left text-[13px] text-accent"
            onClick={() => showInput(openInput.id)}
          >
            {openInput.payload.kind === 'plan_approval' ? 'Go to the plan ↑' : 'Go to the question ↑'}
          </button>
        )}
        <ChatInput
          value={text}
          onChange={setText}
          onSubmit={send}
          canSubmit={canSend && !images.uploading}
          projects={chat?.projects}
          disabled={!canSend}
          placeholder={s.status === 'waiting_input' ? 'Answer the question above first' : final ? 'Message to reopen the session' : 'Message Claude'}
          {...images.input}
          action={s.status === 'running' && !text && !images.files.length ? <Button type="button" onClick={() => interrupt.mutate()} disabled={interrupt.isPending} aria-label="Interrupt">■</Button> : undefined}
        />
      </>)}
    >
      {plans && !sidePanel && (
        <div className={cx('sticky top-0 z-10 px-3 py-2 border-b border-line bg-bg', TOUCH)}>
          <Segmented row value={tab} onChange={showTab} options={[{ value: 'chat', label: 'Chat' }, { value: 'plan', label: 'Plan' }, { value: 'pages', label: `Pages${planPages?.pages.length ? ` (${planPages.pages.length})` : ''}` }]} />
        </div>
      )}
      {tab === 'plan' && plan && <PlanView plan={plan} />}
      {tab === 'pages' && <div className="px-3 pt-3"><PageList sessionId={s.id} /></div>}
      {/* the chat stays there under the other tabs: what you typed and where you were are not lost */}
      <div hidden={away}>
      {/* below xl these sit above the conversation; from xl they are in the side panel */}
      {(chat || !sidePanel) && (<div>
      {(s.kind === 'work' || (accounts?.claude.length ?? 0) > 1 || workers.length > 1) && (
        <div className="px-4 pt-3 text-[12px] text-muted flex flex-wrap gap-x-2">
          {workers.length > 1 && <span>Worker: {workerName(workers, s.worker_id)}</span>}
          {s.moved_from && <Link className="text-accent" to={`/s/${s.moved_from}`}>moved from #{s.moved_from}</Link>}
          {s.retry_of && <Link className="text-accent" to={`/s/${s.retry_of}`}>retry of #{s.retry_of}</Link>}
          {(accounts?.claude.length ?? 0) > 1 && <span>Claude: {claudeLabel(accounts, s.claude_account)}</span>}
          {(accounts?.github.length ?? 0) > 1 && project?.github_account && <span>GitHub: {project.github_account}</span>}
          {s.kind === 'work' && runOptionsSummary(s.options, s.run_model).length > 0 && <span>{runOptionsSummary(s.options, s.run_model).join(' · ')}</span>}
        </div>
      )}
      </div>)}
      {chat?.intro}
      {(chat || !sidePanel) && (<div>
      {data.orchestration && <div className="px-3 pt-3"><OrchestrationPanel o={data.orchestration} mine={drive} /></div>}
      {data.part_of && <Link to={planLink(data.part_of.orchestrator_id)} className="block px-4 pt-3 text-[13px] text-accent">{partOfText(data.part_of)}</Link>}
      {data.phase_of && <Link to={`/plans/${data.phase_of.plan_id}`} className="block px-4 pt-3 text-[13px] text-accent max-lg:min-h-11">Phase {data.phase_of.position} of the plan {data.phase_of.title}</Link>}
      {data.documents_of && <Link to={`/plans/${data.documents_of.id}`} className="block px-4 pt-3 text-[13px] text-accent max-lg:min-h-11">Documents of the plan {data.documents_of.title}</Link>}
      {!chat?.intro && (data.items.length > 0 || data.source) && (
        <div className="px-4 pt-3 flex flex-wrap gap-1.5">
          {data.items.map((i) => (
            <Link key={i.id} to={`/items/${i.id}`}><Chip tone="accent">{i.key} {i.title.slice(0, 28)}</Chip></Link>
          ))}
          {data.source && <Link to={`/sources/${data.source.id}`}><Chip>Source: {data.source.title.slice(0, 30)}</Chip></Link>}
        </div>
      )}
      {data.prs.length > 0 && (
        <div className="px-3 pt-3 space-y-2">
          {data.prs.map((pr) => (
            <Link key={pr.id} to={`/pr/${pr.id}`} className="flex items-center gap-2 rounded-xl border border-line bg-panel px-3 py-2.5 active:bg-raised">
              <PrStateChip pr={pr} autoMerge={s.options.auto_merge} />
              <span className="text-[13px] text-faint">{pr.local ? `${pr.repo_full_name.split('/')[1]} · local branch` : `${pr.repo_full_name.split('/')[1]}#${pr.number}`}</span>
              <span className="flex-1 truncate text-[14px]">{pr.title}</span>
              <span className="text-muted">›</span>
            </Link>
          ))}
        </div>
      )}
      </div>)}
      {!drive && (
        <div role="status" className="mx-4 mt-3 rounded-xl border border-wait/40 bg-wait/5 px-3 py-2.5 text-[14px]">{readOnlyText(s)}</div>
      )}
      {data.earlier && (
        <div className="px-4 pt-3 text-center">
          <Button small disabled={earlier.isPending} onClick={() => earlier.mutate()}>{earlier.isPending ? 'Loading…' : 'Show earlier'}</Button>
          <ErrorText error={earlier.error} />
        </div>
      )}
      <Transcript session={s} events={data.events} inputs={data.inputs} project={project} readOnly={!drive} partial={!!data.earlier} />
      <PendingMessages pending={pending} onEdit={editAgain} />
      {plan && <RemovalCard plan={plan} className="mx-4 my-2" />}
      {/* with room it is in the side panel; here once Claude has something, or while the plan is not finished yet */}
      {plan && !sidePanel && (plan.proposal || (plan.state === 'draft' && s.status === 'idle')) && <FinishCard plan={plan} className="mx-4 my-2" />}
      {s.status === 'queued' && (
        <div className="mx-4 my-2 rounded-xl border border-line bg-panel px-3 py-2.5 text-[14px]">
          <p>{s.waiting_reason ?? 'Waiting for a free worker slot…'}</p>
          {s.pending_prompt && <p className="text-[12.5px] text-muted mt-0.5">Your reply is delivered when the session starts.</p>}
          {drive && <div className="flex flex-wrap gap-2 mt-2">
            <Button small disabled={pause.isPending} onClick={() => pause.mutate(!s.paused)}>{s.paused ? 'Resume' : 'Pause'}</Button>
            {workers.length > 1 && (
              <select className="h-8 rounded-lg border border-line-strong bg-panel pl-2.5 text-[13px] text-fg" aria-label="Move to worker" value="" onChange={(e) => e.target.value && move.mutate(Number(e.target.value))}>
                <option value="">Move to…</option>
                {workers.filter((w) => w.id !== s.worker_id).map((w) => <option key={w.id} value={w.id}>{w.name}{w.connected ? '' : ' (offline)'}</option>)}
              </select>
            )}
          </div>}
          <ErrorText error={pause.error ?? move.error} />
          {drive && s.waiting_reason && s.waiting_reason.startsWith('Waiting for #') && (
            <>
              <p className="text-[12.5px] text-muted mt-0.5">This batch starts from the main branch once the earlier batch is merged, so their changes do not collide.</p>
              <Button small className="mt-2" disabled={startNow.isPending} onClick={() => startNow.mutate()}>Start anyway</Button>
              <ErrorText error={startNow.error} />
            </>
          )}
        </div>
      )}
      {s.status === 'running' && (s.limit_wait
        ? <p role="status" className="px-4 text-[13px] text-wait">{limitWaitText(s.limit_wait)} To go on sooner, send a message.</p>
        : <p className="px-4 text-[13px] text-run animate-pulse">Claude is working…</p>)}
      {data.checks?.map((c) => <CheckProgressCard key={`${c.pr_id ?? 'turn'}-${c.repo}`} run={c} />)}
      {testable && <SessionTests session={s} />}
      {/* what this phase leaves to its owner is answered on the plan */}
      {data.phase_of && [
        data.phase_of.changes === 1 ? '1 change to a later phase waits for you' : !!data.phase_of.changes && `${data.phase_of.changes} changes to later phases wait for you`,
        attention.kind === 'finished' && !attention.met && `Choose what happens with phase ${data.phase_of.position}`,
      ].map((text) => text && (
        <Link key={text} to={`/plans/${data.phase_of!.plan_id}`} className="flex items-center mx-4 mt-3 rounded-xl border border-wait/40 bg-wait/5 px-3 py-2.5 min-h-11 text-[14px]"><span className="flex-1">{text}</span><span className="text-muted" aria-hidden>›</span></Link>
      ))}
      {drive && ((s.status === 'idle' && nextStepsOnPage(s, attention)) || (attention.kind === 'login' && (s.status === 'idle' || s.status === 'failed'))) && (
        <div className="px-4 pt-2 pb-1">
          {attention.kind === 'checking' && !data.checks?.length && <p className="text-[13px] text-run animate-pulse mb-2">{attention.text}</p>}
          {attention.kind === 'finished' && <p className={`text-[13px] mb-2 ${attention.met ? 'text-ok' : 'text-wait'}`}>{attention.text}</p>}
          <NextSteps sessionId={s.id} kind={s.kind} attention={attention} compact openTests={manual?.tests.filter((t) => t.state === 'open').length} canMove={manual?.can_move} />
        </div>
      )}
      {failedInChat && (
        <div role="status" aria-label="Session failed" className="mx-4 my-2 rounded-xl border border-bad/40 bg-bad/5 px-3 py-2.5 text-[14px]">
          <p className="font-medium text-bad">Failed: {data.failure!.reason}</p>
          {drive && <FailedActions s={s} failure={data.failure} />}
        </div>
      )}
      <ErrorText error={images.error ? new Error(`An image could not be added: ${images.error}`) : null} />
      <div ref={endRef} />
      {awayFromBottom && (
        // sticky at the bottom of the chat area: stays in view while you read further up
        <div className="sticky bottom-3 flex justify-end pr-3 pointer-events-none">
          <button
            onClick={() => {
              const el = endRef.current?.closest('.scroll-area');
              el?.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
              setUnseen(false);
            }}
            className="pointer-events-auto relative size-10 rounded-full bg-raised border border-line shadow-lg flex items-center justify-center text-fg active:bg-line"
            aria-label="Scroll to the newest message"
          >
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round"><path d="M12 5v14M6 13l6 6 6-6" /></svg>
            {unseen && <span className="absolute -top-0.5 -right-0.5 size-3 rounded-full bg-accent border-2 border-bg" aria-label="New messages" />}
          </button>
        </div>
      )}

      </div>
      <TestSheet sessionId={s.id} quote={quote} open={!!quote} onClose={() => setQuote(null)} />
      <Sheet open={menu} onClose={() => setMenu(false)} title="Session">
        <div className="space-y-2">
          {!drive && <p className="text-[13px] text-muted">{readOnlyText(s)}</p>}
          {s.kind === 'work' && (
            <>
              {drive && <Button className="w-full" disabled={syncPrs.isPending} onClick={() => syncPrs.mutate()}>Check for PRs and branches</Button>}
              {drive && data.repos.filter((r) => !data.prs.some((p) => p.repo_id === r.id)).map((r) => (
                <Button key={r.id} className="w-full" disabled={createPr.isPending} onClick={() => createPr.mutate(r.id)}>{r.local_path ? `Push branch for review in ${r.github_name}` : `Push branch & open PR in ${r.github_name}`}</Button>
              ))}
            </>
          )}
          {stop && s.status === 'running' && <Button className="w-full" onClick={() => interrupt.mutate()}>Interrupt Claude</Button>}
          {drive && !final && s.status !== 'queued' && s.kind === 'work' && workers.length > 1 && (
            <select className={cx(inputCls)} aria-label="Move to another worker" value="" onChange={(e) => {
              const to = workers.find((w) => w.id === Number(e.target.value));
              if (to && confirm(`This stops the session and starts a new one on ${to.name} from the pushed branch.`)) move.mutate(to.id);
            }}>
              <option value="">Move to another worker…</option>
              {workers.filter((w) => w.id !== s.worker_id).map((w) => <option key={w.id} value={w.id}>{w.name}{w.connected ? '' : ' (offline)'}</option>)}
            </select>
          )}
          {/* an orchestrator is paused and stopped from its plan, which also asks about its running sessions */}
          {data.orchestration && !sidePanel && <Button className="w-full" onClick={() => { setMenu(false); toPlan(); }}>Go to the plan</Button>}
          {data.orchestration && !final && data.orchestration.phase !== 'stopped' && <p className="text-[13px] text-muted">Pause or stop it from the plan{sidePanel ? ' on its page' : ''}.</p>}
          {/* a stopped orchestration the owner wrote to again: its chat closes here (DISP-256) */}
          {stop && !final && data.orchestration?.phase === 'stopped' && <Button className="w-full" onClick={() => finish.mutate({ status: 'stopped', cleanup: false })}>Close session</Button>}
          {data.part_of && <Button className="w-full" onClick={() => { setMenu(false); nav(planLink(data.part_of!.orchestrator_id)); }}>Open the orchestrator's plan</Button>}
          {data.part_of && <p className="text-[13px] text-muted">{partOfText(data.part_of)}</p>}
          {stop && !final && !data.orchestration && <Button variant={plans ? undefined : 'primary'} className="w-full" onClick={() => (!plans || sureToEnd('Mark this planning session as complete?')) && finish.mutate({ status: 'completed', cleanup: false })}>Mark complete</Button>}
          {stop && !final && !data.orchestration && <Button variant="danger" className="w-full" onClick={() => (plans ? sureToEnd('Stop this planning session?') : confirm('Stop this session? Its items go back to Todo.')) && finish.mutate({ status: 'stopped', cleanup: false })}>Stop session</Button>}
          {stop && final && <Button className="w-full" onClick={() => (!plans || sureToEnd('Delete the files of this planning session?')) && finish.mutate({ cleanup: true })}>{plans ? 'Delete its files from the worker' : 'Delete worktree from disk'}</Button>}
          <ErrorText error={finish.error ?? syncPrs.error ?? createPr.error ?? move.error ?? interrupt.error} />
          {s.usage?.cost_usd !== undefined && <p className="text-[12px] text-faint text-center pt-2">Estimated usage ${s.usage.cost_usd.toFixed(2)} · {s.usage.turns ?? 0} model turns</p>}
        </div>
      </Sheet>
    </Page>
    </div>
    {peekPanel && (chat?.onClose
      ? <div className="absolute inset-0 z-10 flex flex-col bg-bg" role="region" aria-label="Item">{peekPanel}</div>
      : <aside className="w-[min(560px,46%)] shrink-0 min-h-0 flex flex-col border-l border-line bg-bg" aria-label="Item">{peekPanel}</aside>)}
    </div>
  );
}
