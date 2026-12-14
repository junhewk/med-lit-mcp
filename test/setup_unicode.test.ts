/** Regression: the private ChatGPT Work form saves and reopens Korean folder paths with spaces. */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, test } from "node:test";
import * as clients from "../src/clients.ts";
import { SetupServer } from "../src/setup_ui.ts";
import * as keys from "../src/keys.ts";
import { type Case, useCase } from "./helpers.ts";

describe("SetupUnicodeTests", () => {
  const c: Case = useCase({ project: false });

  test("test_korean_paths_with_spaces_save_and_reopen", async () => {
    // Korean folder names with spaces, as a researcher's own folders may be named.
    const configDir = path.join(c.root, "환경 설정", "med-lit 설정");
    const codexHome = path.join(c.root, "코덱스 홈");
    const folder = path.join(c.root, "새 리뷰 폴더");
    process.env.MED_LIT_CONFIG_DIR = configDir;
    process.env.CODEX_HOME = codexHome;

    const email = "me@example.org";
    const scopusKey = "synthetic-key"; // A fake key: saved, but never sent back to the browser.
    let server = await SetupServer.open([], { register: false, client: "chatgpt" });
    try {
      const reply = await fetch(server.origin + "/api/save", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Med-Lit-Token": server.token },
        body: JSON.stringify({ email, folder, keys: { scopus: { action: "set", value: scopusKey } } }),
      });
      const text = await reply.text();
      assert.equal(reply.status, 200, text);
      const result = JSON.parse(text) as Record<string, any>;
      assert.equal(result.saved, true, text);
      assert.equal(result.complete, true, text);
      assert.deepEqual(keys.readConfig(), { NCBI_EMAIL: email, MED_LIT_PROJECTS_DIR: folder });
      assert.equal(keys.readKeys().SCOPUS_API_KEY, scopusKey);
      assert.ok(fs.statSync(folder).isDirectory(), folder);
      // Nothing registers, so no Codex config file appears, even under the Korean CODEX_HOME.
      assert.ok(!fs.existsSync(clients.codexConfig()));
    } finally {
      await server.close();
    }

    // A reopened form reads the saved Korean folder back from the settings file.
    server = await SetupServer.open([], { register: false, client: "chatgpt" });
    try {
      const reply = await fetch(server.origin + "/api/settings", { headers: { "X-Med-Lit-Token": server.token } });
      const text = await reply.text();
      assert.equal(reply.status, 200, text);
      const settings = JSON.parse(text) as Record<string, any>;
      assert.equal(settings.email, email);
      assert.equal(settings.folder, folder);
      assert.equal(settings.register, false);
      // The saved key shows as set on its provider, but the key itself never leaves the store.
      assert.ok(settings.providers.find((p: any) => p.name === "scopus").set);
      assert.ok(!text.includes(scopusKey), text);
    } finally {
      await server.close();
    }
  });
});
