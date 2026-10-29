#!/usr/bin/env python3
# agent-watermark: model=claude-opus-5-5; effort=low; duration=15m; seat=claude-code; date=2026-10-29
"""T3 Code as a Trinity plugin: a read-only stdio MCP server.

Jarvis can see what T3 Code's agents are doing without opening the app: projects and threads with
their branch, provider session status, pending approvals and questions, and the runs of the newer
orchestration; which threads are waiting on Luca; and where this fork stands against upstream
(`origin` = pingdotgg/t3code, `fork` = super244/t3code) from local refs — no fetch, no push.

The state database is opened read-only (`mode=ro`) while the app keeps writing it; nothing here can
start, stop or answer a thread. Driving T3 Code stays in T3 Code (its RPC needs a paired session).

    T3_USERDATA   default ~/.t3/userdata (statev2.sqlite, else state.sqlite)
"""

from __future__ import annotations

import json
import os
import sqlite3
import subprocess
import sys
from datetime import UTC, datetime
from pathlib import Path
from typing import IO, Any

REPO = Path(__file__).resolve().parents[1]
READ = {"readOnlyHint": True, "destructiveHint": False, "openWorldHint": False}
EMPTY = {"type": "object", "properties": {}, "additionalProperties": False}

TOOLS: list[dict[str, Any]] = [
    {"name": "threads", "description": "Projects and their threads: branch, worktree, session status, pending approvals and questions, last activity.", "inputSchema": EMPTY, "annotations": {"title": "Threads", **READ}},
    {"name": "needs_you", "description": "Threads waiting on you: an approval, a question, a proposed plan, or a session error.", "inputSchema": EMPTY, "annotations": {"title": "Needs you", **READ}},
    {"name": "runs", "description": "Recent runs of the newer orchestration (provider, status, when).", "inputSchema": {"type": "object", "properties": {"limit": {"type": "integer", "minimum": 1, "maximum": 100}}, "additionalProperties": False}, "annotations": {"title": "Runs", **READ}},
    {"name": "fork_status", "description": "This checkout against upstream (origin) and the fork: commits ahead and behind, branch, last fetch. Local refs only.", "inputSchema": EMPTY, "annotations": {"title": "Fork status", **READ}},
]


class ToolError(Exception):
    pass


def database() -> Path:
    root = Path(os.environ.get("T3_USERDATA") or Path.home() / ".t3" / "userdata").expanduser()
    for name in ("statev2.sqlite", "state.sqlite"):
        if (root / name).is_file():
            return root / name
    raise ToolError(f"no T3 Code state database in {root}")


def query(sql: str, args: tuple[Any, ...] = ()) -> list[dict[str, Any]]:
    con = sqlite3.connect(f"file:{database()}?mode=ro", uri=True, timeout=5)
    con.row_factory = sqlite3.Row
    try:
        return [dict(row) for row in con.execute(sql, args)]
    except sqlite3.OperationalError as exc:
        raise ToolError(f"T3 Code's database did not answer: {exc}") from exc
    finally:
        con.close()


def _pr(raw: Any) -> Any:
    try:
        pr = json.loads(raw) if raw else None
    except ValueError:
        return None
    return {k: pr.get(k) for k in ("number", "url", "state", "title")} if isinstance(pr, dict) else None


def threads() -> dict[str, Any]:
    projects = query("select project_id, title, workspace_root from projection_projects where deleted_at is null")
    rows = query(
        """
        select t.thread_id, t.project_id, t.title, t.branch, t.worktree_path, t.updated_at, t.latest_user_message_at,
               t.pending_approval_count, t.pending_user_input_count, t.has_actionable_proposed_plan, t.archived_at,
               t.linked_pull_request_json, s.status as session_status, s.provider_name, s.last_error
        from projection_threads t left join projection_thread_sessions s on s.thread_id = t.thread_id
        where t.deleted_at is null order by t.updated_at desc
        """
    )
    for row in rows:
        row["pullRequest"] = _pr(row.pop("linked_pull_request_json"))
        row["archived"] = bool(row.pop("archived_at"))
    return {"projects": projects, "threads": rows, "count": len(rows)}


def needs_you() -> dict[str, Any]:
    items = []
    for t in threads()["threads"]:
        if t["archived"]:
            continue
        why = []
        if t["pending_approval_count"]:
            why.append(f"{t['pending_approval_count']} approval(s)")
        if t["pending_user_input_count"]:
            why.append(f"{t['pending_user_input_count']} question(s)")
        if t["has_actionable_proposed_plan"]:
            why.append("a proposed plan to accept")
        if t["last_error"]:
            why.append(f"session error: {str(t['last_error'])[:160]}")
        if why:
            items.append({"thread_id": t["thread_id"], "title": t["title"], "branch": t["branch"], "why": why})
    return {"items": items, "count": len(items)}


def runs(limit: int) -> dict[str, Any]:
    rows = query(
        "select run_id, thread_id, ordinal, provider, status, requested_at, completed_at from orchestration_v2_projection_runs order by requested_at desc limit ?",
        (limit,),
    )
    return {"runs": rows, "count": len(rows)}


def git(*args: str) -> str:
    done = subprocess.run(["git", "-C", str(REPO), *args], capture_output=True, text=True, timeout=20, check=False)
    return done.stdout.strip() if done.returncode == 0 else ""


def fork_status() -> dict[str, Any]:
    head = git("rev-parse", "--short", "HEAD")
    if not head:
        raise ToolError(f"{REPO} is not a git checkout")
    out: dict[str, Any] = {"branch": git("branch", "--show-current"), "head": head, "remotes": {}}
    for remote, role in (("origin", "upstream (pingdotgg)"), ("fork", "your fork (super244)")):
        ref = f"{remote}/main"
        counts = git("rev-list", "--left-right", "--count", f"HEAD...{ref}")
        if counts:
            ahead, behind = (int(n) for n in counts.split())
            out["remotes"][remote] = {"role": role, "ref": ref, "ahead": ahead, "behind": behind}
    fetched = REPO / ".git" / "FETCH_HEAD"
    if fetched.exists():
        out["lastFetch"] = datetime.fromtimestamp(fetched.stat().st_mtime, UTC).isoformat()
    out["dirtyFiles"] = len([line for line in git("status", "--porcelain").splitlines() if line.strip()])
    out["note"] = "Counts are from local refs as of the last fetch; nothing is fetched or pushed here."
    return out


def call(name: str, args: dict[str, Any]) -> Any:
    if name == "threads":
        return threads()
    if name == "needs_you":
        return needs_you()
    if name == "runs":
        return runs(max(1, min(100, int(args.get("limit") or 20))))
    if name == "fork_status":
        return fork_status()
    raise KeyError(name)


def handle(message: dict[str, Any]) -> dict[str, Any] | None:
    rid = message.get("id")
    if rid is None:
        return None
    method = message.get("method")
    if method == "initialize":
        result = {
            "protocolVersion": "2025-03-26",
            "capabilities": {"tools": {"listChanged": False}},
            "serverInfo": {"name": "t3code", "version": "1"},
            "instructions": "Read-only view of T3 Code's threads and this fork. Driving threads stays in the app.",
        }
        return {"jsonrpc": "2.0", "id": rid, "result": result}
    if method == "ping":
        return {"jsonrpc": "2.0", "id": rid, "result": {}}
    if method == "tools/list":
        return {"jsonrpc": "2.0", "id": rid, "result": {"tools": TOOLS}}
    if method != "tools/call":
        return {"jsonrpc": "2.0", "id": rid, "error": {"code": -32601, "message": f"method not found: {method}"}}
    params = message.get("params") or {}
    name = str(params.get("name") or "")
    try:
        value = call(name, params.get("arguments") or {})
    except KeyError:
        return {"jsonrpc": "2.0", "id": rid, "error": {"code": -32602, "message": f"unknown tool: {name}"}}
    except (ToolError, subprocess.TimeoutExpired) as exc:
        return {"jsonrpc": "2.0", "id": rid, "result": {"content": [{"type": "text", "text": str(exc)}], "isError": True}}
    content = [{"type": "text", "text": json.dumps(value, default=str)}]
    return {"jsonrpc": "2.0", "id": rid, "result": {"content": content, "structuredContent": value, "isError": False}}


def serve(stdin: IO[str] = sys.stdin, stdout: IO[str] = sys.stdout) -> None:
    for line in stdin:
        if not line.strip():
            continue
        try:
            reply = handle(json.loads(line))
        except json.JSONDecodeError:
            reply = {"jsonrpc": "2.0", "id": None, "error": {"code": -32700, "message": "parse error"}}
        if reply is not None:
            stdout.write(json.dumps(reply, default=str) + "\n")
            stdout.flush()


if __name__ == "__main__":
    serve()
