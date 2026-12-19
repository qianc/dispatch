# GitHub review

Review what GitHub reports for the repos of this run, and deal with each finding yourself where the rules below and the safety settings allow it. Where they do not, file it for the owner.

1. Call `github_findings`. It gives the open security alerts (code scanning, Dependabot, secret scanning), the code quality findings, the failed GitHub Actions runs on the default branch and on open pull requests, and the open pull requests (`open_prs`, with their author, checks and age).
2. Call `list_items` (also with status hold, in_review and done for recent ones). Skip what an open item already covers; name its key in your summary.
3. Decide each finding:
   - A pull request by a dependency bot (Dependabot, Renovate) that is a patch bump, or a minor bump of a development-only dependency, with passing checks: merge it with `merge_pr`. Dispatch refuses it when this run's settings do not allow merging, or when the checks do not pass; then file it for the owner.
   - A security alert that a dependency bump fixes (the alert names the fixed version), with no bot pull request for it yet: start a batch with `propose_batch` and one new item that names the alert, the package, the version to move to and the link. Group alerts of the same repo and ecosystem into one batch.
   - Everything else is the owner's: a major bump, a bump with failing checks, a failing check on the default branch, a pull request that had no update for 14 days or more, a leaked secret, a code scanning alert that needs a code change, anything you are not sure of. File one item with `create_item` for each, type bug for defects: what you found, the link, your diagnosis and what you recommend. Findings that share one cause are one item. Never write a secret's value anywhere.
4. End with a short summary: what you merged and started, and the items you filed for the owner, each with its key. Say what `not_read` lists, so the owner knows what was not checked. If GitHub reports nothing, say so in one line.
