// Manual tests still to do for sessions that have ended (DISP-314): the owner works through them later.
import { useState } from 'react';
import { Link } from 'react-router';
import type { FinalizeGroup, ManualTest } from '../../../src/shared/types.ts';
import { Page } from '../components/Layout.tsx';
import { ProjectKey } from '../components/ProjectBadge.tsx';
import { FailSheet, TestRow, useFinalizeGroups, type Failing } from '../components/manualTests.tsx';
import { Icon } from '../components/icons.tsx';
import { ButtonLink, Card, Empty, loadingText, timeAgo } from '../components/ui.tsx';

const ended = (iso: string) => (timeAgo(iso) === 'now' ? 'just now' : `${timeAgo(iso)} ago`);

/** One session: its open tests, and the ones already done folded below them. */
function Group({ group: { session: s, project_keys, tests }, onFail }: { group: FinalizeGroup; onFail: (f: Failing) => void }) {
  const open = tests.filter((t) => t.state === 'open');
  const done = tests.filter((t) => t.state !== 'open');
  const row = (t: ManualTest) => <TestRow key={t.id} test={t} onFail={() => onFail({ test: t, projectKeys: project_keys })} />;
  return (
    <section aria-label={s.title} className="pt-4">
      <div className="flex items-center gap-2 px-4 mb-1.5">
        <Link to={`/s/${s.id}`} className="flex flex-1 min-w-0 items-center gap-2 font-medium">
          <ProjectKey k={s.project_key} badge />
          <span className="truncate">{s.title}</span>
        </Link>
        {s.ended_at && <span className="shrink-0 text-[12px] text-faint">{s.status} {ended(s.ended_at)}</span>}
      </div>
      <Card>
        <ul>{open.map(row)}</ul>
        {done.length > 0 && (
          <details className="border-t border-line">
            <summary className="px-3 py-2 text-[13px] text-muted cursor-pointer">Done ({done.length})</summary>
            <ul className="border-t border-line">{done.map(row)}</ul>
          </details>
        )}
      </Card>
    </section>
  );
}

export function Finalize() {
  const { data, error } = useFinalizeGroups();
  const [failing, setFailing] = useState<Failing | null>(null);
  return (
    <Page title="Finalize" subtitle="Manual tests left to do" back="/">
      {!data && <Empty>{loadingText(error)}</Empty>}
      {data?.length === 0 && (
        <Empty
          icon={<span className="flex h-14 w-14 items-center justify-center rounded-2xl bg-ok/15 text-ok"><Icon name="ticked" size={28} /></span>}
          title="All caught up"
          action={<ButtonLink to="/activity">Open Activity</ButtonLink>}
        >
          When a session ends with checks only you can do, like “try it on the phone”, they wait here so you can tick them off later.
        </Empty>
      )}
      {data?.map((g) => <Group key={g.session.id} group={g} onFail={setFailing} />)}
      <FailSheet failing={failing} onClose={() => setFailing(null)} />
    </Page>
  );
}
