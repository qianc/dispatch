// A page of a planning session, full screen (DISP-317): try it (Use), or tap a place and write what
// should change (Comment). The page is untrusted: it runs in a sandboxed frame, and what it says
// (../pageFrame.ts) only fills in a comment that the owner reads and saves.
import { useEffect, useRef, useState, type MouseEvent } from 'react';
import { useNavigate, useParams, useSearchParams } from 'react-router';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { WIDTHS, type Width } from '../../../src/shared/pages.ts';
import type { PageComment, PagePin } from '../../../src/shared/types.ts';
import { canAct } from '../access.ts';
import { TOUCH, CommentCard, CommentForm, UnsentBar, VersionComments, useSessionPages, versionComments } from '../components/planSession.tsx';
import { Button, Empty, Segmented, Sheet, cx, loadingText, timeAgo } from '../components/ui.tsx';
import { modeMessage, pinsMessage, pinsOf, readSaid, type Pin } from '../pageFrame.ts';
import { useWide } from '../wide.ts';
import { fetchSession } from './Session.tsx';

type Mode = 'use' | 'comment';
type Open = { what: 'new'; pin: PagePin } | { what: 'comment'; id: number } | { what: 'list' };

export function PageViewer() {
  const params = useParams();
  const sessionId = Number(params.id);
  const [search, setSearch] = useSearchParams();
  const nav = useNavigate();
  const qc = useQueryClient();
  const { data, error } = useSessionPages(sessionId);
  const { data: detail } = useQuery({ queryKey: ['session', sessionId], queryFn: () => fetchSession(qc, sessionId) });
  const drive = !!detail && canAct(detail.access, 'drive');
  const page = data?.pages.find((p) => p.id === Number(params.pageId));
  const newest = page?.versions[0];
  const asked = search.get('v');
  const version = page?.versions.find((v) => String(v.version) === asked) ?? newest;
  const wide = useWide();
  const [width, setWidth] = useState<Width>(wide ? 'desktop' : 'phone');
  const [mode, setMode] = useState<Mode>('use');
  const [full, setFull] = useState(false);
  const [open, setOpen] = useState<Open | null>(null);
  // it stays on the version it opened with: a new one must not replace the page under your finger
  useEffect(() => {
    if (version && String(version.version) !== asked) setSearch({ v: String(version.version) }, { replace: true });
  }, [version?.version, asked]);

  const back = () => {
    const idx = (window.history.state as { idx?: number } | null)?.idx ?? 0;
    if (idx > 0) nav(-1);
    else nav(`/s/${sessionId}?tab=pages`, { replace: true });
  };
  const image = page?.kind === 'image';
  const commenting = drive && (image || mode === 'comment');
  const comments = data?.comments ?? [];
  const pins = version ? pinsOf(comments, version.id) : [];
  const { on, handled } = version ? versionComments(comments, version.id) : { on: [], handled: [] };
  const opened = open?.what === 'comment' ? comments.find((c) => c.id === open.id) : undefined;
  // a page may say things while you write: they do not replace what is open
  const pick = (pin: PagePin) => commenting && setOpen((o) => o ?? { what: 'new', pin });
  const openPin = (id: number) => comments.some((c) => c.id === id) && setOpen((o) => o ?? { what: 'comment', id });

  return (
    <div className="fixed inset-x-0 top-0 z-30 flex flex-col bg-bg" style={{ height: 'var(--app-h, 100dvh)' }}>
      <header className="shell-head">
        <div className="flex items-center gap-1 h-full px-1">
          <button type="button" onClick={back} className="size-11 flex items-center justify-center text-muted shrink-0" aria-label="Back">
            <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round"><path d="M15 5l-7 7 7 7" /></svg>
          </button>
          <h1 className="flex-1 min-w-0 truncate font-semibold">{page?.name ?? 'Page'}</h1>
          {page && version && (
            <select className="h-11 rounded-lg bg-transparent pl-2 text-fg" aria-label="Version" value={version.version} onChange={(e) => { setOpen(null); setSearch({ v: e.target.value }, { replace: true }); }}>
              {page.versions.map((v) => <option key={v.id} value={v.version}>v{v.version} · {timeAgo(v.created_at)}</option>)}
            </select>
          )}
        </div>
      </header>
      {!page || !version ? <Empty>{data ? 'There is no such page in this session.' : loadingText(error)}</Empty> : (
        <>
          <div className={cx('flex flex-wrap items-center gap-2 px-3 py-2 border-b border-line bg-panel', TOUCH)}>
            {drive && !image && <div className="w-40 grow sm:grow-0"><Segmented row value={mode} onChange={setMode} options={[{ value: 'use', label: 'Use' }, { value: 'comment', label: 'Comment' }]} /></div>}
            {image
              ? <div className="w-40 grow sm:grow-0"><Segmented row value={full ? 'full' : 'fit'} onChange={(v) => setFull(v === 'full')} options={[{ value: 'fit', label: 'Fit' }, { value: 'full', label: 'Full size' }]} /></div>
              : <div className="w-40 grow sm:grow-0"><Segmented row value={width} onChange={setWidth} options={[{ value: 'phone', label: 'Phone' }, { value: 'desktop', label: 'Desktop' }]} /></div>}
          </div>
          {version !== newest && (
            <div className="flex items-center gap-2 px-3 border-b border-line bg-panel text-[14px]">
              <span className="flex-1">There is a newer version.</span>
              <button type="button" className="min-h-11 px-2 text-accent" onClick={() => { setOpen(null); setSearch({ v: String(newest!.version) }, { replace: true }); }}>Show version {newest!.version}</button>
            </div>
          )}
          {image
            ? <ImagePage key={version.id} src={`/api/page-versions/${version.id}/content`} name={page.name} full={full} pins={pins} onPick={drive ? pick : undefined} onPin={openPin} />
            : <FramedPage key={version.id} src={`/api/page-versions/${version.id}/content`} name={page.name} width={width} commenting={commenting} pins={pins} onPick={pick} onPin={openPin} />}
          <div className="shrink-0 border-t border-line bg-panel pb-safe has-[>:empty]:hidden">
            <div className="flex items-center gap-2 px-3 py-1.5 min-h-14">
              {on.length + handled.length > 0 && <Button className="max-lg:h-11" onClick={() => setOpen({ what: 'list' })}>Comments ({on.length + handled.length})</Button>}
              {commenting && !on.length && <span className="text-[13px] text-muted">Tap what you want to change.</span>}
              {drive && <UnsentBar sessionId={sessionId} className="flex-1 min-w-0" />}
            </div>
          </div>
          <Sheet open={open?.what === 'new'} onClose={() => setOpen(null)} title="Comment">
            {open?.what === 'new' && (
              <>
                <p className="break-words text-[14px] text-muted">{[open.pin.view, open.pin.text || (image && 'This place in the image')].filter(Boolean).join(' · ')}</p>
                <CommentForm sessionId={sessionId} at={{ version_id: version.id, pin: open.pin }} onDone={() => setOpen(null)} />
              </>
            )}
          </Sheet>
          <Sheet open={!!opened} onClose={() => setOpen(null)} title="Comment">
            {opened && <CommentCard sessionId={sessionId} pages={data!.pages} comment={opened} onDeleted={() => setOpen(null)} />}
          </Sheet>
          <Sheet open={open?.what === 'list'} onClose={() => setOpen(null)} title="Comments">
            <VersionComments pages={data!.pages} comments={comments} versionId={version.id} onOpen={(c: PageComment) => setOpen({ what: 'comment', id: c.id })} />
          </Sheet>
        </>
      )}
    </div>
  );
}

/** The size of an element, kept up to date. */
function useSize() {
  const ref = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState({ w: 0, h: 0 });
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const o = new ResizeObserver(() => setSize({ w: el.clientWidth, h: el.clientHeight }));
    o.observe(el);
    return () => o.disconnect();
  }, []);
  return { ref, ...size };
}

function FramedPage({ src, name, width, commenting, pins, onPick, onPin }: { src: string; name: string; width: Width; commenting: boolean; pins: Pin[]; onPick: (p: PagePin) => void; onPin: (id: number) => void }) {
  const box = useSize();
  const frame = useRef<HTMLIFrameElement>(null);
  const [ready, setReady] = useState(0);
  const [failed, setFailed] = useState(false);
  // '*': a sealed page has no origin to name. Nothing in these messages is secret
  const tell = (m: unknown) => frame.current?.contentWindow?.postMessage(m, '*');
  const now = useRef({ onPick, onPin });
  now.current = { onPick, onPin };
  useEffect(() => {
    const onMessage = (e: MessageEvent) => {
      const said = readSaid(e, frame.current?.contentWindow ?? null);
      if (said?.say === 'ready') setReady((n) => n + 1);
      if (said?.say === 'pick') now.current.onPick(said.pin);
      if (said?.say === 'pin') now.current.onPin(said.id);
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, []);
  // again each time the page starts: it may load itself again
  useEffect(() => { if (ready) tell(modeMessage(commenting)); }, [ready, commenting]);
  const pinText = JSON.stringify(pins);
  useEffect(() => { if (ready) tell(pinsMessage(pins)); }, [ready, pinText]);
  // it loaded and says nothing: the server refused it, as this browser did not say what it loads a page for.
  // An old one never does, and none does over plain http
  const loaded = () => setTimeout(() => setFailed(true), 1500);

  const w = WIDTHS[width];
  const scale = box.w ? Math.min(1, box.w / w) : 1;
  return (
    <div ref={box.ref} className="relative flex-1 min-h-0 overflow-hidden bg-raised">
      {failed && !ready && <p role="alert" className="absolute inset-x-0 top-0 z-10 p-4 text-[14px] text-bad bg-panel">This page does not show. It needs Dispatch opened over https (or on localhost), and on an iPhone or iPad iOS 16.4 or newer. Another browser must be as new.</p>}
      <iframe
        ref={frame}
        title={name}
        // no allow-same-origin: with it the page could act as you in Dispatch
        sandbox="allow-scripts"
        src={src}
        onLoad={loaded}
        className="absolute top-0 border-0 bg-white origin-top-left"
        style={{ left: Math.max(0, (box.w - w * scale) / 2), width: w, height: box.h / scale, transform: `scale(${scale})` }}
      />
    </div>
  );
}

function ImagePage({ src, name, full, pins, onPick, onPin }: { src: string; name: string; full: boolean; pins: Pin[]; onPick?: (p: PagePin) => void; onPin: (id: number) => void }) {
  const tap = (e: MouseEvent<HTMLImageElement>) => {
    const img = e.currentTarget;
    const r = img.getBoundingClientRect();
    onPick?.({ selector: null, text: '', view: '', x: (e.clientX - r.left) / r.width, y: (e.clientY - r.top) / r.height, width: img.naturalWidth || 1 });
  };
  return (
    <div className="flex-1 min-h-0 overflow-auto overscroll-contain bg-raised">
      <div className={cx('relative mx-auto', full ? 'w-max' : 'w-fit')}>
        <img src={src} alt={name} className={cx('block', full ? 'max-w-none' : 'max-w-full', onPick && 'cursor-pointer')} onClick={tap} />
        {pins.map((p) => (
          <button key={p.id} type="button" aria-label={`Comment ${p.n}`} onClick={() => onPin(p.id)} className="absolute size-11 -ml-[22px] -mt-[22px] flex items-center justify-center" style={{ left: `${p.x * 100}%`, top: `${p.y * 100}%` }}>
            <span className="min-w-6 h-6 px-1.5 rounded-full border-2 border-white bg-[#0a66d8] text-white text-[12px] font-semibold leading-5 shadow">{p.n}</span>
          </button>
        ))}
      </div>
    </div>
  );
}
