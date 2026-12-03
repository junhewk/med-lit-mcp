"""Validate tool arguments as Python med-lit-mcp 0.4.0's FastMCP does; one JSON case per input line
({"tool": name, "arguments": {...}}), one JSON answer per output line: {"ok": model_dump} or {"error": text}."""

import json
import sys

from med_lit_mcp import server

tools = server.mcp._tool_manager._tools
for line in sys.stdin:
    if not line.strip():
        continue
    case = json.loads(line)
    meta = tools[case["tool"]].fn_metadata
    try:
        parsed = meta.arg_model.model_validate(meta.pre_parse_json(case["arguments"]))
        dumped = parsed.model_dump(mode="json")
        print(json.dumps({"ok": dumped}, ensure_ascii=False))
    except Exception as exc:  # noqa: BLE001
        print(json.dumps({"error": f"Error executing tool {case['tool']}: {exc}"}, ensure_ascii=False))
