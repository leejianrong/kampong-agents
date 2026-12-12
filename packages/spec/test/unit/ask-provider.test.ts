import { describe, expect, it } from "vitest";
import { parseSpec } from "../../src/index.js";

// ADR-0069 / KAM-363: `ask` is a model provider that needs no key; every other cloud provider still does.
const withModel = (model: string) => `version: "1.1"
agent:
  id: a
  name: A
  role: r
  goal: g
  model:
${model}
  workflow:
    - step: s
      action: x
`;

describe("model.provider: ask", () => {
  it("validates with no api_key", () => {
    const r = parseSpec(withModel("    provider: ask\n    name: person"));
    expect(r.errors).toEqual([]);
    expect(r.spec?.agent.model?.provider).toBe("ask");
  });

  it("still requires a key for a cloud provider, and the message names ask as keyless", () => {
    const r = parseSpec(withModel("    provider: openai\n    name: gpt"));
    expect(r.errors[0]?.message).toContain('only "ollama" and "ask" may omit it');
  });
});
