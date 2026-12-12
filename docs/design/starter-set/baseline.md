# Baseline of our own app (2026-12-08)

Driven with `make try` (blank) and `make try-demo` (market-etl) at 1440x900, no keys. Screenshots are kept
outside the repo in `ux-baseline/kampong/` next to the n8n set. Word counts are the visible text of the whole
page (`document.body.innerText`), a rough measure only.

| Screen | Words | Note |
|---|---|---|
| Blank, first run | about 330 | picker plus a 3-step tour |
| Demo canvas, before a run | 536 | palette, canvas, bottom bar |
| After a Replay run | 584 | run log opens in a drawer |
| Runs panel | 716 | |
| Test Run panel | 716 | |
| Check setup panel | 721 | |

## What already works (keep)

- **A first-run picker already exists** ("Start a new workflow": Start blank, three templates with a Runs offline
  badge). The design doc said a blank canvas; that was wrong. The work is to improve the picker, not add one.
- Run result on the node: tick, "N of M" on the edge, one subtitle line, a status pill. Matches n8n.
- Run log drawer with Steps and Timeline, per-step Input, Output and Error tabs.
- Errors are plain ("Alpha Vantage's usage limit was reached. Wait a while...") with technical detail folded.
- The bottom bar (Vars, Secrets, Guardrails, Trigger) keeps settings out of the canvas.

## Findings against the n8n rubric

1. **Picker cards are text-led.** Each card is a paragraph (30 to 45 words) with one badge. No difficulty, no
   "needs", no icon or preview of the flow. ADR-0068 fixes the badge; the paragraph should drop to one line.
2. **The palette is open before anything exists.** The demo opens with the "Add a step" panel (about 90 words,
   four groups, 14 tiles) taking a fifth of the width. n8n shows a "+" and opens the picker on demand.
3. **An unusable assistant explains itself in the way.** "The assistant's local model isn't running" sits above
   the palette, and the disabled "Build with the assistant" button stays. With no model, hide it and show the
   state once, in Settings.
4. **Three tabs for different things.** Editor, Test Run and Check setup are one segmented control, but Test Run
   and Check setup open as side panels over the canvas, while Runs is a button at the right. n8n uses the
   control for views (Editor, Executions, Evaluations). Ours mixes views and panels. Proposal in the design doc:
   Design, Runs, Evals as the control; Test Run becomes the Run button's menu; Check setup moves to the rail.
5. **Side panels take about 40% of the width and squeeze the canvas** when the run log is also open: the canvas
   was about 280 px tall in the inspector screenshot. n8n gives the node view the full screen instead.
6. **The inspector has no data pane.** Input and Output are tabs inside the Setup/Output/Test/Settings tabs and
   the run log shows data separately. n8n shows Input, Parameters and Output side by side with
   Schema/Table/JSON. This is the shared data viewer in the design doc.
7. **Explanatory sentences are everywhere.** Examples: "Shown first on the card and in the run log. The step's id
   stays ...", "Reads this spec and its components on this machine only. Nothing is sent anywhere.", "Values for
   this run only. The spec keeps its defaults." Rule from the design doc: one sentence at most; move the rest
   behind an info icon.
8. **Jargon on the surface.** "Vars", "foreach", "Transform", "Dedupe", "Guardrails", "Trigger Schedule: cron
   0 */6 * * *". A newcomer sees a cron string. Show "Every 6 hours" and keep the cron in the inspector.
9. **No place to see a workflow's message.** The run ends with a status pill ("Finished, 1 of 3 items failed").
   Nothing says what the workflow wants the person to know. That is ADR-0067.
10. **The demo's first Replay shows a red failure.** Replay of market-etl ends "1 of 3 items failed" with an
    Alpha Vantage rate-limit error, because that is what was recorded. For a first "aha" this is the wrong
    ending; starters should replay cleanly, and a failure example belongs to the intermediate level.
11. **Possible layout bug, not confirmed.** With a side panel open, the bottom bar sits about 120 px above the
    window bottom and leaves an empty strip. Needs a look in a real browser before filing.

## Resolution (2026-12-08)

All eleven findings are addressed in #384 and the follow-up that closed findings 4, 5 and 6:

- **4:** the control is the view switch: Design, Test Run, Runs (once a run exists) and Evals. Runs opens the list of
  this session's runs; Check setup moved into the menu. Evals lines this session's runs up as examples (what each
  was run with, how it ended, what it said or produced). Saved datasets and scoring are V13 (KAM-260/261).
- **5:** every inspector has a Full screen button (Input | fields | Output, whole working area, as n8n's node view),
  with run data when there is a run and placeholders when there is not. Collapse it to get the canvas back. The
  default stays a side pane so a step can be edited beside the graph; the run log is shorter while a panel is docked
  and folds in the full-screen view (638 px tall, full width, at 1440x900; 462 px and 40% wide before).
- **Decided (2026-12-12):** the step editor stays a side pane with Full screen on request (finding 5), and saved
  datasets and scoring wait for their own V13 slice once ADR-0064/65 are accepted (finding 4). Both were offered with
  alternatives and the owner chose these, so the findings are closed on that basis.
- **10:** starters replay cleanly (umbrella-check shows "67% chance of rain" and completes); market-etl, whose recording
  includes the rate-limit failure, is labelled intermediate.
- **11:** checked in a real browser: the strip was a screenshot artefact (the bar's bottom edge is the viewport's
  bottom, 900 px). Not a bug; closed without a change.
- **6:** with run data on screen the inspector offers "Input and output side by side": What this step received,
  the step's own fields, and What this step produced, each viewer with Fields, Table and JSON.

## Where data shows today

Run log (Input, Output, Error per step), node subtitle, the Runs list. No table or schema view; no message view.

## What this changes in the plan

- Replace "add a first-run picker" with "rebuild the existing picker" (levels, needs, one line, Replay-clean).
- Add to the build order, before the starter set: collapse the palette by default, hide the assistant prompt when
  no model is set, and move Test Run and Check setup out of the view control.
- Starters must replay cleanly; keep the failing market-etl run as an intermediate lesson.
