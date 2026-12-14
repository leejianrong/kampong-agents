import { StepTitleField } from "./StepTitleField.js";
import { FieldProblemsContext, useFieldProblems } from "./fieldProblems.js";
import { PanelError, PanelFooter } from "./Panel";
import { useEffect, useId, useRef, useState } from "react";
import { VersionGate } from "./VersionGate.js";
import { InspectorTabs } from "./InspectorTabs.js";
import { useAutoHeight } from "./useAutoHeight.js";
import {
  actionStepToEditInput,
  buildActionStepEdit,
  buildDataStepEdit,
  buildForEachEdit,
  forEachToEditInput,
  branchToEditInput,
  buildBranchEdit,
  type BranchEditInput,
  type ForEachEditInput,
  buildSimpleStepEdit,
  dataStepToEditInput,
  emptySchemaDraft,
  expressionScopeForStepAt,
  isSimpleStep,
  listSteps,
  occurrencesFor,
  simpleStepToEditInput,
  type ActionStepEditInput,
  type DataStepEditInput,
  type ExpressionScope,
  type SimpleStepEditInput,
  type AgentSpec,
  type PatchOp,
  type SetRow,
  type Place,
  type Slot,
  type StepRef,
} from "@kampong/spec";
import { ExpressionField } from "./ExpressionField.js";
import { InsertData } from "./InsertData.js";
import { SchemaEditor } from "./SchemaEditor.js";
import {
  DeletableRow,
  type MoveOutcome,
  type RemoveOutcome,
  type RenameOutcome,
} from "./DeleteControl.js";

// Edit a step that is already in the workflow (KAM-162, a slice of KAM-110). Lists every step, nested ones
// included, and opens the one chosen in place. The form logic is in packages/spec (step-edit.ts), so what is
// built here is what the loader accepts; this collects the text and sends the result as a patch.

export interface StepsPanelProps {
  spec: AgentSpec;
  /** Applies a patch. Resolves false when the save failed, so the form stays open with its input. */
  onPatch: (ops: PatchOp[]) => Promise<boolean>;
  /** Opens the tool at this index of `agent.tools` in the tool form. Without it the tool list is not shown. */
  onEditTool?: (index: number) => void;
  /** Deletes a step or a tool through `ApiClient.applyOps`. Without it the rows have no Delete button. */
  onRemove?: (
    op: { op: "step.remove"; step: string } | { op: "tool.remove"; tool: string },
  ) => Promise<RemoveOutcome>;
  /** Renames a step or a tool and rewrites what uses it, through `ApiClient.applyOps`. Without it there is no Rename button. */
  onRename?: (
    op:
      | { op: "step.rename"; step: string; to: string }
      | { op: "tool.rename"; tool: string; to: string },
  ) => Promise<RenameOutcome>;
  /** Moves a step one place up or down in its own list, through `ApiClient.applyOps`. Without it there are no Move buttons. */
  onMove?: (op: { op: "step.move"; step: string; to: Place }) => Promise<MoveOutcome>;
  /**
   * Inspector mode (KAM-211): show only the edit form of the step with this name, opened straight away, and
   * none of the list. `onDone` is called when the form is saved or cancelled.
   */
  only?: string;
  onDone?: () => void;
}

/** The list a step sits in, as the `place` the move operation takes, and where it is in that list. */
export function listOf(
  refs: StepRef[],
  ref: StepRef,
): { place: Place["in"]; index: number; length: number } {
  const listPath = ref.path.slice(0, -1);
  const index = ref.path[ref.path.length - 1] as number;
  const length = refs.filter(
    (r) => r.path.length === ref.path.length && listPath.every((seg, i) => r.path[i] === seg),
  ).length;
  if (listPath.length === 2) return { place: "workflow", index, length };
  // [..., parent index, "foreach", "steps"] or [..., parent index, "branch", "then" | "else" | "default" | "cases", key?]
  // The container is the nearest "foreach" / "branch" segment from the end (a nested one has earlier ones).
  const at = Math.max(listPath.lastIndexOf("foreach"), listPath.lastIndexOf("branch"));
  const parentPath = listPath.slice(0, at);
  const parent = refs.find(
    (r) => r.path.length === parentPath.length && parentPath.every((seg, i) => r.path[i] === seg),
  );
  const rest = listPath.slice(at);
  const slot: Slot = rest[0] === "foreach" ? "steps" : (rest[1] as Slot);
  const key = slot === "cases" ? String(rest[2]) : undefined;
  return {
    place: { step: parent?.name ?? "", slot, ...(key !== undefined && { key }) },
    index,
    length,
  };
}

/** How many places read this step or tool by name (one per field), for "3 places will be updated". */
function usedIn(spec: AgentSpec, query: { step: string } | { tool: string }): number {
  return new Set(occurrencesFor(spec, query).map((o) => JSON.stringify(o.path))).size;
}

/** "and the 2 steps inside it" for a loop or branch, so the confirm says what else goes. */
function insideCount(refs: StepRef[], ref: StepRef): string | undefined {
  const n = refs.filter((r) => r.within.includes(ref.name)).length;
  return n > 0 ? `and the ${n} step${n === 1 ? "" : "s"} inside it` : undefined;
}

type ActionRef = StepRef & { step: Extract<StepRef["step"], { action: string }> };
const isAction = (ref: StepRef): ref is ActionRef => ref.kind === "action";
type DataRef = StepRef & {
  step: Extract<StepRef["step"], { type: "transform" | "validate" | "dedupe" | "show" }>;
};
const isData = (ref: StepRef): ref is DataRef =>
  ref.kind === "transform" ||
  ref.kind === "validate" ||
  ref.kind === "dedupe" ||
  ref.kind === "show";
type SimpleRef = StepRef & { step: Parameters<typeof simpleStepToEditInput>[0] };
const isSimple = (ref: StepRef): ref is SimpleRef => isSimpleStep(ref.step);
type ForEachRef = StepRef & { step: Extract<StepRef["step"], { foreach: unknown }> };
const isForEach = (ref: StepRef): ref is ForEachRef => ref.kind === "foreach";
type BranchRef = StepRef & { step: Extract<StepRef["step"], { branch: unknown }> };
const isBranch = (ref: StepRef): ref is BranchRef => ref.kind === "branch";

/** Why a step has no Edit button, shown in its row. Only the kinds with no form need one. */
const NOT_EDITABLE: Record<string, string> = {
  condition: "Condition steps are edited in the YAML",
};

type Editing =
  | { key: string; kind: "action"; input: ActionStepEditInput }
  | { key: string; kind: "data"; input: DataStepEditInput }
  | { key: string; kind: "simple"; input: SimpleStepEditInput }
  | { key: string; kind: "foreach"; input: ForEachEditInput }
  | { key: string; kind: "branch"; input: BranchEditInput };

/** The form state that opens a step's editor, or null for a kind with no form. */
function editingFor(ref: StepRef): Editing | null {
  const key = ref.path.join("/");
  if (isAction(ref)) return { key, kind: "action", input: actionStepToEditInput(ref.step) };
  if (isSimple(ref)) return { key, kind: "simple", input: simpleStepToEditInput(ref.step) };
  if (isForEach(ref)) return { key, kind: "foreach", input: forEachToEditInput(ref.step) };
  if (isBranch(ref)) return { key, kind: "branch", input: branchToEditInput(ref.step) };
  if (isData(ref)) return { key, kind: "data", input: dataStepToEditInput(ref.step) };
  return null;
}

/** What an expression in this step can read: the spec's vars, trigger and steps, plus a foreach's loop variable and the body steps ahead of it. */
function scopeFor(spec: AgentSpec, ref: StepRef): ExpressionScope | undefined {
  return spec.version === "1.1" ? expressionScopeForStepAt(spec, ref.path) : undefined;
}

/** A text area for a prompt: as tall as its text, so a long one is not cut off. */
function PromptField({
  label,
  value,
  placeholder,
  onChange,
  spellCheck,
  scope,
}: {
  label: string;
  value: string;
  placeholder: string;
  onChange: (value: string) => void;
  spellCheck?: boolean;
  /** Names a `{{ }}` in the text may use (version 1.1): gives the field an Insert data button (KAM-218). */
  scope?: ExpressionScope | undefined;
}) {
  const ref = useRef<HTMLTextAreaElement>(null);
  const id = useId();
  useAutoHeight(ref, value);
  function insert(text: string) {
    const el = ref.current;
    const start = el?.selectionStart ?? value.length;
    const end = el?.selectionEnd ?? start;
    onChange(value.slice(0, start) + text + value.slice(end));
    // After React writes the new value, put the cursor behind what was inserted.
    requestAnimationFrame(() => {
      el?.focus();
      el?.setSelectionRange(start + text.length, start + text.length);
    });
  }
  return (
    <div className="md3-field md3-expression">
      <div className="md3-expression__head">
        <label className="md3-body-small md3-field__label" htmlFor={id} id={`${id}-label`}>
          {label}
        </label>
        <InsertData scope={scope} labelId={`${id}-label`} onInsert={insert} wrap />
      </div>
      <textarea
        id={id}
        ref={ref}
        className="md3-text-field"
        value={value}
        rows={3}
        placeholder={placeholder}
        {...(spellCheck === false && { spellCheck: false })}
        onChange={(e) => onChange(e.target.value)}
      />
    </div>
  );
}

export function StepsPanel({
  spec,
  onPatch,
  onEditTool,
  onRemove,
  onRename,
  onMove,
  only,
  onDone,
}: StepsPanelProps) {
  const refs = listSteps(spec);
  const target = only === undefined ? undefined : refs.find((r) => r.name === only);
  const [editing, setEditing] = useState<Editing | null>(() =>
    target && (spec.version === "1.1" || isSimple(target)) ? editingFor(target) : null,
  );
  const [errors, setErrors] = useState<string[]>([]);
  // What is on screen no longer matches what failed once the person changes it (KAM-194).
  const fieldProblems = useFieldProblems();
  const clearErrors = () => setErrors((current) => (current.length > 0 ? [] : current));
  const [busy, setBusy] = useState(false);
  // Opening a form scrolls the panel back to the top: the Edit button sits in a list below the form, so a
  // scrolled panel would leave the form (and its sticky Save row) above the fold.
  const top = useRef<HTMLDivElement>(null);
  const editingKey = editing?.key;
  useEffect(() => {
    if (editingKey !== undefined) top.current?.scrollIntoView?.({ block: "start" });
  }, [editingKey]);
  const modern = spec.version === "1.1";
  const toolNames = (spec.agent.tools ?? []).map((t) => t.name);
  const keyOf = (ref: StepRef) => ref.path.join("/");
  const current = editing && refs.find((r) => keyOf(r) === editing.key);

  const close = () => {
    setEditing(null);
    setErrors([]);
    onDone?.();
  };
  const patch = (change: Partial<ActionStepEditInput>) =>
    setEditing((e) => (e && e.kind === "action" ? { ...e, input: { ...e.input, ...change } } : e));
  const patchData = (change: Record<string, string>) =>
    setEditing((e) =>
      e && e.kind === "data" ? { ...e, input: { ...e.input, ...change } as DataStepEditInput } : e,
    );

  const patchLoop = (change: Partial<ForEachEditInput>) =>
    setEditing((e) => (e && e.kind === "foreach" ? { ...e, input: { ...e.input, ...change } } : e));
  const patchSimple = (change: Record<string, string>) =>
    setEditing((e) =>
      e && e.kind === "simple"
        ? { ...e, input: { ...e.input, ...change } as SimpleStepEditInput }
        : e,
    );

  const setRows = (change: (rows: SetRow[]) => SetRow[]) =>
    setEditing((e) =>
      e && e.kind === "data" && e.input.kind === "transform"
        ? { ...e, input: { ...e.input, set: change(e.input.set) } }
        : e,
    );
  const patchRow = (i: number, change: Partial<SetRow>) =>
    setRows((rows) => rows.map((row, at) => (at === i ? { ...row, ...change } : row)));
  const removeRow = (i: number) => setRows((rows) => rows.filter((_, at) => at !== i));
  const addRow = () => setRows((rows) => [...rows, { name: "", expression: "" }]);

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    if (!editing || !current) return;
    // A field that is already saying what is wrong is not sent to the server to be told again (KAM-194).
    const invalid = fieldProblems.firstInvalid();
    if (invalid) {
      invalid.focus();
      return;
    }
    const result =
      editing.kind === "action" && isAction(current)
        ? buildActionStepEdit(editing.input, current, spec.version, scopeFor(spec, current))
        : editing.kind === "data" && isData(current)
          ? buildDataStepEdit(editing.input, current, spec.version, scopeFor(spec, current))
          : editing.kind === "simple" && isSimple(current)
            ? buildSimpleStepEdit(
                editing.input,
                current,
                spec.version,
                toolNames,
                scopeFor(spec, current),
              )
            : editing.kind === "foreach" && isForEach(current)
              ? buildForEachEdit(editing.input, current, spec.version, scopeFor(spec, current))
              : editing.kind === "branch" && isBranch(current)
                ? buildBranchEdit(editing.input, current, spec.version, scopeFor(spec, current))
                : { success: false as const, errors: ["The form does not match the step"] };
    if (!result.success) {
      setErrors(result.errors);
      return;
    }
    if (result.patch.length === 0) {
      close();
      return;
    }
    setBusy(true);
    const saved = await onPatch(result.patch);
    setBusy(false);
    // A failed save is explained by the panel shell, in the server's words and beside the input that was kept (KAM-194).
    if (saved) close();
  }

  return (
    <FieldProblemsContext.Provider value={fieldProblems}>
      <div ref={top} className="md3-doctor" data-testid="steps-panel">
        {only === undefined && (
          <p className="md3-body-small md3-field__hint">
            Edit a step in place: an action step's query, instructions, model, temperature and
            output schema, a transform, validate or dedupe step's expressions, a tool step's tool, a
            stop step's reason and status, or an approval step's message.
          </p>
        )}
        {only !== undefined && target && modern && (
          <StepTitleField
            stepId={target.name}
            initial={(target.step as { title?: string }).title ?? ""}
            onSave={(title) =>
              onPatch([
                title === ""
                  ? { op: "remove", path: [...target.path, "title"] }
                  : { op: "set", path: [...target.path, "title"], value: title },
              ])
            }
          />
        )}
        {only !== undefined && target && !editing && modern && (
          <p className="md3-body-small md3-field__hint" data-testid="step-not-editable">
            {NOT_EDITABLE[target.kind] ?? "This step cannot be edited in a form here."}
          </p>
        )}
        {!modern && <VersionGate what="Per-step settings and an output schema" />}

        {editing && editing.kind === "action" && current && isAction(current) && (
          <form
            onSubmit={(e) => void submit(e)}
            onChange={clearErrors}
            aria-label={`Edit ${current.name}`}
            className="md3-form md3-form--fill"
          >
            <span className="md3-title-small">{current.name}</span>
            <InspectorTabs
              setup={
                <>
                  <PromptField
                    label="What should the model do?"
                    value={editing.input.query}
                    spellCheck={false}
                    placeholder="What this step asks the model; {{ step.field }} inserts a value"
                    scope={scopeFor(spec, current)}
                    onChange={(query) => patch({ query })}
                  />
                  <PromptField
                    label="How it should behave (optional)"
                    value={editing.input.instructions}
                    placeholder="Replaces the agent's role and goal for this step (blank keeps them)"
                    onChange={(instructions) => patch({ instructions })}
                  />
                  <label className="md3-field">
                    <span className="md3-body-small md3-field__label">Model</span>
                    <input
                      className="md3-text-field"
                      value={editing.input.model}
                      placeholder="A model of the agent's provider (blank keeps the agent's)"
                      autoComplete="off"
                      spellCheck={false}
                      onChange={(e) => patch({ model: e.target.value })}
                    />
                  </label>
                  <fieldset className="md3-schema__group">
                    <legend className="md3-body-small">Shape of the answer (output schema)</legend>
                    {editing.input.schema ? (
                      <>
                        <SchemaEditor
                          root
                          path="output_schema"
                          draft={editing.input.schema}
                          onChange={(schema) => patch({ schema })}
                        />
                        <button
                          type="button"
                          className="md3-button md3-button-text"
                          onClick={() => patch({ schema: undefined })}
                        >
                          Remove output schema
                        </button>
                      </>
                    ) : (
                      <button
                        type="button"
                        className="md3-button md3-button-tonal"
                        onClick={() => patch({ schema: emptySchemaDraft("object") })}
                      >
                        Add output schema
                      </button>
                    )}
                  </fieldset>
                </>
              }
              settings={
                <>
                  <label className="md3-field">
                    <span className="md3-body-small md3-field__label">
                      Creativity (temperature)
                    </span>
                    <input
                      className="md3-text-field"
                      value={editing.input.temperature}
                      placeholder="0 to 2 (blank keeps the agent's)"
                      autoComplete="off"
                      onChange={(e) => patch({ temperature: e.target.value })}
                    />
                  </label>
                  <label className="md3-checkbox-field">
                    <input
                      type="checkbox"
                      className="md3-checkbox"
                      checked={editing.input.confidenceGate}
                      onChange={(e) => patch({ confidenceGate: e.target.checked })}
                    />
                    <span className="md3-label-large">
                      Pause for a person when the model is not confident enough
                    </span>
                  </label>
                </>
              }
            />
            <PanelError messages={errors} />
            <PanelFooter
              save="Save step"
              disabled={busy}
              disabledReason="Saving, one moment."
              onCancel={close}
            />
          </form>
        )}

        {editing && editing.kind === "data" && current && isData(current) && (
          <form
            onSubmit={(e) => void submit(e)}
            onChange={clearErrors}
            aria-label={`Edit ${current.name}`}
            className="md3-form md3-form--fill"
          >
            <span className="md3-title-small">{current.name}</span>
            <InspectorTabs
              setup={
                <>
                  {editing.input.kind === "transform" && (
                    <fieldset className="md3-fieldset">
                      <legend className="md3-label-large">Values to work out</legend>
                      {editing.input.set.map((row, i) => (
                        <div key={i} className="md3-setrow">
                          <div className="md3-setrow__head">
                            <label className="md3-field">
                              <span className="md3-body-small md3-field__label">Name</span>
                              <input
                                className="md3-text-field"
                                aria-label={`Value ${i + 1} name`}
                                value={row.name}
                                spellCheck={false}
                                onChange={(e) => patchRow(i, { name: e.target.value })}
                              />
                            </label>
                            <button
                              type="button"
                              className="md3-button md3-button-text"
                              aria-label={`Remove value ${i + 1}`}
                              onClick={() => removeRow(i)}
                            >
                              Remove
                            </button>
                          </div>
                          <ExpressionField
                            label="How to work it out"
                            accessibleName={`Value ${i + 1} expression`}
                            value={row.expression}
                            scope={scopeFor(spec, current)}
                            multiline
                            onChange={(expression) => patchRow(i, { expression })}
                          />
                        </div>
                      ))}
                      <button
                        type="button"
                        className="md3-button md3-button-tonal"
                        onClick={addRow}
                      >
                        Add value
                      </button>
                    </fieldset>
                  )}
                  {editing.input.kind === "validate" && (
                    <>
                      <ExpressionField
                        label="Check that this is true"
                        value={editing.input.assert}
                        scope={scopeFor(spec, current)}
                        onChange={(assert) => patchData({ assert })}
                      />
                      <label className="md3-field">
                        <span className="md3-body-small md3-field__label">If the check fails</span>
                        <select
                          className="md3-text-field"
                          value={editing.input.onFail}
                          onChange={(e) => patchData({ onFail: e.target.value })}
                        >
                          <option value="fail">Stop the run (fail)</option>
                          <option value="skip">Skip this item (skip)</option>
                        </select>
                      </label>
                      <label className="md3-field">
                        <span className="md3-body-small md3-field__label">
                          Message when it fails (optional)
                        </span>
                        <input
                          className="md3-text-field"
                          value={editing.input.message}
                          onChange={(e) => patchData({ message: e.target.value })}
                        />
                      </label>
                    </>
                  )}
                  {editing.input.kind === "show" && (
                    <>
                      <label className="md3-field">
                        <span className="md3-body-small md3-field__label">Message</span>
                        <textarea
                          className="md3-text-field"
                          rows={2}
                          value={editing.input.text}
                          onChange={(e) => patchData({ text: e.target.value })}
                        />
                      </label>
                      <label className="md3-field">
                        <span className="md3-body-small md3-field__label">Kind of message</span>
                        <select
                          className="md3-text-field"
                          value={editing.input.level}
                          onChange={(e) => patchData({ level: e.target.value })}
                        >
                          <option value="info">Note</option>
                          <option value="success">Good news</option>
                          <option value="warning">Heads up</option>
                        </select>
                      </label>
                    </>
                  )}
                  {editing.input.kind === "dedupe" && (
                    <>
                      <ExpressionField
                        label="What makes an item the same (key)"
                        value={editing.input.key}
                        scope={scopeFor(spec, current)}
                        onChange={(key) => patchData({ key })}
                      />
                      <label className="md3-field">
                        <span className="md3-body-small md3-field__label">
                          Remember it for (e.g. 24h)
                        </span>
                        <input
                          className="md3-text-field"
                          value={editing.input.ttl}
                          onChange={(e) => patchData({ ttl: e.target.value })}
                        />
                      </label>
                    </>
                  )}
                </>
              }
            />
            <PanelError messages={errors} />
            <PanelFooter
              save="Save step"
              disabled={busy}
              disabledReason="Saving, one moment."
              onCancel={close}
            />
          </form>
        )}

        {editing && editing.kind === "branch" && current && isBranch(current) && (
          <form
            onSubmit={(e) => void submit(e)}
            onChange={clearErrors}
            aria-label={`Edit ${current.name}`}
            className="md3-form md3-form--fill"
          >
            <span className="md3-title-small">{current.name}</span>
            <InspectorTabs
              setup={
                <>
                  <ExpressionField
                    label={
                      editing.input.mode === "if"
                        ? "Go this way when this is true"
                        : "Choose by this value"
                    }
                    value={editing.input.expression}
                    scope={scopeFor(spec, current)}
                    onChange={(expression) =>
                      setEditing((e) =>
                        e && e.kind === "branch" ? { ...e, input: { ...e.input, expression } } : e,
                      )
                    }
                  />
                  <p className="md3-body-small md3-field__hint">
                    The arms are the steps below it in this list: edit, delete or add to them there.
                  </p>
                </>
              }
            />
            <PanelError messages={errors} />
            <PanelFooter
              save="Save step"
              disabled={busy}
              disabledReason="Saving, one moment."
              onCancel={close}
            />
          </form>
        )}

        {editing && editing.kind === "foreach" && current && isForEach(current) && (
          <form
            onSubmit={(e) => void submit(e)}
            onChange={clearErrors}
            aria-label={`Edit ${current.name}`}
            className="md3-form md3-form--fill"
          >
            <span className="md3-title-small">{current.name}</span>
            <InspectorTabs
              setup={
                <>
                  <ExpressionField
                    label="List to go through"
                    value={editing.input.items}
                    scope={scopeFor(spec, current)}
                    onChange={(items) => patchLoop({ items })}
                  />
                  <label className="md3-field">
                    <span className="md3-body-small md3-field__label">Name for each item</span>
                    <input
                      className="md3-text-field"
                      value={editing.input.as}
                      spellCheck={false}
                      onChange={(e) => patchLoop({ as: e.target.value })}
                    />
                  </label>
                </>
              }
              settings={
                <>
                  <label className="md3-field">
                    <span className="md3-body-small md3-field__label">How many at once</span>
                    <input
                      className="md3-text-field"
                      value={editing.input.concurrency}
                      placeholder="1 to 32 (blank runs one at a time)"
                      autoComplete="off"
                      onChange={(e) => patchLoop({ concurrency: e.target.value })}
                    />
                  </label>
                  {editing.input.onError === "keep" ? (
                    <p className="md3-body-small md3-field__hint">
                      This loop sends a failed item to another step (on_error goto). That is edited
                      in the YAML.
                    </p>
                  ) : (
                    <>
                      <label className="md3-field">
                        <span className="md3-body-small md3-field__label">If an item fails</span>
                        <select
                          className="md3-text-field"
                          value={editing.input.onError}
                          onChange={(e) =>
                            patchLoop({ onError: e.target.value as ForEachEditInput["onError"] })
                          }
                        >
                          <option value="">Default (stop the run)</option>
                          <option value="fail">Stop the run (fail)</option>
                          <option value="continue">Go on with the next item (continue)</option>
                          <option value="retry">Try again (retry)</option>
                        </select>
                      </label>
                      {editing.input.onError === "retry" && (
                        <label className="md3-field">
                          <span className="md3-body-small md3-field__label">Tries</span>
                          <input
                            className="md3-text-field"
                            value={editing.input.retries}
                            autoComplete="off"
                            onChange={(e) => patchLoop({ retries: e.target.value })}
                          />
                        </label>
                      )}
                    </>
                  )}
                </>
              }
            />
            <PanelError messages={errors} />
            <PanelFooter
              save="Save step"
              disabled={busy}
              disabledReason="Saving, one moment."
              onCancel={close}
            />
          </form>
        )}

        {editing && editing.kind === "simple" && current && isSimple(current) && (
          <form
            onSubmit={(e) => void submit(e)}
            onChange={clearErrors}
            aria-label={`Edit ${current.name}`}
            className="md3-form md3-form--fill"
          >
            <span className="md3-title-small">{current.name}</span>
            <InspectorTabs
              setup={
                <>
                  {editing.input.kind === "tool" && (
                    <label className="md3-field">
                      <span className="md3-body-small md3-field__label">Tool to call</span>
                      <select
                        className="md3-text-field"
                        value={editing.input.tool}
                        onChange={(e) => patchSimple({ tool: e.target.value })}
                      >
                        {!toolNames.includes(editing.input.tool) && (
                          <option value={editing.input.tool}>
                            {editing.input.tool} (not defined)
                          </option>
                        )}
                        {toolNames.map((name) => (
                          <option key={name} value={name}>
                            {name}
                          </option>
                        ))}
                      </select>
                    </label>
                  )}
                  {editing.input.kind === "stop" && (
                    <>
                      <PromptField
                        label="Why the run ends here"
                        value={editing.input.reason}
                        spellCheck={false}
                        placeholder="Why the run ends here; {{ step.field }} inserts a value"
                        scope={scopeFor(spec, current)}
                        onChange={(reason) => patchSimple({ reason })}
                      />
                      <label className="md3-field">
                        <span className="md3-body-small md3-field__label">End the run as</span>
                        <select
                          className="md3-text-field"
                          value={editing.input.status}
                          onChange={(e) => patchSimple({ status: e.target.value })}
                        >
                          <option value="">Default (completed)</option>
                          <option value="completed">completed</option>
                          <option value="skipped">skipped</option>
                        </select>
                      </label>
                    </>
                  )}
                  {editing.input.kind === "approval" && (
                    <PromptField
                      label="Message for the approver"
                      value={editing.input.message}
                      spellCheck={false}
                      placeholder="Shown to the approver; {{ step.field }} inserts a value"
                      scope={scopeFor(spec, current)}
                      onChange={(message) => patchSimple({ message })}
                    />
                  )}
                </>
              }
            />
            <PanelError messages={errors} />
            <PanelFooter
              save="Save step"
              disabled={busy}
              disabledReason="Saving, one moment."
              onCancel={close}
            />
          </form>
        )}

        {only === undefined && (
          <ul className="md3-doctor__list" data-testid="steps-list">
            {refs.map((ref) => (
              <DeletableRow
                // Keyed by name, so a moved step's row (and the focus on its button) moves with it.
                key={`${ref.name}#${refs.slice(0, refs.indexOf(ref)).filter((r) => r.name === ref.name).length}`}
                spec={spec}
                noun="step"
                name={ref.name}
                hint={`${ref.kind}${ref.within.length > 0 ? ` in ${ref.within.join(" > ")}` : ""}`}
                extra={insideCount(refs, ref)}
                disabled={busy || editing !== null}
                onRemove={onRemove && (() => onRemove({ op: "step.remove", step: ref.name }))}
                onRename={onRename && ((to) => onRename({ op: "step.rename", step: ref.name, to }))}
                usedIn={usedIn(spec, { step: ref.name })}
                move={
                  onMove &&
                  (() => {
                    const { place, index, length } = listOf(refs, ref);
                    return {
                      canUp: index > 0,
                      canDown: index < length - 1,
                      run: (direction) =>
                        onMove({
                          op: "step.move",
                          step: ref.name,
                          to: { in: place, index: direction === "up" ? index - 1 : index + 1 },
                        }),
                    };
                  })()
                }
              >
                {(isAction(ref) ||
                  isData(ref) ||
                  isSimple(ref) ||
                  isForEach(ref) ||
                  isBranch(ref)) && (
                  <button
                    type="button"
                    className="md3-button md3-button-text"
                    disabled={busy || editing !== null || (!modern && !isSimple(ref))}
                    aria-label={`Edit ${ref.name}`}
                    onClick={() => {
                      setErrors([]);
                      setEditing(editingFor(ref));
                    }}
                  >
                    Edit
                  </button>
                )}
                {NOT_EDITABLE[ref.kind] && (
                  <span className="md3-body-small md3-field__hint">{NOT_EDITABLE[ref.kind]}</span>
                )}
              </DeletableRow>
            ))}
          </ul>
        )}

        {only === undefined && onEditTool && (
          <>
            <span className="md3-title-small">Tools</span>
            <ul className="md3-doctor__list" data-testid="tools-list">
              {(spec.agent.tools ?? []).map((tool, index) => (
                <DeletableRow
                  key={tool.name}
                  spec={spec}
                  noun="tool"
                  name={tool.name}
                  hint={tool.action === "component" ? `${tool.use} ${tool.op}` : tool.action}
                  disabled={busy || editing !== null}
                  onRemove={onRemove && (() => onRemove({ op: "tool.remove", tool: tool.name }))}
                  onRename={
                    onRename && ((to) => onRename({ op: "tool.rename", tool: tool.name, to }))
                  }
                  usedIn={usedIn(spec, { tool: tool.name })}
                >
                  <button
                    type="button"
                    className="md3-button md3-button-text"
                    disabled={busy || editing !== null}
                    aria-label={`Edit tool ${tool.name}`}
                    onClick={() => onEditTool(index)}
                  >
                    Edit
                  </button>
                </DeletableRow>
              ))}
            </ul>
          </>
        )}
      </div>
    </FieldProblemsContext.Provider>
  );
}
