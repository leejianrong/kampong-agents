import { createContext } from "react";
import type { NodeRunInfo } from "./runStatus.js";

/** What the run on screen did to the node the inspector is open on, and what it could read (n8n's node view). */
export interface InspectorRun {
  info?: NodeRunInfo;
  /** What the step could read when it ran: the run's input and the steps before it. */
  input?: unknown;
}

export const InspectorRunContext = createContext<InspectorRun | undefined>(undefined);
