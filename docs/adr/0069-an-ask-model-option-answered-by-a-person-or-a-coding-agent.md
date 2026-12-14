# ADR-0069: An `ask` model option, answered by a person or a coding agent

- Status: Accepted (2026-12-08, by the product owner)
- Date: 2026-12-08
- Deciders: Jian (product owner)

## Context

People without an API key cannot run a model step, and a hosted or local Ollama fallback is ruled out. Semula
(a sibling product) answers LLM calls through a coding agent, but it is a separate server in Docker and records
answers in its own store. Kampong already has both halves: model record and replay at the `ModelClient` boundary
(KAM-156), and persisted pauses that any process can resolve (`pending-approval.ts`).

## Options

1. **Run Semula as part of the backend.** A second service and a second recording layer; heavy for the
   first-run path.
2. **Document Semula as one supported `base_url`.** Costs nothing; works today, untried.
3. **A built-in `ask` provider** that parks the model call like an approval. Chosen, alongside option 2.
4. **Expose a deployed workflow as an OpenAI-compatible endpoint.** Valuable, a separate later feature.

## Decision

- Add a provider value `ask` to the model schema (spec `"1.1"`). No key is needed.
- A model step on `ask` pauses the run and creates a pending question holding the instructions, prompt and any
  output schema. It appears in the Approvals list with a box for the answer.
- The question can also be answered over the CLI or the server's HTTP API, so a coding agent can do it. An MCP
  surface is deferred.
- The answer is validated against `output_schema`; a failure asks again, visibly.
- The answer is recorded through the existing model fixtures, so the next run in Replay needs nobody.
- Semula stays a separate product. Pointing `base_url` at it is documented as supported, not built on.

## Consequences

- A first run with no key is possible, and a person sees exactly what a model sees.
- The hosted run manager must treat an `ask` pause as a waiting run. Whether the 15-minute run limit counts
  waiting time must be checked before this ships; the likely answer is that it must not.
- The egress guard is untouched, since nothing leaves the process.
- Record mode and `ask` interact: the answer is the fixture, so a recorded run is replayable by anyone.

## Not decided

The provider name, an MCP surface for coding agents, and whether hosted offers `ask` at all.

Update 2026-12-14: hosted offers `ask` (KAM-367, decided by Jian through the controller session). A workspace member who may resolve approvals answers in the canvas; the question is stored on the run's row and the replica running the step polls it, so any replica can take the answer. The run's time limit stops while it waits, it holds no concurrency slot, and it fails visibly after 7 days without an answer.
