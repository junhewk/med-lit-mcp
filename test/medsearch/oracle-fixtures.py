"""Deterministic, network-free Python 0.4.0 artifact comparisons for the TypeScript port."""

import asyncio
import copy
import io
import tempfile
from contextlib import ExitStack, redirect_stderr, redirect_stdout
from datetime import UTC, datetime
from pathlib import Path
from unittest.mock import patch

from med_lit_mcp.medsearch.artifacts import RunStore
from med_lit_mcp.medsearch.config import Credentials
from med_lit_mcp.medsearch.http import HttpSession
from med_lit_mcp.medsearch.models import Strategy
from med_lit_mcp.medsearch.orchestrator import execute_search, preflight
from med_lit_mcp.medsearch.providers import Page


def parse_cli(argv, version):
    from med_lit_mcp.medsearch.cli import build_parser

    stdout, stderr = io.StringIO(), io.StringIO()
    code = None
    with patch("med_lit_mcp.medsearch.cli.__version__", version), redirect_stdout(stdout), redirect_stderr(stderr):
        try:
            build_parser().parse_args(argv)
        except SystemExit as exc:
            code = exc.code
    return {"code": code, "stdout": stdout.getvalue(), "stderr": stderr.getvalue()}


class FrozenDateTime(datetime):
    @classmethod
    def now(cls, tz=None):
        value = cls(2026, 8, 8, 12, 34, 56, 123000, tzinfo=UTC)
        return value.astimezone(tz) if tz else value.replace(tzinfo=None)


def artifact_bundle(strategy_data, rows, env):
    strategy = Strategy.from_dict(strategy_data)
    credentials = Credentials.from_env(env)

    class FixtureProvider:
        page_size = 1

        def __init__(self, source):
            self.source = source

        async def count(self, _strategy):
            return len(rows[self.source])

        async def fetch_page(self, _strategy, cursor, _page_size):
            position = int(cursor or 0)
            records = rows[self.source]
            if position >= len(records):
                return Page([], None, len(records))
            return Page(
                [copy.deepcopy(records[position])],
                position + 1 if position + 1 < len(records) else None,
                len(records),
            )

    async def execute(store):
        async with HttpSession() as session:
            checked = await preflight(strategy, session, credentials)
            store.write_json("preflight.json", checked)
            await execute_search(strategy, store, session, credentials, checked)

    with tempfile.TemporaryDirectory() as directory, ExitStack() as stack:
        for module in ("artifacts", "orchestrator"):
            stack.enter_context(patch(f"med_lit_mcp.medsearch.{module}.datetime", FrozenDateTime))
        stack.enter_context(patch("med_lit_mcp.medsearch.artifacts.__version__", strategy.tool_version))
        stack.enter_context(patch(
            "med_lit_mcp.medsearch.orchestrator.provider_for",
            lambda source, _session, _credentials: FixtureProvider(source),
        ))
        store = RunStore(Path(directory))
        asyncio.run(execute(store))
        return {
            str(file.relative_to(directory)): file.read_text(encoding="utf-8")
            for file in sorted(Path(directory).rglob("*"))
            if file.is_file()
        }
