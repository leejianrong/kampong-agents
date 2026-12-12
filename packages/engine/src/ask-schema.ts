import { z } from "zod";

/** The JSON Schema of an `ask` question's expected answer, as text a person or a coding agent can read. */
export function describeAnswerShape(schema: z.ZodType<unknown>): string {
  try {
    return JSON.stringify(z.toJSONSchema(schema), null, 2);
  } catch {
    return "(a value this schema describes; its shape cannot be shown as JSON Schema)";
  }
}
