"""Hermes memory provider backed by `repisodic` (`memory.provider: llmos`).

`repisodic` stores shared agent memory as an append-only event log synced over
`atuin kv` and indexed locally in SQLite FTS5. This provider injects the
`repisodic session-start` block into the system prompt and exposes `memory_save`,
`memory_search`, and `memory_forget` over the `repisodic` CLI.

The recall-judge server is out of scope; `queue_prefetch` and `prefetch` are
no-ops. Standard library only. Every binding lives on the instance, because one
gateway process can serve several profiles.
"""

from __future__ import annotations

import json
import logging
import os
import shutil
import subprocess
from pathlib import Path
from typing import Any

from agent.memory_provider import MemoryProvider, RecallStatus

LOG = logging.getLogger(__name__)

TIMEOUT_SECONDS = 30
MEMORY_TYPES = ["user", "feedback", "project", "reference"]
DEFAULT_PROFILE = ""

GUIDE = (
    "Shared agent memory is stored in repisodic (current scope: {scope}, plus personal); "
    "Claude Code, Codex, OpenCode, Antigravity, and Hermes read and write the same store. "
    "Use memory_save for a durable user preference, correction, project constraint, or "
    "reference pointer. Use memory_search when the pinned memories below do not settle "
    "what you need, and memory_forget to hide a memory that is wrong. One session's "
    "progress is not a memory."
)

SCHEMAS: list[dict[str, Any]] = [
    {
        "name": "memory_save",
        "description": (
            "Save one shared memory in repisodic, or supersede an existing memory by id."
        ),
        "parameters": {
            "type": "object",
            "properties": {
                "description": {
                    "type": "string",
                    "description": "One line that says what the memory covers and when it applies.",
                },
                "body": {
                    "type": "string",
                    "description": (
                        "The fact; for feedback and project, add **Why:** and **How to apply:**."
                    ),
                },
                "type": {
                    "type": "string",
                    "enum": MEMORY_TYPES,
                    "description": (
                        "user (who the user is), feedback (how to work), project (ongoing "
                        "work), or reference (a pointer)."
                    ),
                },
                "scope": {
                    "type": "string",
                    "description": "Scope override (normalized remote URL or 'personal'). Default: session scope.",
                },
                "supersede_id": {
                    "type": "string",
                    "description": "Existing memory id to supersede instead of creating a new memory.",
                },
                "force_new": {
                    "type": "boolean",
                    "description": "Pass true to create a new memory even if a near match exists.",
                },
            },
            "required": ["description", "body", "type"],
        },
    },
    {
        "name": "memory_search",
        "description": "Search shared memories in repisodic.",
        "parameters": {
            "type": "object",
            "properties": {
                "query": {"type": "string", "description": "What to search for."},
                "scope": {
                    "type": "string",
                    "description": "Optional scope filter (normalized remote URL or 'personal').",
                },
                "type": {
                    "type": "string",
                    "enum": MEMORY_TYPES,
                    "description": "Optional memory type filter.",
                },
                "limit": {
                    "type": "integer",
                    "minimum": 1,
                    "maximum": 20,
                    "description": "Maximum number of results. Default: 5.",
                },
            },
            "required": ["query"],
        },
    },
    {
        "name": "memory_forget",
        "description": "Hide one shared memory in repisodic by id (reversible).",
        "parameters": {
            "type": "object",
            "properties": {
                "id": {
                    "type": "string",
                    "description": "The memory id (mem_id) returned by memory_search or memory_save.",
                },
            },
            "required": ["id"],
        },
    },
]

WRITE_TOOLS = {"memory_save", "memory_forget"}


def _repisodic() -> str | None:
    override = os.environ.get("REPISODIC_BIN", "").strip()
    if override:
        return override if Path(override).is_file() else None
    found = shutil.which("repisodic")
    if found:
        return found
    candidate = Path.home() / ".local" / "bin" / "repisodic"
    return str(candidate) if candidate.is_file() else None


def _session_folder(kwargs: dict[str, Any]) -> str | None:
    """The session's folder, in the order Hermes itself uses: `cwd`, then TERMINAL_CWD."""
    cwd = kwargs.get("cwd")
    if isinstance(cwd, str) and os.path.isabs(cwd):
        return cwd
    try:
        from agent.runtime_cwd import scope_terminal_cwd
        from tools.terminal_scope import TerminalPolicyUnavailable
    except ImportError:
        terminal = os.environ.get("TERMINAL_CWD", "")
    else:
        try:
            terminal = scope_terminal_cwd()
        except TerminalPolicyUnavailable:
            terminal = ""
    return terminal if terminal and os.path.isabs(terminal) else None


class LlmosMemoryProvider(MemoryProvider):
    def __init__(self) -> None:
        self._scope: str | None = None
        self._cwd: str | None = None
        self._writes = False
        self._profile = DEFAULT_PROFILE

    @property
    def name(self) -> str:
        return "llmos"

    def is_available(self) -> bool:
        return _repisodic() is not None

    def unavailable_reason(self) -> str:
        return "repisodic is not on PATH; install repisodic to ~/.local/bin/repisodic"

    def _run(self, *args: str) -> tuple[str | None, str | None, int]:
        binary = _repisodic()
        if binary is None:
            return None, "repisodic is not on PATH", -1
        try:
            result = subprocess.run(
                [binary, *args],
                capture_output=True,
                text=True,
                timeout=TIMEOUT_SECONDS,
                check=False,
                stdin=subprocess.DEVNULL,
            )
        except (OSError, subprocess.SubprocessError) as error:
            return None, str(error), -1
        if result.returncode != 0:
            err = result.stderr.strip() or f"repisodic exited {result.returncode}"
            return None, err, result.returncode
        return result.stdout, None, 0

    def _run_json(self, *args: str) -> tuple[Any, str | None, int]:
        stdout, error, code = self._run("--json", *args)
        if error is not None or stdout is None:
            return None, error, code
        try:
            return json.loads(stdout), None, 0
        except ValueError:
            return None, "repisodic printed no JSON", 1

    def initialize(self, session_id: str, **kwargs: Any) -> None:
        # Subagents, cron runs, and flushes read memory but never write it.
        self._writes = kwargs.get("agent_context", "primary") == "primary"
        self._profile = str(kwargs.get("hermes_home") or DEFAULT_PROFILE)
        self._cwd = _session_folder(kwargs)
        if not self.is_available():
            self._scope = None
            return
        if self._cwd is None:
            self._scope = "personal"
            return
        data, error, _ = self._run_json("scope", "--dir", self._cwd)
        if error is not None or not isinstance(data, dict) or not isinstance(data.get("scope"), str):
            LOG.warning("repisodic memory: scope failed for %s: %s", self._cwd, error)
            self._scope = "personal"
            return
        self._scope = data["scope"]

    def system_prompt_block(self) -> str:
        if self._scope is None:
            return ""
        parts = [GUIDE.format(scope=self._scope)]
        args = ["session-start", "--dir", self._cwd] if self._cwd else ["session-start"]
        stdout, error, _ = self._run(*args)
        if error is not None:
            LOG.warning("repisodic memory: session-start failed: %s", error)
        elif stdout and stdout.strip():
            parts.append(stdout.strip())
        return "\n\n".join(parts)

    def queue_prefetch(self, query: str, *, session_id: str = "") -> None:
        return None

    def prefetch(self, query: str, *, session_id: str = "") -> str:
        return ""

    def recall_status(self) -> RecallStatus | None:
        return None

    def get_tool_schemas(self) -> list[dict[str, Any]]:
        return SCHEMAS

    def handle_tool_call(self, tool_name: str, args: dict[str, Any], **_: Any) -> str:
        if self._scope is None:
            return json.dumps({"error": "repisodic memory is not available in this session"})
        if tool_name in WRITE_TOOLS and not self._writes:
            return json.dumps({"error": "this session reads shared memory but does not write it"})

        if tool_name == "memory_save":
            scope = str(args.get("scope") or self._scope)
            supersede_id = str(args.get("supersede_id") or "").strip()
            mem_type = str(args.get("type", "project"))
            description = str(args.get("description", ""))
            body = str(args.get("body", ""))
            if supersede_id:
                argv = [
                    "supersede",
                    supersede_id,
                    "--type",
                    mem_type,
                    "--description",
                    description,
                    "--body",
                    body,
                    "--scope",
                    scope,
                    "--agent",
                    "hermes",
                ]
            else:
                argv = [
                    "remember",
                    "--type",
                    mem_type,
                    "--description",
                    description,
                    "--body",
                    body,
                    "--scope",
                    scope,
                    "--agent",
                    "hermes",
                ]
            if args.get("force_new") is True:
                argv.append("--new")
            result, error, code = self._run_json(*argv)
            if error is not None:
                payload: dict[str, Any] = {"error": error}
                if code == 2:
                    payload["duplicate"] = True
                return json.dumps(payload)
            return json.dumps(result)

        if tool_name == "memory_search":
            query = str(args.get("query", "")).strip()
            limit = args.get("limit", 5)
            argv = ["search"]
            if args.get("scope"):
                argv += ["--scope", str(args["scope"])]
            if args.get("type"):
                argv += ["--type", str(args["type"])]
            argv += ["--limit", str(limit if isinstance(limit, int) else 5)]
            if query:
                argv += ["--", query]
            result, error, _ = self._run_json(*argv)
            return json.dumps({"error": error} if error is not None else result)

        if tool_name == "memory_forget":
            mem_id = str(args.get("id", "")).strip()
            if not mem_id:
                return json.dumps({"error": "id is required"})
            result, error, _ = self._run_json("forget", "--agent", "hermes", "--", mem_id)
            return json.dumps({"error": error} if error is not None else result)

        return json.dumps({"error": f"unknown tool {tool_name}"})
