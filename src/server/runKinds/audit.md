# Audit

Audit the code of the repos of this run and write a report the owner picks work from. The scope says what to audit (for example security, code quality, dependencies, test gaps, or what can be deleted or merged). With no scope, audit for bugs, security holes, risky code without tests, slow paths, and code that can go.

1. Read the code in your checkouts of the repos of this run. Look for real problems, not style: each finding must be worth an item.
2. For each finding give: the repo, a severity (critical, high, medium or low), the evidence (file and line, a short quote or the reasoning that shows the problem) and the action you suggest. Findings that share one cause are one finding. Leave out what an open item already covers (`list_items`).
3. Call `report_findings` once with all the findings, most severe first, a title and a summary of a few lines. The owner ticks the findings that become items, or a batch.
4. Do not file items and do not start batches yourself: the report is the result. End with the summary and how many findings of each severity the report holds.
