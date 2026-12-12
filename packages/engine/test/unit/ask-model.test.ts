import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { parseSpec } from "@kampong/spec";
import type { AgentSpec } from "@kampong/spec";
import { StructuredOutputError, createMastraModelClient } from "../../src/model.js";

// ADR-0069 / KAM-363: the `ask` provider answers a model step from a person or a coding agent.
const spec = parseSpec(`version: "1.1"
agent:
  id: asker
  name: Asker
  role: r
  goal: g
  model:
    provider: ask
    name: person
  workflow:
    - step: s
      action: say something
`).spec as AgentSpec;

describe("the ask provider", () => {
  it("needs no key, and hands the question to the handler exactly as a model would see it", async () => {
    const ask = vi.fn(async () => "  hello  ");
    const client = createMastraModelClient(spec, {}, { ask });
    const text = await client.generateText({ instructions: "be brief", prompt: "greet" });
    expect(text).toBe("  hello  ");
    expect(ask).toHaveBeenCalledWith({ instructions: "be brief", prompt: "greet" });
  });

  it("validates a structured answer against the schema and returns it typed", async () => {
    const schema = z.object({ category: z.enum(["bug", "idea"]), n: z.number() });
    const ask = vi.fn(async () => '{"category":"bug","n":2}');
    const client = createMastraModelClient(spec, {}, { ask });
    await expect(
      client.generateStructured({ instructions: "i", prompt: "p", schema }),
    ).resolves.toEqual({
      category: "bug",
      n: 2,
    });
    expect(ask.mock.calls[0]![0].schema).toBe(schema);
  });

  it("takes plain text for a string schema", async () => {
    const client = createMastraModelClient(spec, {}, { ask: async () => "just words" });
    await expect(
      client.generateStructured({ instructions: "i", prompt: "p", schema: z.string() }),
    ).resolves.toBe("just words");
  });

  it("fails with the problems listed when the answer does not fit, so the step can ask again", async () => {
    const schema = z.object({ category: z.enum(["bug", "idea"]) });
    const client = createMastraModelClient(spec, {}, { ask: async () => '{"category":"cat"}' });
    const err = await client
      .generateStructured({ instructions: "i", prompt: "p", schema })
      .catch((e) => e);
    expect(err).toBeInstanceOf(StructuredOutputError);
    expect(err.problems[0]).toContain("output.category");
  });

  it("says plainly that nothing can ask when no handler is given", async () => {
    const client = createMastraModelClient(spec, {});
    await expect(client.generateText({ instructions: "i", prompt: "p" })).rejects.toThrow(
      /needs a person or a coding agent/,
    );
  });
});
