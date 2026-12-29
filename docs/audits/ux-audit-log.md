# UX audits: the log

A UX audit cycle is a blind pass and an informed pass, both driving the real app in a browser as a first-time person
would, followed by triage into cards. The process, the rules for when one is due and the merge-time checklist are in
[`review-process.md`](review-process.md); the blind setup is in [`blind-audit.md`](blind-audit.md). This file is the
running log, so any agent can tell **when the next cycle is due**: read its newest row before starting UI work, and
add a row after each cycle.

## What the auditors have found to be true so far

Things worth checking again, because they regress easily:

- The answer to "what happened?" must be the first thing seen after a run, in words, not a list of steps.
- A failure says what went wrong and what to do; the raw message is one click down.
- Anything that needs a key, a server or a model says so **before** the person tries it, and offers the fix.
- Layout at a phone width and on a short window (700px tall) breaks first.
- Wording leaks developer detail: environment variable names, CLI flags, file paths, internal document names.

## The log

Newest first. **Next cycle due: 2027-01-08**, or sooner under the rules in `review-process.md`.

### Blind round 1: 2026-12-25

- **Informed pass:** skipped by choice, to start on the fixes. The findings are not yet reproduced by a second agent.

- **Auditor:** one blind agent (no code, docs or board), local app, blank workspace, Replay. Process in
  [blind-audit.md](blind-audit.md), report in [blind-audit-2026-12-25.md](blind-audit-2026-12-25.md). Epic 708,
  cards KAM-375 to KAM-386.
- **Not covered:** hosted mode, Live runs, an approval actually pausing, the assistant (no key).
- **Verdict:** the happy path (template, one Run click, a clear result) works for a first-timer. Customising does
  not: no starter fits "urgency plus approval", an edited prompt breaks the free Test Run, and the trigger,
  validation and step-id screens speak developer.

| Card    | Finding                                                           | Sev   | Status                                                                         |
| ------- | ----------------------------------------------------------------- | ----- | ------------------------------------------------------------------------------ |
| KAM-375 | A starter for "urgency, and a refund waits for my OK"             | high  | Done, #433 (`urgent-refunds`)                                                  |
| KAM-376 | An edited prompt breaks the free Test Run, in file-path words     | high  | Done, #425 (plain headline, Undo offered, no path on the card)                 |
| KAM-377 | Trigger panel full of jargon                                      | high  | Done, #429 (tooltips and plain intro; the words behind a fold are not done)    |
| KAM-378 | Card says Manual, panel says no trigger                           | high  | Done, #429                                                                     |
| KAM-379 | Raw schema message for an empty Step ID                           | high  | Done, #427 (odd ids still allowed: valid in 1.1; title-vs-id rename not checked) |
| KAM-380 | Approval showed only "Skipped"                                    | high  | Done, #428 (card says it did not ask; whether it should always pause is open)  |
| KAM-381 | Red badge on Runs after a success                                 | med   | Done, #424                                                                     |
| KAM-382 | Undo toast gone in 8s, Ctrl+Z not mentioned                       | med   | Done, #426                                                                     |
| KAM-383 | Step editor cramped with the run log open                         | med   | Done, #430 (app scrolled away), #434 (log folds when a step opens)             |
| KAM-384 | Vars, Secrets, Guardrails, Evals unexplained                      | med   | Done, #432 (tooltips; naming the missing secret and `{{ }}` help not done)     |
| KAM-385 | Phone: Steps button over the panel title; log is a full-screen sheet | med | Done, #431 (the sheet is the KAM-273 design, left as is)                       |
| KAM-386 | First Tab lands at the bottom bar                                 | low   | Closed, not reproducible (focus continued from the auditor's last click)       |

### Round 2: 2026-11-23

- **Auditors:** two, both driving the real app (run log and loops under stress with visual design; triggers end to end
  with journeys and wording). Epic 589. Cards KAM-296 to KAM-317.
- **Not covered:** the hosted flow (no Docker on the audit machine), Slack Approve and Reject (needs a public HTTPS
  URL), a poll that returns real items, and a real succeeding 25-item run (only three recorded fixtures exist).
- **Verdict (loops and run log):** the readable failure card, keyboard use, themes and speed hold up. The wording and
  counts do not scale: a loop whose items fail first is miscounted, an all-failed loop still reads as a mild
  "Finished", and 25 failing items make the Test Run panel thousands of pixels tall.
- **Verdict (triggers):** webhook auth fails closed and the trigger form's messages are good. But a secret saved in the
  canvas never reaches `kampong serve`, serve starts and runs silently, and nothing in the Trigger panel shows the
  URL, the token or the next step.

| Card | Finding | Sev | Status |
| --- | --- | --- | --- |
| KAM-296 | A loop item that fails first is counted and listed like the others | high | Done, #321 |
| KAM-297 | Say "nothing worked" when every loop item failed | high | Done, #322 |
| KAM-298 | Test Run panel stays short and readable when many items fail | high | Done, #324 |
| KAM-307 | Secrets saved in the canvas reach `kampong serve`, or the panel says they do not | high | Done, #315 (serve, run and doctor load them) |
| KAM-308 | `kampong serve` says what is wrong at startup and prints a usable URL | high | Done, #316 |
| KAM-309 | `kampong serve` logs each run's start and outcome; `GET /runs` | high | Done, #317 |
| KAM-299 | Banner names the main cause when failures differ | med | Done, #326 |
| KAM-300 | One vocabulary and one number: "N of M items failed" | med | Done, #325 |
| KAM-310 | Unset webhook token counts as a failure in Check setup and doctor | med | Done, #318 |
| KAM-301 | Timeline shows plain titles and folds repeated loop rows | med | Open |
| KAM-302 | Switching to Timeline keeps the canvas and step palette usable | med | Open |
| KAM-303 | Phone width: the outcome banner wraps instead of cutting off the reason | med | Open |
| KAM-311 | Check setup leads with what to fix, in plain words | med | Open |
| KAM-312 | Trigger form errors are visible when you press Save | med | Open |
| KAM-313 | The poll form cannot be filled with a pair that works | med | Open |
| KAM-317 | From the Trigger panel to a live webhook: the URL, the token, the next step | med | Open |
| KAM-315 | `kampong serve --help` matches the CLI reference | low | Done, #319 |
| KAM-316 | Webhook replies explain themselves to the sender | low | Done, #320 |
| KAM-304 | Name passed loop items by their value like the failed ones | low | Open |
| KAM-305 | First-run tour numbering and placement | low | Open |
| KAM-306 | Runs list says what each run was run with | low | Open |
| KAM-314 | A schedule says when it runs in words, with the next run | low | Open |
| KAM-318 | Flaky browser spec: assistant follow-up (filed from CI, not the audit) | low | Open |

### Round 1: 2026-11-20

- **Auditors:** two, both driving Chromium through the UI (visual and information design; journeys and workflows).
  Light and dark, 1440x900 and 390x844. Epic KAM-E43.
- **Verdict (visual):** the bottom run panel opened on 21 flat rows with the plain-words summary hidden behind a tab,
  showed raw HTTP text and JSON, mislabelled a partly failed run as informational (blue), and was unusable at 390px.
  M3 tokens, contrast and empty or loading states were otherwise fine.
- **Verdict (workflow):** run safety is good (Live asks first, failures link to the fix, delete explains itself).
  The trust feature is hard to find (the demo never reaches an approval and an approval did not survive a reload),
  the assistant was inconsistently gated, wording leaked developer detail, and install and deploy were developer-only.
- **Fixed in:** PRs #294 to #297 (visual) and #298 to #305 (workflow), 2026-11-20 to 2026-11-21.

| Card | Finding | Sev | Status |
| --- | --- | --- | --- |
| KAM-269 | Lead the run log with a plain-words outcome | high | Done, #295 |
| KAM-270 | Plain reason and next step for a failed step | high | Done, #296 |
| KAM-271 | Readable fields instead of raw JSON | high | Done, #296 |
| KAM-272 | Run result chip says success, warning or failure | high | Done, #295 |
| KAM-273 | Run log usable on a narrow screen, resizable | high | Done, #297 |
| KAM-274 | Timeline rows in business words | med | Done, #295 |
| KAM-275 | Run log header cut to what a person acts on | med | Done, #295 |
| KAM-276 | Runs badge, collapse button, spacing | low | Done, #294 |
| KAM-277 | Run log keyboard operable | med | Done, #296 |
| KAM-278 | Secrets not red in Replay | med | Done, #294 |
| KAM-279 | Canvas fits the workflow on load and after a run | med | Done, #294 |
| KAM-280 | Pending approval survives a reload | high | Done, #298 |
| KAM-281 | Replay with no recording says what to do | high | Done, #299 |
| KAM-282 | One assistant status, plain failure | high | Done, #300 |
| KAM-283 | The demo never shows an approval | med | Done, #308 (demo re-recorded as an unsure ticket) |
| KAM-284 | Approval dialog says what each button does | med | Done, #301 |
| KAM-285 | Templates before the assistant box | med | Done, #302 |
| KAM-286 | Explain Vars, Checks and Test Run | med | Done, #303 |
| KAM-287 | Name the reason on the Could not start chip | med | Done, #303 |
| KAM-288 | Install without cloning the repo; help text | med | Partly done: help text #305; installs from tarballs (#310); the registry one-liner awaits the owner |
| KAM-289 | Say a trigger is not running locally | med | Done, #304 |
| KAM-290 | Plain titles on cards | low | Done, #309 (optional `title` on every step) |
| KAM-291 | Saved only after a file exists | low | Done, #302 |

Still not covered after round 2, so cover it in round 3: the hosted flow (sign in, workspace, BYOK key, secrets,
deploy; needs Docker), Slack approvals, and a poll that returns real items.
