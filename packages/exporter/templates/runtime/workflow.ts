// Vendored from packages/engine/src/workflow.ts as part of a `kampong export`
// -- see docs/adr/0010-exported-runtime-is-vendored-not-retemplated.md. The
// only change from the source file is any type import of the spec, which now comes from
// the local ./spec-types.js rather than "@kampong/spec" (this project has no
// dependency on that package -- ADR-0002). From here on this file is yours: it
// will not be touched again by a future export.
//
import { randomUUID } from "node:crypto";
import { z } from "zod";
import type {
  AgentSpec,
  BodyStep,
  BranchStep,
  ForEachStep,
  StopStep,
  SchemaNode,
  Tool,
  WorkflowStep,
} from "./spec-types.js";
import { evaluateCondition } from "./condition.js";
import { isBelowConfidenceThreshold } from "./guardrail.js";
import { injectedKnowledge, loadKnowledge, withKnowledge } from "./knowledge.js";
import {
  callHttpTool,
  extractField,
  substitutePlaceholders,
  type HttpToolCallOptions,
} from "./http-tool.js";
import { StructuredOutputError, type ModelClient, type StepModelOverrides } from "./model.js";
import type { ModuleFixtureSeam } from "./component.js";
import {
  evaluateCondition as evaluateExpressionCondition,
  evaluateExpression,
  ExpressionError,
  resolveTemplate,
  resolveTemplatesDeep,
  type ExpressionLimits,
} from "./expressions.js";
import { schemaNodeToZod } from "./output-zod.js";
import { applySchemaDefaults, validateAgainstSchema } from "./schema-validate.js";
import { realClock } from "./pacing.js";
import { resolveVars } from "./vars.js";
import { parseEvery } from "./schedule.js";
import type { StateStore } from "./state-store.js";
import {
  approvalStateKey,
  DEFAULT_APPROVAL_TTL_MS,
  specHash,
  storableTrigger,
  type ApprovalPhase,
  type PersistedApproval,
} from "./pending-approval.js";

// The workflow step-sequencer (PLAN.md Shape S3, SLICES.md V2 KAN-1103/1104/
// 1105). Deliberately NOT built on Mastra's own `workflows` module: the
// AgentSpec's workflow is its own small DSL (sequential steps, one
// condition-step type with if/then/else strings) rather than Mastra's
// workflow primitives, and the HITL pause/resume shape this slice needs
// (KAN-1104) is simplest and most testable as our own control flow around a
// Mastra-backed model call, not Mastra's in-flux tool-approval/suspend
// machinery (which is designed for their durable snapshot/resume system,
// not a single local synchronous run). Mastra is still what actually runs
// the model call (model.ts) and could back real tool-calling later.
//
// Implemented as an async generator that `yield`s at every meaningful point
// and `return`s once the run reaches a terminal state; `yield` doubles as
// the front-end-agnostic pause point KAN-1104 asks for -- whoever drives
// the generator (run.ts's `AgentRun`) decides what "pending approval" means
// for its front end (a browser modal here; CLI stdin, out of scope until
// V3, would drive the exact same generator).

/** Why resolving a persisted approval by key failed, so a server can answer 404 or 409 without reading prose. */
export type ApprovalFailureCode = "approval_not_found" | "spec_changed" | "already_resolved";

export interface ApprovalDecision {
  approved: boolean;
  reason?: string;
}

export type RunEvent =
  | {
      type: "step_started";
      step: string;
      // KAM-304: inside a foreach, the item the step runs on when it is a short plain value, so a run log can say
      // "Look up the price · MSFT" for a step that passed as it does for one that failed.
      itemLabel?: string;
    }
  | { type: "step_completed"; step: string; output: unknown; confidence?: number }
  | {
      type: "awaiting_approval";
      step: string;
      // "approval" is a first-class approval step (KAN-1429); "tool" and
      // "guardrail" are the pre-existing implicit pauses (a requires_approval
      // tool, and a confidence-guardrail / request_human_approval branch).
      kind: "tool" | "guardrail" | "approval";
      reason: string;
      toolName?: string;
      // The correlation key of the persisted record (KAN-1854); set only when the run persists approvals.
      key?: string;
    }
  | {
      type: "completed";
      output: Record<string, unknown>;
      // Set when a `validate` step with `on_fail: skip` or a `dedupe` step ended the run early (KAN-1860):
      // the run is a success, but the rest of the workflow did not run.
      skipped?: { step: string; reason: string };
    }
  | { type: "rejected"; step: string; reason: string }
  | { type: "failed"; step?: string; error: string; code?: ApprovalFailureCode };

/**
 * What started the run, as a webhook delivers it. Expressions in a version 1.1 spec read it as `trigger`
 * (KAN-1841): the body's fields at the top level (`trigger.alerts[0].id`), the whole body as `trigger.body`,
 * and the request headers as `trigger.headers`. Without one, the run input is the body: parsed as JSON if it
 * is JSON, kept as text if not.
 */
export interface RunTrigger {
  headers?: Record<string, string>;
  body?: unknown;
  /**
   * The fields `trigger.*` exposes at the top level instead of the body's own: what the webhook's `map` built
   * (KAN-1848). `trigger.headers` and `trigger.body` stay the request's.
   */
  fields?: Record<string, unknown>;
}

export interface EngineDeps {
  model: ModelClient;
  /** What started the run; see RunTrigger. */
  trigger?: RunTrigger;
  /** Values for the spec's `vars`, by name, that win over their defaults (`kampong run --var`). */
  vars?: Record<string, unknown>;
  /** Overrides the evaluator's time, depth and size limits; the defaults are set for untrusted specs. */
  expressionLimits?: Partial<ExpressionLimits>;
  fetchImpl?: HttpToolCallOptions["fetchImpl"];
  /** Record or replay module component ops at the `invoke(op)` boundary (KAN-1833, ADR-0034). */
  moduleFixtures?: ModuleFixtureSeam;
  /** Resolves connector `${ENV}` tokens (KAN-1430). Defaults to `process.env`. */
  env?: NodeJS.ProcessEnv;
  /** Tool call pacing and retry delays (KAN-1846); real timers by default, injectable for replay and tests. */
  pacer?: HttpToolCallOptions["pacer"];
  clock?: HttpToolCallOptions["clock"];
  /** Runs `action: component` tools (KAN-1884); without one, a component tool fails visibly. */
  components?: ComponentDispatcher;
  /**
   * The durable store a `dedupe` step remembers keys in (KAN-1860, ADR-0028). The caller owns it and
   * closes it. A run with a dedupe step and neither this nor `openState` fails at that step.
   */
  state?: StateStore;
  /**
   * Opens the store when the first `dedupe` step is reached, so a workflow without one never touches it.
   * The run closes a store it opened itself, when it ends. Ignored when `state` is set.
   */
  openState?: () => Promise<StateStore>;
  /**
   * Write a record to the store whenever the run pauses for approval (KAN-1854, ADR-0042), so any process
   * with the same store can resolve it by key. Needs `state` or `openState`; without one the pause fails
   * the run visibly rather than pausing in memory only. Off by default.
   */
  persistApprovals?: boolean;
  /** How long a persisted approval stays resolvable. Default 7 days. */
  approvalTtlMs?: number;
  /** Clock for the record's timestamps; defaults to Date.now. */
  now?: () => number;
}

/** Resolve a persisted pending approval by its key, in whatever process holds the store. */
export interface ResumeRequest {
  key: string;
  decision: ApprovalDecision;
}

export type ComponentTool = Extract<Tool, { action: "component" }>;

/**
 * The legacy Slack and Gmail tool kinds expressed as calls to the first-party components (KAN-1886).
 * Both kinds stay valid in a spec; this is how they run when a component dispatcher is available.
 * `use` for these is pinned to the version that ships with kampong, not to a lockfile entry.
 */
export function desugarLegacyTool(tool: Tool): ComponentTool | undefined {
  const shared = {
    name: tool.name,
    action: "component" as const,
    ...(tool.requires_approval !== undefined && { requires_approval: tool.requires_approval }),
    ...(tool.extract !== undefined && { extract: tool.extract }),
  };
  if (tool.action === "slack_post_message") {
    return {
      ...shared,
      use: "kampong/slack@1.0.0",
      op: "post_message",
      with: { channel: tool.channel, text: tool.text },
      secrets: { token: tool.token },
    };
  }
  if (tool.action === "gmail_send") {
    return {
      ...shared,
      use: "kampong/gmail@1.0.0",
      op: "send",
      with: { to: tool.to, subject: tool.subject, body: tool.body },
      secrets: { token: tool.token },
    };
  }
  return undefined;
}

/** What a component call needs from the engine at run time. */
export type ComponentRuntime = Pick<
  EngineDeps,
  "env" | "fetchImpl" | "pacer" | "clock" | "moduleFixtures"
> & {
  /** The name the record/replay layer files this call under (the legacy tool's own name). */
  toolName?: string;
};

export interface PreparedComponentCall {
  /** The op's effect decides this unless the spec set `requires_approval`. */
  requiresApproval: boolean;
  run(input: Record<string, unknown>, runtime: ComponentRuntime): Promise<unknown>;
}

/**
 * The seam between the workflow and the component machinery (component.ts, component-registry.ts), so
 * the workflow, which is vendored into exports, does not depend on them. `prepare` resolves the
 * component (and fails if it cannot) before any approval is asked for.
 */
export interface ComponentDispatcher {
  /**
   * `legacy` marks a Slack or Gmail tool desugared onto its first-party component: it runs without a
   * lockfile pin and never reads the lockfile, as it did before components existed.
   */
  prepare(tool: ComponentTool, options?: { legacy?: boolean }): Promise<PreparedComponentCall>;
}

const EXECUTE_TOOL_PATTERN = /^execute_tool\(([A-Za-z0-9_]+)\)$/;
const REQUEST_HUMAN_APPROVAL = "request_human_approval";

// KAN-1429 (ADR-0021): `{{ step.field }}` / `{{ input }}` data references
// resolve in an action step's query, a tool step's fields, and an approval
// step's message, via the shared substitutePlaceholders resolver (KAN-1430
// unified it to handle both `{{ ... }}` and the original `{...}` form). The
// lookup keys are buildToolParams' flat map (`input` plus namespaced
// `step.field` scalars); an unknown key is left as-is rather than guessed.

const structuredStepSchema = z.object({
  result: z.record(z.string(), z.unknown()),
  confidence: z.number().min(0).max(1),
});

export async function* runWorkflow(
  spec: AgentSpec,
  deps: EngineDeps,
  input: string,
  resume?: ResumeRequest,
): AsyncGenerator<RunEvent, void, ApprovalDecision | undefined> {
  // A store the run opened itself (`openState`) is closed when the run ends, however it ends.
  const state: StateHandle = { store: deps.state, owned: false, claims: [] };
  try {
    if (resume) {
      const record = yield* claimPersistedApproval(spec, deps, state, resume);
      if (!record) return;
      yield* settleDedupeClaims(
        runSteps(spec, { ...deps, trigger: record.trigger }, record.input, state, {
          record,
          decision: resume.decision,
          used: false,
        }),
        state,
      );
    } else {
      yield* settleDedupeClaims(runSteps(spec, deps, input, state), state);
    }
  } finally {
    if (state.owned && state.store) await state.store.close();
  }
}

interface StateHandle {
  store: StateStore | undefined;
  owned: boolean;
  /** The dedupe keys this run has claimed and not yet settled (KAM-151). */
  claims: DedupeClaim[];
}

// KAM-151 (ADR-0041): a dedupe claim is an open/close lifecycle, not a one-shot. The step claims its key as
// `open` for a short time (a crashed process must not hold a key for the whole ttl). When the run ends
// successfully (completed, or skipped: there was nothing to do) the claim becomes `done` for the full ttl;
// when it fails or is rejected, or the run is abandoned, the key is released so a retry is not swallowed. A
// run paused on a persisted approval counts as successful so far: its record survives a restart, and the
// key stays held for the ttl. Inside a foreach the same lifecycle applies to each item.
interface DedupeClaim {
  key: string;
  ttlMs: number;
}

/** How long an unsettled claim holds its key: a run that dies mid-way frees it after this. */
export const DEDUPE_OPEN_TTL_MS = 15 * 60_000;

async function settleClaims(
  store: StateStore | undefined,
  claims: DedupeClaim[],
  succeeded: boolean,
): Promise<void> {
  const settling = claims.splice(0);
  if (!store) return;
  for (const { key, ttlMs } of settling) {
    try {
      if (succeeded) await store.put(key, { at: Date.now(), state: "done" }, { ttlMs });
      else await store.delete(key);
    } catch {
      // Settling must not replace the run's own outcome; an unsettled key expires with its open ttl.
    }
  }
}

// Passes every event (and the decisions sent back) through, settling the run's claims when it ends.
async function* settleDedupeClaims(
  inner: AsyncGenerator<RunEvent, void, ApprovalDecision | undefined>,
  state: StateHandle,
): AsyncGenerator<RunEvent, void, ApprovalDecision | undefined> {
  try {
    let next = await inner.next(undefined);
    while (!next.done) {
      const event = next.value;
      if (event.type === "completed") await settleClaims(state.store, state.claims, true);
      else if (event.type === "failed" || event.type === "rejected") {
        await settleClaims(state.store, state.claims, false);
      } else if (event.type === "awaiting_approval" && event.key !== undefined) {
        await settleClaims(state.store, state.claims, true);
      }
      const sent = yield event;
      next = await inner.next(sent);
    }
  } finally {
    // Abandoned or thrown part-way: whatever is still open is released.
    await inner.return(undefined);
    await settleClaims(state.store, state.claims, false);
  }
}

type PauseFn = (
  event: Omit<Extract<RunEvent, { type: "awaiting_approval" }>, "type" | "key">,
  phase: ApprovalPhase,
) => AsyncGenerator<RunEvent, ApprovalDecision | undefined | null, ApprovalDecision | undefined>;

interface ResumeContext {
  record: PersistedApproval;
  decision: ApprovalDecision;
  /** Set once the paused step's gate has taken the stored decision; later gates ask a human again. */
  used: boolean;
}

// Runs `fn` against the store. A store the run already holds (a caller's, or one a dedupe step opened) is
// used as is; otherwise one is opened for just this call and closed after, so a run paused for days does not
// hold a database handle.
async function withStore<T>(
  deps: EngineDeps,
  state: StateHandle,
  fn: (store: StateStore) => Promise<T>,
): Promise<T> {
  if (state.store) return fn(state.store);
  if (!deps.openState) {
    throw new Error(
      "persisting approvals needs a state store (ADR-0028), but none was provided to this run",
    );
  }
  const store = await deps.openState();
  try {
    return await fn(store);
  } finally {
    await store.close();
  }
}

// Loads the record for `resume.key`, checks it against this spec and claims it. The claim is a delete,
// which succeeds for exactly one of any number of callers in any process, so a double approve resumes once.
// A rejection claims the record too and ends the run as rejected without running anything. A spec that
// differs from the one that paused is refused before the claim, so the record survives for a later retry.
// Returns the record to continue from, or undefined after yielding the terminal event.
async function* claimPersistedApproval(
  spec: AgentSpec,
  deps: EngineDeps,
  state: StateHandle,
  resume: ResumeRequest,
): AsyncGenerator<RunEvent, PersistedApproval | undefined, ApprovalDecision | undefined> {
  const storeKey = approvalStateKey(resume.key);
  const approved = resume.decision.approved;
  let record: PersistedApproval | undefined;
  let claimed = false;
  const currentHash = specHash(spec);
  try {
    record = await withStore(deps, state, (store) => store.get<PersistedApproval>(storeKey));
    if (record && (!approved || record.specHash === currentHash)) {
      claimed = await withStore(deps, state, (store) => store.delete(storeKey));
    }
  } catch (err) {
    yield {
      type: "failed",
      error: `Could not resume approval "${resume.key}": ${(err as Error).message}`,
    };
    return undefined;
  }
  if (!record) {
    yield {
      type: "failed",
      error: `No pending approval with key "${resume.key}": it was already resolved, or it expired.`,
      code: "approval_not_found",
    };
    return undefined;
  }
  if (approved && record.specHash !== currentHash) {
    yield {
      type: "failed",
      step: record.step,
      error:
        `The spec changed since approval "${resume.key}" was requested (paused at step "${record.step}" under ` +
        `spec ${record.specHash.slice(0, 12)}, this spec is ${currentHash.slice(0, 12)}). It was not resumed. ` +
        `Restore that spec to approve it, or reject it.`,
      code: "spec_changed",
    };
    return undefined;
  }
  if (!claimed) {
    yield {
      type: "failed",
      error: `Approval "${resume.key}" was already resolved by another caller.`,
      code: "already_resolved",
    };
    return undefined;
  }
  if (!approved) {
    yield {
      type: "rejected",
      step: record.step,
      reason: resume.decision.reason ?? "Approval was rejected.",
    };
    return undefined;
  }
  return record;
}

async function* runSteps(
  spec: AgentSpec,
  deps: EngineDeps,
  input: string,
  state: StateHandle,
  resume?: ResumeContext,
): AsyncGenerator<RunEvent, void, ApprovalDecision | undefined> {
  const stepOutputs: Record<string, unknown> = {};
  let currentPath: PathSegment[] = [];

  // The one place a run waits for a human. On a resumed run the paused step's gate returns the stored
  // decision instead of asking again. Otherwise, when the run persists approvals, it writes the record
  // first, then yields; once the decision is back it claims the record by deleting it, and if that finds
  // nothing, another process resolved the approval already and this run stops rather than act twice.
  // Returns null after yielding `failed`.
  async function* pause(
    event: Omit<Extract<RunEvent, { type: "awaiting_approval" }>, "type" | "key">,
    phase: ApprovalPhase,
  ): AsyncGenerator<RunEvent, ApprovalDecision | undefined | null, ApprovalDecision | undefined> {
    if (
      resume &&
      !resume.used &&
      samePath(resumePath, currentPath) &&
      resume.record.phase === phase
    ) {
      resume.used = true;
      return resume.decision;
    }
    let key: string | undefined;
    if (deps.persistApprovals) {
      key = randomUUID();
      const now = (deps.now ?? Date.now)();
      const ttlMs = deps.approvalTtlMs ?? DEFAULT_APPROVAL_TTL_MS;
      const record: PersistedApproval = {
        key,
        specHash: specHash(spec),
        agentId: spec.agent.id,
        stepIndex: currentPath[0] as number,
        stepPath: currentPath,
        step: event.step,
        phase,
        kind: event.kind,
        reason: event.reason,
        ...(event.toolName !== undefined && { toolName: event.toolName }),
        outputs: stepOutputs,
        input,
        ...(deps.trigger && { trigger: storableTrigger(deps.trigger) }),
        createdAt: now,
        expiresAt: now + ttlMs,
      };
      try {
        await withStore(deps, state, (store) =>
          store.put(approvalStateKey(record.key), record, { ttlMs }),
        );
      } catch (err) {
        yield {
          type: "failed",
          step: event.step,
          error: `Could not persist the pending approval: ${(err as Error).message}`,
        };
        return null;
      }
    }
    const decision = yield { type: "awaiting_approval", ...event, ...(key && { key }) };
    if (key) {
      let claimed: boolean;
      try {
        claimed = await withStore(deps, state, (store) => store.delete(approvalStateKey(key)));
      } catch (err) {
        yield {
          type: "failed",
          step: event.step,
          error: `Could not claim approval "${key}": ${(err as Error).message}`,
        };
        return null;
      }
      if (!claimed) {
        yield {
          type: "failed",
          step: event.step,
          error: `Approval "${key}" was already resolved by another caller, or it expired.`,
          code: "already_resolved",
        };
        return null;
      }
    }
    return decision;
  }
  const guardrails = spec.agent.guardrails;

  // Version 1.1 computes values with expressions over this scope: every earlier step's full output by its
  // name, the trigger, the raw input, and the resolved vars. The reserved names win over a step's.
  let scope: (() => Record<string, unknown>) | undefined;
  if (spec.version === "1.1") {
    const resolved = resolveVars(spec.vars, deps.env ?? process.env, deps.vars);
    if (resolved.errors.length > 0) {
      yield { type: "failed", error: resolved.errors.map((e) => e.message).join("; ") };
      return;
    }
    const trigger = buildTrigger(input, deps.trigger);
    const vars = { ...resolved.values };
    scope = () => ({ ...stepOutputs, trigger, input, vars });
  }
  const expressionContext = scope && { scope, limits: deps.expressionLimits };

  // `knowledge_base` sources with `mode: inject`, loaded once and added to every action step's instructions.
  // An item that cannot be loaded fails the run here, before any step, rather than answering without it.
  let knowledge = "";
  if (injectedKnowledge(spec).length > 0) {
    try {
      knowledge = await loadKnowledge(
        spec,
        deps.fetchImpl ?? ((input, init) => fetch(input, init)),
      );
    } catch (err) {
      yield { type: "failed", error: (err as Error).message };
      return;
    }
  }

  // A resumed run starts with what the paused run had finished, reported as completed steps so a watcher
  // sees the whole trace, and carries on at the paused step.
  if (resume) {
    for (const [name, output] of Object.entries(resume.record.outputs)) {
      stepOutputs[name] = output;
      yield { type: "step_completed", step: name, output };
    }
  }

  // The path of the step being run: its index in the workflow, then, for a step inside a branch arm, the arm
  // ("then", "else", "case:<value>" or "default") and its index in that arm, and so on (ADR-0045). A pause
  // records it, so a resume goes straight back into the nested step.
  type Flow = "done" | "ended";
  const resumePath: PathSegment[] | undefined = resume
    ? (resume.record.stepPath ?? [resume.record.stepIndex])
    : undefined;

  // Runs a step list: the workflow, or an arm of a branch. `resumeAt` is the rest of the resume path, relative to
  // this list, on the way back to the paused step. Returns "ended" once the run has reached a terminal event.
  async function* runList(
    steps: readonly WorkflowStep[],
    base: PathSegment[],
    resumeAt: PathSegment[] | undefined,
  ): AsyncGenerator<RunEvent, Flow, ApprovalDecision | undefined> {
    for (let i = typeof resumeAt?.[0] === "number" ? resumeAt[0] : 0; i < steps.length; i++) {
      const step = steps[i]!;
      const path = [...base, i];
      currentPath = path;
      // Set only for the step the resume path goes through: what is left of it below this step.
      const below = resumeAt !== undefined && i === resumeAt[0] ? resumeAt.slice(1) : undefined;

      // The paused step already ran and its guardrail was approved: do not run it again.
      if (resume && !resume.used && samePath(resumePath, path) && resume.record.phase === "after") {
        resume.used = true;
        continue;
      }

      yield { type: "step_started", step: step.step };

      // KAN-1859 (ADR-0045): a branch picks one nested step list and runs it; a stop ends the run early.
      if (isBranchStep(step)) {
        if (!scope) {
          yield {
            type: "failed",
            step: step.step,
            error: `Step "${step.step}": branch needs version "1.1"`,
          };
          return "ended";
        }
        let segment: string | undefined;
        let arm: readonly WorkflowStep[] | undefined;
        if (below && below.length > 0) {
          // Coming back from a pause inside an arm: the choice was made then, and its output is in `outputs`.
          segment = String(below[0]);
          arm = armBySegment(step, segment);
          if (!arm) {
            yield {
              type: "failed",
              step: step.step,
              error: `Step "${step.step}": the paused arm "${segment}" no longer exists in this branch`,
            };
            return "ended";
          }
        } else {
          try {
            const picked = await selectArm(step, scope(), deps.expressionLimits);
            segment = picked.segment;
            arm = picked.list;
            stepOutputs[step.step] = picked.output;
          } catch (err) {
            yield { type: "failed", step: step.step, error: describeFailure(step.step, err) };
            return "ended";
          }
          yield { type: "step_completed", step: step.step, output: stepOutputs[step.step] };
        }
        if (arm && segment !== undefined) {
          const flow = yield* runList(arm, [...path, segment], below?.slice(1));
          if (flow === "ended") return "ended";
        }
        continue;
      }

      if (isStopStep(step)) {
        let reason: string;
        try {
          if (!scope) throw new Error('stop needs version "1.1"');
          reason =
            step.stop.reason !== undefined
              ? String(await resolveTemplate(step.stop.reason, scope(), deps.expressionLimits))
              : `stopped at step "${step.step}"`;
        } catch (err) {
          yield { type: "failed", step: step.step, error: describeFailure(step.step, err) };
          return "ended";
        }
        const status = step.stop.status ?? "skipped";
        stepOutputs[step.step] = { stopped: true, status, reason };
        yield { type: "step_completed", step: step.step, output: stepOutputs[step.step] };
        yield {
          type: "completed",
          output: stepOutputs,
          ...(status === "skipped" && { skipped: { step: step.step, reason } }),
        };
        return "ended";
      }

      if (isConditionStep(step)) {
        let branch: string;
        try {
          const truth = scope
            ? await evaluateExpressionCondition(step.if, scope(), deps.expressionLimits)
            : evaluateCondition(step.if, stepOutputs);
          branch = truth ? step.then : step.else;
        } catch (err) {
          yield { type: "failed", step: step.step, error: describeFailure(step.step, err) };
          return "ended";
        }

        if (branch === REQUEST_HUMAN_APPROVAL) {
          const decision = yield* pause(
            {
              step: step.step,
              kind: "guardrail",
              reason: `Step "${step.step}" requested human approval.`,
            },
            "before",
          );
          if (decision === null) return "ended";
          if (!decision?.approved) {
            yield {
              type: "rejected",
              step: step.step,
              reason: decision?.reason ?? "Approval was rejected.",
            };
            return "ended";
          }
          stepOutputs[step.step] = { approved: true };
          yield { type: "step_completed", step: step.step, output: stepOutputs[step.step] };
          continue;
        }

        const toolMatch = EXECUTE_TOOL_PATTERN.exec(branch);
        if (toolMatch) {
          const toolName = toolMatch[1]!;
          const tool = spec.agent.tools?.find((t) => t.name === toolName);
          if (!tool) {
            yield {
              type: "failed",
              step: step.step,
              error: `Condition references unknown tool "${toolName}".`,
            };
            return "ended";
          }

          const result = yield* executeTool(
            tool,
            step.step,
            stepOutputs,
            input,
            deps,
            expressionContext,
            pause,
          );
          if (!result) return "ended";
          stepOutputs[step.step] = result.output;
          yield { type: "step_completed", step: step.step, output: result.output };
          continue;
        }

        // V2 only implements the two branch shapes above (execute_tool(...)
        // and request_human_approval); an unrecognized value must fail
        // loudly here rather than silently "succeed" as an opaque annotation
        // -- fail-visibly is a load-bearing project convention (AGENTS.md,
        // ADR-0004), not just a model-call rule.
        yield {
          type: "failed",
          step: step.step,
          error: `Condition step "${step.step}" resolved to an unsupported branch action "${branch}" (expected "execute_tool(<tool_name>)" or "request_human_approval").`,
        };
        return "ended";
      }

      // KAN-1429 (ADR-0021): a tool step -- call a named tool as a normal,
      // always-run step (not gated behind a condition branch). Same
      // approval/param-resolution behavior as the execute_tool(...) branch above.
      if (isToolStep(step)) {
        const tool = spec.agent.tools?.find((t) => t.name === step.tool);
        if (!tool) {
          yield {
            type: "failed",
            step: step.step,
            error: `Tool step "${step.step}" references unknown tool "${step.tool}".`,
          };
          return "ended";
        }
        const result = yield* executeTool(
          tool,
          step.step,
          stepOutputs,
          input,
          deps,
          expressionContext,
          pause,
        );
        if (!result) return "ended";
        stepOutputs[step.step] = result.output;
        yield { type: "step_completed", step: step.step, output: result.output };
        continue;
      }

      // KAN-1429 (ADR-0021): a first-class approval step -- pause for a human,
      // reject stops the run (reusing the approval/resume machinery).
      if (isApprovalStep(step)) {
        let reason: string;
        try {
          reason = step.message
            ? await renderText(step.message, stepOutputs, input, expressionContext)
            : `Step "${step.step}" requires human approval.`;
        } catch (err) {
          yield { type: "failed", step: step.step, error: describeFailure(step.step, err) };
          return "ended";
        }
        const decision = yield* pause({ step: step.step, kind: "approval", reason }, "before");
        if (decision === null) return "ended";
        if (!decision?.approved) {
          yield {
            type: "rejected",
            step: step.step,
            reason: decision?.reason ?? "Approval was rejected.",
          };
          return "ended";
        }
        stepOutputs[step.step] = {
          approved: true,
          ...(decision.reason ? { reason: decision.reason } : {}),
        };
        yield { type: "step_completed", step: step.step, output: stepOutputs[step.step] };
        continue;
      }

      // KAN-1860: transform, validate and dedupe compute over the same scope as a condition (version 1.1).
      if (isDataStep(step)) {
        try {
          if (!scope) throw new Error(`${step.type} needs version "1.1"`);
          const outcome = await runDataStep(step, spec, scope(), deps, state);
          stepOutputs[step.step] = outcome.output;
          yield { type: "step_completed", step: step.step, output: outcome.output };
          if (outcome.skip) {
            yield {
              type: "completed",
              output: stepOutputs,
              skipped: { step: step.step, reason: outcome.skip },
            };
            return "ended";
          }
        } catch (err) {
          // Our own messages (a missing value, a failed assertion) name the step as an expression failure does.
          const error =
            err instanceof ExpressionError
              ? describeFailure(step.step, err)
              : `Step "${step.step}": ${(err as Error).message}`;
          yield { type: "failed", step: step.step, error };
          return "ended";
        }
        continue;
      }

      // KAN-1858 (ADR-0043): a foreach step runs its nested steps once per item.
      if (isForEachStep(step)) {
        const looped = yield* runForEach(step, {
          spec,
          deps,
          state,
          stepOutputs,
          input,
          scope,
          knowledge,
          guardrails,
        });
        if (!looped) return "ended";
        stepOutputs[step.step] = looped;
        yield { type: "step_completed", step: step.step, output: looped };
        continue;
      }

      let stepResult: { output: unknown; confidence?: number };
      try {
        stepResult = await runActionStep(
          step,
          spec,
          deps,
          stepOutputs,
          input,
          expressionContext,
          knowledge,
        );
      } catch (err) {
        yield { type: "failed", step: step.step, error: describeFailure(step.step, err) };
        return "ended";
      }
      stepOutputs[step.step] = stepResult.output;
      yield {
        type: "step_completed",
        step: step.step,
        output: stepResult.output,
        confidence: stepResult.confidence,
      };

      if (step.confidence_gate && guardrails?.confidence_threshold !== undefined) {
        const confidence = stepResult.confidence ?? 1;
        if (isBelowConfidenceThreshold(confidence, guardrails.confidence_threshold)) {
          if (guardrails.fallback_action !== "escalate_to_human") {
            yield {
              type: "failed",
              step: step.step,
              error: `Guardrail breach at step "${step.step}" (confidence ${confidence} < threshold ${guardrails.confidence_threshold}) but fallback_action "${guardrails.fallback_action ?? "(none)"}" isn't supported.`,
            };
            return "ended";
          }
          const decision = yield* pause(
            {
              step: step.step,
              kind: "guardrail",
              reason: `Confidence ${confidence} at step "${step.step}" is below the guardrail threshold ${guardrails.confidence_threshold}.`,
            },
            "after",
          );
          if (decision === null) return "ended";
          if (!decision?.approved) {
            yield {
              type: "rejected",
              step: step.step,
              reason: decision?.reason ?? "Approval was rejected.",
            };
            return "ended";
          }
        }
      }
    }
    return "done";
  }

  const flow = yield* runList(spec.agent.workflow, [], resumePath);
  if (flow === "done") yield { type: "completed", output: stepOutputs };
}

function isConditionStep(step: WorkflowStep): step is Extract<WorkflowStep, { type: "condition" }> {
  return "type" in step && step.type === "condition";
}

function isToolStep(step: WorkflowStep): step is Extract<WorkflowStep, { type: "tool" }> {
  return "type" in step && step.type === "tool";
}

function isApprovalStep(step: WorkflowStep): step is Extract<WorkflowStep, { type: "approval" }> {
  return "type" in step && step.type === "approval";
}

function isForEachStep(step: WorkflowStep): step is ForEachStep {
  return "foreach" in step;
}

function isBranchStep(step: WorkflowStep | BodyStep): step is BranchStep {
  return "branch" in step;
}

function isStopStep(step: WorkflowStep | BodyStep): step is StopStep {
  return "stop" in step;
}

// ---- branch (KAN-1859, ADR-0045) -----------------------------------------------------------------------

/** One step of a pause's path: an index into a step list, or the name of the arm of a branch. */
export type PathSegment = number | string;

const samePath = (a: readonly PathSegment[] | undefined, b: readonly PathSegment[]): boolean =>
  a !== undefined && a.length === b.length && a.every((seg, i) => seg === b[i]);

/** What a `switch` compares against its cases: a scalar, as text (a YAML key is text whatever it looks like). */
function switchText(value: unknown): string {
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }
  throw new Error(
    value === undefined
      ? "switch evaluated to nothing: a name it reads is missing from the data"
      : `switch must evaluate to a string, number or boolean, not ${Array.isArray(value) ? "a list" : value === null ? "null" : "an object"}`,
  );
}

interface PickedArm {
  /** The arm's name in a pause path; undefined when no arm runs. */
  segment: string | undefined;
  list: WorkflowStep[] | undefined;
  /** The branch step's own output: `{ taken }` (and `value` for a switch). */
  output: Record<string, unknown>;
}

/** Decides which arm of a branch runs, from the data as it is before the branch. */
async function selectArm(
  step: BranchStep,
  data: Record<string, unknown>,
  limits: Partial<ExpressionLimits> | undefined,
): Promise<PickedArm> {
  const b = step.branch;
  if ("if" in b) {
    if (await evaluateExpressionCondition(b.if, data, limits)) {
      return { segment: "then", list: b.then, output: { taken: "then" } };
    }
    return b.else
      ? { segment: "else", list: b.else, output: { taken: "else" } }
      : { segment: undefined, list: undefined, output: { taken: "none" } };
  }
  const value = switchText(await evaluateExpression(b.switch, data, limits));
  if (Object.hasOwn(b.cases, value)) {
    return { segment: `case:${value}`, list: b.cases[value]!, output: { taken: value, value } };
  }
  return b.default
    ? { segment: "default", list: b.default, output: { taken: "default", value } }
    : { segment: undefined, list: undefined, output: { taken: "none", value } };
}

/** The arm a pause path names, to go back into it on resume. */
function armBySegment(step: BranchStep, segment: string): WorkflowStep[] | undefined {
  const b = step.branch;
  if ("if" in b) return segment === "then" ? b.then : segment === "else" ? b.else : undefined;
  if (segment === "default") return b.default;
  const key = segment.startsWith("case:") ? segment.slice(5) : undefined;
  return key !== undefined && Object.hasOwn(b.cases, key) ? b.cases[key] : undefined;
}

type DataStep = Extract<WorkflowStep, { type: "transform" | "validate" | "dedupe" | "show" }>;

function isDataStep(step: WorkflowStep): step is DataStep {
  return (
    "type" in step &&
    (step.type === "transform" ||
      step.type === "validate" ||
      step.type === "dedupe" ||
      step.type === "show")
  );
}

// What a dedupe key may be: a scalar, kept as text. A list or an object has no one obvious key.
function keyText(value: unknown): string {
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }
  throw new Error(
    value === undefined
      ? "dedupe key evaluated to nothing: a name it reads is missing from the data"
      : `dedupe key must be a string, number or boolean, not ${Array.isArray(value) ? "a list" : typeof value}`,
  );
}

// Opens the store a dedupe step needs, once, and hands the run ownership of it so it is closed at the end.
async function ensureDedupeStore(deps: EngineDeps, state: StateHandle): Promise<StateStore> {
  if (!state.store) {
    if (!deps.openState) {
      throw new Error(
        "a dedupe step needs a state store (ADR-0028), but none was provided to this run",
      );
    }
    state.store = await deps.openState();
    state.owned = true;
  }
  return state.store;
}

async function runDataStep(
  step: DataStep,
  spec: AgentSpec,
  data: Record<string, unknown>,
  deps: EngineDeps,
  state: StateHandle,
  claims: DedupeClaim[] = state.claims,
): Promise<{ output: unknown; skip?: string }> {
  const limits = deps.expressionLimits;
  if (step.type === "transform") {
    // Every value reads the data as it was before this step, never another value of the same step.
    const out: Record<string, unknown> = {};
    for (const [name, source] of Object.entries(step.set)) {
      const value = await evaluateExpression(source, data, limits);
      if (value === undefined) {
        throw new Error(
          `set.${name} evaluated to nothing: a name it reads is missing from the data [${source.trim().slice(0, 120)}]`,
        );
      }
      out[name] = value;
    }
    return { output: out };
  }

  if (step.type === "validate") {
    if ((step.on_fail as string | undefined) === "branch") {
      throw new Error(
        "on_fail: branch is not supported (use a branch step with the negated assertion and a stop instead, ADR-0045)",
      );
    }
    if (await evaluateExpressionCondition(step.assert, data, limits)) {
      return { output: { passed: true } };
    }
    const reason = step.message
      ? String(await resolveTemplate(step.message, data, limits))
      : `assertion failed: ${step.assert.trim().slice(0, 120)}`;
    if (step.on_fail === "skip") {
      return { output: { passed: false, skipped: true }, skip: reason };
    }
    throw new Error(reason);
  }

  if (step.type === "show") {
    // ADR-0067: the message is the output. Nothing leaves the process.
    const text = String(await resolveTemplate(step.text, data, limits));
    return { output: { message: text, level: step.level ?? "info" } };
  }

  // dedupe: the first run to claim a key within its ttl goes on; every other one ends here.
  const key = keyText(await evaluateExpression(step.once.key, data, limits));
  const ttl = parseEvery(step.once.ttl);
  if (!ttl.ok) throw new Error(`ttl: ${ttl.error}`);
  const store = await ensureDedupeStore(deps, state);
  // Scoped to the workflow and the step, so two workflows (or two dedupe steps) sharing a store do not
  // swallow each other's keys. Renaming the step or the agent id starts a fresh set of keys.
  const stateKey = `dedupe:${spec.agent.id}:${step.step}:${key}`;
  const first = await store.putIfAbsent(
    stateKey,
    { at: Date.now(), state: "open" },
    { ttlMs: Math.min(ttl.value, DEDUPE_OPEN_TTL_MS) },
  );
  if (first) {
    claims.push({ key: stateKey, ttlMs: ttl.value });
    return { output: { duplicate: false, key } };
  }
  const holder = await store.get<{ state?: string }>(stateKey);
  return {
    output: { duplicate: true, key },
    skip:
      holder?.state === "open"
        ? `duplicate key "${key}" is being processed by another run`
        : `duplicate key "${key}" seen within ${step.once.ttl}`,
  };
}

/** A loop item as a short label for a step's start event (KAM-304): a plain value only, cut short; else nothing. */
function itemLabel(item: unknown): { itemLabel: string } | undefined {
  if (typeof item !== "string" && typeof item !== "number" && typeof item !== "boolean") {
    return undefined;
  }
  const text = String(item);
  return { itemLabel: text.length <= 40 ? text : `${text.slice(0, 39)}…` };
}

// ---- foreach (KAN-1858, ADR-0043) ----------------------------------------------------------------------

interface ForEachEnv {
  spec: AgentSpec;
  deps: EngineDeps;
  state: StateHandle;
  stepOutputs: Record<string, unknown>;
  input: string;
  scope: (() => Record<string, unknown>) | undefined;
  knowledge: string;
  guardrails: AgentSpec["agent"]["guardrails"];
}

export interface ForEachOutput {
  /** One object of body step outputs per item that completed, in item order. */
  results: Record<string, unknown>[];
  /** One entry per item that failed and was isolated by `on_error`. */
  errors: { index: number; item: unknown; step: string; message: string }[];
  /** One entry per item a `validate` (on_fail: skip) or `dedupe` step ended early. */
  skipped: { index: number; item: unknown; step: string; reason: string }[];
  /** How many items the list had. */
  count: number;
}

type ItemOutcome =
  | { kind: "done"; outputs: Record<string, unknown> }
  | { kind: "skipped"; step: string; reason: string }
  | { kind: "failed"; step: string; message: string };

const APPROVAL_IN_LOOP =
  "approval is not supported inside a foreach body yet (a loop cannot pause for a person)";

// Used in place of the run's pause: a body step that wants a human fails its item instead.
async function* refusePause(
  event: Omit<Extract<RunEvent, { type: "awaiting_approval" }>, "type" | "key">,
): AsyncGenerator<RunEvent, null, ApprovalDecision | undefined> {
  yield { type: "failed", step: event.step, error: APPROVAL_IN_LOOP };
  return null;
}

const DEFAULT_RETRY_BASE_MS = 500;
const DEFAULT_RETRY_MAX_DELAY_MS = 30_000;

const describeValue = (value: unknown): string =>
  value === null
    ? "null"
    : Array.isArray(value)
      ? "a list"
      : typeof value === "object"
        ? "an object"
        : `a ${typeof value}`;

async function* runForEach(
  step: ForEachStep,
  env: ForEachEnv,
): AsyncGenerator<RunEvent, ForEachOutput | undefined, ApprovalDecision | undefined> {
  const { spec, deps, state, stepOutputs, input, scope, guardrails } = env;
  const loop = step.foreach;
  const fail = (error: string): RunEvent => ({ type: "failed", step: step.step, error });

  if (!scope) {
    yield fail(`Step "${step.step}": foreach needs version "1.1"`);
    return undefined;
  }
  const policy = loop.on_error ?? "fail";
  if (policy === "goto" || (typeof policy === "object" && "goto" in policy)) {
    yield fail(
      `Step "${step.step}": on_error: goto is not supported (a branch step inside the body can choose what to do instead)`,
    );
    return undefined;
  }

  // The list is evaluated once, before any item runs.
  let items: unknown[];
  try {
    const value = await evaluateExpression(loop.items, scope(), deps.expressionLimits);
    const source = `[${loop.items.trim().slice(0, 120)}]`;
    if (value === undefined) {
      throw new Error(
        `foreach items evaluated to nothing: a name it reads is missing from the data ${source}`,
      );
    }
    if (!Array.isArray(value)) {
      throw new Error(
        `foreach items must evaluate to a list, but it evaluated to ${describeValue(value)}; ` +
          `to loop over one value, write it as a list ${source}`,
      );
    }
    items = value;
  } catch (err) {
    yield fail(
      err instanceof ExpressionError
        ? describeFailure(step.step, err)
        : `Step "${step.step}": ${(err as Error).message}`,
    );
    return undefined;
  }

  // Concurrent items must not race to open the store a dedupe step uses.
  if (loop.steps.some((s) => "type" in s && s.type === "dedupe")) {
    try {
      await ensureDedupeStore(deps, state);
    } catch (err) {
      yield fail(`Step "${step.step}": ${(err as Error).message}`);
      return undefined;
    }
  }

  const retry = typeof policy === "object" && "retry" in policy ? policy.retry : undefined;
  const clock = deps.clock ?? realClock;
  const outcomes: (ItemOutcome | undefined)[] = new Array<ItemOutcome | undefined>(items.length);

  // Workers push events here; this generator yields them, so events keep one ordered stream.
  const queue: RunEvent[] = [];
  let wake: (() => void) | undefined;
  const emit = (event: RunEvent) => {
    queue.push(event);
    wake?.();
    wake = undefined;
  };

  // KAM-151: each item settles its own dedupe claims when it ends (released if the item failed).
  const claimsByItem = new Map<number, DedupeClaim[]>();
  const itemClaims = (index: number): DedupeClaim[] => {
    let list = claimsByItem.get(index);
    if (!list) claimsByItem.set(index, (list = []));
    return list;
  };

  const runBodyStep = async (
    inner: Exclude<BodyStep | WorkflowStep, BranchStep | StopStep>,
    index: number,
    item: unknown,
    local: Record<string, unknown>,
  ): Promise<{ output: unknown; skip?: string }> => {
    const data = () => ({ ...scope(), [loop.as]: item, ...local });
    const view = () => ({ ...stepOutputs, [loop.as]: item, ...local });
    const expressions: ExpressionContext = { scope: data, limits: deps.expressionLimits };
    if ("foreach" in inner) throw new Error("a foreach inside a foreach is not supported yet");
    if (isConditionStep(inner)) {
      const truth = await evaluateExpressionCondition(inner.if, data(), deps.expressionLimits);
      const branch = truth ? inner.then : inner.else;
      const toolName = EXECUTE_TOOL_PATTERN.exec(branch)?.[1];
      if (branch === REQUEST_HUMAN_APPROVAL) throw new Error(APPROVAL_IN_LOOP);
      if (toolName === undefined) {
        throw new Error(
          `condition resolved to an unsupported branch action "${branch}" (expected "execute_tool(<tool_name>)")`,
        );
      }
      return { output: await runLoopTool(toolName, inner.step, view(), expressions) };
    }
    if (isToolStep(inner)) {
      return { output: await runLoopTool(inner.tool, inner.step, view(), expressions) };
    }
    if (isApprovalStep(inner)) throw new Error(APPROVAL_IN_LOOP);
    if (isDataStep(inner)) {
      const outcome = await runDataStep(inner, spec, data(), deps, state, itemClaims(index));
      return { output: outcome.output, ...(outcome.skip !== undefined && { skip: outcome.skip }) };
    }
    const result = await runActionStep(
      inner,
      spec,
      deps,
      view(),
      input,
      expressions,
      env.knowledge,
    );
    if (
      inner.confidence_gate &&
      guardrails?.confidence_threshold !== undefined &&
      isBelowConfidenceThreshold(result.confidence ?? 1, guardrails.confidence_threshold)
    ) {
      throw new Error(
        `guardrail breach (confidence ${result.confidence ?? 1} < threshold ${guardrails.confidence_threshold}), and ${APPROVAL_IN_LOOP}`,
      );
    }
    return { output: result.output };
  };

  const runLoopTool = async (
    toolName: string,
    stepName: string,
    view: Record<string, unknown>,
    expressions: ExpressionContext,
  ): Promise<unknown> => {
    const tool = spec.agent.tools?.find((t) => t.name === toolName);
    if (!tool) throw new Error(`references unknown tool "${toolName}"`);
    const gen = executeTool(tool, stepName, view, input, deps, expressions, refusePause);
    let failure: string | undefined;
    let next = await gen.next(undefined);
    while (!next.done) {
      if (next.value.type === "failed") failure = next.value.error;
      else if (next.value.type === "rejected") failure = next.value.reason;
      next = await gen.next(undefined);
    }
    if (!next.value) throw new Error(failure ?? `tool "${toolName}" failed`);
    return next.value.output;
  };

  // What a retry may repeat: a call that leaves the process. A failed assertion or expression would fail the
  // same way again.
  const mayRetry = (inner: BodyStep | WorkflowStep): boolean =>
    !("foreach" in inner) && !isDataStep(inner) && !isApprovalStep(inner);

  // Runs a list of body steps (the body, or an arm of a branch in it) for one item. Returns the outcome when the
  // item ends early (a failure, or a stop), or undefined when the list ran to its end. A step that ran leaves its
  // output in `local`, so the steps after it, and after a branch, read it.
  const runBodyList = async (
    list: readonly (BodyStep | WorkflowStep)[],
    index: number,
    item: unknown,
    local: Record<string, unknown>,
  ): Promise<ItemOutcome | undefined> => {
    const data = () => ({ ...scope(), [loop.as]: item, ...local });
    const onItem = itemLabel(item);
    for (const inner of list) {
      const name = `${step.step}[${index}].${inner.step}`;
      if (isBranchStep(inner)) {
        emit({ type: "step_started", step: name, ...onItem });
        let picked: PickedArm;
        try {
          picked = await selectArm(inner, data(), deps.expressionLimits);
        } catch (err) {
          const message =
            err instanceof ExpressionError
              ? describeFailure(inner.step, err)
              : (err as Error).message;
          return { kind: "failed", step: inner.step, message };
        }
        local[inner.step] = picked.output;
        emit({ type: "step_completed", step: name, output: picked.output });
        if (picked.list) {
          const ended = await runBodyList(picked.list, index, item, local);
          if (ended) return ended;
        }
        continue;
      }
      if (isStopStep(inner)) {
        emit({ type: "step_started", step: name, ...onItem });
        let reason: string;
        try {
          reason =
            inner.stop.reason !== undefined
              ? String(await resolveTemplate(inner.stop.reason, data(), deps.expressionLimits))
              : `stopped at step "${inner.step}"`;
        } catch (err) {
          const message =
            err instanceof ExpressionError
              ? describeFailure(inner.step, err)
              : (err as Error).message;
          return { kind: "failed", step: inner.step, message };
        }
        const status = inner.stop.status ?? "skipped";
        local[inner.step] = { stopped: true, status, reason };
        emit({ type: "step_completed", step: name, output: local[inner.step] });
        // Inside a loop a stop ends the item, not the run: as a skip (the default) or as done.
        return status === "skipped"
          ? { kind: "skipped", step: inner.step, reason }
          : { kind: "done", outputs: local };
      }
      emit({ type: "step_started", step: name, ...onItem });
      let attempt = 0;
      for (;;) {
        try {
          const result = await runBodyStep(inner, index, item, local);
          local[inner.step] = result.output;
          emit({ type: "step_completed", step: name, output: result.output });
          if (result.skip !== undefined) {
            return { kind: "skipped", step: inner.step, reason: result.skip };
          }
          break;
        } catch (err) {
          let message =
            err instanceof ExpressionError
              ? describeFailure(inner.step, err)
              : (err as Error).message;
          if (retry && mayRetry(inner) && attempt < retry.n) {
            attempt++;
            const base = retry.base_ms ?? DEFAULT_RETRY_BASE_MS;
            const delay = retry.backoff === "fixed" ? base : base * 2 ** (attempt - 1);
            await clock.sleep(Math.min(delay, retry.max_delay_ms ?? DEFAULT_RETRY_MAX_DELAY_MS));
            continue;
          }
          if (retry && attempt > 0) message += ` (after ${attempt} retries)`;
          return { kind: "failed", step: inner.step, message };
        }
      }
    }
    return undefined;
  };

  const runItem = async (index: number): Promise<ItemOutcome> => {
    const local: Record<string, unknown> = {};
    const ended = await runBodyList(loop.steps, index, items[index], local);
    return ended ?? { kind: "done", outputs: local };
  };

  // After a failure the item is isolated (`continue`, or `retry` with then: continue) or the loop stops.
  const isolates = policy === "continue" || (retry !== undefined && retry.then === "continue");
  let aborted = false;
  let next = 0;
  const concurrency = Math.min(loop.concurrency ?? 1, Math.max(items.length, 1));
  let running = concurrency;
  const worker = async () => {
    try {
      while (!aborted) {
        const index = next++;
        if (index >= items.length) return;
        const outcome = await runItem(index).catch((err): ItemOutcome => ({
          kind: "failed",
          step: step.step,
          message: (err as Error).message,
        }));
        outcomes[index] = outcome;
        await settleClaims(state.store, itemClaims(index), outcome.kind !== "failed");
        claimsByItem.delete(index);
        if (outcome.kind === "failed" && !isolates) aborted = true;
      }
    } finally {
      running--;
      wake?.();
      wake = undefined;
    }
  };
  for (let w = 0; w < concurrency; w++) void worker();
  for (;;) {
    while (queue.length > 0) yield queue.shift()!;
    if (running === 0) break;
    await new Promise<void>((resolve) => (wake = resolve));
  }

  const out: ForEachOutput = { results: [], errors: [], skipped: [], count: items.length };
  let firstFailure: { index: number; step: string; message: string } | undefined;
  outcomes.forEach((outcome, index) => {
    if (!outcome) return;
    if (outcome.kind === "done") out.results.push(outcome.outputs);
    else if (outcome.kind === "skipped") {
      out.skipped.push({ index, item: items[index], step: outcome.step, reason: outcome.reason });
    } else if (isolates) {
      out.errors.push({ index, item: items[index], step: outcome.step, message: outcome.message });
    } else firstFailure ??= { index, step: outcome.step, message: outcome.message };
  });
  if (firstFailure) {
    yield fail(
      `Step "${step.step}": item ${firstFailure.index} failed at step "${firstFailure.step}": ${firstFailure.message}`,
    );
    return undefined;
  }
  return out;
}

async function runActionStep(
  step: Extract<WorkflowStep, { action: string }>,
  spec: AgentSpec,
  deps: EngineDeps,
  stepOutputs: Record<string, unknown>,
  input: string,
  expressions: ExpressionContext | undefined,
  knowledge: string,
): Promise<{ output: unknown; confidence?: number }> {
  const instructions = withKnowledge(
    step.instructions ?? `Role: ${spec.agent.role}\nGoal: ${spec.agent.goal}`,
    knowledge,
  );
  // KAN-1842: only the overrides the step sets are passed on; an absent one leaves the agent's own in force.
  const overrides = {
    ...(step.model !== undefined && { model: step.model }),
    ...(step.temperature !== undefined && { temperature: step.temperature }),
  };
  const query =
    step.query !== undefined
      ? await renderText(step.query, stepOutputs, input, expressions)
      : undefined;
  const prompt = buildStepPrompt(step, input, stepOutputs, query);

  if (step.output_schema) {
    return runStructuredStep(step, step.output_schema, deps, instructions, prompt, overrides);
  }

  if (step.confidence_gate) {
    const structured = await deps.model.generateStructured({
      instructions,
      prompt,
      schema: structuredStepSchema,
      ...overrides,
    });
    // In a 1.1 spec the confidence is an ordinary field of the output too, so `step.confidence` reads
    // like any other. A 1.0 step's output is unchanged.
    const output =
      expressions && isPlainObject(structured.result)
        ? { ...structured.result, confidence: structured.confidence }
        : structured.result;
    return { output, confidence: structured.confidence };
  }

  const text = await deps.model.generateText({ instructions, prompt, ...overrides });
  return { output: { text } };
}

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

// The model is asked for the object the step's `output_schema` describes, and the engine -- not the
// provider -- is what decides whether it does (ADR-0038). The provider is given the structure (output-zod.ts), not
// the constraints, so a value that breaks one comes back to us as a located error we can show the model once. Only
// a schema failure is retried: a model call that throws (timeout, unavailable) is not, as ADR-0004 says.
export const OUTPUT_SCHEMA_RETRIES = 1;

async function runStructuredStep(
  step: Extract<WorkflowStep, { action: string }>,
  outputSchema: SchemaNode,
  deps: EngineDeps,
  instructions: string,
  prompt: string,
  overrides: StepModelOverrides,
): Promise<{ output: unknown; confidence?: number }> {
  const providerSchema = schemaNodeToZod(outputSchema);
  const base = [
    prompt,
    "Respond with only a JSON object that matches this JSON Schema:",
    JSON.stringify(outputSchema, null, 2),
  ].join("\n");
  let attemptPrompt = base;
  let problems: string[] = [];
  for (let attempt = 0; attempt <= OUTPUT_SCHEMA_RETRIES; attempt++) {
    let raw: unknown;
    try {
      raw = await deps.model.generateStructured({
        instructions,
        prompt: attemptPrompt,
        schema: providerSchema,
        ...overrides,
      });
    } catch (err) {
      // The model answered, but not in the shape: ask once more, naming what was wrong.
      if (!(err instanceof StructuredOutputError)) throw err;
      raw = err.raw;
      problems = err.problems;
      attemptPrompt = retryPrompt(base, problems, raw);
      continue;
    }
    const candidate = isPlainObject(raw) ? applySchemaDefaults(outputSchema, raw) : raw;
    problems = validateAgainstSchema(outputSchema, candidate, "output");
    if (problems.length === 0) {
      if (!step.confidence_gate) return { output: candidate };
      const confidence = (candidate as Record<string, unknown>).confidence;
      if (typeof confidence !== "number" || confidence < 0 || confidence > 1) {
        problems = [
          `output.confidence must be a number between 0 and 1, got ${String(confidence)}`,
        ];
      } else {
        return { output: candidate, confidence };
      }
    }
    attemptPrompt = retryPrompt(base, problems, raw);
  }
  throw new Error(
    `the model's answer did not match output_schema after ${OUTPUT_SCHEMA_RETRIES} retry: ${problems.join("; ")}`,
  );
}

const retryPrompt = (base: string, problems: string[], raw: unknown): string =>
  [
    base,
    `Your previous answer was rejected: ${problems.join("; ")}.`,
    `Previous answer: ${raw === undefined ? "(no answer)" : JSON.stringify(raw)}`,
    "Answer again with a corrected JSON object.",
  ].join("\n");

function buildStepPrompt(
  step: Extract<WorkflowStep, { action: string }>,
  input: string,
  stepOutputs: Record<string, unknown>,
  query: string | undefined,
): string {
  const lines = [`User input: ${input}`, `Step: ${step.step}`, `Action: ${step.action}`];
  if (step.inputs?.length) lines.push(`Relevant fields: ${step.inputs.join(", ")}`);
  if (query) lines.push(`Query: ${query}`);
  if (Object.keys(stepOutputs).length > 0) {
    lines.push(`Prior step outputs: ${JSON.stringify(stepOutputs)}`);
  }
  if (step.confidence_gate && !step.output_schema) {
    lines.push(
      "Respond with a JSON object matching { result: <object with fields relevant to this step>, confidence: <number 0-1, how confident you are in this result> }.",
    );
  }
  return lines.join("\n");
}

// Runs one tool for a step: approval first (an explicit `requires_approval`, else the op's effect for
// a component), then the call. Yields the awaiting_approval / rejected / failed events itself and
// returns the output, or undefined once the run has reached a terminal state.
async function* executeTool(
  declared: Tool,
  stepName: string,
  stepOutputs: Record<string, unknown>,
  input: string,
  deps: EngineDeps,
  expressions: ExpressionContext | undefined,
  pause: PauseFn,
): AsyncGenerator<RunEvent, { output: unknown } | undefined, ApprovalDecision | undefined> {
  const params = buildToolParams(stepOutputs, input);
  // With a component dispatcher configured, the legacy Slack and Gmail kinds run as their first-party
  // components. Without one (a bare engine, an export that has not vendored components) they take the
  // original request builders.
  const desugared = deps.components ? desugarLegacyTool(declared) : undefined;
  const tool = desugared ?? declared;
  let needsApproval = tool.requires_approval ?? false;
  let prepared: PreparedComponentCall | undefined;

  if (tool.action === "component") {
    // Resolved before asking for approval: the op's effect decides the default, and a component that
    // cannot be found should fail the run, not ask a human to approve a call that cannot happen.
    try {
      if (!deps.components) {
        throw new Error(
          `Tool "${tool.name}" uses component ${tool.use}, but no component registry is configured.`,
        );
      }
      prepared = await deps.components.prepare(tool, { legacy: desugared !== undefined });
    } catch (err) {
      yield { type: "failed", step: stepName, error: (err as Error).message };
      return undefined;
    }
    needsApproval = prepared.requiresApproval;
  }

  // Version 1.1: every `{{ expression }}` in the tool is resolved now, before a human is asked to approve a
  // call that could not be built, and the call below then sees plain text and typed values.
  let resolvedWith: Record<string, unknown> | undefined;
  let resolvedTool: Tool = tool;
  if (expressions) {
    try {
      const data = expressions.scope();
      if (tool.action === "component") {
        resolvedWith = (await resolveTemplatesDeep(tool.with ?? {}, data, {
          limits: expressions.limits,
        })) as Record<string, unknown>;
      } else {
        resolvedTool = (await resolveTemplatesDeep(tool, data, {
          limits: expressions.limits,
          skip: TOOL_KEYS_NOT_TEMPLATED,
          // callHttpTool reads `${ENV}` from the text it is given. Values from data (a webhook body) must
          // arrive as text, never as a reference, so a body cannot pull a secret into a request.
          escapeData: (text) => text.replaceAll("${", () => "$${"),
        })) as Tool;
      }
    } catch (err) {
      yield { type: "failed", step: stepName, error: describeFailure(stepName, err) };
      return undefined;
    }
  }

  if (needsApproval) {
    const decision = yield* pause(
      {
        step: stepName,
        kind: "tool",
        toolName: tool.name,
        reason: `Tool "${tool.name}" requires approval before it runs.`,
      },
      "before",
    );
    if (decision === null) return undefined;
    if (!decision?.approved) {
      yield {
        type: "rejected",
        step: stepName,
        reason: decision?.reason ?? "Approval was rejected.",
      };
      return undefined;
    }
  }

  try {
    if (tool.action === "component" && prepared) {
      // `with` takes run data (`{{ step.field }}`) but `config` and `secrets` never do: config can form
      // part of a host, and a secret slot only ever names an environment variable.
      const result = await prepared.run(resolvedWith ?? substituteDeep(tool.with, params), {
        env: deps.env,
        fetchImpl: deps.fetchImpl,
        moduleFixtures: deps.moduleFixtures,
        pacer: deps.pacer,
        clock: deps.clock,
        ...(desugared !== undefined && { toolName: declared.name }),
      });
      return { output: extractField(result, tool.extract) };
    }
    // callHttpTool builds the request (generic HTTP or a connector) and resolves
    // `{{ step.field }}` / `{placeholder}` references in every field via substitutePlaceholders
    // (KAN-1429/KAN-1430).
    // In version 1.1 the expressions have already been resolved, so the original `{name}` placeholders are
    // not substituted a second time: with no params they are left as written, and a value that happens to
    // contain `{input}` or `{{ x }}` stays text.
    const output = await callHttpTool(resolvedTool, expressions ? {} : params, {
      fetchImpl: deps.fetchImpl,
      env: deps.env,
      pacer: deps.pacer,
      clock: deps.clock,
    });
    return { output };
  } catch (err) {
    yield { type: "failed", step: stepName, error: (err as Error).message };
    return undefined;
  }
}

// The parts of a tool that are never run through the expression evaluator: identity, the method, the
// credential placeholder, and what a component takes from config and secrets (a secret slot only ever
// names an environment variable, and config can form part of a host).
const TOOL_KEYS_NOT_TEMPLATED: ReadonlySet<string> = new Set([
  "name",
  "action",
  "method",
  "token",
  "use",
  "op",
  "config",
  "secrets",
  "extract",
  "requires_approval",
]);

interface ExpressionContext {
  scope: () => Record<string, unknown>;
  limits?: Partial<ExpressionLimits>;
}

/** The trigger an expression reads (see RunTrigger). */
function buildTrigger(input: string, trigger: RunTrigger | undefined): Record<string, unknown> {
  let body: unknown = trigger?.body;
  if (body === undefined) {
    try {
      body = JSON.parse(input);
    } catch {
      body = input;
    }
  }
  const fields =
    trigger?.fields ??
    (body !== null && typeof body === "object" && !Array.isArray(body)
      ? (body as Record<string, unknown>)
      : {});
  return { ...fields, headers: trigger?.headers ?? {}, body };
}

/** Text with references resolved: expressions in a 1.1 spec, the original placeholders otherwise. */
async function renderText(
  text: string,
  stepOutputs: Record<string, unknown>,
  input: string,
  expressions: ExpressionContext | undefined,
): Promise<string> {
  if (!expressions) return substitutePlaceholders(text, buildToolParams(stepOutputs, input));
  const value = await resolveTemplate(text, expressions.scope(), expressions.limits);
  return typeof value === "string" ? value : JSON.stringify(value);
}

/** An expression failure reads as the step it happened in; any other error is passed on as it is. */
function describeFailure(step: string, err: unknown): string {
  return err instanceof ExpressionError
    ? `Step "${step}": ${err.message} [${err.expression.trim().slice(0, 120)}]`
    : (err as Error).message;
}

/** Resolves `{{ ... }}` references in every string of a `with` block, leaving other values typed. */
function substituteDeep(value: unknown, params: Record<string, string>): Record<string, unknown> {
  const walk = (node: unknown): unknown => {
    if (typeof node === "string") return substitutePlaceholders(node, params);
    if (Array.isArray(node)) return node.map(walk);
    if (node !== null && typeof node === "object") {
      return Object.fromEntries(Object.entries(node).map(([k, v]) => [k, walk(v)]));
    }
    return node;
  };
  return (walk(value ?? {}) as Record<string, unknown>) ?? {};
}

/**
 * Tool params for `execute_tool(name)` resolve from every prior step's
 * scalar output fields, namespaced under that step's name (`{step_name.field}`
 * placeholders in the tool URL), plus the run's original input under its own
 * top-level `input` key -- V2's schema has no explicit param-mapping syntax
 * (e.g. `{{steps.x.field}}`), so this is a deliberately simple stand-in.
 * Namespacing (rather than a flat merge of every step's fields into one bag)
 * is what stops two steps that happen to share a field name -- or a field
 * literally named `input` -- from silently clobbering each other before
 * substitution. A placeholder with no matching key is left as-is in the URL
 * (see substitutePlaceholders), which surfaces as an honest HTTP failure
 * rather than a silent wrong value.
 */
function buildToolParams(
  stepOutputs: Record<string, unknown>,
  input: string,
): Record<string, string> {
  const params: Record<string, string> = { input };
  for (const [stepName, output] of Object.entries(stepOutputs)) {
    if (output && typeof output === "object") {
      for (const [key, value] of Object.entries(output as Record<string, unknown>)) {
        if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
          params[`${stepName}.${key}`] = String(value);
        }
      }
    } else if (
      typeof output === "string" ||
      typeof output === "number" ||
      typeof output === "boolean"
    ) {
      params[stepName] = String(output);
    }
  }
  return params;
}
