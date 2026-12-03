"""Run test/wiki.test.ts's end-to-end wiki scenario with Python med-lit-mcp 0.4.0.

Reads the scenario (records, article texts, steps) as JSON on stdin, runs it in a fresh test case
(tests/helpers.py's Case: temporary folders, no network), and prints
{"root", "id", "steps": [json text per step], "files": {path: text}} for the TypeScript test to
compare with its own run.
"""

import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "tests"))

import helpers  # noqa: E402

from med_lit_mcp import wiki, wiki_export  # noqa: E402
from med_lit_mcp.store import database  # noqa: E402


class Scenario(helpers.Case):
    def runTest(self) -> None:  # noqa: N802
        pass


def main() -> None:
    scenario = json.loads(sys.stdin.read())
    case = Scenario()
    case.setUp()
    try:
        print(json.dumps(run(case, scenario), ensure_ascii=False))
    finally:
        case.doCleanups()


def run(case: Scenario, scenario: dict) -> dict:
    project = case.project
    run_id = case.make_run(scenario["records"])
    sha = {uid: case.add_text(run_id, uid, text, kind) for uid, text, kind in scenario["texts"]}
    steps = []
    context: dict = {}

    def find(name: str) -> int:
        return wiki.find_entities(project, name)[0]["id"]

    for step in scenario["steps"]:
        op = step["op"]
        try:
            if op == "work_plan":
                result = wiki.work_plan(run_id, step.get("max_syntheses"))
            elif op == "next_article":
                result = wiki.next_article(run_id, step.get("max_pages"), step.get("uid"))
            elif op == "get_page":
                result = wiki.get_page(run_id, step["uid"], step["page"])
            elif op == "extract":
                result = wiki.record_extraction(
                    run_id, step["uid"], sha[step["uid"]], step["page"], step["entities"], step["relationships"], client="test"
                )
            elif op == "list_duplicates":
                result = wiki.list_duplicate_candidates(project, run_id)
            elif op == "resolve_all":
                pairs = wiki.list_duplicate_candidates(project, run_id)["pairs"]
                result = wiki.resolve_duplicates(
                    project,
                    [{"entity_id": p["entity"]["id"], "candidate_id": p["candidate"]["id"], "action": step["action"]} for p in pairs],
                )
            elif op == "find":
                result = wiki.find_entities(project, step["query"], step.get("entity_type"), step.get("limit", 10))
            elif op == "merge":
                result = wiki.merge_entities(
                    project, find(step["keep"]), [find(name) for name in step["merge"]],
                    canonical_name=step.get("canonical_name"), reason=step.get("reason"),
                )
            elif op == "next_synthesis":
                context = wiki.next_synthesis(project, run_id, step.get("min_sources"))
                result = context
            elif op == "record_synthesis":
                result = wiki.record_synthesis(
                    project, context.get("id"), context.get("input_digest"), step.get("summary"), step.get("synthesis"),
                    step.get("key_aspects"), step.get("related_entities"), sections=step.get("sections"), client="test",
                )
            elif op == "write_file":
                path = project.root / step["path"]
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_bytes(step["content"].encode("utf-8"))
                result = None
            elif op == "export":
                result = wiki_export.export_wiki(project)
            elif op == "withdraw":
                with database(project.db) as conn:
                    result = sorted(wiki.withdraw_article(conn, step["uid"], step["min_sources"]))
            else:
                raise RuntimeError(op)
            steps.append(json.dumps({"value": result}))
        except ValueError as exc:
            steps.append(json.dumps({"error": type(exc).__name__, "message": str(exc)}))
    files = {}
    for path in sorted(project.root.rglob("*")):
        relative = path.relative_to(project.root).as_posix()
        if path.is_file() and (relative.endswith(".md") or relative == f".med-lit/{wiki_export.GRAPH_FILE}"):
            files[relative] = path.read_bytes().decode("utf-8")
    return {"root": str(project.root), "id": project.id, "steps": steps, "files": files}


main()
