import { describe, expect, it } from 'vitest';
import { explainRuleRefusal, signingProblem } from '../src/shared/signing.ts';

// DISP-282
describe('signingProblem', () => {
  it("refuses only on the worker's own check in that repo", () => {
    expect(signingProblem('w', undefined, 'o/r')).toBeNull();
    expect(signingProblem('w', [{ repo: '*', ok: false, detail: 'x' }], 'o/r')).toBeNull();
    expect(signingProblem('w', [{ repo: 'o/r', ok: true, detail: 'ssh' }], 'o/r')).toBeNull();
    expect(signingProblem('Worker w', [{ repo: 'o/r', ok: false, detail: 'no key' }], 'o/r')).toContain('Worker w cannot sign commits for o/r (no key)');
  });
});

describe('explainRuleRefusal', () => {
  it("gives GitHub's rule text and the fix for unsigned commits", () => {
    const out = [
      'remote: error: GH013: Repository rule violations found for refs/heads/main.',
      'remote: - Commits must have verified signatures.',
      'remote:   Found 1 violation:',
      ' ! [remote rejected] HEAD -> main (push declined due to repository rule violations)',
    ].join('\n');
    const text = explainRuleRefusal(out)!;
    expect(text).toContain('- Commits must have verified signatures.');
    expect(text).toContain('Squash');
    expect(explainRuleRefusal('error: failed to push some refs')).toBeNull();
  });
});
