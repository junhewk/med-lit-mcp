"""Write Python med-lit-mcp's MCP surface (instructions, tools, prompts) and the settings schema
as JSON, for the TypeScript port to publish byte for byte.

Run with Python med-lit-mcp 0.4.0 importable, e.g.
  uv run --with med-lit-mcp==0.4.0 python test/oracle/surface.py src/surface
"""

import json
import sys
from pathlib import Path

from med_lit_mcp import __version__, server, settings

out = Path(sys.argv[1])
out.mkdir(parents=True, exist_ok=True)

import anyio


async def collect():
    tools = await server.mcp.list_tools()
    prompts = await server.mcp.list_prompts()
    return tools, prompts


tools, prompts = anyio.run(collect)
surface = {
    "python_version": __version__,
    "name": server.mcp.name,
    "instructions": server.INSTRUCTIONS,
    "tools": [tool.model_dump(mode="json", by_alias=True, exclude_none=True) for tool in tools],
    "prompts": [prompt.model_dump(mode="json", by_alias=True, exclude_none=True) for prompt in prompts],
    "stage_tools": {k: list(v) for k, v in server.STAGE_TOOLS.items()},
    "stage_prompts": {k: list(v) for k, v in server.STAGE_PROMPTS.items()},
}
(out / "surface.json").write_text(json.dumps(surface, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
schema = settings.ProjectSettings.model_json_schema()
(out / "settings-schema.json").write_text(json.dumps(schema, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
print(len(surface["tools"]), "tools", len(surface["prompts"]), "prompts")
