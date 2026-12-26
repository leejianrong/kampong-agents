# Blind UX audit, 2026-12-25

First round of the [blind audit](blind-audit.md): local app, blank workspace, Replay only. The auditor's screenshots are not
kept (about 2.5 MB); the names in this report refer to files it saved under the run folder. Cards are in epic 708
(KAM-375 to KAM-386).

## Verdict
I got to a working, runnable workflow in about 3 clicks, and the first screen with templates, the flow diagram and the Replay "no keys needed" run were genuinely good. But the starter does not match my request (it sorts by topic, not urgency, and does not wait for my OK on refunds), and every time I changed something real the app either broke the free test run or spoke in developer language (cron, IANA, webhook, HMAC, kampong serve, "Too small: expected string..."). I could not tell whether my 8am schedule or my refund approval would actually do anything, because the page says it "does not start by itself" and I never saw an approval pause in a run. A non-technical person gets through the happy path and then hits a wall as soon as they customise.

## The five things that confused me first
1. The first screen offers six templates, none says "sort by urgency" or "approval for refunds". I picked "Route a message" and then had to guess how to bend it (001-see.png).
2. After I edited the AI prompt, Test Run broke: "No recorded model fixture at /tmp/claude-.../..." and "clear the input and use the recorded one". I did not know what a fixture or a recorded answer was, and the free test was suddenly unusable (016-click-9.png, 017-click-31.png).
3. Adding the approval step asked for a "Step ID" with no hint; leaving it empty gave "Too small: expected string to have >=1 characters" (013-click-41.png). Nonsense like "Refund OK please!!" was accepted as an ID with no complaint (015-click-41.png).
4. The red badge on "Runs" (a number in red) looks like an alarm even after a successful first run (004-click-8.png).
5. Trigger panel: "Add webhook / schedule / poll", "cron", "IANA", "HMAC", "Map (name: expression)". Nothing says in plain words "start when something happens in another app" (021-click-29.png, 025-click-24.png).

## Per-task table
| Task | Outcome | Wrong turns | Time sense |
|---|---|---|---|
| 1 First look | Understood: build a step-by-step helper from a template, try it. Guided tour helped | 0 | Fast |
| 2 Build | With app's help. Template sorts by topic (refund/question/other), not urgency. I rewrote the prompt, added an Approval before "Send to billing". Could not verify urgency output because the test broke | 3 | Medium |
| 3 Try it | Succeeded unaided on the unchanged template (clear "Finished, everything worked", message shown). After my edit it failed; recovery needs "Run live", which needs an account/model I do not have | 2 | Fast then stuck |
| 4 Break it | Empty field: told, but in jargon. Nonsense ID: silently accepted. Unrecorded prompt: clear-ish red banner with a button | 0 | Fast |
| 5 Change mind | Undo worked via Ctrl+Z (found by guessing). The Undo button in the toast vanished before I could click it. Delete asks to confirm (good). Rename: title field exists, but changing it does not change the technical id shown beside it | 1 | Medium |
| 6 Schedule / event trigger | Schedule: succeeded with help (preset list, plain-English preview "Runs at 08:00 every day. Next: ..."). Event trigger: gave up understanding; the webhook form is pure jargon and never explains how to connect another app | 2 | Slow |
| 7 Phone/dark/keyboard | Dark mode fine. Phone: usable but cramped, overlapping. Keyboard: Tab starts at the bottom of the page, order unclear | 1 | Medium |

## Findings (ranked)

### Major
1. Starter does not match the request; no urgency template, refund-approval is not pre-built. "Needs: a model. Replay needs none of it." is unclear. (001-see.png, 003-click-9.png). "I asked for urgency and approval; I had to design it myself."
2. Editing the AI prompt makes the free Test Run fail with a file path and "No recorded model fixture". Free testing effectively only works for the untouched template; the next step needs "Run live" with accounts. The card shows a long truncated /tmp path. (016-click-9.png, 017-click-31.png, 027-click-2.png). "Did I break it? What is a fixture?"
3. Trigger panel is jargon: cron, IANA time zone, webhook, HMAC, Bearer, preset, "Map (name: expression)", "kampong serve", "kampong run". No plain explanation of "start when something happens in another app". (021-click-29.png, 025-click-24.png)
4. Trigger state contradicts itself: card shows "TRIGGER Manual", panel says "This spec has no trigger". After saving, "Not running here: while you build, this does not start by itself... see how to deploy it" so I do not know if my 8am schedule will ever run. (021-click-29.png, 024-click-36.png)
5. Validation error in raw schema-speak: "Too small: expected string to have >=1 characters", and the Step ID field gives no guidance about what is valid; "Refund OK please!!" accepted as id. (013-click-41.png, 015-click-41.png)
6. The approval never visibly tested: in the first run the new approval card showed "Skipped"; I never saw what waiting for my OK looks like, so I cannot trust that refunds will stop. (015-click-41.png)

### Minor
7. Red numeric badge on "Runs" looks like an error, also after a success. (004-click-8.png)
8. Undo toast ("Saved: step ... Undo") disappears in about 4 seconds; clicking timed out. Ctrl+Z works but is not advertised. (018-failed.png, 019-press-Control-z.png)
9. Step editor panel is cramped when the run log is open; fields are hidden below a fold and I had to close the run log to see them. The "Shape of the answer (output schema)" is hidden under Setup and the Output tab shows only results. (006-click-19.png, 007-click-50.png)
10. Prompt text contains "{{ vars.message }}" and tooltips mention "{{ step.field }}", "Id", "vars", "secrets", "guardrails" with no explanation; "Secrets 1 missing" in the bottom bar does not say what is missing or whether I care. (007-click-50.png, 003-click-9.png)
11. Trigger buttons (Add webhook/schedule/poll) go disabled and greyed once a form is open, with no explanation. (021-click-29.png, 025-click-24.png)
12. Phone width: the "Steps" floating button overlaps the Test Run panel title; the run log takes the whole screen at first and hides everything; the canvas is basically unusable. (028-resize.png, 030-click-23.png)
13. Keyboard: first Tab lands on the bottom bar (Secrets) rather than the top; focus order is not what I expect. Focus ring itself is visible. (033-press-Tab.png)
14. "The assistant isn't set up yet" notice on the first screen, with "How to set it up", reads like something is broken for me. (001-see.png)
15. Product name "Kampong Agents" and tabs "Evals", "Runs", "Test Run", "Design" are never explained; I do not know what Evals is.
16. Renaming: the visible title changes but the technical id stays (sort, to_support), and the ids appear in the editor and in an approval card title when I typed one. Confusing which is "the name". (034-click-19.png)

### Praise (clearly worked)
- Templates with "Runs offline" labels and a 3-step tour; one Run click gave a readable result ("Finished, everything worked", "This is a refund request. Send it to billing.") (004-click-8.png).
- Plain-English schedule preview "Runs at 08:00 every day. Next runs ..." (023-type-33.png).
- Delete asks "Delete step ...? This changes the spec." and Ctrl+Z undo/redo works.
- Replay failure banner names the step that failed and offers a "Run live" button (017-click-31.png).
- Dark mode legible.

## Harness note
Typing a cron string containing * with an unquoted drv argument was glob-expanded by the shell (022-type-33.png). That is the driver, not the app.
