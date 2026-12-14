import { describe, expect, it } from "vitest";
import type { AgentSpec } from "@kampong/spec";
import { RunManager, type PendingQuestion } from "../../src/run-manager.js";

// ADR-0069 / KAM-365: a model step on the `ask` provider waits in the run manager for an answer from the canvas
// or the HTTP API; the run goes on with that answer.

const ASK_SPEC: AgentSpec = {
  version: "1.1",
  agent: {
    id: "asker",
    name: "Asker",
    role: "R",
    goal: "G",
    model: { provider: "ask", name: "person" },
    workflow: [{ step: "first", action: "name a colour" }],
  },
} as AgentSpec;

function nextQuestion(manager: RunManager): Promise<PendingQuestion> {
  return new Promise((resolve) => {
    manager.questionEvents.once("change", (_id: string, q: PendingQuestion | null) => resolve(q!));
  });
}

describe("RunManager with model.provider: ask", () => {
  it("parks the model step as a question and finishes the run with the answer", async () => {
    const manager = new RunManager();
    const asked = nextQuestion(manager);
    const { id } = await manager.start(ASK_SPEC, "go");
    const question = await asked;
    expect(question.runId).toBe(id);
    expect(question.prompt).toContain("name a colour");
    expect(manager.questionOf(id)).toEqual(question);
    expect(manager.get(id)!.getState().status).toBe("running");

    const done = manager.settle(id, 5000);
    expect(manager.answer(id, "green")).toBe(true);
    const state = await done;
    expect(state?.status).toBe("completed");
    expect(JSON.stringify(state)).toContain("green");
    expect(manager.questionOf(id)).toBeUndefined();
  });

  it("refuses an answer for a run with nothing waiting", () => {
    expect(new RunManager().answer("nope", "x")).toBe(false);
  });
});
