// A repo whose default branch requires signed commits (DISP-282): why a worker that cannot sign gets no work there.
import type { SigningStatus } from './types.ts';

/** `worker`: as the sentence starts, e.g. "Worker laptop". */
export function signingRefusal(worker: string, repo: string, detail: string) {
  return `${worker} cannot sign commits for ${repo} (${detail}), and its default branch requires signed commits. Set up commit signing on that worker (commit.gpgsign, gpg.format, user.signingkey; see docs/worker-os-user.md), or use another worker.`;
}

/** From a worker's report: why it may not work on `repo`, or null. Only its check in a clone of that repo counts (an includeIf may sign only there). */
export function signingProblem(worker: string, signing: SigningStatus[] | undefined, repo: string): string | null {
  const s = signing?.find((x) => x.repo === repo);
  return s && !s.ok ? signingRefusal(worker, repo, s.detail) : null;
}

/** A push GitHub refused for a branch rule (GH013): the rule's own words, and what to do about it. */
export function explainRuleRefusal(out: string): string | null {
  if (!/GH013/.test(out)) return null;
  const rules = out.split('\n').map((l) => l.replace(/^remote:\s*/, '').trim()).filter((l) => /^- /.test(l) || /must|required|cannot/i.test(l));
  const fix = /signature/i.test(out)
    ? 'Some commits of the branch are not signed, or GitHub cannot verify them (the committer email must be one GitHub verified on the account). Merge with Squash, so only the merge commit is signed; merge on GitHub; or re-sign the branch (`git rebase --exec "git commit --amend --no-edit -S" origin/<default branch>`, then push with --force-with-lease).'
    : 'Merge on GitHub, or change the branch so it meets the rule.';
  return `GitHub refused the push: a branch rule of the repo was not met (GH013).\n${[...new Set(rules)].join('\n')}\n\n${fix}`;
}
