/** tests/test_platforms.py */
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import path from "node:path";
import { describe, test } from "node:test";
import { processAlive, stopProcessTree } from "../src/platforms.ts";
import { withFileLock } from "../src/store.ts";
import { useCase } from "./helpers.ts";

// The other process tries the lock without waiting, as Python's portalocker probe did (LOCK_NB):
// exit status 2 while it is held.
const PROBE = `
const { DatabaseSync } = require("node:sqlite");
const db = new DatabaseSync(process.argv[1]);
db.exec("PRAGMA busy_timeout=0");
try { db.exec("BEGIN EXCLUSIVE"); } catch (error) { process.exit(2); }
db.exec("COMMIT");
`;

describe("PlatformTests", () => {
  const c = useCase();

  test("test_process_probe_does_not_terminate_process_and_tree_can_be_stopped", async () => {
    const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { detached: true, stdio: "ignore" });
    const exited = new Promise(resolve => child.once("exit", resolve));
    try {
      assert.ok(processAlive(child.pid!));
      assert.ok(processAlive(child.pid!));
      assert.equal(child.exitCode, null);
      stopProcessTree(child.pid!);
      await exited;
      assert.equal(processAlive(child.pid!), false);
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    }
  });

  test("test_lock_blocks_other_process_and_releases_after_exception", async () => {
    const file = path.join(c.root, "lock");
    const probe = () => spawnSync(process.execPath, ["--no-warnings", "-e", PROBE, file], { timeout: 10_000, encoding: "utf8" });
    await assert.rejects(withFileLock(file, () => {
      const result = probe();
      assert.equal(result.status, 2, result.stderr);
      throw new Error("release");
    }), /release/);
    const result = probe();
    assert.equal(result.status, 0, result.stderr);
  });

  test("test_windows_private_store_has_only_current_user_access", { skip: process.platform !== "win32" && "Windows DACL test" }, async () => {
    const keys = await import("../src/keys.ts");
    const file = keys.setKey(keys.BY_NAME.scopus, "test-only");
    // icacls lists one access entry, for the current user alone.
    const listed = spawnSync("icacls", [file], { encoding: "utf8" });
    const entries = listed.stdout.split(/\r?\n/).slice(0, -3).filter(line => line.trim());
    assert.equal(entries.length, 1, listed.stdout);
  });
});
