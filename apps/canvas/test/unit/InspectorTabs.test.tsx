import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { InspectorTabs, NO_RUN_YET } from "../../src/InspectorTabs.js";
import { InspectorRunContext } from "../../src/InspectorRunContext.js";

// KAM-212: the shell every node form sits in. ARIA tabs pattern, nothing invented on Output and Test.

const names = () => screen.getAllByRole("tab").map((t) => t.textContent);

describe("InspectorTabs", () => {
  afterEach(cleanup);

  it("has Setup, Output, Test and Settings, with Setup open", () => {
    render(<InspectorTabs setup={<input aria-label="Field" />} />);
    expect(screen.getByRole("tablist")).toBeTruthy();
    expect(names()).toEqual(["Setup", "Output", "Test", "Settings"]);
    expect(screen.getByRole("tab", { name: "Setup" }).getAttribute("aria-selected")).toBe("true");
    expect(screen.getByRole("tabpanel", { name: "Setup" })).toBeTruthy();
    expect(screen.getAllByRole("tabpanel")).toHaveLength(1);
  });

  it("links each tab to its panel and keeps one tab in the tab order", () => {
    render(<InspectorTabs setup={<p>s</p>} />);
    for (const tab of screen.getAllByRole("tab")) {
      const panel = document.getElementById(tab.getAttribute("aria-controls") ?? "");
      expect(panel?.getAttribute("aria-labelledby")).toBe(tab.id);
    }
    const stops = screen.getAllByRole("tab").filter((t) => t.tabIndex === 0);
    expect(stops.map((t) => t.textContent)).toEqual(["Setup"]);
  });

  it("moves with the arrow keys, wrapping, and Home and End", () => {
    render(<InspectorTabs setup={<p>s</p>} />);
    const selected = () =>
      screen.getAllByRole("tab").find((t) => t.getAttribute("aria-selected") === "true")
        ?.textContent;
    const list = screen.getByRole("tablist");
    fireEvent.keyDown(list, { key: "ArrowRight" });
    expect(selected()).toBe("Output");
    expect(document.activeElement).toBe(screen.getByRole("tab", { name: "Output" }));
    fireEvent.keyDown(list, { key: "End" });
    expect(selected()).toBe("Settings");
    fireEvent.keyDown(list, { key: "ArrowRight" });
    expect(selected()).toBe("Setup");
    fireEvent.keyDown(list, { key: "ArrowLeft" });
    expect(selected()).toBe("Settings");
    fireEvent.keyDown(list, { key: "Home" });
    expect(selected()).toBe("Setup");
  });

  it("says to run the workflow on Output and Test, and shows no data", () => {
    render(<InspectorTabs setup={<p>s</p>} />);
    for (const tab of ["Output", "Test"]) {
      fireEvent.click(screen.getByRole("tab", { name: tab }));
      const panel = screen.getByRole("tabpanel", { name: tab });
      expect(panel.textContent).toContain(NO_RUN_YET);
      expect(panel.querySelector("pre, code, table")).toBeNull();
    }
  });

  it("keeps what was typed on a tab when another is opened", () => {
    render(<InspectorTabs setup={<p>s</p>} settings={<input aria-label="Creativity" />} />);
    fireEvent.click(screen.getByRole("tab", { name: "Settings" }));
    fireEvent.change(screen.getByLabelText("Creativity"), { target: { value: "0.4" } });
    fireEvent.click(screen.getByRole("tab", { name: "Setup" }));
    fireEvent.click(screen.getByRole("tab", { name: "Settings" }));
    expect((screen.getByLabelText("Creativity") as HTMLInputElement).value).toBe("0.4");
  });

  it("says so when a step has no settings", () => {
    render(<InspectorTabs setup={<p>s</p>} />);
    fireEvent.click(screen.getByRole("tab", { name: "Settings" }));
    expect(screen.getByTestId("no-settings")).toBeTruthy();
  });
});

describe("InspectorTabs: Output shows the run on screen", () => {
  afterEach(cleanup);
  const open = (info: unknown, input?: unknown) => {
    render(
      <InspectorRunContext.Provider value={{ info, input } as never}>
        <InspectorTabs setup={<p>s</p>} />
      </InspectorRunContext.Provider>,
    );
    fireEvent.click(screen.getByRole("tab", { name: "Output" }));
  };

  it("shows the step's output in the data viewer once it has run", () => {
    open({ status: "passed", output: { message: "Bring an umbrella", level: "warning" } });
    const out = screen.getByTestId("inspector-output");
    expect(out.textContent).toContain("Bring an umbrella");
    expect(
      within(screen.getByRole("tabpanel", { name: "Output" })).queryByTestId("run-placeholder"),
    ).toBeNull();
  });

  it("says why a step failed instead of showing output", () => {
    open({ status: "failed", message: "Usage limit reached" });
    expect(screen.getByTestId("inspector-output-error").textContent).toContain("Usage limit");
  });

  it("keeps the placeholder when the step has not run", () => {
    open({ status: "skipped" });
    const panel = screen.getByRole("tabpanel", { name: "Output" });
    expect(within(panel).getByTestId("run-placeholder").textContent).toContain(NO_RUN_YET);
  });
});

describe("InspectorTabs: Input and Output side by side", () => {
  afterEach(cleanup);
  const mount = (value: unknown) =>
    render(
      <InspectorRunContext.Provider value={value as never}>
        <InspectorTabs setup={<p>setup field</p>} />
      </InspectorRunContext.Provider>,
    );

  it("offers the full-screen view before a run too, with placeholders", () => {
    mount(undefined);
    fireEvent.click(screen.getByTestId("inspector-expand"));
    expect(document.querySelector(".md3-inspector-tabs")!.getAttribute("data-expanded")).toBe(
      "true",
    );
    expect(screen.getAllByTestId("run-placeholder").length).toBeGreaterThan(0);
  });

  it("shows the input, the setup and the output together once a run has data", () => {
    mount({
      info: { status: "passed", output: { answer: 42 } },
      input: { input: "hello" },
    });
    const panel = (kind: string) => document.querySelector(`.md3-inspector-tabs__panel--${kind}`)!;
    expect(panel("test").hasAttribute("hidden")).toBe(true);
    fireEvent.click(screen.getByTestId("inspector-expand"));
    const tabs = document.querySelector(".md3-inspector-tabs")!;
    expect(tabs.getAttribute("data-expanded")).toBe("true");
    for (const kind of ["setup", "output", "test"]) {
      expect(panel(kind).hasAttribute("hidden")).toBe(false);
    }
    expect(screen.getByTestId("inspector-input").textContent).toContain("hello");
    expect(screen.getByTestId("inspector-output").textContent).toContain("42");
    fireEvent.click(screen.getByTestId("inspector-expand"));
    expect(tabs.getAttribute("data-expanded")).toBeNull();
  });
});
