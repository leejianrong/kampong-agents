import type { RunTracker } from "./runStatus.js";
import { baseStepName } from "./runStatus.js";

// ADR-0067: what a `show` step said in the run on screen. A show step's output is exactly { message, level }, which
// nothing else makes, so the messages are read off the run's step outputs without knowing the spec.

export type MessageLevel = "info" | "success" | "warning";
export interface ShownMessage {
  message: string;
  level: MessageLevel;
}
export interface RunMessage extends ShownMessage {
  /** The step's id, or `loop[2].step` inside a loop. */
  name: string;
  step: string;
}

/** The message in a step output, or undefined when the output is not a show step's. */
export function shownMessage(output: unknown): ShownMessage | undefined {
  if (typeof output !== "object" || output === null || Array.isArray(output)) return undefined;
  const o = output as Record<string, unknown>;
  if (Object.keys(o).length !== 2) return undefined;
  const { message, level } = o;
  if (typeof message !== "string") return undefined;
  if (level !== "info" && level !== "success" && level !== "warning") return undefined;
  return { message, level };
}

/** Every message the run has shown so far, in the order the steps ran. */
export function runMessages(tracker: RunTracker | undefined): RunMessage[] {
  if (!tracker) return [];
  const out: RunMessage[] = [];
  for (const [name, entry] of Object.entries(tracker.entries)) {
    if (entry.outcome !== "completed") continue;
    const shown = shownMessage(entry.output);
    if (shown) out.push({ ...shown, name, step: baseStepName(name) });
  }
  return out;
}
