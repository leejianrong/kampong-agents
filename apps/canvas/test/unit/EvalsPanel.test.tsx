import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { EvalsPanel } from "../../src/EvalsPanel.js";

describe("EvalsPanel", () => {
  afterEach(cleanup);
  const run = (id: string, input: string, output: unknown, msg?: string) =>
    ({
      id,
      input,
      ranWith: input,
      startedAt: 0,
      state: { status: "completed", finalOutput: output },
      tracker: {
        entries: msg
          ? { s: { outcome: "completed", output: { message: msg, level: "info" } } }
          : {},
      },
    }) as never;

  it("says so with no runs", () => {
    render(<EvalsPanel runs={[]} />);
    expect(screen.getByTestId("evals-empty")).toBeTruthy();
  });

  it("lines runs up as examples, newest first, with what each was run with", () => {
    render(<EvalsPanel runs={[run("b", "second", { a: 2 }), run("a", "first", { a: 1 })]} />);
    const rows = screen.getAllByTestId("evals-row");
    expect(rows).toHaveLength(2);
    expect(rows[0]!.textContent).toContain("Run 2");
    expect(rows[0]!.textContent).toContain("second");
    expect(rows[1]!.textContent).toContain("first");
  });

  it("shows what the workflow said when a step showed a message", () => {
    render(<EvalsPanel runs={[run("a", "x", { big: "dump" }, "Bring an umbrella")]} />);
    expect(screen.getByTestId("evals-message").textContent).toBe("Bring an umbrella");
  });
});
