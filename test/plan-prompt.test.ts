import { describe, expect, it } from 'vitest';
import { planPrompt } from '../src/worker/prompts.ts';
import { planSpec, repo } from './plan-helpers.ts';

describe('the prompt of a planning session', () => {
  const spec = planSpec([], {
    plan: {
      projects: [
        { key: 'AA', name: 'Alpha', description: 'The shop', repos: [{ dir: 'web', setup_command: 'npm ci' }, { dir: 'docs', setup_command: null }] },
        { key: 'BB', name: 'Beta', description: '', repos: [{ dir: 'acme-api', setup_command: null }] },
      ],
    },
    repos: [repo(1, 'web'), repo(2, 'docs'), repo(3, 'api', { dir: 'acme-api' })],
  });
  const prompt = planPrompt(spec, [{ label: 'CLAUDE.md from /x/web', text: 'Use the house style.' }]);

  it('names each project with its repo folders and setup commands', () => {
    expect(prompt).toContain('AA (Alpha)');
    expect(prompt).toContain('The shop');
    expect(prompt).toMatch(/\.\/web .*`npm ci`/);
    expect(prompt).toContain('./docs');
    expect(prompt).toContain('BB (Beta)');
    expect(prompt).toContain('./acme-api');
  });

  it('says how to work: its folder, its tools, its pages and its limits, in the order of the plan', () => {
    const order = ['one question at a time', 'newest default branch', '`_plan`', 'design system', 'made-up data', '`look`', '`publish_page`', 'one HTML file', 'data-screen="', 'git show', 'every phase'];
    const at = order.map((t) => prompt.indexOf(t));
    expect(at.every((i) => i >= 0), JSON.stringify(order.filter((_, i) => at[i] < 0))).toBe(true);
    expect(at).toEqual([...at].sort((a, b) => a - b));
    expect(prompt).toContain('Use the house style.');
  });

  it('says what a copy leaves out, and what does not work in a page', () => {
    expect(prompt).toMatch(/copy that front end into `_plan`.*Leave out its `\.git`/);
    expect(prompt).toMatch(/`document\.write`.*do not work in a page.*`publish_page` refuses/);
  });

  it('says that Dispatch keeps the plan, and that a thought on another phase is noted at once', () => {
    expect(prompt).toMatch(/note_phase` for it at once/);
    expect(prompt).toMatch(/You cannot remove a phase.*`propose_phase_removal`: the owner decides/);
    // the phases no longer hang on what the chat repeats
    expect(prompt).not.toContain('end a long discussion of one phase with a list');
  });

  it('says how a plan is finished: proposed by the agent, made by the owner', () => {
    expect(prompt).toMatch(/## Finishing the plan[\s\S]*`propose_finish`[\s\S]*Nothing is made until the owner presses Create/);
    expect(prompt).toMatch(/Later phases stay outlines/);
  });

  it('works with no repos', () => {
    expect(planPrompt(planSpec([]))).toContain('Alpha');
  });
});
