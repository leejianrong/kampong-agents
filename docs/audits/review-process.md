# UI and UX review process

How Kampong checks that a first-time person can use the app. It has three layers that run continuously: a
checklist on every UI pull request, a two-week audit cycle (blind pass, informed pass, triage) and a short human check.
Each layer catches a different kind of problem, so none replaces another.

The product is for someone who can prompt an LLM but does not read traces for a living (ADR-0053, ADR-0063).
What they see is the product.

## The layers

| Layer                | When                                                      | Who                                  | Catches                                                  | Output                  |
| -------------------- | --------------------------------------------------------- | ------------------------------------ | -------------------------------------------------------- | ----------------------- |
| 1. Merge-time check  | Every PR that touches `apps/canvas/`                      | The author                           | New jargon, raw errors, missing states, regressions      | Ticked boxes in the PR  |
| 2. Audit cycle       | Every 2 weeks (see "When a cycle is due")                 | A blind agent, then an informed one  | What a stranger gets stuck on, then regressions and depth | A report, then cards   |
| 3. Human check       | Once a month, about 30 minutes                            | Jian                                 | Whether the findings match a person's own sense of it    | Priority decisions      |

## Layer 1: the merge-time checklist

It is in `.github/pull_request_template.md`. For a PR that changes what a person sees:

1. Does any text use a term a first-timer would not know (webhook, fixture, cron, id, schema)?
2. Does every error say what went wrong and what to do next, with the raw detail one click down?
3. Does a disabled control say why?
4. Does it work with only the keyboard, at 390px wide, and in dark mode?
5. If it needs a key, a server or a model, does it say so before the person tries?
6. Does a destructive action ask first, or leave an Undo that lasts long enough to use?
7. Did you try the change once as a first-timer, without reading the code?

## Layer 2: the audit cycle

One cycle is three stages, in order. The blind pass runs alone: while its lock file exists the guard hook restricts
every other subagent too, and the global limit is two subagents anyway.

### Stage 1: blind pass

One agent that cannot read the repo, the docs, the board or earlier audits drives the local app as a first-time user.
Persona, tasks, tooling and the auditor's brief are in [`blind-audit.md`](blind-audit.md). It keeps a fixed core of
seven tasks so rounds can be compared, plus one rotating task each round (for example "invite a teammate", "work out
why a run failed", "export it"). It returns a report; it files nothing, so it stays blind to the board.

### Stage 2: informed pass

One agent that can read the code and the board, driving the app in a browser (Playwright with Chromium, screenshots
at every step). It is given the blind report, the log below and `pandan list --board 26`. It does two jobs:

- **Verify the blind findings.** Reproduce each, rate it, drop driver quirks and anything the design intends, and note
  which already have a card.
- **Cover what a blind agent cannot.** The "what the auditors have found to be true" list in
  [`ux-audit-log.md`](ux-audit-log.md), the CLI help and the docs, stress cases (a loop of 25 failing items), contrast
  and density, light and dark, a phone width and a 700px-tall window. Run the app with `make try-demo` (Replay, no
  keys) and `make try` (blank) on a free port, stop it afterwards and leave other agents' `.try/` folders alone.

When the scope is large it may be split into the two older lenses, run as two agents at once:

- **Visual and information design:** the run log and Timeline, the canvas, density, wording, empty and error states,
  contrast, keyboard use, themes, phone and desktop width.
- **Journeys and workflows:** start from a template, build and edit (by hand and with the assistant), Replay and Live,
  failures, approvals, triggers and deploy as far as they show locally, error messages, the CLI help and the docs.

It changes no code and files nothing. It returns verified findings with screenshots and a severity.

### Stage 3: triage

The main session files the cards, so the auditors never have to:

1. Check `pandan list --board 26` and comment on an existing card instead of filing a duplicate.
2. Create one epic for the cycle (`pandan epic create "UX audit findings, <round> (<date>)"`), or reuse an open one.
3. One card per finding, 1 to 5 points, a specific outcome as the title, a description of Why / Do / Done when / Not
   in scope with a severity, at most 12 per cycle (merge related findings), no assignee, no cycle.
4. Add a row to the log in `ux-audit-log.md` with the date, what was covered and not covered, the cards and a verdict.
   Update the status column as cards ship.
5. Give Jian the report, the cards by severity, what is good, and what needs a decision.

### When a cycle is due

Start one when **any** of these is true. Look at the newest row of the log.

- The last cycle is **14 days old or more**.
- **Five or more UI slices** have merged since (merged PRs that touch `apps/canvas/`).
- A release or a demo is coming.
- A person asks for one, or the first-run screens changed a lot.

If you start a feature slice and a cycle is overdue, run it first or say why it waits. Hosted mode gets its own cycle
once the preview is up; the blind setup only drives the local app today.

## Layer 3: the human check

Once a month, read the newest blind report's top five confusions and the open audit cards, and decide priorities.
The agents find problems; whether they matter this month is a product call.

## Rules that keep it honest

- The blind auditor never sees the board, the ADRs or the log, so its findings stay independent.
- A fix is re-tested by the next blind pass, not by its author.
- Track four numbers per cycle in the log row: tasks done unaided (of 7), blocker and major findings, cards shipped
  since the last cycle, and new findings.
- Verdicts are the auditor's opinion. Treat a finding as a strong lead until the informed pass has reproduced it.
