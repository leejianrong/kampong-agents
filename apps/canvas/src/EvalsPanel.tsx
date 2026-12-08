import { DataFields, isEmptyData } from "./DataFields.js";
import { runMessages } from "./runMessages.js";
import type { RunEntry } from "./runSession.js";
import { summarizeRun } from "./runSummary.js";

// The Evals view (finding 4). Datasets and scoring are V13 (KAM-260/261); until then this reads this session's runs
// as examples: what each was run with, how it ended and what it said or produced, side by side so two runs compare at a
// glance. Nothing is stored.

const messages = (entry: RunEntry) => runMessages(entry.tracker);

export function EvalsPanel({ runs }: { runs: readonly RunEntry[] }) {
  if (runs.length === 0) {
    return (
      <p className="md3-body-medium" data-testid="evals-empty">
        No runs to compare yet. Run the workflow with different inputs and they line up here.
      </p>
    );
  }
  return (
    <div data-testid="evals-examples">
      <p className="md3-body-small md3-field__hint">
        This session's runs as examples. Saved datasets and scoring come later.
      </p>
      <table className="md3-evals__table">
        <thead>
          <tr>
            <th scope="col">Run</th>
            <th scope="col">Ran with</th>
            <th scope="col">Result</th>
            <th scope="col">Output</th>
          </tr>
        </thead>
        <tbody>
          {runs.map((entry, i) => {
            const summary = summarizeRun(entry.state);
            return (
              <tr key={entry.id} data-testid="evals-row">
                <th scope="row">Run {runs.length - i}</th>
                <td>{entry.ranWith ?? (entry.input || "default input")}</td>
                <td>
                  <span className={`md3-status-pill md3-status-pill--${summary.kind}`}>
                    <span aria-hidden="true">{summary.icon}</span> {summary.label}
                  </span>
                </td>
                <td>
                  {messages(entry).length > 0 ? (
                    messages(entry).map((m, k) => (
                      <p key={k} className="md3-body-medium" data-testid="evals-message">
                        {m.message}
                      </p>
                    ))
                  ) : isEmptyData(entry.state.finalOutput) ? (
                    "Nothing"
                  ) : (
                    <DataFields value={entry.state.finalOutput} testId="evals-output" />
                  )}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
