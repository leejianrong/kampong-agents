# CLI reference

The `kampong` command has seven subcommands. Run `kampong <command> --help` for the same
information at the terminal.

```
kampong dev [dir]                          Start the local canvas server.
kampong run <spec>.yaml --input "<text>"   Run a spec headlessly.
kampong serve <spec>.yaml                  Run a spec as a live webhook / scheduled / polling service.
kampong export <spec>.yaml <output-dir>    Eject a spec to a standalone TypeScript project.
kampong templates [--json]                 List the ready-made specs you can copy and edit.
kampong questions [--url <base>] [--json]  List model steps (provider `ask`) waiting for an answer.
kampong answer <run-id> [--text <answer>]  Answer one, from --text or stdin.
kampong doctor <spec>.yaml                 Preflight a spec: components, pins, credentials, fixtures.
kampong lock <spec>.yaml [--update]        Pin the components a spec uses to their content digests.
```

## `kampong dev`

Starts the local Fastify server: a spec-CRUD API, a server-sent-events stream of file-change and
run-progress events, and the built canvas UI, all at one `http://<host>:<port>` origin.

```sh
kampong dev [dir] [options]
```

| Argument / option | Default      | Description                                             |
| ----------------- | ------------ | ------------------------------------------------------- |
| `[dir]`           | `.`          | Directory holding the spec and its `.kampong/` sidecar. |
| `--spec <file>`   | `agent.yaml` | Spec filename within `[dir]`.                           |
| `--port <n>`      | `4310`       | Port to listen on.                                      |
| `--host <host>`   | `localhost`  | Host to bind.                                           |
| `-h`, `--help`    |              | Show help.                                              |

Requires a build first (`npm run build`), because it serves the compiled canvas assets. Stop it
with Ctrl+C.

**No spec yet is a new workflow, not an error.** In an empty folder (or with `--spec` naming a file
that does not exist) the canvas opens an empty state with **Start blank**. Choosing it writes a valid
minimal spec with the `yaml-language-server` schema pragma; until then nothing is written. A file
that exists but cannot be read is still reported as an error. A spec with `workflow: []` shows
"This workflow has no steps yet" with an **Add step** button, and Run says why it cannot start.
While the YAML is broken, the canvas keeps the last valid version, names the line to fix and says
saves are paused.

**Templates in the canvas.** The empty state also lists the ready-made templates, easiest first, each with a friendly
title, a **Basic**, **Intermediate** or **Advanced** badge, one line on what it does, what it **Needs**, and a **Runs offline** badge when it ships
recorded data. **New from template** in the menu (**⋮**) and the command palette opens the same list on a
workflow that already exists; choosing one there asks before replacing it. Choosing a template saves its
`agent.yaml` and copies its recorded `fixtures/` to `.kampong/fixtures/`, where a replay run looks, so it runs
with no key. A new folder under `packages/cli/templates` appears in the gallery with no code change. The
hosted app has no gallery yet.

**Saves are confirmed.** After each save the canvas shows a short "Saved: ..." message (announced to
screen readers), flashes the node that changed, and, when the YAML drawer is open, scrolls it to the
changed lines and marks them for a few seconds. The drawer is never opened for you, and with
`prefers-reduced-motion` the marking is a still colour with no animation.

**Undo and redo.** `Ctrl/Cmd+Z` puts the file back as it was before the last edit made in this tab (the text,
comments and formatting as they were, and the positions of cards you dragged); `Ctrl/Cmd+Shift+Z` or `Ctrl+Y`
redoes it. The "Saved" message has an **Undo** link, and Undo and Redo are in the menu and the command palette. Up
to 100 edits are kept, in memory, until the tab closes (version control covers the file after that). If the file is
changed outside the canvas, the history is cleared and the canvas says so, and an undo never overwrites a change
made since. Inside a text field `Ctrl+Z` undoes the typing, not the workflow. (ADR-0062)

**Typed input is not lost silently.** Vars, Trigger, Edit Steps and Secrets keep their draft while
you open another panel and are as you left them when you come back. `Esc` (or Close) closes the open
panel at once when nothing is typed; with typed input it asks "Keep editing / Discard changes", and
Discard is what drops the draft. The other forms (Add Tool, Add Workflow Step, Guardrails, Edit Tool
and a node's inspector) ask the same question before another panel or node replaces them.

## `kampong run`

Runs a spec against the execution engine with no server and no browser. Designed to run fully
offline with `--tools replay`: tool, connector and model calls all answer from recorded fixtures.

```sh
kampong run <spec>.yaml --input "<text>" [options]
```

| Argument / option  | Default                        | Description                                                                                               |
| ------------------ | ------------------------------ | --------------------------------------------------------------------------------------------------------- |
| `<spec>.yaml`      |                                | Path to the spec file to run. Required.                                                                   |
| `--input "<text>"` |                                | The run's input text. Required.                                                                           |
| `--json`           | off                            | Emit one machine-readable JSON object on stdout instead of a human summary.                               |
| `--tools <mode>`   | `live`                         | `live` (real calls), `record` (call once, save a fixture), or `replay` (fixture only, never the network). |
| `--model <mode>`   | follows `--tools`              | `live`, `record` or `replay` for model calls alone. `--model live` keeps a real model under `--tools replay`. |
| `--fixtures <dir>` | `<spec dir>/.kampong/fixtures` | Where fixtures are read and written for record and replay (tools, connectors and model calls).             |
| `--var <name=value>` |                              | A value for one of the spec's `vars` (version 1.1). Repeatable; wins over the var's default.              |
| `--header <name=value>` |                            | A request header a webhook would have carried, read as `trigger.headers`. Repeatable.                      |
| `--approve-all`    | off                            | Auto-approve every pause instead of prompting on stdin. For CI.                                           |
| `--timeout <ms>`   | `60000`                        | Max milliseconds for a single model call before the run aborts. Overrides the spec's `model.timeout_ms`.  |
| `-h`, `--help`     |                                | Show help.                                                                                                |

### Approval prompt

Without `--approve-all`, a paused run prompts on stdin. Answer `y`/`yes` to approve; anything else
rejects. Reject with a reason via `n:<reason>`, like `n:looks risky`.

If stdin ends before an answer (`< /dev/null`, or a pipe that closes with nothing on it), the run fails with
exit code 2 and a message that says the approval had no answer. It never exits 0 as if it had succeeded. In a
script, pipe `y` or `n:<reason>`, or pass `--approve-all`.

## `kampong serve`

Runs a spec as a long-lived service: the self-host and deploy path. The same engine and spec as
`kampong run`, but the process stays up and a run starts when the spec's trigger fires.

```sh
kampong serve <spec>.yaml [--port <n>] [--host <host>]
```

| Option          | Default   | Description                |
| --------------- | --------- | -------------------------- |
| `--port <n>`    | `8080`    | Port to listen on.         |
| `--host <host>` | `0.0.0.0` | Host or interface to bind. |

| Endpoint                    | What it does                                                                                           |
| --------------------------- | ------------------------------------------------------------------------------------------------------ |
| `POST /webhook`             | Start a run; the body is the input. Auth, `when` and `map` apply first (see the `webhook` trigger).     |
| `GET /runs`                 | The latest runs this process started, newest first, each with its trigger, status and outcome in words. |
| `GET /runs/:id`             | The run's current state, with its outcome in words. `success` is `false` for a run that failed, or whose every item failed. |
| `GET /runs/:id/events`      | Server-sent events stream of the run's progress.                                                       |
| `POST /runs/:id/approve`    | Resolve a paused run: `{ "approved": boolean, "reason"?: string }`.                                    |
| `POST /schedule/run-now`    | Start a scheduled spec's run now. `409` if a run holds the lock, `404` if the spec has no schedule.    |
| `GET /triggers/ignored`     | The latest 100 webhook requests that `when` ignored.                                                   |
| `GET /healthz`              | Liveness check.                                                                                        |

When it starts, `serve` prints the address a sender can use (`localhost`, or the `--host` you gave, never `0.0.0.0`),
how a run starts (for a schedule, the time of the first run), and what would stop the first run: variables that are
not set (names only), components that are not installed, and a local model that is not running. These are warnings;
the service still starts, and `kampong doctor <spec>` gives the full check.

Every run leaves one line in the log when it starts and one when it ends (or pauses for approval), for example
`2026-11-23T07:11:27Z run b97148fa (schedule) finished, but nothing worked: every item failed (3 failures). First: …`.
A run whose loop items all failed says so, though the run itself ended `completed`. `GET /runs` lists the same
outcomes, so a failed run can be found without keeping its id; the list is kept in memory and starts empty after a
restart. A failed model call logs its short error once, not the provider's whole response.

A spec with a `schedule` or `poll` trigger is driven by the unattended runner: one run at a time with an overlap
lock, jitter and backoff, and a visible failure limit. Pending approvals are persisted and survive a
restart. Model keys and connector tokens resolve from this process's environment, then from values saved in the
canvas (`.kampong/secrets.env` next to the spec); a variable already set in the environment wins. `kampong run` and
`kampong doctor` do the same.

## `kampong templates`

Lists the ready-made specs that ship with kampong: complete folders to copy and edit. Each holds an
`agent.yaml`, a `README.md` and, when it can run offline, recorded `fixtures/`.

```sh
kampong templates [--json]
```

`--json` prints an array of `{ name, title, description, summary, level, needs, stepKinds, runsOffline, path }`.
`title`, `description`, `summary` (one line for the picker), `level` (`basic`, `intermediate` or `advanced`) and
`needs` (what it takes to run live, in words) come from the folder's `template.json`; `stepKinds` and `runsOffline`
are worked out from the spec and the `fixtures/` folder. The levels are defined in ADR-0068. The command
copies nothing; copy the folder yourself, or choose the template in `kampong dev` (see above). Today there are seven. The basic ones need nothing, or one model, and ship a recording:
`umbrella-check` (a free weather service, no key, no model), `tidy-note` and `route-message` (one model step each),
and `urgent-refunds` (a model rates urgency, and a refund always waits for a person's OK).
The others are `market-etl`, a scheduled price pipeline (see
[Scheduled data pipelines](../tutorial/pipelines.md)), `support-triage`, an inbox assistant that drafts replies, and `webhook-triage`, an alert webhook where a model decides and a person approves the Slack post.

## `kampong questions` and `kampong answer`

For a spec whose model is `ask` (see [`provider: ask`](agentspec.md#provider-ask)), a running `kampong dev` or
`kampong serve` parks each model step until someone answers it. `kampong questions` lists what is waiting, with the
run id, the instructions, the prompt and the answer shape; `kampong answer <run-id>` answers one, so a coding agent
can drive the run without the canvas.

```sh
kampong questions [--url <base>] [--json]
kampong answer <run-id> [--text <answer>] [--url <base>]
```

`--url` is the running server (default `http://127.0.0.1:4310`, where `kampong dev` listens; pass the `serve` port
for `serve`). The answer is `--text`, or all of stdin. A structured answer that does not fit the step's schema is
asked again, and `kampong questions` then shows what was wrong. Underneath it is `GET /api/questions` and
`POST /api/runs/:id/answer` with `{ "answer": "…" }`, on both servers. Exit 2 when the server cannot be reached or
the run has nothing waiting.

## `kampong doctor`

Checks a spec before you run it: that its components resolve and are pinned, what permissions they ask
for, and that each credential's environment variable is set (names only, never values). A webhook trigger that
checks a bearer token or signature also needs its `secret_env` set, or it refuses every request; doctor fails when
it is not (with `--tools replay`, which never receives a webhook, it only warns). A `poll` trigger's component and op are checked like a tool's: an unknown component or an op it does not have fails, naming the ops it does have. If the [workflow assistant](#the-workflow-assistant) is set up, doctor names where it would send a
prompt; with `--probe` it also asks that endpoint for its model list, which sends the key.

```sh
kampong doctor <spec>.yaml [--tools replay] [--fixtures <dir>] [--online] [--probe] [--json]
```

| Option             | Description                                                                                         |
| ------------------ | --------------------------------------------------------------------------------------------------- |
| `--online`         | Also open a TCP connection to each host the spec's components, tools and injected URLs may reach.   |
| `--probe`          | Check each credential is accepted, by calling the read-only probe op its component declares, and the assistant's endpoint. |
| `--tools replay`   | Check fixtures as `kampong run --tools replay` would use them, including that model answers exist.  |
| `--fixtures <dir>` | Fixture directory (default `<spec dir>/.kampong/fixtures`).                                         |
| `--json`           | One JSON object: `{ ok, checks: [{ status, area, message }] }`.                                     |

## `kampong lock`

Pins every component a spec uses (`action: component`) to its content digest in `kampong.lock`, next to the
spec. A run refuses a component that is not pinned or whose files no longer match the pin. First-party
`kampong/*` components do not need a pin.

```sh
kampong lock <spec>.yaml [--update] [--allow-wider-permissions]
```

`--update` accepts a changed component and re-pins it. `--allow-wider-permissions`, with `--update`, also
accepts one that may now do more than when it was pinned (a new host, environment variable, file access, or
a secret reaching a new host). Without it such an update is refused and the widening is listed.

## `kampong export`

Exports a spec to a standalone, runnable Mastra TypeScript project with zero dependency on this
tool. It's one-way: the result is never re-imported.

```sh
kampong export <spec>.yaml <output-dir> [options]
```

| Argument / option | Default | Description                                                         |
| ----------------- | ------- | ------------------------------------------------------------------- |
| `<spec>.yaml`     |         | Path to the spec file to export. Required.                          |
| `<output-dir>`    |         | Directory to write the project into (created if missing). Required. |
| `--force`         | off     | Overwrite the output directory even if it exists and is non-empty.  |
| `-h`, `--help`    |         | Show help.                                                          |

Run the result with `cd <output-dir> && npm install && npm start`.

## The workflow assistant

`kampong dev` can turn a plain-language request into edits to the open workflow (ADR-0060). It talks to any
OpenAI-compatible chat endpoint. It is off until one is set up, and it sends nothing until you ask it something:
a request sends your prompt and the workflow file (which holds `${ENV_NAME}` placeholders, never values) to that
endpoint, and nothing else.

The endpoint is the first of these that is set:

| Setting                                                                 | Endpoint                                         |
| ----------------------------------------------------------------------- | ------------------------------------------------ |
| `KAMPONG_ASSISTANT_BASE_URL`, `KAMPONG_ASSISTANT_API_KEY` (optional)    | Any OpenAI-compatible server, such as a local one |
| `OPENROUTER_API_KEY`                                                    | OpenRouter                                       |
| `OPENAI_API_KEY` (and `OPENAI_BASE_URL`)                                | OpenAI or a compatible server                    |
| The workflow's own `model` block (OpenRouter, OpenAI, or local `ollama`) | As that block says                               |

A local endpoint (Ollama, or any server on `localhost`) is only counted as set up while it answers: if it is not
running, the canvas says the assistant is not available, in the empty state, the step rail and the chat alike, and
turns its buttons off until it is. Remote and keyed endpoints are not probed.

The model is `KAMPONG_ASSISTANT_MODEL`, or else the workflow's `model.name`. A direct Anthropic key is not used:
set OpenRouter, or an endpoint of your own. Values can be saved in the Secrets panel instead of the environment.

On an empty canvas the assistant is the first choice: describe the workflow in the box, **Build it for me** starts a
blank workflow and hands your description over, and you review the plan before anything is added. The box is there
whenever the server has an assistant, and says what to set up when there is no endpoint yet. A workflow with no tool
and no model step calls nothing outside itself, so its test run offers **Replay** with no recorded data; one with
tools or model steps replays only once it has recordings (run it live, or `--tools record`, first).

In the canvas, **Build with the assistant** (on narrow windows, **Assistant**) in the step rail opens the assistant's
panel. Describe what you want and press Enter; it answers with a plan, listed as Add, Change and Remove rows. Nothing
changes until you press **Apply to canvas**, but the plan is drawn on the canvas meanwhile: the steps it adds, changes and
removes are outlined and marked **Add**, **Change** and **Remove** (a follow-up request shows what it would change in
the workflow you already have). A new request sets a waiting plan aside; the steps it adds then wear a **New** mark, and one **Undo** puts the file
back as it was before that Apply (it refuses if the file has changed since, so it never throws away other edits). The
panel says where a request goes before your first one. It only appears where the server has an assistant (`kampong
dev`, not the hosted app).

The panel has two modes. **Build** is what is described above. **Ask** answers a question about the workflow (what a
step does, what it reads, what would happen) in plain words and changes nothing: no plan, no Apply, and the model is
told it cannot edit. `POST /api/assistant` with `"mode": "ask"` returns `{ success, mode: "ask", answer }` and never
`ops`.

`POST /api/assistant` in Build mode with `{ "prompt": "..." }` returns `{ success, summary, ops, diff, source, revision }`. `ops`
are the same operations `PUT /api/spec` takes (ADR-0055), checked first against the workflow on a copy, so a plan
that would not load is never returned; `diff` lists the steps, tools and vars it adds, changes and removes. Nothing
is written by asking. If the first plan does not apply, the endpoint is told why once and asked again. A call that
fails (`502`), a missing set-up (`503`) and a plan that stays invalid (`422`) are errors you see: no other provider
is tried. `GET /api/assistant` says where a prompt would go, with no key.

## Exit codes

Every command shares the same exit-code vocabulary, so a script can tell the failure modes apart.

| Code | Meaning                                                                                                                                                                       |
| ---- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `0`  | Success.                                                                                                                                                                      |
| `1`  | Spec validation failure: malformed YAML or a schema violation.                                                                                                                |
| `2`  | Execution failure: the run couldn't start or failed mid-way (a missing key, an unreachable Ollama, a failed tool call, or an approval rejection), or an export write failure. |
| `64` | Usage error: a bad flag or a missing required argument.                                                                                                                       |

## Runs waiting for approval

`kampong dev` keeps a run that is waiting for a decision for as long as the server is up. `GET /api/runs/pending`
lists them (`{ success, runs: [{ id, state }] }`, oldest first). The canvas asks on load, so reloading or reopening
the page brings the approval dialog back and the decision goes to the same run.

## Run trace

`kampong dev` and the hosted server record a trace for every run: a tree of spans, one per workflow step (a
loop's steps nest under it) and one per model call, each with its start, duration, status and, for a model call,
the tokens it used. Read it at `GET /api/runs/:id/trace`. The canvas draws it as the **Timeline** view of the run
log: a line or two in plain words (what failed, what was slowest, what used the most tokens) above one bar per
step and model call. An approval step reports how long it waited for a
person apart from its machine time (`waitedMs`).

Prompts and outputs are not stored in a trace. Cost is estimated only for models you give a price for, and is left
out otherwise. On the hosted server a trace is available while the run is still resident in the server; stored
traces are planned (ADR-0063).
