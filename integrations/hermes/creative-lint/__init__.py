"""creative-lint for Hermes Agent.

Hermes shell hooks cannot send feedback after a tool runs (post_tool_call output is ignored),
so this plugin uses ``transform_tool_result``: after ``write_file`` or ``patch`` it runs the
creative-lint hook CLI with a Claude Code style event on stdin and appends its findings to the
tool result the model reads.

Configuration (first match wins):
  env CREATIVE_LINT_CLI        path to creative-lint/dist/cli.js
  env CREATIVE_LINT_HOOK_ARGS  extra hook args, e.g. "--runtime .creative-lint/latest.json --wait 30"
  config.json next to this file: {"cli": "...", "args": ["--runtime", "..."], "timeout": 45}
Fails open: any error leaves the tool result unchanged.
"""

from __future__ import annotations

import json
import logging
import os
import shlex
import shutil
import subprocess
from pathlib import Path
from typing import Any, Optional

logger = logging.getLogger(__name__)

FILE_TOOLS = {"write_file", "patch"}
_HERE = Path(__file__).resolve().parent


def _config() -> dict:
    cfg: dict = {}
    path = _HERE / "config.json"
    if path.is_file():
        try:
            cfg = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, ValueError) as exc:
            logger.warning("creative-lint: bad config.json: %s", exc)
    if os.environ.get("CREATIVE_LINT_CLI"):
        cfg["cli"] = os.environ["CREATIVE_LINT_CLI"]
    if os.environ.get("CREATIVE_LINT_HOOK_ARGS"):
        cfg["args"] = shlex.split(os.environ["CREATIVE_LINT_HOOK_ARGS"], posix=os.name != "nt")
    return cfg


def lint_feedback(tool_name: str, args: Any, cwd: Optional[str] = None) -> Optional[str]:
    """Run the creative-lint hook for one Hermes file tool call. Returns feedback text or None."""
    if tool_name not in FILE_TOOLS or not isinstance(args, dict):
        return None
    cfg = _config()
    cli = cfg.get("cli")
    node = shutil.which("node")
    if not cli or not node:
        logger.debug("creative-lint: cli or node not configured")
        return None
    event = {
        "hook_event_name": "PostToolUse",
        "tool_name": tool_name,
        "tool_input": args,
        # Hermes resolves relative paths against TERMINAL_CWD.
        "cwd": cwd or os.environ.get("TERMINAL_CWD") or os.getcwd(),
    }
    try:
        proc = subprocess.run(
            [node, str(cli), "hook", *[str(a) for a in cfg.get("args", [])]],
            input=json.dumps(event), capture_output=True, text=True, encoding="utf-8",
            timeout=float(cfg.get("timeout", 45)), cwd=event["cwd"],
        )
    except (OSError, subprocess.SubprocessError) as exc:
        logger.warning("creative-lint hook failed: %s", exc)
        return None
    out = (proc.stdout or "").strip()
    if not out:
        return None
    try:
        data = json.loads(out.splitlines()[-1])
    except ValueError:
        return None
    reason = data.get("reason") if isinstance(data, dict) else None
    return reason if isinstance(reason, str) and reason.strip() else None


def _on_transform_tool_result(tool_name: str = "", args: Any = None, result: Any = None, **_: Any) -> Optional[str]:
    try:
        feedback = lint_feedback(tool_name, args)
    except Exception as exc:  # never break the agent loop
        logger.warning("creative-lint plugin error: %s", exc)
        return None
    if not feedback:
        return None
    base = result if isinstance(result, str) else json.dumps(result, default=str)
    return f"{base}\n\n[creative-lint]\n{feedback}"


def register(ctx) -> None:
    ctx.register_hook("transform_tool_result", _on_transform_tool_result)
