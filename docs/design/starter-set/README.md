# Starter set, views and the first-run screen (draft)

Status: ADRs accepted 2026-12-08. Nothing here is built. It sets up ADR-0067 (message step), ADR-0068 (difficulty
ladder) and ADR-0069 (the `ask` model option).

## Why

Feedback from a first demo (2026-12-04): the app is passable but carries a lot of text, the three templates are
intermediate at best, and a first-time visitor gets no quick "aha". An n8n baseline (screenshots kept outside the
repo) shows how a mature builder organises what is not the canvas.

## What we borrow from n8n

| n8n pattern | Our version |
|---|---|
| Per-workflow segmented control: Editor, Executions, Evaluations | Per-workflow tabs: **Design**, **Runs** (live and Replay), **Evals** (later) |
| Icon-only left rail: Overview, Templates, Insights, Settings | App rail: **Workflows**, **Starters**, **Deployments**, **Approvals**, **Usage**, **Secrets** |
| Node view with three panes: Input, Parameters, Output | The inspector gets an Input and Output side, sharing one data viewer |
| Schema, Table and JSON toggle on any data | One shared **data viewer** used by inspector, run log, Messages and datasets |
| Result on the node: tick, "N items", one subtitle line | Already in Canvas v2; keep it to one line |
| Bottom Logs drawer | The existing run log |
| Evals and Insights gated | Ours are not gated; they stay hidden until a workflow has runs |

Rule for text: a screen gets a heading, one sentence at most, and the thing itself. Explanations move behind an
info icon or into the docs.

## Views

```
rail:   Workflows | Starters | Deployments | Approvals | Usage | Secrets
inside a workflow:   Design | Runs | Evals
```

`Evals` appears only once datasets exist (V13). `Approvals` also lists `ask` questions (ADR-0069).

## First-run screen: a starter picker

An empty workspace already shows a picker (see `baseline.md`); this rebuilds it as a grid of starter cards. Each card has a name, one line, a
difficulty badge, and "Needs: nothing" or "Needs: a model key". Choosing one opens it on the canvas in Replay
mode with a recorded run, so Run works with no key and no network.

## Starter set

| # | Name | Level | Steps | Needs |
|---|---|---|---|---|
| 1 | Umbrella check | Basic | HTTP (Open-Meteo), condition, `show` | nothing; recorded |
| 2 | Tidy a note | Basic | one model step with structured output, `show` | a model, or `ask` |
| 3 | Route a message | Basic | model, branch, `show` on each side | a model, or `ask` |
| 4 | Market ETL | Intermediate | existing `market-etl` | alpha-vantage key |
| 5 | Support triage | Intermediate | existing `support-triage` | a model, Slack |
| 6 | Webhook triage | Advanced | existing `webhook-triage` | a model, webhook |

An "approve before it acts" starter is held back: there is no local file component to act on yet.

### Umbrella check (the first one)

1. HTTP step: `GET https://api.open-meteo.com/v1/forecast?latitude=..&longitude=..&daily=precipitation_probability_max&forecast_days=1`
   (no key; the value is `daily.precipitation_probability_max[0]`).
2. Branch: if the chance is above a threshold (a `vars` value the user can change), go to the umbrella message.
3. `show`: "Bring an umbrella: 70% chance of rain." Otherwise "No umbrella needed."

The "aha": a workflow is a few boxes that fetch something, decide, and tell you, and you can see each step's
data. Verified separately: Open-Meteo answers without a key from this machine.

## Decisions (2026-12-08)

- Location is a `vars` value edited in the inspector.
- Basic templates ship with recorded runs in the template folder.
- Open: does the picker also offer "start blank" and "import YAML"? Lean: yes, as two small links.

## Build order

1. Done: baseline of our own app, in `baseline.md`.
1. Quick wins from the baseline: palette collapsed by default, assistant prompt hidden with no model, Test Run and Check setup out of the view control.
2. `show` step plus Messages panel (ADR-0067).
3. Ladder metadata on templates and the picker (ADR-0068).
4. Starters 1 to 3 with recorded runs.
5. `ask` provider (ADR-0069), then the eval loop.
