import { useState } from "react";

// ADR-0063 / KAM-271: a step's input or output as labelled fields a person can scan, instead of a JSON dump.
// Fields | Table | JSON, as in n8n, and Copy, stay one click away.

const MAX_ITEMS = 12;
const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** Nothing worth showing: no value, an empty string, or only empty values. */
export function isEmptyData(value: unknown): boolean {
  if (value === undefined || value === null || value === "") return true;
  if (Array.isArray(value)) return value.length === 0;
  if (isRecord(value)) return Object.values(value).every(isEmptyData);
  return false;
}

export function asJson(value: unknown): string {
  return value === undefined ? "" : (JSON.stringify(value, null, 2) ?? String(value));
}

/** A list of plain values reads fine beside its name. */
const isFlat = (v: object) =>
  Array.isArray(v) && v.every((x) => x === null || typeof x !== "object");

function Value({ value, depth }: { value: unknown; depth: number }) {
  if (value === null || value === undefined || value === "") {
    return <span className="md3-fields__empty">empty</span>;
  }
  if (typeof value === "boolean") return <span>{value ? "yes" : "no"}</span>;
  if (typeof value !== "object") return <span className="md3-fields__text">{String(value)}</span>;
  if (Array.isArray(value)) {
    if (value.every((v) => v === null || typeof v !== "object")) {
      return (
        <ul className="md3-fields__list">
          {value.slice(0, MAX_ITEMS).map((v, i) => (
            <li key={i}>
              <Value value={v} depth={depth + 1} />
            </li>
          ))}
          {value.length > MAX_ITEMS && (
            <li className="md3-fields__empty">and {value.length - MAX_ITEMS} more</li>
          )}
        </ul>
      );
    }
    return (
      <ol className="md3-fields__list md3-fields__list--items">
        {value.slice(0, MAX_ITEMS).map((v, i) => (
          <li key={i}>
            <Value value={v} depth={depth + 1} />
          </li>
        ))}
        {value.length > MAX_ITEMS && (
          <li className="md3-fields__empty">and {value.length - MAX_ITEMS} more</li>
        )}
      </ol>
    );
  }
  return <Fields value={value as Record<string, unknown>} depth={depth + 1} />;
}

function Fields({ value, depth }: { value: Record<string, unknown>; depth: number }) {
  const entries = Object.entries(value);
  if (entries.length === 0) return <span className="md3-fields__empty">empty</span>;
  return (
    <dl className={`md3-fields${depth > 0 ? " md3-fields--nested" : ""}`}>
      {entries.map(([key, v]) => (
        <div
          key={key}
          // A value that holds more fields goes under its name, not beside it: side by side, each level of nesting
          // squeezes the next into a narrower column.
          className={`md3-fields__row${typeof v === "object" && v !== null && !isFlat(v) ? " md3-fields__row--stack" : ""}`}
        >
          <dt className="md3-label-medium">{key}</dt>
          <dd>
            <Value value={v} depth={depth} />
          </dd>
        </div>
      ))}
    </dl>
  );
}

type Mode = "fields" | "table" | "json";
const MODE_WORD: Record<Mode, string> = { fields: "Fields", table: "Table", json: "JSON" };
const MAX_COLUMNS = 8;
const MAX_ROWS = 50;

/** The rows a Table view can show: a list of records, or the first field of a record that holds one. */
export function tableRows(value: unknown): Record<string, unknown>[] | undefined {
  const rows = (v: unknown) =>
    Array.isArray(v) && v.length > 0 && v.every(isRecord)
      ? (v as Record<string, unknown>[])
      : undefined;
  if (Array.isArray(value)) return rows(value);
  if (isRecord(value)) {
    for (const v of Object.values(value)) {
      const found = rows(v);
      if (found) return found;
    }
  }
  return undefined;
}

const cell = (v: unknown): string =>
  v === undefined || v === null ? "" : typeof v === "object" ? JSON.stringify(v) : String(v);

function Table({ rows }: { rows: Record<string, unknown>[] }) {
  const columns = [...new Set(rows.flatMap((r) => Object.keys(r)))].slice(0, MAX_COLUMNS);
  return (
    <div className="md3-datafields__tablewrap">
      <table className="md3-datafields__table">
        <thead>
          <tr>
            {columns.map((c) => (
              <th key={c} scope="col">
                {c}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.slice(0, MAX_ROWS).map((r, i) => (
            <tr key={i}>
              {columns.map((c) => (
                <td key={c}>{cell(r[c])}</td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
      {rows.length > MAX_ROWS && (
        <p className="md3-fields__empty">and {rows.length - MAX_ROWS} more</p>
      )}
    </div>
  );
}

/** One way to look at any step's data: Fields, Table (when it is a list of records) or JSON (ADR-0063, n8n's pattern). */
export function DataFields({ value, testId }: { value: unknown; testId: string }) {
  const [picked, setPicked] = useState<Mode>("fields");
  const [copied, setCopied] = useState(false);
  const json = asJson(value);
  const rows = tableRows(value);
  const modes: Mode[] = rows ? ["fields", "table", "json"] : ["fields", "json"];
  const mode: Mode = modes.includes(picked) ? picked : "fields";
  async function copy() {
    try {
      await navigator.clipboard.writeText(json);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      // No clipboard (an insecure page, a locked-down browser): the JSON view is still there to select.
    }
  }
  return (
    <div className="md3-datafields" data-testid={testId}>
      <div className="md3-datafields__bar">
        <div className="md3-datafields__seg" role="group" aria-label="View data as">
          {modes.map((m) => (
            <button key={m} type="button" aria-pressed={mode === m} onClick={() => setPicked(m)}>
              {MODE_WORD[m]}
            </button>
          ))}
        </div>
        <button type="button" className="md3-button md3-button-text" onClick={() => void copy()}>
          {copied ? "Copied" : "Copy"}
        </button>
      </div>
      {mode === "json" ? (
        <pre className="md3-code-block">{json}</pre>
      ) : mode === "table" && rows ? (
        <Table rows={rows} />
      ) : isRecord(value) ? (
        <Fields value={value} depth={0} />
      ) : (
        <Value value={value} depth={0} />
      )}
    </div>
  );
}
