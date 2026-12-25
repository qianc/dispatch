// A plan (DISP-317): what the owner and Claude decided in a planning session, phase by phase.
import { Link, useParams } from 'react-router';
import { Page } from '../components/Layout.tsx';
import { PlanView } from '../components/planRecord.tsx';
import { usePlan } from '../planData.ts';
import { PageList } from '../components/planSession.tsx';
import { Empty, Section, loadingText } from '../components/ui.tsx';

export function PlanPage() {
  const { data: plan, error } = usePlan(Number(useParams().id));
  if (!plan) return <Page title="Plan" back="/projects"><Empty>{loadingText(error)}</Empty></Page>;
  return (
    <Page title={plan.title} subtitle={`${plan.project_keys.join(' · ')} · plan`} back="/projects" actions={<Link to={`/s/${plan.session_id}`} className="px-2 min-h-11 inline-flex items-center text-[14px] font-medium text-accent">Open the chat</Link>}>
      <PlanView plan={plan} />
      <Section title="Pages"><div className="px-3"><PageList sessionId={plan.session_id} /></div></Section>
    </Page>
  );
}
