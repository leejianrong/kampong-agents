import { useEffect, useRef, useState, type FormEvent, type KeyboardEvent } from "react";
import { AssistantSetupNote, explainFailure } from "./assistantStatus.js";
import type {
  ApiClient,
  ApplyOpsResponse,
  AssistantAnswer,
  AssistantDiffDto,
  AssistantStatus,
} from "./api.js";
import { restoreSnapshot, type RestoreResult } from "./editHistory.js";

// The workflow assistant's panel (KAM-250, ADR-0060): describe what you want, read the plan, press Apply. Nothing
// reaches the canvas until Apply, and one Undo puts the file back as it was before that Apply. The plan arrives as
// operations already proved against the spec (KAM-249), so Apply is the same write every other edit makes.

type Api = Pick<ApiClient, "assistantStatus" | "askAssistant" | "applyOps" | "replaceSource">;

export interface AssistantPanelProps {
  api: Api;
  /** The workflow file as it is on screen now: what Undo goes back to. */
  source: string;
  /** Called after a write, so the canvas shows it. */
  onChanged: () => Promise<void>;
  /**
   * KAM-183: undoes the last edit through the canvas's own history, text and pinned positions both, when the
   * revision still is the one Apply produced. Without it the panel restores the text itself.
   */
  onUndoApply?: (revision: string | undefined) => Promise<RestoreResult>;
  /** The node ids the last apply added, for the canvas to mark New; empty clears them. */
  onMarkNew: (ids: string[]) => void;
  /**
   * The plan waiting for a decision, or null: the canvas draws what it would add, change and remove (KAM-206).
   * Null as soon as it is applied, discarded, replaced by a new request, or the panel is put away.
   */
  onPreview?: (plan: { source: string; diff: AssistantDiffDto } | null) => void;
  /** Back to the step list. */
  onClose: () => void;
  hidden?: boolean;
  /**
   * A description to send as soon as the assistant is ready (KAM-205): the empty state's "Build it for me" starts a
   * blank workflow, opens this panel and hands the text over. A new `nonce` sends it again.
   */
  initialPrompt?: { text: string; nonce: number };
}

type Plan = Extract<AssistantAnswer, { success: true; mode: "build" }>;
type Mode = "build" | "ask";
type PlanState = "pending" | "applied" | "undone" | "discarded";

type Message =
  | { id: number; kind: "user"; text: string }
  | { id: number; kind: "plan"; plan: Plan; state: PlanState; before?: string; revision?: string }
  | { id: number; kind: "answer"; text: string }
  | { id: number; kind: "error"; text: string; details?: string[] }
  | { id: number; kind: "note"; text: string };

/** A message before it has an id; `Omit` does not distribute over a union, so each member is spelled out. */
type NewMessage = Message extends infer M
  ? M extends { id: number }
    ? Omit<M, "id">
    : never
  : never;

const NOTICE_KEY = "kampong.assistant.noticed";

function noticed(): boolean {
  try {
    return localStorage.getItem(NOTICE_KEY) === "1";
  } catch {
    return false;
  }
}

function remember(): void {
  try {
    localStorage.setItem(NOTICE_KEY, "1");
  } catch {
    // Without storage the notice simply shows each visit.
  }
}

const KIND_WORD: Record<string, string> = {
  step: "Step",
  tool: "Tool",
  var: "Variable",
  agent: "Workflow settings",
};

/** The node ids a plan's additions will have on the canvas (a variable or the settings are not nodes). */
export function newNodeIds(diff: AssistantDiffDto): string[] {
  return diff.added.flatMap((a) =>
    a.kind === "step" ? [`workflow:${a.name}`] : a.kind === "tool" ? [`tool:${a.name}`] : [],
  );
}

function changeCount(diff: AssistantDiffDto): number {
  return diff.added.length + diff.changed.length + diff.removed.length;
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

function DiffRows({ diff }: { diff: AssistantDiffDto }) {
  const rows = [
    ...diff.added.map((i) => ({ ...i, change: "Add" })),
    ...diff.changed.map((i) => ({ ...i, change: "Change" })),
    ...diff.removed.map((i) => ({ ...i, change: "Remove" })),
  ];
  return (
    <ul className="kg-chat__rows" aria-label="What this changes">
      {rows.map((row) => (
        <li key={`${row.change}:${row.kind}:${row.name}`} className="kg-chat__row">
          <span className={`kg-chat__change kg-chat__change--${row.change.toLowerCase()}`}>
            {row.change}
          </span>
          <span className="kg-chat__kind">{KIND_WORD[row.kind] ?? row.kind}</span>
          {row.kind !== "agent" && <span className="kg-chat__name">{row.name}</span>}
        </li>
      ))}
    </ul>
  );
}

export function AssistantPanel({
  api,
  source,
  onChanged,
  onUndoApply,
  onMarkNew,
  onClose,
  onPreview,
  hidden = false,
  initialPrompt,
}: AssistantPanelProps) {
  const [status, setStatus] = useState<AssistantStatus | undefined>(undefined);
  const [messages, setMessages] = useState<Message[]>([]);
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  // Build proposes edits to review; Ask answers a question and changes nothing (KAM-251).
  const [mode, setMode] = useState<Mode>("build");
  const [showNotice, setShowNotice] = useState(() => !noticed());
  const nextId = useRef(1);
  // KAM-350: a send asked for while an apply or undo is still reloading (the plan already reads "Applied") waits for
  // it instead of being dropped; the text stays in the box meanwhile.
  const sendWhenIdle = useRef(false);
  const input = useRef<HTMLTextAreaElement>(null);
  const log = useRef<HTMLDivElement>(null);

  useEffect(() => {
    let cancelled = false;
    api
      .assistantStatus?.()
      .then((s) => !cancelled && setStatus(s))
      .catch((err: unknown) => {
        if (cancelled) return;
        setStatus({
          configured: false,
          error: err instanceof Error ? err.message : "Could not reach the assistant.",
        });
      });
    return () => {
      cancelled = true;
    };
  }, [api]);

  useEffect(() => {
    if (!hidden) input.current?.focus();
  }, [hidden]);

  useEffect(() => {
    if (busy || !sendWhenIdle.current) return;
    sendWhenIdle.current = false;
    void send();
    // `send` reads the current text and busy; only the end of a busy spell should trigger it.
  }, [busy]);

  // The newest message comes into view as it arrives.
  useEffect(() => {
    log.current?.scrollTo?.({ top: log.current.scrollHeight });
  }, [messages, busy]);

  const add = (m: NewMessage) =>
    setMessages((prev) => [...prev, { ...m, id: nextId.current++ } as Message]);
  const patch = (id: number, change: Partial<Extract<Message, { kind: "plan" }>>) =>
    setMessages((prev) =>
      prev.map((m) => (m.id === id && m.kind === "plan" ? { ...m, ...change } : m)),
    );

  async function send(event?: FormEvent, override?: string) {
    event?.preventDefault();
    const prompt = (override ?? text).trim();
    if (prompt === "" || !api.askAssistant) return;
    if (busy) {
      sendWhenIdle.current = true;
      return;
    }
    setText("");
    setBusy(true);
    onMarkNew([]);
    // A plan still waiting is set aside by the next request: only the newest is on the canvas.
    setMessages((prev) =>
      prev.map((m) =>
        m.kind === "plan" && m.state === "pending" ? { ...m, state: "discarded" } : m,
      ),
    );
    add({ kind: "user", text: prompt });
    remember();
    setShowNotice(false);
    try {
      const answer = await api.askAssistant(prompt, mode);
      if (answer.success && answer.mode === "ask") {
        add({ kind: "answer", text: answer.answer });
      } else if (answer.success) {
        add({ kind: "plan", plan: answer, state: "pending" });
      } else {
        add({
          kind: "error",
          text: answer.error,
          ...(answer.errors && answer.errors.length > 0 && { details: answer.errors }),
        });
      }
    } catch (err) {
      add({ kind: "error", text: err instanceof Error ? err.message : "The assistant failed." });
    } finally {
      setBusy(false);
      input.current?.focus();
    }
  }

  async function apply(m: Extract<Message, { kind: "plan" }>) {
    setBusy(true);
    const before = source;
    try {
      const result: ApplyOpsResponse = await api.applyOps(m.plan.ops, {
        baseRevision: m.plan.revision,
      });
      if (!result.success) {
        add({
          kind: "error",
          text: result.stale
            ? "The workflow changed after I made this plan, so I did not apply it. Ask again to plan against the current one."
            : "That plan could not be applied, so nothing changed.",
          details: (result.errors ?? []).map((e) => e.message),
        });
        patch(m.id, { state: "discarded" });
        return;
      }
      patch(m.id, {
        state: "applied",
        before,
        ...(result.revision && { revision: result.revision }),
      });
      onMarkNew(newNodeIds(m.plan.diff));
      await onChanged();
    } catch (err) {
      add({
        kind: "error",
        text: err instanceof Error ? err.message : "Failed to apply the plan.",
      });
    } finally {
      setBusy(false);
    }
  }

  async function undo(m: Extract<Message, { kind: "plan" }>) {
    if (m.before === undefined) return;
    setBusy(true);
    try {
      // KAM-183 (ADR-0062): the same restore as Ctrl+Z, refused the same way when the file changed since.
      const result = onUndoApply
        ? await onUndoApply(m.revision)
        : await restoreSnapshot(api, { source: m.before }, undefined, m.revision);
      if (!result.ok) {
        add({
          kind: "error",
          text: result.stale
            ? "The workflow changed after this was applied, so Undo would throw those changes away too. I left it as it is."
            : "Could not undo.",
          details: result.messages,
        });
        return;
      }
      patch(m.id, { state: "undone" });
      onMarkNew([]);
      await onChanged();
    } catch (err) {
      add({ kind: "error", text: err instanceof Error ? err.message : "Failed to undo." });
    } finally {
      setBusy(false);
    }
  }

  function discard(m: Extract<Message, { kind: "plan" }>) {
    patch(m.id, { state: "discarded" });
    input.current?.focus();
  }

  function onKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault();
      void send();
    }
  }

  const configured = status?.configured === true;

  // The newest plan, while it is still waiting, is what the canvas previews.
  const waiting = [...messages].reverse().find((m) => m.kind === "plan" && m.state === "pending");
  const waitingPlan = waiting?.kind === "plan" ? waiting.plan : null;
  useEffect(() => {
    onPreview?.(
      hidden || !waitingPlan ? null : { source: waitingPlan.source, diff: waitingPlan.diff },
    );
    // The callback is the app's own and changes each render; what matters is which plan is waiting.
  }, [waitingPlan, hidden]);
  useEffect(() => () => onPreview?.(null), []);

  // The empty state hands over what the person described; it is sent once, as soon as the endpoint is known.
  const sentInitial = useRef(0);
  useEffect(() => {
    if (!initialPrompt || !configured || sentInitial.current === initialPrompt.nonce) return;
    sentInitial.current = initialPrompt.nonce;
    void send(undefined, initialPrompt.text);
  }, [initialPrompt, configured]);

  return (
    <aside
      id="assistant-panel"
      className="md3-palette kg-chat"
      aria-label="Assistant"
      data-testid="assistant-panel"
      hidden={hidden}
    >
      <div className="md3-palette__header">
        <span className="md3-title-small">Assistant</span>
        <button type="button" className="md3-button md3-button-text" onClick={onClose}>
          Steps
        </button>
      </div>

      {status === undefined && (
        <p className="kg-small" role="status">
          Checking the assistant…
        </p>
      )}
      {status && !status.configured && (
        <div className="kg-chat__setup" role="status" data-testid="assistant-setup">
          <AssistantSetupNote status={status} />
        </div>
      )}
      {status?.configured && showNotice && (
        <p className="kg-chat__notice kg-small" data-testid="assistant-notice">
          Asking sends your request and this workflow (its text, never your keys) to{" "}
          <strong>{status.host}</strong>, model {status.model}. Nothing changes until you press
          Apply.
        </p>
      )}

      <div
        ref={log}
        className="kg-chat__log"
        role="log"
        aria-live="polite"
        aria-label="Conversation"
        tabIndex={0}
      >
        {messages.length === 0 && configured && (
          <p className="kg-small kg-chat__hint">
            Say what you want in plain words, for example “every weekday morning, fetch the price of
            AAPL and Slack me if it moved more than 5%”. I will show a plan first.
          </p>
        )}
        {messages.map((m) => {
          if (m.kind === "user") {
            return (
              <div key={m.id} className="kg-chat__msg kg-chat__msg--user">
                <span className="md3-visually-hidden">You said: </span>
                {m.text}
              </div>
            );
          }
          if (m.kind === "answer") {
            return (
              <div key={m.id} className="kg-chat__msg kg-chat__answer" aria-label="Answer">
                {m.text.split(/\n{2,}/).map((para, i) => (
                  <p key={i}>{para}</p>
                ))}
              </div>
            );
          }
          if (m.kind === "note") {
            return (
              <p key={m.id} className="kg-small">
                {m.text}
              </p>
            );
          }
          if (m.kind === "error") {
            return (
              <div key={m.id} className="kg-chat__msg kg-chat__msg--error" role="alert">
                <FailureText text={m.text} />
                {m.details && (
                  <ul>
                    {m.details.map((d, i) => (
                      <li key={i}>{d}</li>
                    ))}
                  </ul>
                )}
              </div>
            );
          }
          const n = changeCount(m.plan.diff);
          return (
            <section
              key={m.id}
              className="kg-chat__msg kg-chat__plan"
              aria-label="Proposed plan"
              data-state={m.state}
            >
              <p>{m.plan.summary}</p>
              <p className="kg-chat__plan-count">
                Plan · {plural(n, "change")}
                {m.state === "pending" && " · shown on the canvas"}
              </p>
              <DiffRows diff={m.plan.diff} />
              {m.state === "pending" && (
                <div className="kg-chat__actions">
                  <button
                    type="button"
                    className="md3-button md3-button-filled"
                    disabled={busy}
                    onClick={() => void apply(m)}
                  >
                    Apply to canvas
                  </button>
                  <button
                    type="button"
                    className="md3-button md3-button-text"
                    disabled={busy}
                    onClick={() => discard(m)}
                  >
                    Discard
                  </button>
                </div>
              )}
              {m.state === "applied" && (
                <div className="kg-chat__actions" role="status">
                  <span>Applied: {plural(n, "change")}.</span>
                  <button
                    type="button"
                    className="md3-button md3-button-tonal"
                    disabled={busy}
                    onClick={() => void undo(m)}
                  >
                    Undo
                  </button>
                </div>
              )}
              {m.state === "undone" && <p role="status">Undone. The workflow is as it was.</p>}
              {m.state === "discarded" && <p role="status">Not applied.</p>}
            </section>
          );
        })}
        {busy && (
          <p className="kg-small kg-chat__busy" role="status">
            Working…
          </p>
        )}
      </div>

      <form className="kg-chat__form" onSubmit={(e) => void send(e)}>
        <div role="group" aria-label="What should the assistant do" className="kg-chat__modes">
          {(["build", "ask"] as const).map((m) => (
            <button
              key={m}
              type="button"
              className={`md3-button ${mode === m ? "md3-button-tonal" : "md3-button-text"}`}
              aria-pressed={mode === m}
              onClick={() => setMode(m)}
            >
              {m === "build" ? "Build" : "Ask"}
            </button>
          ))}
        </div>
        <label className="md3-label-large" htmlFor="assistant-input">
          {mode === "build" ? "Describe a change" : "Ask about this workflow"}
        </label>
        <textarea
          id="assistant-input"
          ref={input}
          className="md3-text-field kg-chat__input"
          rows={3}
          value={text}
          disabled={!configured}
          placeholder={
            !configured
              ? "Set up the assistant first"
              : mode === "build"
                ? "What should it do?"
                : "What does the second step do?"
          }
          onChange={(e) => setText(e.target.value)}
          onKeyDown={onKeyDown}
        />
        <div className="kg-chat__send">
          <span className="kg-small">Enter sends, Shift+Enter adds a line</span>
          <button
            type="submit"
            className="md3-button md3-button-filled"
            disabled={!configured || busy || text.trim() === ""}
          >
            Send
          </button>
        </div>
      </form>
    </aside>
  );
}

/** A failed prompt as a plain headline and a next step, with the original message one click down (KAM-282). */
function FailureText({ text }: { text: string }) {
  const plain = explainFailure(text);
  if (plain.hint === undefined) return <p>{text}</p>;
  return (
    <>
      <p>
        <strong>{plain.headline}</strong> {plain.hint}
      </p>
      <details>
        <summary className="kg-small">Show technical detail</summary>
        <p className="kg-small">{text}</p>
      </details>
    </>
  );
}
