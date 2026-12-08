# ADR-0067: A first-class step that shows the user a message

- Status: Accepted (2026-12-08, by the product owner)
- Date: 2026-12-08
- Deciders: Jian (product owner)

## Context

A workflow often needs to tell the person something: "bring an umbrella", "3 tickets need you". Today the only
ways are a Slack or email step, which need keys, or reading the final output in the run log. n8n has no
first-class answer either. The first starter (a weather check with no model and no key) needs one.

## Options

1. **Use the run's final output.** No new concept, but it is one message at the end, buried in the log.
2. **A `show` step that emits a message,** drawn on its card and listed in a Messages panel. Chosen.
3. **A new kind of trigger or channel.** Too heavy for the need.

## Decision

- A new step kind `show` (name provisional) in spec `"1.1"`. Fields: `text` (an expression, so it can use earlier
  step data) and an optional `level` (`info`, `success`, `warning`).
- A run records each `show` result as a message in the run trace, so it appears in Replay, in the run log and
  in hosted runs without a new store.
- The canvas draws the text as a small badge on the card after a run, and a **Messages** panel lists the
  messages of the latest run, newest first.
- `show` never sends anything outside the product. Notifying elsewhere stays with the connectors.
- A change to the schema updates `docs/reference/` and the JSON Schema in the same PR, and the exporter emits
  the step as a console log line so exported projects still run.

## Consequences

- Basic starters can finish with a visible result and no external service.
- One more step kind for the validator, the exporter, the assistant's prompt and the docs.
- Messages live in traces, so they inherit the retention and redaction rules of ADR-0065.

## Not decided

The final name. `show`, `say` and `notify` were considered; `notify` implies sending, which this does not do.
