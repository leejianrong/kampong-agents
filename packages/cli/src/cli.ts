#!/usr/bin/env node
import { createRequire } from "node:module";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createInterface } from "node:readline/promises";
import { Writable } from "node:stream";
import { parseSpec, specWarnings, type AgentSpec } from "@kampong/spec";
import {
  createAgentRun,
  createFixtureFetch,
  createModelFixtures,
  createMastraModelClient,
  createModuleFixtures,
  describeAnswerShape,
  instantClock,
  Pacer,
  type AskQuestion,
  type ModelClient,
  type RunEvent,
  type ToolFetchImpl,
  type RunState,
  type ToolFixtureMode,
} from "@kampong/engine";
import {
  componentDispatcherFor,
  lockComponents,
  lockPathFor,
  resolveExportComponents,
} from "./components.js";
import {
  exportProject,
  ExportDirectoryNotEmptyError,
  ExportMissingComponentsError,
  requiredComponentRefs,
  explicitComponentRefs,
} from "@kampong/exporter";
import { runDoctor, type ConnectFn } from "./doctor.js";
import { listTemplates } from "./templates.js";
import { collectRunSecrets, defaultFixturesDir } from "./run-options.js";
import { createDevServer } from "./server.js";
import { createServeRuntime, ServeSpecInvalidError } from "./serve-server.js";
import { collectServeJobs, startServeRunners } from "./serve-runner.js";
import { slackApprovalNotice } from "./slack-notice.js";
import { SecretStore } from "./secrets.js";
import {
  formatFindings,
  serveStartupFindings,
  serveTriggerLines,
  shownHost,
} from "./serve-notice.js";

/**
 * Values saved from the canvas (`.kampong/secrets.env` next to the spec) are what `run`, `serve` and `doctor` should
 * see too (KAM-307). The environment wins over a saved value; an unreadable file is ignored, not fatal.
 */
async function useSavedSecrets(
  specPath: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  try {
    await new SecretStore(join(dirname(resolve(specPath)), ".kampong"), env).loadMissing();
  } catch {
    // a missing or unreadable file means nothing was saved
  }
}

// The CLI's real command surface (PLAN.md Shape S5, SLICES.md V3 KAN-1109/
// 1110). `packages/cli/src/index.ts` stays a pure library barrel (imported
// by apps/canvas's tests and, in principle, any future embedder); this file
// is what `package.json`'s `bin` field actually points at, kept separate so
// importing the library never has the side effect of parsing argv or
// starting a server -- only running this file directly (or via the
// installed `kampong` binary) does.
//
// `runCli` is exported and pure-ish (writes go through an injectable `CliIO`
// rather than `process.stdout`/`process.exit` directly) so packages/cli's
// unit tests can assert exit codes and JSON output without spawning a real
// child process (SLICES.md V3 unit test plan: "CLI exit codes are correct
// for success/validation-failure/execution-failure", "CLI output is valid,
// parseable JSON when requested").

export const EXIT_SUCCESS = 0;
export const EXIT_VALIDATION_FAILURE = 1;
export const EXIT_EXECUTION_FAILURE = 2;
// Distinct from the two exit codes above (which describe what the *run*
// did): reserved for "the command itself was invoked wrong" -- bad flags,
// missing required args -- so a CI script can tell "my spec is broken" (1)
// apart from "I typo'd the flag" (64, the traditional BSD sysexits.h
// EX_USAGE code) apart from "the run itself failed" (2).
export const EXIT_USAGE_ERROR = 64;

export interface CliIO {
  stdout: (line: string) => void;
  stderr: (line: string) => void;
  stdin: NodeJS.ReadableStream;
}

// Non-fatal spec findings (KAN-1831) go to stderr only, so `--json` keeps its promise of exactly one
// JSON object on stdout and a warning never changes an exit code.
function reportSpecWarnings(spec: AgentSpec, command: string, io: CliIO): void {
  for (const warning of specWarnings(spec)) {
    io.stderr(`kampong ${command}: warning: ${warning.message}`);
  }
}

const defaultIO: CliIO = {
  stdout: (line) => {
    process.stdout.write(`${line}\n`);
  },
  stderr: (line) => {
    process.stderr.write(`${line}\n`);
  },
  stdin: process.stdin,
};

const HELP_TEXT = `kampong -- local-first agent-workflow builder CLI

Usage: kampong <command> [options]

Commands:
  serve <spec>.yaml                  Run a spec as a live webhook service: POST /webhook starts
                                     a run. The way to run a spec on your own server.
  dev [dir]                          Start the local dev server: spec-CRUD API, SSE run
                                      stream, and the canvas UI, all at one localhost origin.
  run <spec>.yaml --input "<text>"   Run a spec headlessly -- no server, no browser.
  export <spec>.yaml <output-dir>    Export a spec to a standalone, runnable TypeScript
                                      project -- one-way, zero dependency on this tool.
  lock <spec>.yaml [--update]        Pin the components a spec uses to their content digests
                                      in kampong.lock (next to the spec).

  templates [--json]                 List the ready-made specs you can copy and edit, with the
                                      folder each one lives in.

  questions [--url <base>] [--json]  List the model steps of a running \`dev\` or \`serve\` waiting for
                                      an answer (model provider: ask).
  answer <run-id> [--text <answer>]  Answer one (the answer is --text, else all of stdin).

  doctor <spec>.yaml                 Preflight a spec: components, pins, permissions, credentials
                                      (names only), with --online host reachability, and with --probe whether each credential is accepted.

Run "kampong <command> --help" for command-specific options.`;

const DEV_HELP_TEXT = `kampong dev [dir] [options]

Starts the local server: a REST API for the spec, an
SSE stream of file-change/run-progress events, and the built canvas UI -- all served from
one http://<host>:<port> origin, so nothing about local dev needs more than one process.

Arguments:
  [dir]                Directory containing the spec + its .kampong/ sidecar (default: ".")

Options:
  --spec <file>         Spec filename within [dir] (default: "agent.yaml")
  --port <n>            Port to listen on (default: 4310)
  --host <host>         Host to bind (default: "localhost")
  -h, --help             Show this help`;

const RUN_HELP_TEXT = `kampong run <spec>.yaml --input "<text>" [options]

Runs a spec from the command line -- no server,
no browser. Designed to run fully offline (--tools replay + an "ollama" model provider in
the spec) with no network calls needed.

Arguments:
  <spec>.yaml            Path to the AgentSpec YAML file to run

Options:
  --input "<text>"       The run's input text (required)
  --json                 Emit one machine-readable JSON object to stdout instead of a
                          human-readable summary
  --tools <mode>         "live" (default: real network calls) | "record" (call live once,
                          save a fixture) | "replay" (never touch the network; read a
                          previously recorded fixture -- a cache miss is an execution
                          failure, never a silent live fallback)
  --model <mode>         How model calls run: "live" | "record" | "replay". Defaults to the
                          --tools mode, so \`--tools replay\` answers model calls from
                          recorded fixtures too, with no model, key or network. A call with
                          no fixture is an execution failure. \`--model live\` keeps a real
                          model under \`--tools replay\`.
  --fixtures <dir>       Fixture storage directory for --tools record/replay and --model
                          (default: "<spec dir>/.kampong/fixtures")
  --var <name=value>     A value for one of the spec's \`vars\` (version 1.1), winning over its
                          default. Repeat for several; a list is comma-separated or a JSON array.
  --header <name=value>  A request header a webhook would have carried, read as
                          \`trigger.headers\` in an expression. Repeat for several.
  --approve-all          Auto-approve every requires_approval / guardrail pause instead of
                          prompting on stdin -- for non-interactive/CI use. Without it, a
                          paused run prompts on stdin exactly like the canvas's approval
                          modal does for a browser test-run.
  --timeout <ms>         Milliseconds a single model call may run before it's aborted and
                          the run fails visibly instead of hanging (default: 60000, or
                          \`agent.model.timeout_ms\` on the spec if set -- this flag wins
                          over both). Tune this from CI without editing the spec file.
  -h, --help              Show this help

Exit codes:
  0   the run completed successfully
  1   the spec failed validation (malformed YAML or a schema violation)
  2   the run could not start, failed mid-execution, or was rejected on approval (e.g. a
      missing BYOK key, an unreachable Ollama server, a failed tool call, or an explicit
      rejection)`;

export interface RunCliTestOptions {
  /**
   * Test-only seam (same pattern as `RunManagerOptions.createModel` and
   * `CreateDevServerOptions.run`): injects a fake `ModelClient` into `kampong
   * run` instead of resolving real BYOK/Ollama config, so exit-code and
   * JSON-output correctness (SLICES.md V3's *unit* test plan) is testable
   * with zero network dependency. The real `kampong` binary never passes
   * this -- see the bottom of this file.
   */
  model?: ModelClient;
  /** Test-only seams for `kampong doctor`: the environment it reads and the TCP dial it uses. */
  env?: NodeJS.ProcessEnv;
  connect?: ConnectFn;
  probeFetch?: ToolFetchImpl;
}

export async function runCli(
  argv: string[],
  io: CliIO = defaultIO,
  testOptions: RunCliTestOptions = {},
): Promise<number> {
  const [command, ...rest] = argv;

  switch (command) {
    case "dev":
      return runDevCommand(rest, io);
    case "serve":
      return runServeCommand(rest, io, testOptions);
    case "run":
      return runRunCommand(rest, io, testOptions);
    case "export":
      return runExportCommand(rest, io);
    case "lock":
      return runLockCommand(rest, io);
    case "doctor":
      return runDoctorCommand(rest, io, testOptions);
    case "templates":
      return runTemplatesCommand(rest, io);
    case "questions":
      return runQuestionsCommand(rest, io);
    case "answer":
      return runAnswerCommand(rest, io);
    case "-v":
    case "--version":
      io.stdout(getVersion());
      return EXIT_SUCCESS;
    case "-h":
    case "--help":
    case "help":
      io.stdout(HELP_TEXT);
      return EXIT_SUCCESS;
    case undefined:
      io.stderr(HELP_TEXT);
      return EXIT_USAGE_ERROR;
    default:
      io.stderr(`kampong: unknown command "${command}".\n`);
      io.stderr(HELP_TEXT);
      return EXIT_USAGE_ERROR;
  }
}

function getVersion(): string {
  try {
    const pkgPath = fileURLToPath(new URL("../package.json", import.meta.url));
    const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as { version?: string };
    return pkg.version ?? "0.0.0";
  } catch {
    return "0.0.0";
  }
}

// --- kampong dev ------------------------------------------------------

const DEFAULT_PORT = 4310;
const DEFAULT_HOST = "localhost";
const DEFAULT_SPEC_FILENAME = "agent.yaml";

interface DevArgs {
  dir: string;
  specFilename: string;
  port: number;
  host: string;
}

function parseDevArgs(args: string[]): { ok: true; value: DevArgs } | { ok: false; error: string } {
  let dir: string | undefined;
  let specFilename = DEFAULT_SPEC_FILENAME;
  let port = DEFAULT_PORT;
  let host = DEFAULT_HOST;

  try {
    for (let i = 0; i < args.length; i++) {
      const arg = args[i]!;
      switch (arg) {
        case "--spec":
          specFilename = requireValue(args, ++i, "--spec");
          break;
        case "--port":
          port = Number(requireValue(args, ++i, "--port"));
          if (!Number.isInteger(port) || port <= 0) {
            return { ok: false, error: `--port must be a positive integer.` };
          }
          break;
        case "--host":
          host = requireValue(args, ++i, "--host");
          break;
        default:
          if (arg.startsWith("--")) {
            return { ok: false, error: `Unrecognized option "${arg}".` };
          }
          if (dir !== undefined) {
            return { ok: false, error: `Unexpected extra argument "${arg}".` };
          }
          dir = arg;
      }
    }
  } catch (err) {
    // A malformed flag (e.g. --spec with no following value) is a usage
    // error, not an uncaught exception -- see MissingFlagValueError below.
    if (err instanceof MissingFlagValueError) return { ok: false, error: err.message };
    throw err;
  }

  return { ok: true, value: { dir: dir ?? ".", specFilename, port, host } };
}

/**
 * Thrown by `requireValue` when a flag is given without a following value
 * (e.g. `kampong run spec.yaml --input` with nothing after `--input`). Its
 * own type -- rather than a bare `Error` -- so `parseDevArgs`/`parseRunArgs`
 * can catch *this specific* failure and turn it into their normal
 * `{ ok: false, error }` usage-error result (exit 64) instead of letting it
 * escape uncaught to the top-level `.catch()` (which reports it as a
 * generic unexpected error at exit 2 -- see finding #3).
 */
class MissingFlagValueError extends Error {}

function requireValue(args: string[], index: number, flag: string): string {
  const value = args[index];
  if (value === undefined) throw new MissingFlagValueError(`${flag} requires a value.`);
  return value;
}

/**
 * Locates the canvas app's built static assets so `kampong dev` can serve
 * them (ADR-0005: one localhost origin, not a separate frontend process).
 * `apps/canvas` is a workspace *dependency* of this package specifically so
 * this resolves through real Node module resolution -- via the
 * `@kampong/canvas-app` package name, not a hardcoded relative path like
 * `../../../apps/canvas/dist` that only happens to work from this repo's
 * exact directory layout and breaks the moment this package is installed
 * standalone (e.g. published, or vendored). `require.resolve` finds
 * `package.json` (present on every workspace package, `exports`-map or not)
 * whether the dependency is a workspace symlink (today) or a real hoisted
 * copy (if this were ever published with it bundled in) -- the *directory*
 * containing that `package.json` is what matters, not how it got there.
 */
function resolveCanvasDistDir(): string {
  const require = createRequire(import.meta.url);
  let pkgPath: string;
  try {
    pkgPath = require.resolve("@kampong/canvas-app/package.json");
  } catch {
    throw new Error(
      "Could not locate the @kampong/canvas-app workspace package. This normally means " +
        "dependencies aren't installed correctly -- run `npm install` from the repo root.",
    );
  }
  const distDir = join(dirname(pkgPath), "dist");
  if (!existsSync(distDir)) {
    throw new Error(
      `Canvas assets not found at ${distDir}. Build them first -- run \`npm run build\` from ` +
        `the repo root (this runs \`vite build\` for apps/canvas as part of the root build).`,
    );
  }
  return distDir;
}

async function runDevCommand(args: string[], io: CliIO): Promise<number> {
  if (args.includes("-h") || args.includes("--help")) {
    io.stdout(DEV_HELP_TEXT);
    return EXIT_SUCCESS;
  }

  const parsed = parseDevArgs(args);
  if (!parsed.ok) {
    io.stderr(`kampong dev: ${parsed.error}\n`);
    io.stderr(DEV_HELP_TEXT);
    return EXIT_USAGE_ERROR;
  }
  const { dir, specFilename, port, host } = parsed.value;

  const specPath = resolve(dir, specFilename);
  const layoutPath = resolve(dir, ".kampong", "layout.json");

  let staticDir: string;
  try {
    staticDir = resolveCanvasDistDir();
  } catch (err) {
    io.stderr(`kampong dev: ${(err as Error).message}`);
    return EXIT_EXECUTION_FAILURE;
  }

  // Loopback is always answered; a host the author bound on purpose is too, and every interface means
  // they meant to be reached by whatever name.
  const allowedHosts = host === "0.0.0.0" || host === "::" ? ["*"] : [host];
  const app = createDevServer({ specPath, layoutPath, staticDir, allowedHosts });

  try {
    await app.listen({ port, host });
  } catch (err) {
    io.stderr(`kampong dev: failed to start: ${(err as Error).message}`);
    return EXIT_EXECUTION_FAILURE;
  }

  io.stdout(`kampong dev running at http://${host}:${port}`);
  io.stdout(`  spec:   ${specPath}${existsSync(specPath) ? "" : " (does not exist yet)"}`);
  io.stdout(`  layout: ${layoutPath}`);
  // A spec that posts approvals to Slack gets told, once, how that works under `dev` (KAM-124).
  if (existsSync(specPath)) {
    const loaded = parseSpec(readFileSync(specPath, "utf8"));
    if (loaded.spec) {
      for (const line of slackApprovalNotice(loaded.spec, { command: "dev", env: process.env })) {
        io.stdout(line);
      }
    }
  }
  io.stdout("Press Ctrl+C to stop.");

  return new Promise<number>((resolvePromise) => {
    const shutdown = (): void => {
      app
        .close()
        .catch(() => {
          /* best-effort shutdown */
        })
        .finally(() => resolvePromise(EXIT_SUCCESS));
    };
    process.once("SIGINT", shutdown);
    process.once("SIGTERM", shutdown);
  });
}

// --- kampong serve ----------------------------------------------------

const SERVE_HELP_TEXT = `kampong serve <spec>.yaml [options]

Runs a spec as a long-lived service: the self-host and deploy path. It is the same engine and spec as
\`kampong run\`, but the process stays up and a run starts when the spec's trigger fires:

  webhook   (the default) a run starts each time something POSTs to /webhook; the body is the input.
            The trigger's auth, \`when\` and \`map\` apply first.
  schedule  a run starts on the schedule (cron or every); POST /schedule/run-now starts one now.
  poll      a component's op is polled on an interval and a run starts per new item.

Connector tokens (\${SLACK_BOT_TOKEN}, ...) and model keys resolve from this process's environment, then from values
saved in the canvas (.kampong/secrets.env next to the spec). Pending approvals are saved and survive a restart.
At start-up it prints what would stop the first run, and each run logs one line when it starts and when it ends.

Arguments:
  <spec>.yaml            Path to the AgentSpec YAML file to serve

Options:
  --port <n>             Port to listen on (default: 8080)
  --host <host>          Host/interface to bind (default: 0.0.0.0)

Endpoints:
  POST /webhook             Start a run; the body is the input. Returns { success, id, state } (201).
  POST /schedule/run-now    Start a scheduled spec's run now. 409 if one is running, 404 without a schedule.
  GET  /runs                The latest runs, newest first, each with its trigger, status and outcome.
  GET  /runs/:id            The run's current state and outcome.
  GET  /runs/:id/events     Server-Sent Events stream of the run's progress.
  POST /runs/:id/approve    Resolve a paused run: { approved: boolean, reason? }.
  GET  /triggers/ignored    The latest 100 webhook requests the trigger's \`when\` ignored.
  GET  /healthz             Liveness check.`;

const DEFAULT_SERVE_PORT = 8080;
const DEFAULT_SERVE_HOST = "0.0.0.0";

interface ServeArgs {
  specPath: string;
  port: number;
  host: string;
}

function parseServeArgs(
  args: string[],
): { ok: true; value: ServeArgs } | { ok: false; error: string } {
  let specPath: string | undefined;
  let port = DEFAULT_SERVE_PORT;
  let host = DEFAULT_SERVE_HOST;

  try {
    for (let i = 0; i < args.length; i++) {
      const arg = args[i]!;
      switch (arg) {
        case "--port":
          port = Number(requireValue(args, ++i, "--port"));
          if (!Number.isInteger(port) || port <= 0) {
            return { ok: false, error: `--port must be a positive integer.` };
          }
          break;
        case "--host":
          host = requireValue(args, ++i, "--host");
          break;
        default:
          if (arg.startsWith("--")) return { ok: false, error: `Unrecognized option "${arg}".` };
          if (specPath !== undefined) {
            return { ok: false, error: `Unexpected extra argument "${arg}".` };
          }
          specPath = arg;
      }
    }
  } catch (err) {
    if (err instanceof MissingFlagValueError) return { ok: false, error: err.message };
    throw err;
  }

  if (specPath === undefined) {
    return { ok: false, error: "A spec file path is required (kampong serve <spec>.yaml)." };
  }
  return { ok: true, value: { specPath, port, host } };
}

async function runServeCommand(
  args: string[],
  io: CliIO,
  testOptions: RunCliTestOptions,
): Promise<number> {
  if (args.includes("-h") || args.includes("--help")) {
    io.stdout(SERVE_HELP_TEXT);
    return EXIT_SUCCESS;
  }

  const parsed = parseServeArgs(args);
  if (!parsed.ok) {
    io.stderr(`kampong serve: ${parsed.error}`);
    io.stderr("Run `kampong serve --help` for usage.");
    return EXIT_USAGE_ERROR;
  }
  const { specPath, port, host } = parsed.value;
  const resolvedSpecPath = resolve(specPath);

  if (!existsSync(resolvedSpecPath)) {
    io.stderr(`kampong serve: spec file not found: ${resolvedSpecPath}`);
    return EXIT_VALIDATION_FAILURE;
  }
  await useSavedSecrets(resolvedSpecPath);

  let runtime;
  const runnersRef: { current?: ReturnType<typeof startServeRunners> } = {};
  try {
    const fakeModel = testOptions.model;
    runtime = createServeRuntime({
      specPath: resolvedSpecPath,
      getRunners: () => runnersRef.current,
      // KAM-309: each run's start and outcome, one plain line each.
      run: {
        ...(fakeModel ? { createModel: () => fakeModel } : {}),
        log: (line: string) => io.stdout(line),
      },
    });
  } catch (err) {
    // An invalid spec (including an unsupported trigger, which the schema
    // rejects) is a validation failure (exit 1), not an unexpected crash --
    // same "fail visibly, with a specific message" convention as `kampong run`.
    if (err instanceof ServeSpecInvalidError) {
      io.stderr(`kampong serve: ${err.message}`);
      return EXIT_VALIDATION_FAILURE;
    }
    io.stderr(`kampong serve: ${(err as Error).message}`);
    return EXIT_EXECUTION_FAILURE;
  }

  const app = runtime.app;
  try {
    await app.listen({ port, host });
  } catch (err) {
    io.stderr(`kampong serve: failed to start: ${(err as Error).message}`);
    return EXIT_EXECUTION_FAILURE;
  }

  const served = parseSpec(readFileSync(resolvedSpecPath, "utf8"));
  if (served.spec) reportSpecWarnings(served.spec, "serve", io);
  if (served.spec) {
    for (const line of slackApprovalNotice(served.spec, {
      command: "serve",
      env: process.env,
      host,
      port,
    })) {
      io.stderr(line);
    }
  }

  // Recurring jobs (a schedule trigger, KAN-1856; poll, KAN-1857) run under the unattended runner;
  // repeated failures stop the service with a non-zero exit. A spec with none makes this a no-op.
  const activeRunners = startServeRunners(
    served.spec
      ? collectServeJobs(served.spec, runtime.runManager, Date.now, {
          components: componentDispatcherFor(resolvedSpecPath),
        })
      : [],
    { log: (line) => io.stderr(line) },
  );
  runnersRef.current = activeRunners;

  // Flake in serve-sigterm.test.ts: the stop handlers go in before anything is printed or awaited, so a SIGTERM that lands during
  // the start-up checks below stops the service cleanly (exit 0) instead of killing it by the default action.
  let finish: (code: number) => void = () => {};
  const stopped = new Promise<number>((resolvePromise) => {
    finish = resolvePromise;
  });
  const shutdown = (code: number): void => {
    void activeRunners
      .stop()
      .catch(() => {
        /* best-effort shutdown */
      })
      .then(() => app.close())
      .catch(() => {
        /* best-effort shutdown */
      })
      .finally(() => finish(code));
  };
  process.once("SIGINT", () => shutdown(EXIT_SUCCESS));
  process.once("SIGTERM", () => shutdown(EXIT_SUCCESS));
  void activeRunners.done.then(({ failed }) => {
    if (failed) shutdown(EXIT_EXECUTION_FAILURE);
  });

  io.stdout(`kampong serve running at http://${shownHost(host)}:${port}`);
  io.stdout(`  spec:    ${resolvedSpecPath}`);
  if (served.spec) {
    for (const line of serveTriggerLines(served.spec, { host, port })) io.stdout(line);
    // KAM-308: what would stop the first run, said now rather than per request. Never blocks start-up.
    // A stop request does not wait for the checks: whichever ends first wins.
    const findings = await Promise.race([
      serveStartupFindings(served.spec, resolvedSpecPath, {
        env: process.env,
        ...(testOptions.connect ? { connect: testOptions.connect } : {}),
      }),
      stopped.then(() => undefined),
    ]);
    for (const line of formatFindings(findings ?? [])) io.stderr(line);
  }
  io.stdout("Press Ctrl+C to stop.");

  return stopped;
}

// --- kampong run --------------------------------------------------------

const TOOL_MODES: readonly ToolFixtureMode[] = ["live", "record", "replay"];

interface RunArgs {
  specPath: string;
  input: string;
  json: boolean;
  toolsMode: ToolFixtureMode;
  /** `--model`: how model calls run. Follows `--tools` unless given. */
  modelMode?: ToolFixtureMode;
  fixturesDir?: string;
  approveAll: boolean;
  timeoutMs?: number;
  /** `--var name=value`: values for the spec's `vars`, which win over their defaults. */
  vars: Record<string, string>;
  /** `--header name=value`: request headers a webhook would have carried, read as `trigger.headers`. */
  headers: Record<string, string>;
}

function parseRunArgs(args: string[]): { ok: true; value: RunArgs } | { ok: false; error: string } {
  let specPath: string | undefined;
  let input: string | undefined;
  let json = false;
  let toolsMode: ToolFixtureMode = "live";
  let modelMode: ToolFixtureMode | undefined;
  let fixturesDir: string | undefined;
  let approveAll = false;
  let timeoutMs: number | undefined;
  const vars: Record<string, string> = Object.create(null) as Record<string, string>;
  const headers: Record<string, string> = Object.create(null) as Record<string, string>;
  const pair = (flag: string, value: string): [string, string] | string => {
    const at = value.indexOf("=");
    return at <= 0
      ? `${flag} expects name=value, got "${value}".`
      : [value.slice(0, at), value.slice(at + 1)];
  };

  try {
    for (let i = 0; i < args.length; i++) {
      const arg = args[i]!;
      switch (arg) {
        case "--input":
          input = requireValue(args, ++i, "--input");
          break;
        case "--var":
        case "--header": {
          const parsedPair = pair(arg, requireValue(args, ++i, arg));
          if (typeof parsedPair === "string") return { ok: false, error: parsedPair };
          (arg === "--var" ? vars : headers)[
            arg === "--var" ? parsedPair[0] : parsedPair[0].toLowerCase()
          ] = parsedPair[1];
          break;
        }
        case "--json":
          json = true;
          break;
        case "--tools": {
          const value = requireValue(args, ++i, "--tools");
          if (!TOOL_MODES.includes(value as ToolFixtureMode)) {
            return {
              ok: false,
              error: `--tools must be one of ${TOOL_MODES.join("|")}, got "${value}".`,
            };
          }
          toolsMode = value as ToolFixtureMode;
          break;
        }
        case "--model": {
          const value = requireValue(args, ++i, "--model");
          if (!TOOL_MODES.includes(value as ToolFixtureMode)) {
            return {
              ok: false,
              error: `--model must be one of ${TOOL_MODES.join("|")}, got "${value}".`,
            };
          }
          modelMode = value as ToolFixtureMode;
          break;
        }
        case "--fixtures":
          fixturesDir = requireValue(args, ++i, "--fixtures");
          break;
        case "--approve-all":
          approveAll = true;
          break;
        case "--timeout": {
          const value = requireValue(args, ++i, "--timeout");
          timeoutMs = Number(value);
          if (!Number.isInteger(timeoutMs) || timeoutMs <= 0) {
            return {
              ok: false,
              error: `--timeout must be a positive integer (milliseconds), got "${value}".`,
            };
          }
          break;
        }
        default:
          if (arg.startsWith("--")) {
            return { ok: false, error: `Unrecognized option "${arg}".` };
          }
          if (specPath !== undefined) {
            return { ok: false, error: `Unexpected extra argument "${arg}".` };
          }
          specPath = arg;
      }
    }
  } catch (err) {
    if (err instanceof MissingFlagValueError) return { ok: false, error: err.message };
    throw err;
  }

  if (!specPath) return { ok: false, error: "Missing required <spec>.yaml argument." };
  if (input === undefined) return { ok: false, error: 'Missing required --input "<text>" flag.' };

  return {
    ok: true,
    value: {
      specPath: resolve(specPath),
      input,
      json,
      toolsMode,
      ...(modelMode && { modelMode }),
      fixturesDir,
      approveAll,
      timeoutMs,
      vars: { ...vars },
      headers: { ...headers },
    },
  };
}

/**
 * Adapts an injected `CliIO` sink (`(line: string) => void`) into a Node
 * `Writable` stream, for the one place in this file (`readline`) that needs
 * a real stream rather than a per-message callback -- keeps
 * `readline.createInterface` routed through the same injectable `io` every
 * other output in this file already goes through (finding #6), instead of
 * writing straight to `process.stdout`/`process.stderr` and bypassing a
 * caller's custom `CliIO` (e.g. the test suite's `capture()` helper).
 */
function ioWritable(sink: (chunk: string) => void): Writable {
  return new Writable({
    write(chunk: Buffer | string, _encoding, callback) {
      sink(chunk.toString());
      callback();
    },
  });
}

/**
 * Parses a single combined approval answer -- "y"/"yes" approves; anything
 * else rejects, optionally carrying a reason via "n:<reason>" (or
 * "no:<reason>") -- e.g. "n:not sure about this one". See `promptApproval`
 * below for why this has to be a single answer rather than two sequential
 * prompts (KAN-1186).
 */
function parseApprovalAnswer(raw: string): { approved: boolean; reason?: string } {
  const trimmed = raw.trim();
  if (/^y(es)?$/i.test(trimmed)) {
    return { approved: true };
  }
  const withReason = /^no?\s*:\s*(.*)$/is.exec(trimmed);
  if (withReason) {
    const reason = withReason[1]!.trim();
    return { approved: false, reason: reason.length > 0 ? reason : undefined };
  }
  return { approved: false };
}

/**
 * ADR-0069: answers `ask` model steps on the terminal. One readline serves the whole run, because a second
 * interface over piped stdin can lose lines the first already read (KAN-1186). Each answer is one line.
 */
function createTerminalAsker(io: CliIO, json: boolean) {
  let rl: ReturnType<typeof createInterface> | undefined;
  let lines: AsyncIterator<string> | undefined;
  const out = json ? io.stderr : io.stdout;
  return {
    ask: async (question: AskQuestion): Promise<string> => {
      if (!rl || !lines) {
        rl = createInterface({ input: io.stdin });
        lines = rl[Symbol.asyncIterator]();
      }
      out("\nA model step is asking you (model provider: ask).");
      out(`--- instructions ---\n${question.instructions}`);
      out(`--- prompt ---\n${question.prompt}`);
      if (question.schema) {
        out(`--- answer as JSON of this shape ---\n${describeAnswerShape(question.schema)}`);
      }
      out("Your answer, on one line:");
      const next = await lines.next();
      if (next.done) {
        throw new Error(
          "a model step needed an answer but stdin closed first. Answer on a terminal, or pipe one line per model step.",
        );
      }
      return next.value;
    },
    close: () => rl?.close(),
  };
}

async function promptApproval(
  state: RunState,
  io: CliIO,
  approveAll: boolean,
  json: boolean,
): Promise<{ approved: boolean; reason?: string }> {
  const pending = state.pendingApproval;
  if (!pending) {
    // Unreachable in practice (only called when status === "awaiting_approval"); a defensive fallback beats a crash mid-run.
    return { approved: approveAll };
  }

  if (approveAll) {
    // Always stderr, never stdout: `--json` promises exactly one JSON
    // object on stdout (finding #4), and this diagnostic must not corrupt
    // that stream for a machine consumer piping to e.g. `jq` -- stderr
    // keeps it visible either way.
    io.stderr(
      `[--approve-all] auto-approving "${pending.step}" (${pending.kind}): ${pending.reason}`,
    );
    return { approved: true };
  }

  const rl = createInterface({
    input: io.stdin,
    output: ioWritable(json ? io.stderr : io.stdout),
  });
  try {
    // A SINGLE `rl.question()` call, deliberately -- KAN-1186. Two
    // sequential `question()` calls against the same `readline/promises`
    // Interface work fine against a real TTY (each keystroke arrives after
    // the previous prompt is already awaiting it), but against piped/
    // non-TTY stdin (e.g. `printf 'n\nreason\n' | kampong run ...`) Node's
    // readline eagerly drains every buffered chunk on its first read pass.
    // By the time this function would `await` a *second* `question()`,
    // readline may have already consumed (and dropped, with nothing
    // pending to receive it) whatever line was meant to answer it -- that
    // second `await` then never resolves, and since nothing else keeps the
    // event loop alive, the process quietly exits 0 once the loop drains,
    // without ever reaching the rejected-run report below. Asking once and
    // parsing the combined answer (`parseApprovalAnswer`) has no second
    // `question()` to strand a line against, so it can't hang either way.
    //
    // KAM-230: when stdin ends before any answer (`< /dev/null`, a pipe that closes), that one `question()` never
    // settles, the event loop drains and the process used to exit 0 as if the run had succeeded. The interface's
    // "close" event is the only signal, so it is raced against the answer: an unanswered approval is a failed run
    // with a reason, never a silent success. (`rl.close()` in `finally` fires it too, after the answer has won.)
    const unanswered = new Promise<never>((_, reject) => {
      rl.once("close", () =>
        reject(
          new Error(
            `approval required at step "${pending.step}" (${pending.kind}) but there was no answer: ` +
              `stdin closed first. Answer it on a terminal, pipe "y" or "n:<reason>", or pass --approve-all.`,
          ),
        ),
      );
    });
    unanswered.catch(() => {});
    const answer = await Promise.race([
      rl.question(
        `\nApproval required at step "${pending.step}" (${pending.kind}): ${pending.reason}\n` +
          `Approve? [y/N] (reject with a reason via "n:<reason>"): `,
      ),
      unanswered,
    ]);
    return parseApprovalAnswer(answer);
  } finally {
    rl.close();
  }
}

function reportExecutionFailure(err: unknown, json: boolean, io: CliIO): number {
  const message = err instanceof Error ? err.message : String(err);
  if (json) {
    io.stdout(JSON.stringify({ success: false, phase: "execution", error: message }));
  } else {
    io.stderr(`kampong run: execution failed: ${message}`);
  }
  return EXIT_EXECUTION_FAILURE;
}

async function runRunCommand(
  args: string[],
  io: CliIO,
  testOptions: RunCliTestOptions = {},
): Promise<number> {
  if (args.includes("-h") || args.includes("--help")) {
    io.stdout(RUN_HELP_TEXT);
    return EXIT_SUCCESS;
  }

  const parsed = parseRunArgs(args);
  if (!parsed.ok) {
    io.stderr(`kampong run: ${parsed.error}\n`);
    io.stderr(RUN_HELP_TEXT);
    return EXIT_USAGE_ERROR;
  }
  const {
    specPath,
    input,
    json,
    toolsMode,
    modelMode: modelModeFlag,
    fixturesDir,
    approveAll,
    timeoutMs,
    vars,
    headers,
  } = parsed.value;

  let source: string;
  try {
    source = readFileSync(specPath, "utf8");
  } catch (err) {
    const message = `Could not read spec file at ${specPath}: ${(err as Error).message}`;
    if (json) io.stdout(JSON.stringify({ success: false, phase: "validation", error: message }));
    else io.stderr(`kampong run: ${message}`);
    return EXIT_VALIDATION_FAILURE;
  }

  const { success, spec, errors } = parseSpec(source);
  if (!success || !spec) {
    if (json) {
      io.stdout(JSON.stringify({ success: false, phase: "validation", errors }));
    } else {
      io.stderr(`kampong run: spec validation failed: ${specPath}`);
      for (const e of errors) {
        io.stderr(
          `  ${e.path.join(".") || "(root)"}: ${e.message}${e.line ? ` (line ${e.line})` : ""}`,
        );
      }
    }
    return EXIT_VALIDATION_FAILURE;
  }
  reportSpecWarnings(spec, "run", io);
  const declared = Object.keys(spec.vars ?? {});
  const unknownVars = Object.keys(vars).filter((name) => !declared.includes(name));
  if (unknownVars.length > 0) {
    io.stderr(
      `kampong run: --var ${unknownVars.join(", ")} is not declared in the spec's vars` +
        (declared.length > 0 ? ` (declared: ${declared.join(", ")}).` : " (it has no vars)."),
    );
    return EXIT_USAGE_ERROR;
  }

  await useSavedSecrets(specPath);
  const runSecrets =
    toolsMode === "live" && !modelModeFlag
      ? []
      : await collectRunSecrets(spec, specPath, process.env);
  const fetchImpl =
    toolsMode === "live"
      ? undefined
      : createFixtureFetch({
          mode: toolsMode,
          fixturesDir: fixturesDir ?? defaultFixturesDir(specPath),
          secrets: runSecrets,
        });

  // Module components are recorded at the invoke(op) boundary too, so one that does not speak HTTP is as
  // deterministic as one that does (KAN-1833).
  const moduleFixtures =
    toolsMode === "live"
      ? undefined
      : createModuleFixtures({
          mode: toolsMode,
          fixturesDir: fixturesDir ?? defaultFixturesDir(specPath),
          secrets: runSecrets,
        });

  // ADR-0069: a spec whose model is `ask` is answered here, in the terminal (replay needs nobody).
  const asker =
    spec.agent.model?.provider === "ask" && (modelModeFlag ?? toolsMode) !== "replay"
      ? createTerminalAsker(io, json)
      : undefined;

  let run: ReturnType<typeof createAgentRun>;
  try {
    // Replaying recorded fixtures must not sit through real retry backoff or pacing delays.
    const replayClock = toolsMode === "replay" ? instantClock : undefined;
    // Model calls follow the tool mode (KAM-156): a replay answers from recorded fixtures and needs no model,
    // key or network; a record wraps the real client. An injected test model is used as it is.
    const modelMode = modelModeFlag ?? toolsMode;
    const model =
      testOptions.model ??
      (modelMode === "live"
        ? asker
          ? createMastraModelClient(spec, process.env, { timeoutMs, ask: asker.ask })
          : undefined
        : createModelFixtures({
            mode: modelMode,
            fixturesDir: fixturesDir ?? defaultFixturesDir(specPath),
            secrets: runSecrets,
            ...(modelMode === "record" && {
              inner: createMastraModelClient(spec, process.env, {
                timeoutMs,
                ...(asker && { ask: asker.ask }),
              }),
            }),
          }));
    run = createAgentRun(spec, {
      fetchImpl,
      moduleFixtures,
      model,
      // A `dedupe` step remembers its keys next to the spec, so a second `kampong run` sees the first.
      statePath: join(dirname(specPath), ".kampong", "state.db"),
      components: componentDispatcherFor(specPath),
      timeoutMs,
      vars,
      ...(Object.keys(headers).length > 0 ? { trigger: { headers } } : {}),
      ...(replayClock ? { toolClock: replayClock, toolPacer: new Pacer(replayClock) } : {}),
    });
  } catch (err) {
    asker?.close();
    return reportExecutionFailure(err, json, io);
  }

  // Progress output (KAN-1185, R6): a step can legitimately take a while (a
  // real model call, up to --timeout) with nothing printed in between
  // otherwise -- a silent terminal is then indistinguishable from a hang.
  // `--json` promises exactly one JSON object on stdout (see the tests this
  // guards -- e.g. "emits exactly one parseable JSON object on success" --
  // and reportExecutionFailure/the completion branch below), so this only
  // fires in human-readable mode, and prints BEFORE the step actually runs
  // (`step_started`, not `step_completed`), matching the same
  // "<step>: <status>" vocabulary the canvas's own run trace already uses
  // (apps/canvas/src/RunPanel.tsx's `${entry.step}: ${entry.status}`) rather
  // than inventing new formatting.
  if (!json) {
    run.on("event", (event: RunEvent) => {
      if (event.type === "step_started") {
        io.stdout(`${event.step}: running...`);
      }
    });
  }

  let state: RunState;
  try {
    state = await run.start(input);
    while (state.status === "awaiting_approval") {
      const decision = await promptApproval(state, io, approveAll, json);
      state = await run.resume(decision.approved, decision.reason);
    }
  } catch (err) {
    asker?.close();
    return reportExecutionFailure(err, json, io);
  }
  asker?.close();

  if (state.status === "completed") {
    if (json) {
      io.stdout(
        JSON.stringify({
          success: true,
          status: state.status,
          output: state.finalOutput,
          ...(state.skipped && { skipped: state.skipped }),
          trace: state.trace,
        }),
      );
    } else {
      io.stdout(
        state.skipped
          ? `Run completed early: step "${state.skipped.step}" skipped the rest (${state.skipped.reason}).`
          : "Run completed.",
      );
      io.stdout(JSON.stringify(state.finalOutput, null, 2));
    }
    return EXIT_SUCCESS;
  }

  // status is "rejected" or "failed" (never "running"/"awaiting_approval" -- the loop above only exits once the status leaves "awaiting_approval", and start()/resume() only ever settle on a terminal or paused state).
  if (json) {
    io.stdout(
      JSON.stringify({
        success: false,
        status: state.status,
        error: state.error,
        trace: state.trace,
      }),
    );
  } else {
    io.stderr(`kampong run: run ${state.status}: ${state.error ?? "(no error message)"}`);
  }
  return EXIT_EXECUTION_FAILURE;
}

// --- kampong export -------------------------------------------------------
// PLAN.md Shape S6, SLICES.md V4 KAN-1115. Thin wrapper -- load + validate
// the spec (the exact same `parseSpec` every other command already goes
// through, per Shape S1's "single write/read path"), then hand the
// validated spec to `@kampong/exporter`'s `exportProject` and report what
// it wrote. No execution happens here: unlike `run`, there's no model call
// or tool call to make, so there's no "awaiting_approval"/network-failure
// case to handle -- only validation failure (exit 1) and a write failure
// (exit 2, e.g. an unwritable output directory).

const EXPORT_HELP_TEXT = `kampong export <spec>.yaml <output-dir> [options]

Exports a spec to a standalone, runnable TypeScript project -- one-way, never re-imported
by this tool. The exported project has no dependency on Kampong Agents itself; see its
generated README.md for how to run it.

Arguments:
  <spec>.yaml           Path to the AgentSpec YAML file to export
  <output-dir>          Directory to write the exported project into (created if missing)

Options:
  --force                Overwrite <output-dir> even if it already exists and is non-empty
                          (default: refuse -- re-running export on a directory you've since
                          hand-edited would otherwise silently overwrite those edits)
  -h, --help             Show this help

Exit codes:
  0   the project was exported successfully
  1   the spec failed validation (malformed YAML or a schema violation)
  2   the output directory could not be written to, or already exists and is non-empty
      without --force`;

interface ExportArgs {
  specPath: string;
  outputDir: string;
  force: boolean;
}

function parseExportArgs(
  args: string[],
): { ok: true; value: ExportArgs } | { ok: false; error: string } {
  const positional: string[] = [];
  let force = false;
  for (const arg of args) {
    if (arg === "--force") {
      force = true;
      continue;
    }
    if (arg.startsWith("--")) {
      return { ok: false, error: `Unrecognized option "${arg}".` };
    }
    positional.push(arg);
  }

  if (positional.length === 0)
    return { ok: false, error: "Missing required <spec>.yaml argument." };
  if (positional.length === 1)
    return { ok: false, error: "Missing required <output-dir> argument." };
  if (positional.length > 2) {
    return { ok: false, error: `Unexpected extra argument "${positional[2]}".` };
  }

  return {
    ok: true,
    value: { specPath: resolve(positional[0]!), outputDir: resolve(positional[1]!), force },
  };
}

async function runExportCommand(args: string[], io: CliIO): Promise<number> {
  if (args.includes("-h") || args.includes("--help")) {
    io.stdout(EXPORT_HELP_TEXT);
    return EXIT_SUCCESS;
  }

  const parsed = parseExportArgs(args);
  if (!parsed.ok) {
    io.stderr(`kampong export: ${parsed.error}\n`);
    io.stderr(EXPORT_HELP_TEXT);
    return EXIT_USAGE_ERROR;
  }
  const { specPath, outputDir, force } = parsed.value;

  let source: string;
  try {
    source = readFileSync(specPath, "utf8");
  } catch (err) {
    io.stderr(`kampong export: could not read spec file at ${specPath}: ${(err as Error).message}`);
    return EXIT_VALIDATION_FAILURE;
  }

  // parseSpec runs the full agentSpecSchema, including
  // envVarPlaceholderSchema's `^\${[A-Za-z_][A-Za-z0-9_]*}$` regex on
  // `model.api_key` (packages/spec/src/schema.ts) -- so a spec carrying a
  // literal secret instead of a `${ENV_VAR}` placeholder fails validation
  // right here, before exportProject ever runs. There is no path from a
  // literal secret to generated output.
  const { success, spec, errors } = parseSpec(source);
  if (!success || !spec) {
    io.stderr(`kampong export: spec validation failed: ${specPath}`);
    for (const e of errors) {
      io.stderr(
        `  ${e.path.join(".") || "(root)"}: ${e.message}${e.line ? ` (line ${e.line})` : ""}`,
      );
    }
    return EXIT_VALIDATION_FAILURE;
  }
  reportSpecWarnings(spec, "export", io);

  let components: Awaited<ReturnType<typeof resolveExportComponents>>;
  try {
    components = await resolveExportComponents(
      specPath,
      requiredComponentRefs(spec),
      explicitComponentRefs(spec),
    );
  } catch (err) {
    io.stderr(`kampong export: ${(err as Error).message}`);
    return EXIT_EXECUTION_FAILURE;
  }

  let result: ReturnType<typeof exportProject>;
  try {
    result = exportProject(spec, outputDir, { force, components });
  } catch (err) {
    if (err instanceof ExportDirectoryNotEmptyError) {
      io.stderr(
        `kampong export: ${outputDir} already exists and is not empty. Pass --force to overwrite it.`,
      );
      return EXIT_EXECUTION_FAILURE;
    }
    if (err instanceof ExportMissingComponentsError) {
      io.stderr(`kampong export: ${err.message}`);
      return EXIT_EXECUTION_FAILURE;
    }
    io.stderr(
      `kampong export: failed to write the exported project to ${outputDir}: ${(err as Error).message}`,
    );
    return EXIT_EXECUTION_FAILURE;
  }

  io.stdout(`Exported "${spec.agent.id}" to ${outputDir} (${result.files.length} files).`);
  io.stdout(`  cd ${outputDir} && npm install && npm start`);
  return EXIT_SUCCESS;
}

// --- lock -----------------------------------------------------------------

const TEMPLATES_HELP_TEXT = `kampong templates [--json]

Lists the templates that ship with kampong: complete specs to copy and edit. Each folder holds an
agent.yaml, a README.md and, for a template that runs offline, its recorded fixtures/.

Options:
  --json      One JSON array of { name, description, path } on stdout
  -h, --help  Show this help`;

function runTemplatesCommand(args: string[], io: CliIO): number {
  if (args.includes("-h") || args.includes("--help")) {
    io.stdout(TEMPLATES_HELP_TEXT);
    return EXIT_SUCCESS;
  }
  const unknown = args.find((a) => a !== "--json");
  if (unknown !== undefined) {
    io.stderr(`kampong templates: unknown argument ${unknown}\n`);
    io.stderr(TEMPLATES_HELP_TEXT);
    return EXIT_USAGE_ERROR;
  }
  const templates = listTemplates();
  if (args.includes("--json")) {
    io.stdout(JSON.stringify(templates));
    return EXIT_SUCCESS;
  }
  if (templates.length === 0) io.stdout("No templates found.");
  const width = Math.max(0, ...templates.map((t) => t.name.length));
  for (const t of templates) {
    io.stdout(`${t.name.padEnd(width)}  [${t.level}] ${t.description}`);
    io.stdout(`${" ".repeat(width)}  ${t.path}`);
  }
  return EXIT_SUCCESS;
}

const QUESTIONS_HELP_TEXT = `kampong questions [--url <base>] [--json]

Lists the model steps of a running \`kampong dev\` or \`kampong serve\` that are waiting for an answer
(\`model.provider: ask\`): the run id, the instructions and the prompt. Answer one with \`kampong answer\`.

Options:
  --url <base>  The running server (default: http://127.0.0.1:4310, where \`kampong dev\` listens)
  --json        The server's list as one JSON array on stdout
  -h, --help    Show this help`;

const ANSWER_HELP_TEXT = `kampong answer <run-id> [--text <answer>] [--url <base>]

Answers the model step a run of a running \`kampong dev\` or \`kampong serve\` is waiting on. The answer is
--text, or all of stdin when --text is not given. A structured answer that does not fit its schema is asked
again: run \`kampong questions\` to see what was wrong.

Options:
  --text <answer>  The answer
  --url <base>     The running server (default: http://127.0.0.1:4310)
  -h, --help       Show this help`;

interface PendingQuestionLine {
  runId: string;
  instructions: string;
  prompt: string;
  answerShape?: string;
  problems?: string[];
}

/** Parses `--url`; undefined with an error line written when the arguments are wrong. */
function parseServerArgs(
  command: string,
  args: string[],
  io: CliIO,
  flags: { json?: boolean; text?: boolean },
  help: string,
): { url: string; json: boolean; text?: string; positional: string[] } | undefined {
  let url = "http://127.0.0.1:4310";
  let json = false;
  let text: string | undefined;
  const positional: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === "--url") {
      url = requireValue(args, ++i, "--url").replace(/\/+$/, "");
    } else if (a === "--json" && flags.json) {
      json = true;
    } else if (a === "--text" && flags.text) {
      text = requireValue(args, ++i, "--text");
    } else if (a.startsWith("-")) {
      io.stderr(`kampong ${command}: unknown argument ${a}\n`);
      io.stderr(help);
      return undefined;
    } else {
      positional.push(a);
    }
  }
  return { url, json, ...(text !== undefined && { text }), positional };
}

async function runQuestionsCommand(args: string[], io: CliIO): Promise<number> {
  if (args.includes("-h") || args.includes("--help")) {
    io.stdout(QUESTIONS_HELP_TEXT);
    return EXIT_SUCCESS;
  }
  let parsed;
  try {
    parsed = parseServerArgs("questions", args, io, { json: true }, QUESTIONS_HELP_TEXT);
  } catch (err) {
    io.stderr(`kampong questions: ${(err as Error).message}`);
    return EXIT_USAGE_ERROR;
  }
  if (!parsed) return EXIT_USAGE_ERROR;
  let questions: PendingQuestionLine[];
  try {
    const res = await fetch(`${parsed.url}/api/questions`);
    if (!res.ok) throw new Error(`the server answered ${res.status}`);
    questions = ((await res.json()) as { questions: PendingQuestionLine[] }).questions;
  } catch (err) {
    io.stderr(`kampong questions: could not read ${parsed.url}: ${(err as Error).message}`);
    return EXIT_EXECUTION_FAILURE;
  }
  if (parsed.json) {
    io.stdout(JSON.stringify(questions));
    return EXIT_SUCCESS;
  }
  if (questions.length === 0) io.stdout("Nothing is waiting for an answer.");
  for (const q of questions) {
    io.stdout(`run ${q.runId}`);
    if (q.problems?.length) io.stdout(`  the last answer did not fit: ${q.problems.join("; ")}`);
    io.stdout(`--- instructions ---\n${q.instructions}\n--- prompt ---\n${q.prompt}`);
    if (q.answerShape) io.stdout(`--- answer as JSON of this shape ---\n${q.answerShape}`);
  }
  return EXIT_SUCCESS;
}

async function readAll(stream: NodeJS.ReadableStream): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(Buffer.from(chunk as Buffer | string));
  return Buffer.concat(chunks).toString("utf8");
}

async function runAnswerCommand(args: string[], io: CliIO): Promise<number> {
  if (args.includes("-h") || args.includes("--help")) {
    io.stdout(ANSWER_HELP_TEXT);
    return EXIT_SUCCESS;
  }
  let parsed;
  try {
    parsed = parseServerArgs("answer", args, io, { text: true }, ANSWER_HELP_TEXT);
  } catch (err) {
    io.stderr(`kampong answer: ${(err as Error).message}`);
    return EXIT_USAGE_ERROR;
  }
  if (!parsed) return EXIT_USAGE_ERROR;
  const [runId, ...extra] = parsed.positional;
  if (!runId || extra.length > 0) {
    io.stderr("kampong answer: give exactly one run id.\n");
    io.stderr(ANSWER_HELP_TEXT);
    return EXIT_USAGE_ERROR;
  }
  const answer = (parsed.text ?? (await readAll(io.stdin))).trim();
  if (answer === "") {
    io.stderr("kampong answer: the answer is empty (give --text or pipe it on stdin).");
    return EXIT_USAGE_ERROR;
  }
  try {
    const res = await fetch(`${parsed.url}/api/runs/${encodeURIComponent(runId)}/answer`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ answer }),
    });
    const body = (await res.json()) as { success: boolean; error?: string };
    if (!body.success) {
      io.stderr(`kampong answer: ${body.error ?? `the server answered ${res.status}`}`);
      return EXIT_EXECUTION_FAILURE;
    }
  } catch (err) {
    io.stderr(`kampong answer: could not reach ${parsed.url}: ${(err as Error).message}`);
    return EXIT_EXECUTION_FAILURE;
  }
  io.stdout(`Answered run ${runId}.`);
  return EXIT_SUCCESS;
}

const LOCK_HELP_TEXT = `kampong lock <spec>.yaml [--update]

Pins every component the spec uses (\`action: component\`) to its content digest in
kampong.lock, next to the spec. A run refuses a component that is not pinned, or whose
files no longer match the pin.

Options:
  --update       Accept a changed component: re-pin one whose digest differs from its pin.
                 Without it a changed component is refused and nothing is written.
  --allow-wider-permissions
                 With --update, also accept a component that now may do more than when it was
                 pinned (a new host, env variable, fs mode, exec, or a secret reaching a new host).
                 Without it such an update is refused and the widening is listed.
  -h, --help     Show this help`;

async function runLockCommand(args: string[], io: CliIO): Promise<number> {
  if (args.includes("-h") || args.includes("--help")) {
    io.stdout(LOCK_HELP_TEXT);
    return EXIT_SUCCESS;
  }
  const update = args.includes("--update");
  const allowWiderPermissions = args.includes("--allow-wider-permissions");
  const rest = args.filter((a) => a !== "--update" && a !== "--allow-wider-permissions");
  if (allowWiderPermissions && !update) {
    io.stderr("kampong lock: --allow-wider-permissions only applies together with --update\n");
    io.stderr(LOCK_HELP_TEXT);
    return EXIT_USAGE_ERROR;
  }
  const unknown = rest.find((a) => a.startsWith("-"));
  if (unknown || rest.length !== 1) {
    io.stderr(
      `kampong lock: ${unknown ? `unknown option ${unknown}` : "expected exactly one spec path"}\n`,
    );
    io.stderr(LOCK_HELP_TEXT);
    return EXIT_USAGE_ERROR;
  }
  const specPath = rest[0]!;
  let source: string;
  try {
    source = readFileSync(specPath, "utf8");
  } catch (err) {
    io.stderr(`kampong lock: could not read spec file at ${specPath}: ${(err as Error).message}`);
    return EXIT_VALIDATION_FAILURE;
  }
  const { success, spec, errors } = parseSpec(source);
  if (!success || !spec) {
    io.stderr(`kampong lock: spec validation failed: ${specPath}`);
    for (const e of errors) {
      io.stderr(
        `  ${e.path.join(".") || "(root)"}: ${e.message}${e.line ? ` (line ${e.line})` : ""}`,
      );
    }
    return EXIT_VALIDATION_FAILURE;
  }
  const outcome = await lockComponents(spec, specPath, { update, allowWiderPermissions });
  if (!outcome.ok) {
    io.stderr(`kampong lock: ${outcome.message}`);
    return EXIT_EXECUTION_FAILURE;
  }
  if (outcome.none) {
    io.stdout("No components used by this spec; nothing to pin.");
    return EXIT_SUCCESS;
  }
  const summaryOf = (use: string) => outcome.reviewed.find((r) => r.use === use)?.summary;
  for (const use of outcome.added) io.stdout(`pinned ${use} (${summaryOf(use)})`);
  for (const use of outcome.updated) io.stdout(`updated ${use} (${summaryOf(use)})`);
  for (const use of outcome.unchanged) io.stdout(`unchanged ${use}`);
  io.stdout(`Lockfile: ${lockPathFor(specPath)}`);
  return EXIT_SUCCESS;
}

// --- doctor ---------------------------------------------------------------

const DOCTOR_HELP_TEXT = `kampong doctor <spec>.yaml [--tools replay] [--fixtures <dir>] [--online] [--probe] [--json]

A read-only preflight of everything that would stop \`kampong run\`: each component the spec uses
resolves, is pinned and unchanged, and passes its static check; each environment variable a
model key, connector credential or request field needs is set (names are shown, values never);
with --tools replay, each tool has a recorded fixture (matched by tool name; the request itself\nis not compared).

Options:
  --online       Also open a TCP connection to each host the spec's components and tools may
                 reach, and to the Ollama server. Off by default: nothing leaves the machine.
  --probe        Check each credential is accepted: call the read-only probe op its component
                 declares (Slack auth.test, Gmail getProfile). The credential is sent to the
                 service it is bound to, so this is opt-in. Only components that are pinned and
                 unchanged are probed, and a project's own module code is never run.
  --tools replay Check fixtures as \`kampong run --tools replay\` would use them.
  --fixtures <dir>  Fixture directory (default: "<spec dir>/.kampong/fixtures")
  --json         Print one JSON object: { ok, checks: [{ status, area, message }] }
  -h, --help     Show this help

Exit codes: 0 nothing would stop a run (warnings allowed); 1 the spec failed validation;
2 a check failed; 64 bad arguments.`;

async function runDoctorCommand(
  args: string[],
  io: CliIO,
  testOptions: RunCliTestOptions,
): Promise<number> {
  if (args.includes("-h") || args.includes("--help")) {
    io.stdout(DOCTOR_HELP_TEXT);
    return EXIT_SUCCESS;
  }
  let online = false;
  let probe = false;
  let json = false;
  let toolsMode: "live" | "record" | "replay" = "live";
  let fixturesDir: string | undefined;
  const positional: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--online") online = true;
    else if (arg === "--probe") probe = true;
    else if (arg === "--json") json = true;
    else if (arg === "--tools") {
      const value = args[++i];
      if (value !== "live" && value !== "record" && value !== "replay") {
        io.stderr(`kampong doctor: --tools expects live, record or replay\n${DOCTOR_HELP_TEXT}`);
        return EXIT_USAGE_ERROR;
      }
      toolsMode = value;
    } else if (arg === "--fixtures") {
      fixturesDir = args[++i];
      if (!fixturesDir || fixturesDir.startsWith("-")) {
        io.stderr(`kampong doctor: --fixtures expects a directory\n${DOCTOR_HELP_TEXT}`);
        return EXIT_USAGE_ERROR;
      }
    } else if (arg.startsWith("-")) {
      io.stderr(`kampong doctor: unknown option ${arg}\n${DOCTOR_HELP_TEXT}`);
      return EXIT_USAGE_ERROR;
    } else positional.push(arg);
  }
  if (positional.length !== 1) {
    io.stderr(`kampong doctor: expected exactly one spec path\n${DOCTOR_HELP_TEXT}`);
    return EXIT_USAGE_ERROR;
  }
  const specPath = positional[0]!;
  let source: string;
  try {
    source = readFileSync(specPath, "utf8");
  } catch (err) {
    io.stderr(`kampong doctor: could not read spec file at ${specPath}: ${(err as Error).message}`);
    return EXIT_VALIDATION_FAILURE;
  }
  await useSavedSecrets(specPath, testOptions.env ?? process.env);
  const { success, spec, errors } = parseSpec(source);
  if (!success || !spec) {
    io.stderr(`kampong doctor: spec validation failed: ${specPath}`);
    for (const e of errors) {
      io.stderr(
        `  ${e.path.join(".") || "(root)"}: ${e.message}${e.line ? ` (line ${e.line})` : ""}`,
      );
    }
    return EXIT_VALIDATION_FAILURE;
  }
  const checks = await runDoctor(spec, specPath, {
    env: testOptions.env ?? process.env,
    online,
    probe,
    probeFetch: testOptions.probeFetch,
    toolsMode,
    fixturesDir,
    connect: testOptions.connect,
  });
  const ok = !checks.some((c) => c.status === "fail");
  if (json) {
    io.stdout(JSON.stringify({ ok, checks }));
  } else {
    const label = { pass: "ok  ", warn: "warn", fail: "FAIL" } as const;
    for (const c of checks) io.stdout(`${label[c.status]} ${c.message}`);
    const failed = checks.filter((c) => c.status === "fail").length;
    io.stdout(ok ? "Nothing would stop a run." : `${failed} problem(s) would stop a run.`);
  }
  return ok ? EXIT_SUCCESS : EXIT_EXECUTION_FAILURE;
}

// --- entry point ----------------------------------------------------------

function isMainModule(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  // `npm install` links the bin to this file, so argv[1] is usually a symlink while import.meta.url is the
  // resolved path; compare real paths or a linked/global `kampong` silently does nothing.
  try {
    return import.meta.url === pathToFileURL(realpathSync(entry)).href;
  } catch {
    return import.meta.url === pathToFileURL(entry).href;
  }
}

if (isMainModule()) {
  runCli(process.argv.slice(2))
    .then((code) => {
      process.exitCode = code;
    })
    .catch((err: unknown) => {
      process.stderr.write(
        `kampong: unexpected error: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`,
      );
      process.exitCode = EXIT_EXECUTION_FAILURE;
    });
}
