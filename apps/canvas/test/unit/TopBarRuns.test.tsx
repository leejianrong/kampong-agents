import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TopBar } from "../../src/TopBar.js";

// UX baseline finding 4: the top bar's view switch has a Runs view, once there is a run to list.
describe("TopBar Runs view", () => {
  afterEach(cleanup);
  const run = { id: "run", surface: "run", label: "Test Run", run: () => {} } as never;

  it("shows nothing until a run exists", () => {
    render(<TopBar name="x" saveState="saved" actions={[run]} onRuns={() => {}} runCount={0} />);
    expect(screen.queryByTestId("view-runs")).toBeNull();
  });

  it("shows the count, reflects the open state and toggles", () => {
    const onRuns = vi.fn();
    render(
      <TopBar name="x" saveState="saved" actions={[run]} runCount={3} runsActive onRuns={onRuns} />,
    );
    const button = screen.getByTestId("view-runs");
    expect(button.textContent).toBe("Runs 3");
    expect(button.getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(button);
    expect(onRuns).toHaveBeenCalled();
  });

  it("draws Evals only when the app offers it", () => {
    const { rerender } = render(<TopBar name="x" saveState="saved" actions={[run]} />);
    expect(screen.queryByTestId("view-evals")).toBeNull();
    rerender(
      <TopBar
        name="x"
        saveState="saved"
        actions={[run]}
        evals={{ active: false, onOpen: () => {} }}
      />,
    );
    expect(screen.getByTestId("view-evals").textContent).toBe("Evals");
    // KAM-384: a first-timer who hovers the tab learns what it is.
    expect(screen.getByTestId("view-evals").title).toBe("Compare runs side by side");
  });
});
