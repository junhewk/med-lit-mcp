"""Call Python med-lit-mcp 0.4.0 functions for the TypeScript port's comparison tests.

Reads JSON cases from stdin, one per line:
  {"call": "med_lit_mcp.matching.similarity", "args": [...], "kwargs": {...}, "env": {...}}
or {"get": "med_lit_mcp.guides.GUIDES"} for a module attribute's value, and writes one JSON answer per line: {"value": <result>} or {"error": "<Type>", "message": "<str>"}.
Tuples become lists, sets sorted lists, dataclasses dicts. Each case runs with the given
environment added (MED_LIT_* pointing at temporary folders, for instance).
"""

import dataclasses
import importlib
import json
import os
import sys


def plain(value):
    if dataclasses.is_dataclass(value) and not isinstance(value, type):
        return {k: plain(v) for k, v in dataclasses.asdict(value).items()}
    if hasattr(value, "model_dump"):
        return plain(value.model_dump(mode="json"))
    if isinstance(value, dict):
        return {str(k): plain(v) for k, v in value.items()}
    if isinstance(value, (list, tuple)):
        return [plain(v) for v in value]
    if isinstance(value, (set, frozenset)):
        return sorted(plain(v) for v in value)
    if hasattr(value, "__fspath__"):
        return os.fspath(value)
    return value


def main() -> None:
    base = dict(os.environ)
    for line in sys.stdin:
        if not line.strip():
            continue
        case = json.loads(line)
        os.environ.clear()
        os.environ.update(base)
        os.environ.update(case.get("env") or {})
        module_name, _, attr = (case.get("call") or case["get"]).rpartition(".")
        try:
            target = getattr(importlib.import_module(module_name), attr)
            value = target if "get" in case else target(*case.get("args", []), **case.get("kwargs", {}))
            print(json.dumps({"value": plain(value)}, ensure_ascii=False), flush=True)
        except Exception as exc:  # noqa: BLE001
            print(json.dumps({"error": type(exc).__name__, "message": str(exc)}, ensure_ascii=False), flush=True)


main()
