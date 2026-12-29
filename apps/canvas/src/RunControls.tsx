import { explainError } from "./runReason.js";
import { useEffect, useId, useRef, useState } from "react";
import type { ActionDescriptor } from "./actions.js";
import type { RunMode } from "./api.js";
import { ApprovalModal } from "./ApprovalModal.js";
import { QuestionModal } from "./QuestionModal.js";
import { stepAfter } from "./approvalNext.js";
import { failedItems } from "./runErrors.js";
import type { RunEntry, RunSession } from "./runSession.js";
import { formatDuration, summarizeRun } from "./runSummary.js";
import { missingSecretNamesIn } from "./secretNames.js";

// The Run bar (KAM-219): a compact strip under the top bar that is always there. It holds what a run needs at a
// glance: the mode (Replay or LIVE, with the confirmation before a live run that can change something outside the
// project), Run, how the last run went, a drawer of this session's runs and, for a credential the run could not
// find, a way to set it. The details (input, vars, trace, output, failed items) are in the Test Run panel that the
// status chip opens, and the per-step marks and data are on the canvas nodes. The run itself lives in the
// session (runSession.ts), so none of this is lost when a panel closes.

const MODE_LABEL: Record<RunMode, string> = { replay: "Replay", live: "Live" };

export interface RunControlsProps {
  session: RunSession;
  /** The "Run" action from the shared list (actions.ts), so the bar, the palette and the menu say the same thing. */
  action?: ActionDescriptor | undefined;
  /** KAM-192: opens the Secrets panel on this name. Absent where there is no Secrets panel (hosted). */
  onSetSecret?: ((name: string) => void) | undefined;
  /** Shows the Test Run panel (the details of the run on show). */
  onOpenDetails: () => void;
  /** The spec's steps, so an approval can say what runs after it (KAM-284). */
  workflow?: unknown;
  /** A step's id mapped to its plain-words title (KAM-290), so an approval names steps the way the cards do. */
  titles?: Readonly<Record<string, string>> | undefined;
  /** The Runs drawer's state, when the app holds it so the top bar's Runs view can open it too. */
  drawerOpen?: boolean;
  onDrawerOpenChange?: (open: boolean) => void;
}

export function RunControls({
  session,
  action,
  onSetSecret,
  onOpenDetails,
  workflow,
  titles,
  drawerOpen: drawerProp,
  onDrawerOpenChange,
}: RunControlsProps) {
  const { options, mode, canChoose, runs, viewed, latest } = session;
  const root = useRef<HTMLElement>(null);
  const runButton = useRef<HTMLButtonElement>(null);
  const runsButton = useRef<HTMLButtonElement>(null);
  const confirmRef = useRef<HTMLDivElement>(null);
  const [drawerLocal, setDrawerLocal] = useState(false);
  const drawerOpen = drawerProp ?? drawerLocal;
  const setDrawerOpen = (open: boolean) => {
    setDrawerLocal(open);
    onDrawerOpenChange?.(open);
  };
  const drawerId = useId();

  // The confirmation takes focus when it opens, and gives it back to Run when it closes.
  const confirming = session.confirmingLive;
  useEffect(() => {
    if (confirming) confirmRef.current?.focus();
  }, [confirming]);

  // The drawer closes on a click outside it.
  useEffect(() => {
    if (!drawerOpen) return;
    function onDown(event: MouseEvent) {
      const target = event.target as HTMLElement;
      // The top bar's Runs button toggles the drawer itself.
      if (target.closest?.("[data-runs-toggle]")) return;
      if (!root.current?.contains(target)) setDrawerOpen(false);
    }
    document.addEventListener("mousedown", onDown, true);
    return () => document.removeEventListener("mousedown", onDown, true);
  }, [drawerOpen]);

  // Escape closes the drawer wherever focus is, not only inside the bar (KAM-306).
  useEffect(() => {
    if (!drawerOpen) return;
    function onEscape(event: KeyboardEvent) {
      if (event.key === "Escape") setDrawerOpen(false);
    }
    document.addEventListener("keydown", onEscape);
    return () => document.removeEventListener("keydown", onEscape);
  }, [drawerOpen]);

  function onKeyDown(event: React.KeyboardEvent) {
    if (event.key !== "Escape") return;
    if (confirming) {
      event.preventDefault();
      session.cancelLive();
      runButton.current?.focus();
    } else if (drawerOpen) {
      event.preventDefault();
      setDrawerOpen(false);
      runsButton.current?.focus();
    }
  }

  const summary = viewed ? summarizeRun(viewed.state) : null;
  const failed = viewed?.state.status === "completed" ? failedItems(viewed.state.finalOutput) : [];
  // KAM-192: a credential the run could not find is set from here, not in a shell or a .env file.
  const missing = onSetSecret
    ? [
        ...new Set([
          ...missingSecretNamesIn([session.error ?? undefined]),
          ...missingSecretNamesIn([
            viewed?.state.error,
            ...(viewed?.state.trace.map((t) => t.error) ?? []),
            ...failed.map((f) => f.message),
          ]),
        ]),
      ]
    : [];

  const runDisabled = !session.canRun;
  const runTitle = session.blockedReason ?? action?.title ?? "Run the workflow";

  return (
    <section
      ref={root}
      className="md3-runcontrols"
      aria-label="Run"
      data-testid="run-controls"
      onKeyDown={onKeyDown}
    >
      {session.optionsPending && (
        // Holds the switch's place while the run options load, so Run does not jump sideways the moment it can be
        // pressed (KAM-349).
        <span className="md3-runcontrols__mode-hold" aria-hidden="true" />
      )}
      {options && canChoose && (
        <div
          className="md3-segmented-button md3-runcontrols__mode"
          role="group"
          aria-label="Run mode"
        >
          {(options.modes ?? []).map((value) => (
            <button
              key={value}
              type="button"
              aria-pressed={mode === value}
              disabled={session.isRunning}
              className={
                mode === value
                  ? "md3-segmented-button__segment md3-segmented-button__segment--selected"
                  : "md3-segmented-button__segment"
              }
              onClick={() => session.setMode(value)}
            >
              {MODE_LABEL[value]}
            </button>
          ))}
        </div>
      )}
      {options && mode === "live" && (
        <span
          className="md3-status-pill md3-run-mode md3-run-mode--live"
          data-testid="run-mode-badge"
        >
          LIVE
        </span>
      )}

      <button
        ref={runButton}
        type="button"
        className="md3-button md3-button-filled md3-runcontrols__run"
        disabled={runDisabled}
        title={runTitle}
        aria-keyshortcuts={action?.shortcut}
        data-testid="run-button"
        onClick={() => (action ? action.run() : session.requestRun())}
      >
        {session.isRunning ? "Running…" : "Run"}
      </button>

      <span className="md3-runcontrols__status" role="status">
        {session.optionsPending ? (
          <span className="md3-body-small">Checking what this run can use…</span>
        ) : session.blockedReason ? (
          <span className="md3-body-small" data-testid="runbar-blocked">
            Can't run yet
          </span>
        ) : session.error ? (
          <button
            type="button"
            className="md3-status-pill md3-status-pill--failed md3-runcontrols__chip"
            data-testid="runbar-status"
            title={session.error}
            onClick={onOpenDetails}
          >
            <span aria-hidden="true">✕</span> {startFailure(session.error, missing)}
          </button>
        ) : summary && viewed ? (
          <button
            type="button"
            className={`md3-status-pill md3-status-pill--${summary.kind} md3-runcontrols__chip`}
            data-testid="runbar-status"
            title="Show the run's details"
            onClick={onOpenDetails}
          >
            <span aria-hidden="true">{summary.icon}</span> {summary.label}
            {duration(viewed) && ` · ${duration(viewed)}`}
          </button>
        ) : (
          <span className="md3-body-small">No run yet</span>
        )}
      </span>

      {onSetSecret && missing.length > 0 && (
        <span className="md3-runcontrols__secrets" data-testid="run-set-secret">
          {missing.map((name) => (
            <button
              key={name}
              type="button"
              className="md3-button md3-button-tonal"
              onClick={() => onSetSecret(name)}
            >
              {missing.length === 1 ? "Set it here" : `Set ${name} here`}
            </button>
          ))}
        </span>
      )}

      <span className="md3-runbar__spacer" />

      <button
        ref={runsButton}
        type="button"
        className="md3-button md3-button-tonal"
        aria-expanded={drawerOpen}
        aria-controls={drawerId}
        data-testid="runs-drawer-toggle"
        onClick={() => setDrawerOpen(!drawerOpen)}
      >
        Runs
        {runs.length > 0 && (
          <span
            className="md3-statusbar__badge md3-statusbar__badge--quiet"
            aria-label={`${runs.length} ${runs.length === 1 ? "run" : "runs"} this session`}
          >
            {" "}
            {runs.length}
          </span>
        )}
      </button>

      {drawerOpen && (
        <div
          id={drawerId}
          role="region"
          aria-label="Recent runs"
          className="md3-runcontrols__drawer md3-elevated-surface"
          data-testid="runs-drawer"
        >
          {runs.length === 0 ? (
            <p className="md3-body-medium">
              No runs yet in this session. Press Run to try the workflow.
            </p>
          ) : (
            <ul className="md3-runcontrols__runs">
              {runs.map((entry, i) => (
                <RunRow
                  key={entry.id}
                  entry={entry}
                  number={runs.length - i}
                  selected={viewed?.id === entry.id}
                  onChoose={() => {
                    session.viewRun(entry.id);
                    setDrawerOpen(false);
                    onOpenDetails();
                  }}
                />
              ))}
            </ul>
          )}
        </div>
      )}

      {confirming && (
        <div
          ref={confirmRef}
          role="alertdialog"
          aria-label="Run live?"
          tabIndex={-1}
          className="md3-run-confirm md3-runcontrols__confirm"
          data-testid="run-confirm"
        >
          {session.missingSecrets.length > 0 && (
            <div className="md3-run-confirm__missing" data-testid="run-confirm-missing">
              <p className="md3-body-medium">
                <strong>Not set yet:</strong> {session.missingSecrets.join(", ")}. The run will stop
                at the first step that needs {session.missingSecrets.length === 1 ? "it" : "one"}.
              </p>
              {onSetSecret && (
                <div className="md3-runcontrols__secrets">
                  {session.missingSecrets.map((name) => (
                    <button
                      key={name}
                      type="button"
                      className="md3-button md3-button-tonal"
                      onClick={() => {
                        session.cancelLive();
                        onSetSecret(name);
                      }}
                    >
                      {session.missingSecrets.length === 1 ? "Set it here" : `Set ${name} here`}
                    </button>
                  ))}
                </div>
              )}
            </div>
          )}
          <p className="md3-body-medium">
            <strong>Run live?</strong> This run can change things outside your project. It would
            call:
          </p>
          <ul className="md3-run-tools" data-testid="run-confirm-tools">
            {session.sideEffecting.map((t) => (
              <li key={t.name}>
                <strong>{t.name}</strong> ({t.describes}, {t.effect})
              </li>
            ))}
          </ul>
          <div className="md3-panel__footer">
            <button
              type="button"
              className="md3-button md3-button-filled"
              onClick={() => void session.start()}
            >
              Run live
            </button>
            <button
              type="button"
              className="md3-button md3-button-text"
              onClick={() => {
                session.cancelLive();
                runButton.current?.focus();
              }}
            >
              Cancel
            </button>
          </div>
        </div>
      )}

      {session.question && (
        <QuestionModal
          key={`${session.question.runId}:${session.question.problems?.join("|") ?? ""}:${session.question.prompt}`}
          question={session.question}
          onAnswer={(text) => void session.answer(text)}
        />
      )}

      {latest?.state.status === "awaiting_approval" && latest.state.pendingApproval && (
        <ApprovalModal
          approval={latest.state.pendingApproval}
          next={nameOf(stepAfter(workflow, latest.state.pendingApproval.step), titles)}
          stepTitle={titles?.[latest.state.pendingApproval.step]}
          onDecide={(approved, reason) => void session.decide(approved, reason)}
        />
      )}
    </section>
  );
}

function nameOf(
  step: string | null | undefined,
  titles: Readonly<Record<string, string>> | undefined,
): string | null | undefined {
  return typeof step === "string" ? (titles?.[step] ?? step) : step;
}

/** Why a run could not start, in the chip's few words (KAM-287): the missing key, a known kind of failure, or the plain fallback. */
function startFailure(error: string, missing: string[]): string {
  if (missing.length === 1) return `Needs ${missing[0]}`;
  if (missing.length > 1) return `Needs ${missing.length} keys`;
  const reason = explainError(error);
  return reason.known ? reason.headline.replace(/\.$/, "") : "Could not start";
}

function duration(entry: RunEntry): string | null {
  return entry.endedAt === undefined ? null : formatDuration(entry.endedAt - entry.startedAt);
}

/** One run in the drawer: its number, mode, outcome and length, in words as well as icons. */
function RunRow({
  entry,
  number,
  selected,
  onChoose,
}: {
  entry: RunEntry;
  number: number;
  selected: boolean;
  onChoose: () => void;
}) {
  const summary = summarizeRun(entry.state);
  const took = duration(entry);
  return (
    <li>
      <button
        type="button"
        className="md3-runcontrols__run-row"
        aria-pressed={selected}
        data-testid="run-row"
        onClick={onChoose}
      >
        <span className="md3-label-large">Run {number}</span>
        {entry.mode && (
          <span className={`md3-status-pill md3-run-mode md3-run-mode--${entry.mode}`}>
            {entry.mode === "replay" ? "Replay" : "LIVE"}
          </span>
        )}
        <span className={`md3-status-pill md3-status-pill--${summary.kind}`}>
          <span aria-hidden="true">{summary.icon}</span> {summary.label}
        </span>
        <span className="md3-body-small">
          {took ?? "running"} · {new Date(entry.startedAt).toLocaleTimeString()}
        </span>
        {entry.ranWith && (
          <span className="md3-body-small md3-runcontrols__run-with" data-testid="run-with">
            {entry.ranWith}
          </span>
        )}
      </button>
    </li>
  );
}
