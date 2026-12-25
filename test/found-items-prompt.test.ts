import { describe, expect, it } from 'vitest';
import { dispatchMcp } from '../src/worker/mcp.ts';
import { releasePrompt, workPrompt } from '../src/worker/prompts.ts';
import { DEFAULT_RUN_OPTIONS } from '../src/shared/types.ts';

const base = {
  session_id: 1, project_key: 'HC', project_name: 'Home', importance_scale: [], effort_scale: [], title: 't',
  repos: [], items: [], source: null, prompt: '', force_plan: false, options: DEFAULT_RUN_OPTIONS,
  claude_account: null, github_account: null, resume: null, resume_note: null,
};
const work = { ...base, kind: 'work' as const, branch: 'b' };
const release = {
  ...base, kind: 'release' as const, branch: null,
  release: { repo_id: 1, cap_repo: 'me/app', version: 'v1.5.0', label_prefix: 'rel:', command: './release.sh {version} --yes', notes: null, last_version: 'v1.4.2' },
};

describe('bugs a session finds (DISP-313)', () => {
  it('a work session tracks a bug it finds, then fixes a small one', () => {
    const text = workPrompt(work);
    expect(text).not.toContain('instead of fixing it');
    for (const part of ['`list_items`, also with status hold and in_review', '`add_comment`', '`create_item`', '`found: true`', '"Also fixed"', 'do not build it', 'limit what you may change', 'they win: file the bug only', 'need no change to the repos, only file the bug']) expect(text).toContain(part);
  });

  it('keeps the rule on correcting item text', () => {
    expect(workPrompt({ ...work, agents_edit_items: true })).toContain('correct it with `update_item`');
    expect(workPrompt(work)).not.toContain('correct it with `update_item`');
  });

  it('its add_to_batch tool can say that the session found the bug', () => {
    const server = dispatchMcp('work', async () => null) as unknown as { instance: { _registeredTools: Record<string, { inputSchema: { shape: Record<string, unknown> } }> } };
    expect(Object.keys(server.instance._registeredTools.add_to_batch.inputSchema.shape)).toEqual(['keys', 'found']);
  });

  it('a release still files instead of fixing', () => {
    expect(releasePrompt(release)).toContain('file it with `create_item` instead of fixing it');
  });
});
