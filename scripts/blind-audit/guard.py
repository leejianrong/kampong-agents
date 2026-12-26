#!/usr/bin/env python3
"""PreToolUse guard for the blind UX audit. Inert unless ~/.claude/hooks/state/blind-audit.lock exists.

While the lock exists, any tool call made by a subagent (the hook input carries agent_id) is denied unless it is
  - Bash running exactly the `drv` client, with no shell metacharacters;
  - Read of a file under the run directory;
  - Write or Edit of a file under <run dir>/report;
  - SubagentHandback, how a subagent returns its report (blocking it leaves the auditor unable to finish).
The lock holds {"run_dir": ..., "drv": ...}. The main session is never restricted.
"""
import json, os, re, sys
from pathlib import Path

lock = Path.home() / ".claude/hooks/state/blind-audit.lock"
d = json.load(sys.stdin)
if not d.get("agent_id") or not lock.exists():
    sys.exit(0)
cfg = json.loads(lock.read_text())
run_dir = os.path.realpath(cfg["run_dir"])
drv = cfg["drv"]
tool, inp = d.get("tool_name"), d.get("tool_input") or {}


def inside(path, root):
    p = os.path.realpath(path)
    return p == root or p.startswith(root + os.sep)


reason = "Blind audit: the only things you may do are drive the browser with the drv command, read screenshots, and write your report."
if tool == "SubagentHandback":
    sys.exit(0)
if tool == "Bash":
    cmd = (inp.get("command") or "").strip()
    if re.match(re.escape(drv) + r"( [^;&|`$<>()\\\n]*)?$", cmd):
        sys.exit(0)
    reason += " Run only: drv <command> [args], with no ; & | ` $ < > ( ) in it."
elif tool == "Read" and inside(inp.get("file_path", "/"), run_dir):
    sys.exit(0)
elif tool in ("Write", "Edit") and inside(inp.get("file_path", "/"), os.path.join(run_dir, "report")):
    sys.exit(0)

print(json.dumps({"hookSpecificOutput": {"hookEventName": "PreToolUse", "permissionDecision": "deny", "permissionDecisionReason": reason}}))
