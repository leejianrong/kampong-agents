import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import Fastify, { type FastifyInstance, type FastifyReply } from "fastify";
import { parseSpec, type AgentSpec, type SpecError } from "@kampong/spec";
import {
  isApproveAction,
  isRejectAction,
  parseSlackInteractionPayload,
  postInteractionUpdate,
  verifySlackSignature,
  recoverSlackRawBody,
  handleWebhookRequest,
  type RunEvent,
  type RunState,
} from "@kampong/engine";
import { componentDispatcherFor } from "./components.js";
import { SCHEDULE_JOB_NAME, type ServeRunnersHandle } from "./serve-runner.js";
import {
  DEFAULT_SYNC_TIMEOUT_MS,
  RunManager,
  syncAnswer,
  type RunManagerOptions,
} from "./run-manager.js";

// KAN-1431 (ADR-0021/ADR-0022): the server behind `kampong serve <spec>` -- the
// laptop/self-host path for a *live*, triggerable workflow. Unlike `kampong
// run` (execute once and exit) this stays running and starts a run per incoming
// webhook POST; unlike `kampong dev` it serves no canvas, no file watcher, no
// spec-CRUD -- just the trigger ingress and the run status/approval routes. The
// exact same engine + spec + connectors as every other mode; the only thing new
// is the persistent HTTP listener. Connector `${ENV}` tokens resolve from this
// process's environment (KAN-1430), so deploying is "run this with the tokens
// set" -- see the exporter's Dockerfile for the container form of that.
//
// Execution is on-demand (ADR-0022): a webhook event drives one run on this
// shared process; there is no always-on per-workflow worker.

export class ServeSpecInvalidError extends Error {
  constructor(public readonly errors: SpecError[]) {
    super(
      `The spec could not be parsed into a runnable AgentSpec:\n` +
        errors.map((e) => `  - ${e.path.join(".")}: ${e.message}`).join("\n"),
    );
    this.name = "ServeSpecInvalidError";
  }
}

export interface CreateServeServerOptions {
  specPath: string;
  /** Test seam forwarded to RunManager (fake model / fixtures). Production omits it. */
  run?: RunManagerOptions;
  /**
   * The runners started for this spec's recurring jobs (`startServeRunners`), looked up per request
   * because they start after the server is built. `POST /schedule/run-now` needs them.
   */
  getRunners?: () => ServeRunnersHandle | undefined;
  /** Test seam: the clock (ms) a webhook's timestamp window is measured against. Production omits it. */
  now?: () => number;
}

/** A request as the body parsers above leave it: the bytes that arrived, for signature checks. */
interface RawBodyRequest {
  rawBody?: Buffer;
}

export interface ServeRuntime {
  app: FastifyInstance;
  spec: AgentSpec;
  runManager: RunManager;
}

// The answer to resolving an approval: a key with no record is 404, a spec that changed or a record another
// caller already claimed is 409 (the run did not resume), anything else is the resumed run's state.
function approvalReply(reply: FastifyReply, id: string, state: RunState) {
  if (state.errorCode === "approval_not_found") {
    return reply.code(404).send({ success: false, error: state.error, state });
  }
  if (state.errorCode === "spec_changed" || state.errorCode === "already_resolved") {
    return reply.code(409).send({ success: false, error: state.error, state });
  }
  return { success: true, id, state };
}

export function createServeServer(options: CreateServeServerOptions): FastifyInstance {
  return createServeRuntime(options).app;
}

/** The server plus what `kampong serve` needs to attach the scheduler to the same RunManager. */
/** A 400 for a body that cannot be read, in a sentence the sender can act on (KAM-316). */
function badBody(message: string): Error & { statusCode: number; kampongBody: true } {
  return Object.assign(new Error(message), { statusCode: 400, kampongBody: true as const });
}

/** Where to poll a run: this server's own address as the sender reached it. */
function runUrl(request: { protocol: string; headers: { host?: string } }, id: string): string {
  const host = request.headers.host;
  return host ? `${request.protocol}://${host}/runs/${id}` : `/runs/${id}`;
}

export function createServeRuntime({
  specPath,
  run,
  getRunners,
  now,
}: CreateServeServerOptions): ServeRuntime {
  const source = readFileSync(specPath, "utf8");
  const parsed = parseSpec(source);
  if (!parsed.success || !parsed.spec) {
    throw new ServeSpecInvalidError(parsed.errors);
  }
  const spec = parsed.spec as AgentSpec;

  // The trigger field is validated by the schema (only "webhook" today), so an
  // unsupported trigger already failed `parseSpec` above. A spec with no
  // trigger still serves -- the webhook is exposed regardless; the trigger
  // field documents intent, it isn't required to serve.

  const app = Fastify({ logger: false });
  // The same envelope as every other answer here, for a body that could not be read.
  app.setErrorHandler((error, _request, reply) => {
    if ((error as { kampongBody?: boolean }).kampongBody) {
      return reply.code(400).send({ success: false, error: (error as Error).message });
    }
    return reply.send(error);
  });
  // KAN-1432 (ADR-0021 Slice D): headless -- no canvas is ever attached to
  // `kampong serve` -- so every approval pause here should try to notify
  // Slack when the spec configures a target, unlike `kampong dev`'s canvas
  // server (server.ts), which never sets this.
  // KAN-1854 (ADR-0042): approvals are persisted to `.kampong/state.db` next to the spec (as `kampong run`
  // puts its store), so a restarted `kampong serve` can still resolve one by key.
  const runManager = new RunManager({
    persistApprovals: true,
    spec,
    statePath: join(dirname(specPath), ".kampong", "state.db"),
    ...run,
    components: run?.components ?? componentDispatcherFor(specPath),
    notifyApprovalsViaSlack: true,
  });
  const slackFetchImpl = run?.slackFetchImpl;
  const env = run?.env ?? process.env;

  // Every body arrives as a Buffer first, kept as `request.rawBody`: an HMAC signature is over the exact bytes
  // the sender signed, so verification (KAN-1848) must never see a parsed-and-reserialised body. JSON is
  // parsed from that text (as Fastify's own parser would, including refusing an empty body); any other content
  // type -- so `curl -d "..."` (urlencoded) and text/plain both work -- is passed on as a string.
  app.addContentTypeParser("application/json", { parseAs: "buffer" }, (req, body, done) => {
    (req as RawBodyRequest).rawBody = body as Buffer;
    const text = (body as Buffer).toString("utf8");
    if (text === "") {
      return done(
        badBody(
          "The request says it is JSON but has no body, so no run started. Send a body, or leave out the content type.",
        ),
        undefined,
      );
    }
    try {
      // A "__proto__" key is dropped, as Fastify's default JSON parser does.
      done(
        null,
        JSON.parse(text, (key, value) => (key === "__proto__" ? undefined : value)),
      );
    } catch (parseError) {
      // The parser's own text ("Expected property name or } in JSON at position 1") means little to a sender.
      const at = /position (\d+)/.exec((parseError as Error).message)?.[1];
      done(
        badBody(
          `The request body is not valid JSON, so no run started. Check it for a missing quote, comma or bracket${at ? ` near character ${at}` : ""}.`,
        ),
        undefined,
      );
    }
  });
  app.addContentTypeParser("*", { parseAs: "buffer" }, (req, body, done) => {
    (req as RawBodyRequest).rawBody = body as Buffer;
    done(null, (body as Buffer).toString("utf8"));
  });

  // POST /webhook -- the trigger. The request body becomes the run input (raw
  // string as-is; a JSON body is passed through as its JSON text). Returns the
  // run id immediately (on-demand execution, ADR-0022); the caller polls
  // /runs/:id or streams /runs/:id/events and resolves approvals via
  // /runs/:id/approve (Slack-button approval is a later slice).
  app.post("/webhook", async (request, reply) => {
    const trigger = spec.agent.trigger?.type === "webhook" ? spec.agent.trigger : undefined;
    // Authenticate first (KAN-1848, ADR-0047), then `when` and `map`: nothing below runs, answers or
    // waits for a caller that has not passed, whichever respond mode the trigger uses.
    const decision = await handleWebhookRequest(
      trigger,
      { headers: request.headers, rawBody: (request as RawBodyRequest).rawBody ?? "" },
      { env, ...(now && { now }) },
    );
    if (decision.action === "reject" || decision.action === "respond") {
      return reply.code(decision.status).send(decision.body);
    }
    if (decision.action === "error") return reply.code(decision.status).send(decision.body);
    if (decision.action === "ignore") {
      runManager.recordIgnored(decision.reason);
      return reply.code(200).send({ success: true, ignored: true, reason: decision.reason });
    }
    const input = typeof request.body === "string" ? request.body : JSON.stringify(request.body);
    const { id, state } = await runManager.start(spec, input, {
      headers: decision.trigger.headers,
      ...(decision.trigger.fields && { fields: decision.trigger.fields }),
    });
    // `respond: sync` holds the request until the run settles or the timeout passes (KAM-109).
    if (trigger?.respond === "sync") {
      const settled = await runManager.settle(id, trigger.timeout_ms ?? DEFAULT_SYNC_TIMEOUT_MS);
      const answer = syncAnswer(id, settled ?? state);
      return reply.code(answer.code).send(answer.body);
    }
    return reply.code(201).send({ success: true, id, state, url: runUrl(request, id) });
  });

  // GET /triggers/ignored -- the requests `when` accepted but did not run (the latest 100): recorded as
  // ignored, never as runs.
  app.get("/triggers/ignored", async () => ({ success: true, ignored: runManager.listIgnored() }));

  // POST /schedule/run-now -- KAN-1856: start the schedule's run immediately, outside the clock. It takes
  // the same overlap lock a scheduled tick takes. 404: the spec has no schedule trigger. 409: a run is
  // already in progress (a scheduled tick or an earlier run-now), whatever the overlap policy; a manual
  // run is refused rather than queued. 503: the scheduler is not running in this process.
  app.post("/schedule/run-now", async (_request, reply) => {
    if (spec.agent.trigger?.type !== "schedule") {
      return reply
        .code(404)
        .send({ success: false, error: "This spec has no schedule trigger to run now." });
    }
    const runners = getRunners?.();
    if (!runners) {
      return reply.code(503).send({ success: false, error: "The scheduler is not running." });
    }
    const result = await runners.runNow(SCHEDULE_JOB_NAME);
    if (result.status === "busy") {
      return reply
        .code(409)
        .send({ success: false, error: "A scheduled run is already in progress." });
    }
    if (result.status === "unknown_job") {
      return reply.code(503).send({ success: false, error: "The scheduler is not running." });
    }
    return reply.code(201).send({ success: true, id: result.id, state: result.state });
  });

  app.get<{ Params: { id: string } }>("/runs/:id", async (request, reply) => {
    const run = runManager.get(request.params.id);
    if (!run) {
      return reply
        .code(404)
        .send({ success: false, error: `Unknown run id "${request.params.id}".` });
    }
    const outcome = runManager.outcomeOf(request.params.id);
    // `success` says whether the run did its job, not whether the request was understood: a run that failed, or
    // whose every item failed, is not a success (KAM-316).
    const failed = run.getState().status === "failed" || outcome?.kind === "failed";
    return {
      success: !failed,
      state: run.getState(),
      ...(outcome && { outcome: outcome.text }),
    };
  });

  // GET /runs -- KAM-309: the latest runs this process started, newest first, each with its outcome in words. It is
  // how a failed run is found without keeping its id; it forgets on restart (stored runs are V13).
  app.get("/runs", async () => ({ success: true, runs: runManager.listRuns() }));

  app.post<{ Params: { id: string }; Body: { approved?: boolean; reason?: string } }>(
    "/runs/:id/approve",
    async (request, reply) => {
      const { approved, reason } = request.body ?? {};
      if (typeof approved !== "boolean") {
        return reply
          .code(400)
          .send({ success: false, error: "`approved` (a boolean) is required." });
      }
      try {
        // The id of a run this process owns, or (KAN-1854) a persisted approval's key.
        const resolved = await runManager.resolveApproval(request.params.id, approved, reason);
        if (resolved === undefined) {
          return reply
            .code(404)
            .send({ success: false, error: `Unknown run id "${request.params.id}".` });
        }
        return approvalReply(reply, resolved.id, resolved.state);
      } catch (err) {
        return reply.code(409).send({ success: false, error: (err as Error).message });
      }
    },
  );

  // ADR-0069: the `ask` model steps waiting for an answer, and the way to answer one. The same paths as
  // `kampong dev` (under /api), so `kampong questions` and `kampong answer` work against either.
  app.get("/api/questions", async () => ({ success: true, questions: runManager.listQuestions() }));
  app.post<{ Params: { id: string }; Body: { answer?: unknown } }>(
    "/api/runs/:id/answer",
    async (request, reply) => {
      const text = request.body?.answer;
      if (typeof text !== "string" || text.trim() === "") {
        return reply
          .code(400)
          .send({ success: false, error: "answer must be a non-empty string." });
      }
      if (!runManager.answer(request.params.id, text)) {
        return reply
          .code(409)
          .send({ success: false, error: "That run has no question waiting for an answer." });
      }
      return { success: true };
    },
  );

  // GET /approvals -- the approvals waiting in the store, including ones paused by an earlier process.
  app.get("/approvals", async () => ({
    success: true,
    approvals: await runManager.listPendingApprovals(),
  }));

  // POST /approvals/:key/approve -- resolve a persisted approval by its correlation key (KAN-1854). Works
  // after a restart: the run continues from the paused step. 404: no such key (resolved, expired or never
  // existed). 409: the spec changed since the pause, or another caller already resolved it.
  app.post<{ Params: { key: string }; Body: { approved?: boolean; reason?: string } }>(
    "/approvals/:key/approve",
    async (request, reply) => {
      const { approved, reason } = request.body ?? {};
      if (typeof approved !== "boolean") {
        return reply
          .code(400)
          .send({ success: false, error: "`approved` (a boolean) is required." });
      }
      try {
        const resolved = await runManager.resolveApproval(request.params.key, approved, reason);
        if (resolved === undefined) {
          return reply.code(404).send({
            success: false,
            error: `No pending approval with key "${request.params.key}".`,
          });
        }
        return approvalReply(reply, resolved.id, resolved.state);
      } catch (err) {
        return reply.code(409).send({ success: false, error: (err as Error).message });
      }
    },
  );

  app.get<{ Params: { id: string } }>("/runs/:id/events", (request, reply) => {
    const run = runManager.get(request.params.id);
    if (!run) {
      reply.code(404).send({ success: false, error: `Unknown run id "${request.params.id}".` });
      return;
    }
    reply.hijack();
    reply.raw.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
    });
    reply.raw.write(`data: ${JSON.stringify({ type: "state", state: run.getState() })}\n\n`);
    const onEvent = (event: RunEvent) => {
      reply.raw.write(
        `data: ${JSON.stringify({ type: "event", event, state: run.getState() })}\n\n`,
      );
    };
    run.on("event", onEvent);
    request.raw.on("close", () => run.off("event", onEvent));
  });

  // POST /slack/interactions -- KAN-1432 (ADR-0021 Slice D): Slack's
  // interactivity callback for the Approve/Reject buttons posted above.
  // The request body arrives as the raw `application/x-www-form-urlencoded`
  // string via the catch-all content-type parser registered above, which is
  // exactly what signature verification needs (the *exact* bytes Slack
  // signed, before any parsing). SLACK_SIGNING_SECRET is a fixed, well-known
  // env var name (not a spec-level `${ENV}` reference, unlike
  // approval_notifier.token) -- the whole deployed process has one Slack app,
  // one signing secret, regardless of which spec it's serving.
  app.post("/slack/interactions", async (request, reply) => {
    const signingSecret = env.SLACK_SIGNING_SECRET;
    const timestamp = request.headers["x-slack-request-timestamp"];
    const signature = request.headers["x-slack-signature"];
    // A relay that re-sent the click as JSON is rebuilt into the bytes Slack signed (and still verified).
    const rawBody = recoverSlackRawBody(request.body);

    if (
      !signingSecret ||
      typeof timestamp !== "string" ||
      typeof signature !== "string" ||
      !verifySlackSignature({ signingSecret, timestamp, rawBody, signature })
    ) {
      // Fails closed: a missing SLACK_SIGNING_SECRET is a configuration
      // error, not "trust anything" -- an unverified interaction must never
      // be allowed to resolve a run.
      return reply.code(401).send({ success: false, error: "Invalid Slack request signature." });
    }

    const interaction = parseSlackInteractionPayload(rawBody);
    if (!interaction) {
      return reply.code(400).send({ success: false, error: "Unrecognized interaction payload." });
    }

    const approved = isApproveAction(interaction.actionId);
    if (!approved && !isRejectAction(interaction.actionId)) {
      return reply.code(400).send({ success: false, error: "Unrecognized action." });
    }

    let outcomeText: string;
    try {
      // `runId` is the persisted approval's key when the run persists approvals (so the button still works
      // after a restart), else the run id.
      const resolved = await runManager.resolveApproval(interaction.runId, approved);
      const failure = resolved?.state.errorCode ? resolved.state.error : undefined;
      if (failure) throw new Error(failure);
      outcomeText =
        resolved === undefined
          ? `Run "${interaction.runId}" not found (it may have already finished).`
          : approved
            ? `Approved${interaction.userName ? ` by ${interaction.userName}` : ""}.`
            : `Rejected${interaction.userName ? ` by ${interaction.userName}` : ""}.`;
    } catch (err) {
      // The run had already moved past this approval (e.g. a second click,
      // or the same run resolved through /runs/:id/approve directly) --
      // acknowledge Slack without crashing, and say so in the message.
      outcomeText = `Could not apply this decision: ${(err as Error).message}`;
    }

    await postInteractionUpdate(interaction.responseUrl, outcomeText, slackFetchImpl).catch(
      (err: unknown) => {
        console.error(`Failed to update Slack message for run ${interaction.runId}:`, err);
      },
    );

    return reply.code(200).send();
  });

  app.get("/healthz", async () => ({ status: "ok" }));

  return { app, spec, runManager };
}
