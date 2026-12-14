import { useState } from "react";
import type { PendingQuestionDto } from "./api.js";

// ADR-0069: a model step on the `ask` provider waits here. It shows what a model would see, and the person types
// what the model would have said. The server checks a structured answer and asks again when it does not fit.

export interface QuestionModalProps {
  question: PendingQuestionDto;
  onAnswer: (answer: string) => void;
}

export function QuestionModal({ question, onAnswer }: QuestionModalProps) {
  const [text, setText] = useState("");
  return (
    <div className="md3-modal-backdrop">
      <div
        role="dialog"
        aria-modal="true"
        aria-label="A model step is asking you"
        className="md3-elevated-surface md3-stack"
      >
        <h2 className="md3-title-medium">A model step is asking you</h2>
        {question.problems && question.problems.length > 0 && (
          <div role="alert" className="md3-body-medium" data-testid="question-problems">
            <p>That answer did not fit. Fix these and answer again:</p>
            <ul>
              {question.problems.map((problem) => (
                <li key={problem}>{problem}</li>
              ))}
            </ul>
          </div>
        )}
        <p className="md3-label-large">Instructions</p>
        <pre className="md3-body-small md3-question__text" data-testid="question-instructions">
          {question.instructions}
        </pre>
        <p className="md3-label-large">Prompt</p>
        <pre className="md3-body-small md3-question__text" data-testid="question-prompt">
          {question.prompt}
        </pre>
        {question.answerShape && (
          <>
            <p className="md3-label-large">Answer as JSON of this shape</p>
            <pre className="md3-body-small md3-question__text" data-testid="question-shape">
              {question.answerShape}
            </pre>
          </>
        )}
        <label className="md3-field">
          <span className="md3-field__label md3-label-large">Your answer</span>
          <textarea
            className="md3-text-field"
            rows={4}
            value={text}
            onChange={(e) => setText(e.target.value)}
          />
        </label>
        <button
          type="button"
          className="md3-button md3-button-filled"
          disabled={text.trim() === ""}
          onClick={() => onAnswer(text)}
        >
          Send answer
        </button>
      </div>
    </div>
  );
}
