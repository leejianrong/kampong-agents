import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { EXIT_SUCCESS, runCli } from "../../src/cli.js";
import { capture, capturePipedStdin } from "../unit/test-helpers.js";

// ADR-0069 / KAM-363: `kampong run` on a spec whose model is `ask` shows each model step on the terminal and takes
// the answer from stdin; `--model record` keeps the answers, and a later replay needs nobody.

const SPEC = `version: "1.1"
agent:
  id: asker
  name: "Asker"
  role: "R"
  goal: "G"
  model:
    provider: ask
    name: person
  workflow:
    - step: first
      action: name a colour
    - step: second
      action: name an animal
`;

describe("kampong run with model.provider: ask", () => {
  let dir: string;
  let spec: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "kampong-ask-"));
    spec = join(dir, "agent.yaml");
    writeFileSync(spec, SPEC);
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("asks once per model step on the terminal and uses the answers", async () => {
    const { io, out } = capturePipedStdin("green\nowl\n");
    const code = await runCli(["run", spec, "--input", "go"], io);
    expect(code).toBe(EXIT_SUCCESS);
    const shown = out.join("\n");
    expect(shown).toContain("A model step is asking you");
    expect(shown).toContain("name a colour");
    expect(shown).toContain("name an animal");
    expect(shown).toContain("green");
    expect(shown).toContain("owl");
  });

  it("fails with a reason, never a silent success, when stdin ends before the answers", async () => {
    const { io, err } = capture([]);
    const code = await runCli(["run", spec, "--input", "go"], io);
    expect(code).not.toBe(EXIT_SUCCESS);
    expect(err.join("\n")).toMatch(/stdin closed first|needed an answer/);
  });

  it("records the answers, and a replay then runs with nobody to ask", async () => {
    const fixtures = join(dir, "fixtures");
    const recorded = capturePipedStdin("green\nowl\n");
    expect(
      await runCli(
        ["run", spec, "--input", "go", "--model", "record", "--fixtures", fixtures],
        recorded.io,
      ),
    ).toBe(EXIT_SUCCESS);
    expect(existsSync(fixtures)).toBe(true);
    expect(readdirSync(fixtures).some((f) => f.startsWith("@model."))).toBe(true);

    const replayed = capture([]);
    expect(
      await runCli(
        ["run", spec, "--input", "go", "--model", "replay", "--fixtures", fixtures],
        replayed.io,
      ),
    ).toBe(EXIT_SUCCESS);
    const shown = replayed.out.join("\n");
    expect(shown).not.toContain("A model step is asking you");
    expect(shown).toContain("green");
    expect(shown).toContain("owl");
  });
});
