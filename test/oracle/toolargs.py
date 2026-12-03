"""Validate tool arguments as Python med-lit-mcp 0.4.0's FastMCP does (pre_parse_json, then the
argument model): {"ok": model_dump(mode="json")} or {"error": "Error executing tool <name>: ..."}.
Called through call.py: {"call": "toolargs.validate", "args": [tool, arguments]}."""

from med_lit_mcp import server


def validate(tool: str, arguments: dict) -> dict:
    meta = server.mcp._tool_manager._tools[tool].fn_metadata
    try:
        parsed = meta.arg_model.model_validate(meta.pre_parse_json(arguments))
        return {"ok": parsed.model_dump(mode="json")}
    except Exception as exc:  # noqa: BLE001
        return {"error": f"Error executing tool {tool}: {exc}"}
