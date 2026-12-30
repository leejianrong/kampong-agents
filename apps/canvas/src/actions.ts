// The canvas's verbs, described once (KAM-214). The run bar, the menu and the status bar render from this list,
// and the command palette (KAM-215) reads the same list, so a verb added here shows up everywhere it belongs and a
// surface never invents its own wording. Pure data plus closures: no React in here.

/** The panels that dock in the side pane. */
export type OpenForm =
  | "tool"
  | "workflow"
  | "guardrails"
  | "run"
  | "checks"
  | "variables"
  | "vars"
  | "trigger"
  | "steps"
  | "edit-tool"
  | "import"
  | "templates"
  | "deploy"
  | "usage";

/** Where an action is drawn: the run bar, the status bar, or the menu (everything that is not frequent). */
export type ActionSurface = "run" | "runbar" | "yaml" | "status" | "topbar" | "menu";

export interface ActionDescriptor {
  id: string;
  /** The words on the control; the accessible name unless `ariaLabel` says more. */
  label: string;
  surface: ActionSurface;
  /** Longer accessible name, which must contain `label`. */
  ariaLabel?: string;
  title?: string;
  /** The command palette's wording for this verb when the label alone is not a command ("Open Secrets"). */
  commandLabel?: string;
  /** Words the command palette matches besides the label. */
  keywords?: string[];
  shortcut?: string;
  /** The panel or drawer this action opens is open now (drawn as pressed). */
  pressed?: boolean;
  /** The action cannot be taken now: its control is disabled and the command palette leaves it out. */
  disabled?: boolean;
  /** A small count beside the label, with the words a screen reader says for it. */
  badge?: { count: number; words: string };
  /** What the setting is now, in a few words after the label ("3", "Every 6 hours"); part of the name. */
  detail?: string;
  /** The chip needs attention (a secret that is missing): drawn in the error colours as well as worded. */
  tone?: "warn" | "quiet";
  run: () => void;
}

export interface ActionContext {
  openForm: OpenForm | null;
  yamlOpen: boolean;
  /** The server can list secrets / run the checks (the hosted server cannot yet). */
  hasSecrets: boolean;
  hasChecks: boolean;
  /** The hosted server can deploy this spec (KAM-326): the Deploy panel is offered. */
  hasDeploy?: boolean;
  /** The hosted server can report usage (KAM-325). */
  hasUsage?: boolean;
  /** The server has ready-made templates to start from (KAM-216); the hosted server has none yet. */
  hasTemplates?: boolean;
  /** No spec file yet: only the actions that need no spec are offered. */
  noSpecYet: boolean;
  /** Secrets the workflow reads that have no value; undefined until known. */
  missingSecrets?: string[];
  /** Replay uses recorded data, so a missing key is only a heads-up until Live or Deploy (KAM-278). */
  replay?: boolean;
  /** How many vars the spec declares, and what starts a run in words ("Every 6 hours"): shown on the status chips. */
  varCount?: number;
  triggerSummary?: string;
  /** The local server, where a trigger does not fire by itself (KAM-289). */
  local?: boolean;
  /** Opens a panel, or closes it when it is already open. */
  toggleForm: (form: OpenForm) => void;
  toggleYaml: () => void;
  download: () => void;
  /** KAM-183: undo and redo of this session's edits, and whether there is anything to go back to. */
  undo?: { run: () => void; disabled: boolean };
  redo?: { run: () => void; disabled: boolean };
  /** Starts a run (KAM-219), and whether one can start now; without it the Run bar's action is not offered. */
  startRun?: () => void;
  canRun?: boolean;
  /** Opens the command palette (KAM-215); without it the menu has no entry for it. */
  openPalette?: () => void;
  /** Plays the first-run marks again (KAM-220); without it the menu has no entry for it. */
  showTour?: () => void;
}

/** What the command palette calls an action. */
export function commandName(action: ActionDescriptor): string {
  return action.commandLabel ?? action.label;
}

export function buildActions(ctx: ActionContext): ActionDescriptor[] {
  const form = (
    id: string,
    target: OpenForm,
    surface: ActionSurface,
    label: string,
    extra: Partial<ActionDescriptor> = {},
  ): ActionDescriptor => ({
    id,
    label,
    surface,
    ...((surface === "status" || surface === "topbar") && { commandLabel: `Open ${label}` }),
    pressed: ctx.openForm === target,
    run: () => ctx.toggleForm(target),
    ...extra,
  });

  const actions: ActionDescriptor[] = [
    // The top bar's button shows the details of a test run (input, vars, trace, output); Run itself is in the Run bar.
    form("run", "run", "run", "Test Run", {
      commandLabel: "Open Test Run",
      title: "Show the test run: input, vars, trace and output",
      keywords: ["details", "output", "trace", "input"],
    }),
    ...(ctx.startRun
      ? [
          {
            id: "run-now",
            label: "Run",
            surface: "runbar" as const,
            commandLabel: "Run the workflow",
            title: "Try the workflow with a test run",
            keywords: ["test", "execute", "try", "start", "replay"],
            disabled: ctx.canRun === false,
            run: ctx.startRun,
          },
        ]
      : []),
    {
      id: "yaml",
      label: "</>",
      ariaLabel: "For developers: show YAML",
      title: "For developers: show the spec as YAML (Alt+Y)",
      surface: "yaml",
      commandLabel: "Open code (YAML drawer)",
      shortcut: "Alt+Y",
      pressed: ctx.yamlOpen,
      keywords: ["yaml", "developers", "source"],
      run: ctx.toggleYaml,
    },
  ];

  if (!ctx.noSpecYet) {
    actions.push(
      form("vars", "vars", "status", "Vars", {
        keywords: ["variables", "spec vars"],
        title: "Values you can change between runs, such as a list of tickers",
        ...(ctx.varCount ? { detail: String(ctx.varCount) } : {}),
      }),
      ...(ctx.hasSecrets
        ? [
            form("secrets", "variables", "status", "Secrets", {
              keywords: ["keys", "tokens", "env"],
              ...(ctx.missingSecrets?.length
                ? {
                    tone: ctx.replay ? ("quiet" as const) : ("warn" as const),
                    title: ctx.replay
                      ? `Replay uses recorded data, so these are only needed for Live runs: ${ctx.missingSecrets.join(", ")}`
                      : `No value yet for ${ctx.missingSecrets.join(", ")}: open to set them`,
                    badge: {
                      count: ctx.missingSecrets.length,
                      words: `${ctx.missingSecrets.length} missing`,
                    },
                  }
                : {}),
            }),
          ]
        : []),
      form("guardrails", "guardrails", "status", "Guardrails", {
        keywords: ["limits", "approval", "safety"],
        title: "Limits, and when a run stops to ask a person",
      }),
      ...(ctx.hasChecks
        ? [
            form("checks", "checks", "menu", "Check setup", {
              keywords: ["checks", "doctor", "validate"],
            }),
          ]
        : []),
      ...(ctx.hasDeploy
        ? [
            form("deploy", "deploy", "topbar", "Deploy", {
              title: "Go live: run this workflow on its own, and watch its runs",
              keywords: ["go live", "publish", "webhook", "schedule", "runs", "approvals"],
            }),
          ]
        : []),
      form("trigger", "trigger", "status", "Trigger", {
        keywords: ["schedule", "webhook", "poll"],
        ...(ctx.triggerSummary ? { detail: ctx.triggerSummary } : {}),
        ...(ctx.local && ctx.triggerSummary
          ? {
              title:
                "Not running here: it starts only when you press Run. Deploy it to run on its own.",
            }
          : {}),
      }),
      ...(ctx.hasUsage
        ? [
            form("usage", "usage", "menu", "Usage", {
              title: "Runs, model tokens and estimated cost, and the limits",
              keywords: ["cost", "spend", "tokens", "limit", "runs", "billing"],
            }),
          ]
        : []),
      form("add-step", "workflow", "menu", "Add step", {
        title: "Add a step by choosing its kind and place",
        keywords: ["workflow step", "new step"],
      }),
      form("add-tool", "tool", "menu", "Add tool", {
        keywords: ["http", "component", "connector"],
      }),
      form("edit-steps", "steps", "menu", "Edit steps", {
        title: "List, reorder, rename and delete steps and tools",
        keywords: ["reorder", "move", "rename", "delete", "tools", "list"],
      }),
    );
  } else {
    // Secrets and checks need no spec, so they stay while the workflow is being started.
    if (ctx.hasSecrets) actions.push(form("secrets", "variables", "status", "Secrets"));
    if (ctx.hasChecks) actions.push(form("checks", "checks", "menu", "Check setup"));
  }

  if (!ctx.noSpecYet && ctx.undo) {
    actions.push({
      id: "undo",
      label: "Undo",
      surface: "menu",
      shortcut: "Ctrl+Z",
      title: "Undo the last edit (Ctrl+Z)",
      keywords: ["revert", "back", "history"],
      disabled: ctx.undo.disabled,
      run: ctx.undo.run,
    });
  }
  if (!ctx.noSpecYet && ctx.redo) {
    actions.push({
      id: "redo",
      label: "Redo",
      surface: "menu",
      shortcut: "Ctrl+Shift+Z",
      title: "Redo the edit you undid (Ctrl+Shift+Z or Ctrl+Y)",
      keywords: ["again", "history"],
      disabled: ctx.redo.disabled,
      run: ctx.redo.run,
    });
  }

  if (ctx.openPalette) {
    actions.push({
      id: "commands",
      label: "Search commands",
      surface: "menu",
      shortcut: "Ctrl+K",
      title: "Find any command or jump to a step (Ctrl+K)",
      keywords: ["palette", "command"],
      run: ctx.openPalette,
    });
  }

  if (ctx.showTour) {
    actions.push({
      id: "tour",
      label: "Show tour",
      surface: "menu",
      title: "Replay the three first-run tips",
      keywords: ["help", "onboarding", "intro", "tips", "guide"],
      run: ctx.showTour,
    });
  }

  if (ctx.hasTemplates) {
    actions.push(
      form("templates", "templates", "menu", "New from template", {
        title: "Start from a ready-made workflow",
        keywords: ["gallery", "example", "starter", "new"],
      }),
    );
  }

  actions.push(
    form("import", "import", "menu", "Import YAML", { keywords: ["upload", "file", "replace"] }),
    ...(ctx.noSpecYet
      ? []
      : [
          {
            id: "export",
            label: "Export YAML",
            surface: "menu" as const,
            keywords: ["download", "file", "save"],
            run: ctx.download,
          },
        ]),
  );
  return actions;
}
