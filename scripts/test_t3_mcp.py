#!/usr/bin/env python3
# agent-watermark: model=claude-opus-5-5; effort=low; duration=4m; seat=claude-code; date=2026-10-29
"""t3_mcp on a synthetic state database (never the live ~/.t3): what needs you, read-only by construction."""
from __future__ import annotations

import os
import sqlite3
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import t3_mcp  # noqa: E402

SCHEMA = """
create table projection_projects (project_id text, title text, workspace_root text, deleted_at text);
create table projection_threads (thread_id text, project_id text, title text, branch text, worktree_path text,
  updated_at text, latest_user_message_at text, pending_approval_count int, pending_user_input_count int,
  has_actionable_proposed_plan int, archived_at text, linked_pull_request_json text, deleted_at text);
create table projection_thread_sessions (thread_id text, status text, provider_name text, last_error text);
create table orchestration_v2_projection_runs (run_id text, thread_id text, ordinal int, provider text, status text,
  requested_at text, completed_at text);
insert into projection_projects values ('p1', 'MyLifeOS', '/x', null);
insert into projection_threads values ('t1', 'p1', 'Waiting', 'feat', null, '2026-10-29', null, 1, 0, 0, null,
  '{"number": 7, "url": "https://github.com/x/y/pull/7", "state": "open", "title": "PR"}', null);
insert into projection_threads values ('t2', 'p1', 'Quiet', 'main', null, '2026-10-28', null, 0, 0, 0, null, null, null);
insert into projection_threads values ('t3', 'p1', 'Old', 'main', null, '2026-10-01', null, 2, 0, 0, '2026-10-02', null, null);
insert into projection_thread_sessions values ('t2', 'error', 'codex', 'usage limit reached');
insert into orchestration_v2_projection_runs values ('r1', 't1', 1, 'claude', 'completed', '2026-10-29', '2026-10-29');
"""


def _call(tool: str, **arguments):
    return t3_mcp.handle({"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {"name": tool, "arguments": arguments}})["result"]


class T3McpTests(unittest.TestCase):
    def setUp(self) -> None:
        self.dir = tempfile.mkdtemp()
        con = sqlite3.connect(Path(self.dir) / "statev2.sqlite")
        con.executescript(SCHEMA)
        con.commit()
        con.close()
        os.environ["T3_USERDATA"] = self.dir

    def tearDown(self) -> None:
        os.environ.pop("T3_USERDATA", None)

    def test_needs_you_names_approvals_and_errors_and_skips_archived(self) -> None:
        items = _call("needs_you")["structuredContent"]["items"]
        self.assertEqual([(i["title"], i["why"]) for i in items], [("Waiting", ["1 approval(s)"]), ("Quiet", ["session error: usage limit reached"])])

    def test_threads_carry_the_pull_request_and_every_tool_is_read_only(self) -> None:
        threads = _call("threads")["structuredContent"]["threads"]
        self.assertEqual(threads[0]["pullRequest"]["number"], 7)
        self.assertTrue(all(t["annotations"]["readOnlyHint"] for t in t3_mcp.TOOLS))

    def test_the_database_is_opened_read_only(self) -> None:
        with self.assertRaises(sqlite3.OperationalError):
            con = sqlite3.connect(f"file:{t3_mcp.database()}?mode=ro", uri=True)
            con.execute("insert into projection_projects values ('x','x','x',null)")

    def test_no_database_is_a_tool_error(self) -> None:
        os.environ["T3_USERDATA"] = tempfile.mkdtemp()
        self.assertTrue(_call("threads")["isError"])


if __name__ == "__main__":
    unittest.main()
