import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { QuestionModal } from "../../src/QuestionModal.js";

// ADR-0069 / KAM-365: a model step on the `ask` provider is answered in a dialog that shows what a model would see.

describe("QuestionModal", () => {
  it("shows the instructions, prompt and answer shape, and sends the typed answer", () => {
    const onAnswer = vi.fn();
    render(
      <QuestionModal
        question={{
          runId: "r1",
          instructions: "Be brief.",
          prompt: "Name a colour.",
          answerShape: '{ "colour": string }',
        }}
        onAnswer={onAnswer}
      />,
    );
    expect(screen.getByTestId("question-instructions").textContent).toContain("Be brief.");
    expect(screen.getByTestId("question-prompt").textContent).toContain("Name a colour.");
    expect(screen.getByTestId("question-shape").textContent).toContain("colour");
    const send = screen.getByRole("button", { name: "Send answer" });
    expect((send as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(screen.getByLabelText("Your answer"), { target: { value: "green" } });
    fireEvent.click(send);
    expect(onAnswer).toHaveBeenCalledWith("green");
  });

  it("says what was wrong when the person is asked again", () => {
    render(
      <QuestionModal
        question={{ runId: "r1", instructions: "i", prompt: "p", problems: ["colour is required"] }}
        onAnswer={() => {}}
      />,
    );
    expect(screen.getByTestId("question-problems").textContent).toContain("colour is required");
  });
});
