# ADR-0068: Templates carry a difficulty level, and the starters are basic

- Status: Accepted (2026-12-08, by the product owner)
- Date: 2026-12-08
- Deciders: Jian (product owner)

## Context

`market-etl`, `support-triage` and `webhook-triage` all need keys or outside services and use several step
kinds. A first-time user has nothing simpler to start from. We want a ladder so a newcomer starts small and sees
the way up.

## Decision

Three levels, defined by what the user must bring and how many ideas are in play:

| Level | Needs | Ideas | Example |
|---|---|---|---|
| Basic | nothing, or one model | up to 3 steps, no loops, no state | Umbrella check |
| Intermediate | a connector key or a model | branches, `foreach`, transforms, one trigger | Market ETL |
| Advanced | several services | webhooks, state, approvals, dedupe | Webhook triage |

- A template declares `level` and `needs` in its metadata, shown on the starter picker as a badge and one line.
- The existing three templates are labelled intermediate, intermediate and advanced.
- Basic templates ship with a recorded run so they work with no key (model fixtures, KAM-156).
- The first-run screen is a picker of starters, not a blank canvas.

## Consequences

- The template list needs the metadata fields and a picker; `kampong templates` prints the level.
- New templates are checked against the table in review, and a test asserts every basic one runs in Replay.

## Not decided

Whether levels become tags a user can filter by once there are more than a dozen templates.
