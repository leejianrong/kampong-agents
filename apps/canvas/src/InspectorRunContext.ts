import { createContext } from "react";
import type { NodeRunInfo } from "./runStatus.js";

/** What the run on screen did to the node the inspector is open on, so its Output tab can show it (n8n's node view). */
export const InspectorRunContext = createContext<NodeRunInfo | undefined>(undefined);
