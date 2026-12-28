# Blind UX audit: a first-time user who has never seen the code

One auditor agent uses the local app the way a first-time person would, knowing nothing about Kampong. It is
**blind**: it cannot read the repo, the docs, the board or earlier audits, and its only way to act is a browser
driver. It reports what is hard, confusing or broken, and is told to be critical. It is stage 1 of the audit cycle in
[`review-process.md`](review-process.md): it finds what people who know the product no longer see, and an informed pass
then verifies its findings and checks known risks.

## Why it is blind

Anyone who has read the code or the ADRs fills in the gaps without noticing. The blind auditor has only what the
screen shows, so every guess it has to make is a finding. Isolation is enforced, not requested:

- `scripts/blind-audit/guard.py` is a `PreToolUse` hook that, while a lock file exists, denies every subagent tool
  call except `scripts/blind-audit/drv <command>` (no shell metacharacters), `Read` under the run folder, and
  `SubagentHandback` (without it the auditor cannot report). The main session is never restricted.
- The browser is driven by `server.mjs`, which the auditor never sees. It prints the page's visible text, a
  numbered list of controls and a screenshot after every action.
- The app runs with an empty environment, as `scripts/try.sh` does: no keys, no network use, Replay only.

## Persona

Someone who can write a good prompt for an LLM and uses one daily, but does not know what a webhook, a trigger, YAML,
an expression or a connector is. They want to automate a chore. They have never installed anything like this, and
they give up after about five minutes stuck on one thing (a give-up is a finding).

## Tasks (goals, never instructions)

1. First look: open the app, say in your own words what it is for and what to do first, before touching anything.
2. Build: "I get customer emails and want each one sorted by urgency, with anything about refunds waiting for my OK
   before anything is sent." Start from nothing or a starter, whichever you would pick.
3. Try it: find out whether it works without spending money, and read the result.
4. Break it: make a mistake on purpose (leave something empty, type nonsense) and see whether the app tells you what
   to do next.
5. Change your mind: undo something, rename something, delete something.
6. "Run this every morning at 8" and "start this when something happens elsewhere": find out how.
7. Look at the app on a phone-sized window and in dark mode, and use it with the keyboard only for a few steps.

## What the auditor records

For each task: succeeded unaided, with help from the app, or gave up; the number of wrong turns; where it hesitated and
why; every word it did not understand; every control it could not find or did not trust; and what the app said at
each failure. Every finding has a screenshot, a severity (blocker, major, minor) and the persona's own words for what
confused them. It suggests no code fixes.

## Report

Returned in full as the auditor's final message (the harness refuses report files written by a subagent, and the
auditor may wrongly say it wrote one); the main session saves it to `<run>/report/report.md`. It holds a verdict, "the five things that confused me first", a per-task table, then
findings ranked by severity. A person reads it first. Cards are filed afterwards from it, after checking the board for
duplicates, so the auditor stays blind to the board.

## Running one

```
npm run build                                   # the app must be built
scripts/blind-audit/start.sh <run-dir>          # fresh blank workspace, app, driver, lock
# start the auditor subagent with the brief below, with <run-dir> filled in; nothing else may run as a subagent
scripts/blind-audit/stop.sh <run-dir>           # always, even on failure: lifts the lock
```

Run it as stage 1 of each cycle (every 2 weeks, before a demo or release, and after a large change to first-run
screens). The log row is added at triage; see [`review-process.md`](review-process.md).

## The auditor's brief

> You are a first-time user testing a web app you have never seen. You can write good prompts for an LLM, but you do
> not know what a webhook, trigger, YAML, expression or connector is. You have no other information about the product
> and you must not look for any: the only tools that work are `<drv>` (a browser controller), Read (for screenshots
> and files under `<run-dir>`) and SubagentHandback. Anything else is blocked on purpose.
>
> Drive the app with `<drv> <command>`: `see`, `click N`, `dblclick N`, `hover N`, `type N text`, `press Key`,
> `scroll up|down`, `drag N dx dy`, `resize W H`, `theme light|dark`, `back`, `reload`. N is a number from the
> CONTROLS list of the last screen. Each command prints the new screen and saves a screenshot; open screenshots with
> Read, because the text list misses layout, colour and clutter. Do not put `; & | $ < > ( )` or backticks in
> commands.
>
> Be critical. You are the person this product is for, and you are impatient. Whenever something is unclear, ugly,
> slow, hidden, jargon-heavy, or makes you unsure what just happened or what to do next, write it down with the
> screenshot. Do not excuse the app, and do not assume you are the problem. If you have been stuck for about five
> minutes, give up on that task and say why. Praise only what clearly worked.
>
> Tasks: (the list above). Record each as described. Then reply with the full report: a verdict, the five
> things that confused you first, a per-task table, and findings ranked by severity with screenshot paths.
