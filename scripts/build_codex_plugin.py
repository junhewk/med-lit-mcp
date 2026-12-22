"""Copy the freshly built server into the Codex plugins and pack a test ZIP. Run via pnpm build:codex-plugin.

plugins/evidence-review/server and plugins/med-lit/server are committed: the marketplace installs
them from the repository, so the plugins need no npm download and the app shows its description
before installation. plugins/med-lit is the legacy bridge that lets 0.5.7 installs update in place.
"""
import hashlib
import json
from pathlib import Path
import shutil
import subprocess
import zipfile

REPO = Path(__file__).resolve().parents[1]
OUT = REPO / "dist"
ROOT = OUT / "evidence-review-work"
PLUGIN = ROOT / "plugins" / "evidence-review"
SOURCE = REPO / "plugins" / "evidence-review" / ".codex-plugin"
TARGET = PLUGIN / ".codex-plugin"


def write_json(file, data):
    file.parent.mkdir(parents=True, exist_ok=True)
    file.write_text(json.dumps(data, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")


def build():
    if ROOT.exists():
        shutil.rmtree(ROOT)
    catalog = Path(".agents/plugins/marketplace.json")
    market = json.loads((REPO / catalog).read_text(encoding="utf-8"))
    market["name"] = ROOT.name
    market["interface"]["displayName"] = "Evidence Review"
    market["plugins"] = [item for item in market["plugins"] if item["name"] == "evidence-review"]
    assert len(market["plugins"]) == 1, "the test marketplace must carry exactly the evidence-review plugin"
    write_json(ROOT / catalog, market)
    manifest = json.loads((SOURCE / "plugin.json").read_text(encoding="utf-8"))
    write_json(TARGET / "plugin.json", manifest)
    shutil.copytree(SOURCE / "skills", TARGET / "skills")
    for name in ("LICENSE", "NOTICE"):
        shutil.copyfile(REPO / name, PLUGIN / name)
    for plugin in ("plugins/evidence-review", "plugins/med-lit"):
        committed = REPO / plugin / "server"
        if committed.exists():
            shutil.rmtree(committed)
        shutil.copytree(REPO / "server", committed)
    # The test ZIP carries the plugin the marketplace installs, server included.
    shutil.copytree(REPO / "plugins" / "evidence-review" / "server", PLUGIN / "server")
    shutil.copyfile(SOURCE / "mcp.json", TARGET / "mcp.json")
    guide = (REPO / "scripts" / "codex-install-ko.txt").read_text(encoding="utf-8")
    (ROOT / "설치안내.txt").write_bytes(guide.replace("\n", "\r\n").encode("utf-8-sig"))

    # Optional Windows-only diagnostic, outside the plugin and never run by discovery.
    subprocess.run([
        "node", "--input-type=module", "-e",
        'import {build} from "esbuild"; await build({entryPoints:["scripts/check-work-windows.mts"],'
        'outfile:process.argv[1], bundle:true, platform:"node", format:"esm", target:"node22"});',
        str(ROOT / "check-work-windows.mjs"),
    ], cwd=REPO, check=True)

    archive = OUT / (ROOT.name + ".zip")
    with zipfile.ZipFile(archive, "w", compression=zipfile.ZIP_DEFLATED) as bundle:
        for file in sorted(ROOT.rglob("*")):
            if file.is_symlink():
                raise ValueError("Unexpected symlink in package")
            if file.is_file():
                # Windows "Extract all" names the folder after the zip; an extra folder
                # level inside made users paste the path one level too high.
                bundle.write(file, file.relative_to(ROOT).as_posix())
    with zipfile.ZipFile(archive) as bundle:
        if bundle.testzip() is not None:
            raise ValueError("ZIP verification failed")
        names = set(bundle.namelist())
        for required in ("plugins/evidence-review/server/evidence-review.mjs",
                         "plugins/evidence-review/server/evidence-review-viewer.mjs"):
            if required not in names:
                raise ValueError(f"The test ZIP is missing {required}")
        guide = bundle.getinfo("설치안내.txt")
        if not guide.flag_bits & 0x800:
            raise ValueError("Missing UTF-8 filename flag")
    print(archive, hashlib.sha256(archive.read_bytes()).hexdigest())


if __name__ == "__main__":
    build()
