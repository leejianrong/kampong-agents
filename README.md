# Kampong Agents

https://github.com/user-attachments/assets/319eee49-3011-483b-8494-850d78a9a550

Design an agent workflow on a visual canvas, or hand-write it in Cursor or Claude Code. Either way
you get one YAML file that is always safe to commit, diff and review. Run it locally against any
model (including offline Ollama), put it on a schedule or a webhook, and when you're done, eject it
to a standalone TypeScript project with no dependency on this tool.

```mermaid
flowchart LR
  canvas["Visual canvas"]
  spec["AgentSpec YAML\n(file locally, internal when hosted)"]
  external["Cursor / Claude Code / Codex\n(hand-edit directly)"]
  run["kampong run / serve\n(local engine)"]
  export["Eject: standalone\nTypeScript project"]

  canvas <--> spec
  external <--> spec
  spec --> run
  spec --> export
```

## What you can build

- **Agent workflows** with tools, guardrails and human approval (Slack or terminal). One agent per spec today.
- **Unattended pipelines:** a `schedule`, `poll` or authenticated `webhook` trigger, `foreach` loops that survive
  bad items, `branch`/`stop`, `transform`/`validate`/`dedupe`/`show` data steps, structured model output.
- **First-party connectors** for Slack, Gmail, GitHub, Supabase and Alpha Vantage, and a pinned,
  digest-checked component model for your own.
- **Templates to start from**, easiest first: `umbrella-check` (a free weather service, no key, no model),
  `tidy-note` and `route-message` (one model step each), `urgent-refunds` (rates urgency, and a refund waits for a
  person's OK), then `market-etl`, a scheduled price pipeline,
  `support-triage`, an inbox assistant that drafts replies for a person to send, and `webhook-triage`, an alert
  webhook where a model decides and a person approves the Slack post. All run offline on recorded fixtures.

## Where it is going

Kampong aims to be the visual, easy-to-use way to build, run and observe AI agents, with human approval and
visible failure as the point of difference. Next are run tracing with cost and latency, evals and datasets, prompt
management and review queues for your Kampong workflows, and later an OpenTelemetry ingest for agents built
elsewhere. None of that is built yet; see ADR-0063.

## Status

Early, but real. The MVP (canvas/YAML duality, local engine with guardrails and approvals, CLI with
mock/record tools and Ollama, TypeScript export) and the real-world workflow layer (webhooks, connectors,
Slack approvals, schedule and poll triggers, loops and branches, a state store, templates) are merged, and so is a
canvas with step cards, run status on the nodes and a workflow assistant that builds from a prompt (local mode).
Still coming: RAG and parallel steps. A hosted, multi-tenant server exists but is not
deployed yet. Multi-agent orchestration and enterprise governance are roadmap. [`SLICES.md`](./SLICES.md) has the
per-slice status.

## Quick start

Needs Node 22 or newer. Just want to look? `make try-demo` opens the canvas on the `market-etl` template, ready to
Replay, with no keys and no Docker (`make try` starts on an empty folder; `make try-reset` clears both).

```sh
npm install
npm run build
npm link -w packages/cli                               # puts `kampong` on your PATH

cp .env.example .env                                   # then set OPENROUTER_API_KEY (free tier works)
kampong run examples/agent.yaml --input "Hi, what can you do?"
kampong dev examples                                   # the canvas, at http://localhost:4310
```

No clone on the machine you want it on? `npm run pack:release` writes installable tarballs: see
[Getting started](docs/getting-started.md#install-on-another-machine-without-the-repo).

No key? `kampong templates` lists the ready-made specs, and the `market-etl` template runs on recorded
data: see its [`README`](./packages/cli/templates/market-etl/README.md). In the canvas, the empty state and
**New from template** in the menu list them too; choosing one copies the spec and its recorded data and opens it.

## Usage

```sh
kampong dev [dir]                       # canvas (YAML in a "</>" drawer, Alt+Y, lines follow the selected node); edits the file on disk
                                        # shortcuts: Ctrl/Cmd+K command palette, / step search, Alt+Y YAML drawer, Ctrl/Cmd+Z undo, Ctrl/Cmd+Shift+Z redo
kampong run agent.yaml --input "..."    # headless run; --tools replay for offline, --approve-all for CI
kampong serve agent.yaml                # webhook, scheduled or polling service (POST /webhook, run-now)
kampong export agent.yaml ./out         # standalone TypeScript project: cd ./out && npm install && npm start
kampong doctor agent.yaml               # preflight: components, credentials, fixtures
```

Run `kampong dev` in an empty folder and the canvas opens a "Start a new workflow" screen; **Start blank**
creates `agent.yaml` then.

On the canvas each step is a small card (icon, kind, a one-line summary) flowing left to right; click one to edit it in
the inspector (Setup, Output, Test, Settings), or add a step from the palette or the **+** on a line. **Run** in the top
bar has a **Replay / Live** switch: Replay answers from recorded fixtures (no keys, no network), Live calls the real
services and asks first before anything that changes the outside world. Each card shows Running, Passed, Failed or
Skipped as it goes, and a run log at the bottom has each step's, and each loop item's, input, output and error.
Describe a workflow in the assistant (set `OPENROUTER_API_KEY`) and it proposes edits you review as a diff before they
apply. `Ctrl/Cmd+K` opens a command palette. The canvas guide is in [`docs/`](./docs/index.md).
Edit the YAML in your editor while `kampong dev` is open and the canvas reloads. The full command
reference, the `AgentSpec` schema and a step-by-step tutorial are in [`docs/`](./docs/index.md), a
[Zensical](https://zensical.org) site (`uvx zensical build`, or `uvx zensical serve` to preview).

## Configuration

Secrets never go in a spec, only `${ENV_VAR}` placeholders, with values in `.env` or the environment.
A model is set per spec (`agent.model`): `openrouter`, `openai`, `anthropic`, a local `ollama`, or `ask` (you answer each model step
yourself, no key needed; in `kampong run` and in the `kampong dev` canvas). An
unreachable Ollama is a visible error, never a silent fallback to a paid API. Nothing phones home.

## Run with Docker

`make up` builds the image and starts the canvas on `http://localhost:4310`, seeding
`workspace/agent.yaml` from `examples/agent.yaml` (bind-mounted, gitignored, persists across restarts).
If the port is taken, copy `.env.example` to `.env` and change `HOST_PORT`. Set `OPENROUTER_API_KEY` there
to run the example. For offline use, swap the example's model block for the commented Ollama one; inside
the container Ollama is at `http://host.docker.internal:11434`, not `localhost`. `make logs` follows the
logs, `make down` stops it, and `make help` lists the rest.

If you run a machine-wide Traefik proxy, copy `docker-compose.override.yml.example` to
`docker-compose.override.yml` (gitignored) and the stack is also at `http://kampong-agents.localhost/`.

## Contributing

Issues and PRs are welcome. [`AGENTS.md`](./AGENTS.md) is the contributor and agent brief: commands,
repo layout and the conventions that are intentional rather than oversights (the spec as the single truth with YAML as its interchange form,
TypeScript on Mastra only, no telemetry by default). The design lives in [`PLAN.md`](./PLAN.md),
[`SLICES.md`](./SLICES.md) and [`docs/adr/`](./docs/adr/).

## License

Apache 2.0. See [`LICENSE`](./LICENSE).
