import { describe, expect, it } from "vitest";
import { parseSpec } from "@kampong/spec";
import type { AgentSpec } from "@kampong/spec";
import {
  hostedModelProblem,
  hostedUnsupportedFeature,
  ModelNotConfiguredError,
  UnsupportedOnHostedError,
} from "../../src/run/manager.js";

// KAM-351: a spec with a step that asks the model but no agent.model is refused with a 422-shaped error the author
// can act on, not left to throw a 500 from the model client.
const spec = (body: string): AgentSpec =>
  parseSpec(`version: "1.1"\nagent:\n  id: t\n  name: T\n  role: r\n  goal: g\n${body}`)
    .spec as AgentSpec;

describe("hostedModelProblem", () => {
  it("names the missing model when a step asks one", () => {
    const err = hostedModelProblem(spec("  workflow:\n    - step: s\n      action: summarise\n"));
    expect(err).toBeInstanceOf(ModelNotConfiguredError);
    expect(err).toBeInstanceOf(UnsupportedOnHostedError);
    expect(err!.message).toContain("agent.model");
    expect(err!.message).not.toContain("not available on the hosted server");
  });

  it("finds an asking step inside a loop", () => {
    const err = hostedModelProblem(
      spec(
        '  vars:\n    xs: [1]\n  workflow:\n    - step: each\n      foreach:\n        items: "input.xs"\n        as: i\n        steps:\n          - step: s\n            action: summarise\n',
      ),
    );
    expect(err).toBeDefined();
  });

  it("allows a workflow with no model step and no model", () => {
    expect(
      hostedModelProblem(spec("  workflow:\n    - step: s\n      type: show\n      text: hello\n")),
    ).toBeUndefined();
  });

  it("allows an asking step when a model is configured", () => {
    expect(
      hostedModelProblem(
        spec(
          "  model:\n    provider: ollama\n    name: llama3\n  workflow:\n    - step: s\n      action: summarise\n",
        ),
      ),
    ).toBeUndefined();
  });

  it("lets the ask model provider run on the hosted server: a workspace member answers in the canvas (ADR-0069, KAM-367)", () => {
    const asks = spec(
      "  model:\n    provider: ask\n    name: person\n  workflow:\n    - step: s\n      action: x\n",
    );
    expect(hostedUnsupportedFeature(asks)).toBeUndefined();
    expect(hostedUnsupportedFeature(asks, { webhook: true })).toBeUndefined();
  });
});
