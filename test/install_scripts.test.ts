/**
 * The install scripts, run with stand-in node/npx that record how they were called
 * (tests/test_install_scripts.py; uv/uvx became node/npx).
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { VERSION } from "../src/version.ts";

const ROOT = path.resolve(import.meta.dirname, "..");
const SCRIPTS = path.join(ROOT, "scripts");
const which = (name: string, searchPath = process.env.PATH ?? ""): string | null => {
  for (const dir of searchPath.split(path.delimiter)) {
    const file = path.join(dir, name);
    if (fs.existsSync(file)) return file;
  }
  return null;
};

describe("InstallShTests", { skip: process.platform === "win32" ? "bash script" : false }, () => {
  const httpFlag = String(VERSION) === "0.5.6" ? "" : " --local-http";
  function setUp(nodeVersion = "22.13.0", release: string = VERSION) {
    const temp = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "evidence-review-install-")); // macOS: /var is a link to /private/var
    const bin = path.join(temp, "bin");
    fs.mkdirSync(bin);
    const log = path.join(temp, "calls.log");
    for (const name of ["node", "npx"]) {
      const stub = path.join(bin, name);
      // The version check runs `node -e <script>`: answer it for the version asked, record the rest.
      fs.writeFileSync(stub, `#!/bin/sh
if [ "${name}" = node ] && [ "$1" = -e ]; then
  case "${nodeVersion}" in 22.1[3-9]*|2[3-9]*) exit 0;; *) exit 1;; esac
fi
echo "${name} $*" >> "${log}"
case "$*" in *--version*) echo "evidence-review 9.9.9";; esac
`);
      fs.chmodSync(stub, 0o755);
    }
    const script = path.join(temp, "install.sh");
    const source = fs.readFileSync(path.join(SCRIPTS, "install.sh"), "utf8");
    fs.writeFileSync(script, source.replace("evidence-review@" + VERSION, "evidence-review@" + release));
    const run = (args: string[], searchPath?: string) => spawnSync("bash", [script, ...args], {
      env: { PATH: searchPath ?? `${bin}:/usr/bin:/bin`, HOME: temp }, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 60_000,
    });
    const calls = () => fs.readFileSync(log, "utf8").split("\n").filter(Boolean);
    return { temp, run, calls, cleanup: () => fs.rmSync(temp, { recursive: true, force: true }) };
  }

  test("test_parses", () => {
    assert.equal(spawnSync("bash", ["-n", path.join(SCRIPTS, "install.sh")]).status, 0);
  });

  test("test_runs_this_release_then_setup_then_check", () => {
    const c = setUp();
    try {
      const result = c.run(["--client", "pi", "--client", "codex", "--email", "me@example.org", "--yes"]);
      assert.equal(result.status, 0, result.stderr);
      assert.deepEqual(c.calls(), [
        `npx -y evidence-review@${VERSION} --version`,
        `npx -y evidence-review@${VERSION} setup${httpFlag} --client pi --client codex --email me@example.org --yes`,
        `npx -y evidence-review@${VERSION} --check`,
      ]);
    } finally { c.cleanup(); }
  });

  test("stdio clients do not need an HTTP-aware package", () => {
    const c = setUp();
    try {
      assert.equal(c.run(["--client", "pi", "--yes"]).status, 0);
      assert.ok(!c.calls().join(" ").includes("--local-http"));
    } finally { c.cleanup(); }
  });

  test("test_chatgpt_opens_the_browser_form", () => {
    const c = setUp();
    try {
      const result = c.run(["--chatgpt"]);
      assert.equal(result.status, 0, result.stderr);
      assert.match(result.stdout, httpFlag ? /Done\..*connected.*new Work chat/ : /local Codex sessions/);
      assert.doesNotMatch(result.stdout, /\/reload/);
      assert.ok(c.calls().includes(`npx -y evidence-review@${VERSION} setup${httpFlag} --ui --client chatgpt`));
      assert.equal(c.run(["--chatgpt", "--yes"]).status, 2);
    } finally { c.cleanup(); }
  });

  test("the next release enables HTTP for mixed installs", () => {
    const c = setUp("22.13.0", "9.9.9");
    try {
      assert.equal(c.run(["--client", "codex", "--client", "hermes", "--yes"]).status, 0);
      assert.ok(c.calls().includes("npx -y evidence-review@9.9.9 setup --local-http --client codex --client hermes --yes"));
    } finally { c.cleanup(); }
  });

  test("test_a_checkout_runs_its_built_server", () => {
    const c = setUp();
    try {
      const checkout = path.join(c.temp, "checkout");
      fs.mkdirSync(path.join(checkout, "server"), { recursive: true });
      fs.writeFileSync(path.join(checkout, "server", "evidence-review.mjs"), "");
      const result = c.run(["--dev", checkout, "--no-register"]);
      assert.equal(result.status, 0, result.stderr);
      const server = path.join(fs.realpathSync(checkout), "server", "evidence-review.mjs");
      assert.ok(c.calls().includes(`node ${server} setup --no-register --dev ${fs.realpathSync(checkout)}`), c.calls().join("\n"));
      fs.unlinkSync(path.join(c.temp, "bin", "npx"));
      const work = c.run(["--dev", checkout, "--chatgpt"]);
      assert.equal(work.status, 0, work.stderr);
      assert.match(work.stdout, /Done\..*connected.*new Work chat/);
      assert.ok(c.calls().includes(`node ${server} setup --local-http --ui --client chatgpt --dev ${checkout}`));
      const unbuilt = c.run(["--dev", c.temp, "--no-register"]);
      assert.equal(unbuilt.status, 2);
      assert.match(unbuilt.stderr, /pnpm build/);
    } finally { c.cleanup(); }
  });

  test("test_missing_node_explains_how_to_install_it", { skip: which("node", "/usr/bin:/bin") ? "node is installed system-wide here" : false }, () => {
    const c = setUp();
    try {
      const result = c.run(["--yes"], "/usr/bin:/bin");
      assert.equal(result.status, 1);
      assert.match(result.stdout, /nodejs\.org/);
    } finally { c.cleanup(); }
  });

  test("test_old_node_explains_how_to_install_it", () => {
    const c = setUp("20.18.0");
    try {
      const result = c.run(["--yes"]);
      assert.equal(result.status, 1);
      assert.match(result.stdout, /Node\.js 22\.13 or later/);
    } finally { c.cleanup(); }
  });

  test("test_unknown_options_are_refused", () => {
    const c = setUp();
    try { assert.equal(c.run(["--frobnicate"]).status, 2); } finally { c.cleanup(); }
  });
});

const shell = which("pwsh") ?? which("powershell") ?? which("powershell.exe");
describe("InstallPowerShellTests", { skip: shell ? false : "PowerShell not available" }, () => {
  test("test_parses", () => {
    const script = path.join(SCRIPTS, "install-windows.ps1").replaceAll("'", "''");
    const check = "$errors = $null; $tokens = $null; "
      + `[System.Management.Automation.Language.Parser]::ParseFile('${script}', [ref]$tokens, [ref]$errors) | Out-Null; `
      + "if ($errors.Count) { $errors | ForEach-Object { Write-Output $_.Message }; exit 1 }";
    const result = spawnSync(shell!, ["-NoProfile", "-Command", check], { encoding: "utf8", timeout: 120_000 });
    assert.equal(result.status, 0, (result.stdout ?? "") + (result.stderr ?? ""));
  });
});
