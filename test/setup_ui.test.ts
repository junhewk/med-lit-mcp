/** tests/test_setup_ui.py */
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { describe, test } from "node:test";
import * as cliSetup from "../src/cli_setup.ts";
import * as clients from "../src/clients.ts";
import { serviceHooks } from "../src/local_service.ts";
import { tokenPath } from "../src/local_token.ts";
import { PermissionError_, ValueError } from "../src/compat/py.ts";
import { selfCommand } from "../src/entry.ts";
import * as keys from "../src/keys.ts";
import * as setupUi from "../src/setup_ui.ts";
import { SettingsError, SetupServer, checkConnection, uiCommand } from "../src/setup_ui.ts";
import { VERSION } from "../src/version.ts";
import { type Case, patch, useCase } from "./helpers.ts";
import { capture } from "./capture.ts";

interface Reply { status: number; body: any }

/** One request to the form's server; Host may be overridden, as urllib sent it. */
function send(origin: string, route: string, data: unknown = null, headers: Record<string, string> = {}): Promise<Reply> {
  const url = new URL(origin + route);
  const body = data === null ? null : Buffer.from(JSON.stringify(data));
  return new Promise((resolve, reject) => {
    const request = http.request({
      host: url.hostname, port: url.port, path: url.pathname, method: body ? "POST" : "GET",
      headers: { Host: url.host, ...(body ? { "Content-Length": String(body.length) } : {}), ...headers },
      timeout: 200_000,
    }, response => {
      const chunks: Buffer[] = [];
      response.on("data", chunk => chunks.push(chunk));
      response.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        let parsed: unknown = text;
        try {
          parsed = JSON.parse(text);
        } catch {
          // HTML
        }
        resolve({ status: response.statusCode!, body: parsed });
      });
    });
    request.on("error", reject);
    if (body) request.write(body);
    request.end();
  });
}

const connected = async () => ({ connected: true });

describe("SetupUITests", () => {
  const c: Case & { server?: SetupServer } = useCase();
  const setUp = async (options?: setupUi.SetupServerOptions) => {
    const server = await SetupServer.open(selfCommand("mcp"), options);
    c.server = server;
    c.cleanups.push(() => { void server.close(); });
    return server;
  };

  /** request(): the JSON answer, or a thrown HTTPError-like reply for 4xx and 5xx. */
  async function request(route: string, data: unknown = null, headers: Record<string, string> = {}): Promise<any> {
    const server = c.server!;
    const reply = await send(server.origin, route, data, { "X-Med-Lit-Token": server.token, "Content-Type": "application/json", ...headers });
    if (reply.status >= 400) throw Object.assign(new Error(`HTTP ${reply.status}`), reply);
    return reply.body;
  }
  const rejects = async (promise: Promise<unknown>, status: number): Promise<any> => {
    try {
      await promise;
    } catch (error) {
      assert.equal((error as Reply).status, status);
      return (error as Reply).body;
    }
    assert.fail(`expected HTTP ${status}`);
  };
  const values = (changes: Record<string, unknown> = {}) => ({ email: "me@example.org", folder: path.join(c.root, "reviews"), keys: {}, ...changes });

  test("test_settings_do_not_return_stored_keys", async () => {
    await setUp();
    keys.setKey(keys.BY_NAME.scopus, "never-display-this-key");
    const data = await request("/api/settings");
    assert.ok(!JSON.stringify(data).includes("never-display-this-key"));
    assert.ok(data.providers.find((p: any) => p.name === "scopus").set);
  });

  test("test_save_preserves_keys_and_checks_real_mcp_connection", { timeout: 200_000 }, async () => {
    const server = await setUp();
    keys.setKey(keys.BY_NAME.scopus, "existing-secret");
    const result = await request("/api/save", values({ keys: { scopus: { action: "keep" } } }));
    assert.equal(result.connected, true, JSON.stringify(result));
    assert.equal(result.tools, 43);
    assert.ok(server.succeeded);
    assert.ok(await server.finished.wait(1));
    assert.equal(keys.readKeys().SCOPUS_API_KEY, "existing-secret");
    assert.ok(!fs.readFileSync(clients.codexConfig(), "utf8").includes("existing-secret"));
    assert.equal(keys.readConfig().NCBI_EMAIL, "me@example.org");
  });

  test("ChatGPT installer connects the local service only on a valid save", async () => {
    let count = 0;
    await setUp({ connectWork: async () => { count++; return true; } });
    assert.equal((await request("/api/settings")).register_service, true);
    await rejects(request("/api/save", values({ email: "invalid" })), 400);
    assert.equal(count, 0);
    const result = await request("/api/save", values());
    assert.equal(count, 1);
    assert.equal(result.connected, true);
    assert.match(result.message, /connected.*new Work chat/);
    assert.equal(fs.existsSync(clients.codexConfig()), false);
  });

  for (const failure of ["none", "save", "connect"]) {
    test("Work form saves settings and registers atomically, failure at " + failure, async () => {
      const entry = path.join(c.root, "server", "evidence-review.mjs");
      fs.mkdirSync(path.dirname(entry));
      fs.writeFileSync(entry, "test service");
      process.env.XDG_CONFIG_HOME = path.join(c.root, "xdg");
      let starts = 0;
      // Windows first asks whether the task exists. That query changes nothing.
      patch(c, serviceHooks, "command", (_, args) => { if (!args.join(" ").includes("Task already exists")) starts++; });
      patch(c, serviceHooks, "delay", async () => {});
      patch(c, serviceHooks, "ready", async () => true);
      patch(c, serviceHooks, "checkPort", async () => {
        if (failure === "connect") throw new ValueError("Cannot bind test port");
      });
      patch(c, cliSetup.hooks, "which", () => null);
      keys.writeConfig({ NCBI_EMAIL: "before@example.org" });
      keys.setKey(keys.BY_NAME.scopus, "previous");
      if (failure === "save") {
        const rename = fs.renameSync;
        patch(c, fs, "renameSync", (from, to) => {
          if (to === path.join(keys.configDir(), keys.KEYS_FILE)) throw new PermissionError_("denied");
          rename(from, to);
        });
      }
      patch(c, setupUi.hooks, "openBrowser", async () => true);
      let ready!: () => void;
      const created = new Promise<void>(resolve => { ready = resolve; });
      patch(c, setupUi.hooks, "createServer", async (command, options) => {
        assert.deepEqual(command, []);
        const server = await setUp(options);
        ready();
        return server;
      });
      const form = values({ keys: { scopus: { action: "set", value: "replacement" } } });
      const state = path.join(keys.configDir(), "work-service.json");
      await capture(async () => {
        const worker = cliSetup.main(["setup", "--local-http", "--ui", "--client", "codex", "--dev", c.root]);
        try {
          await Promise.race([created, worker]);
          assert.ok(c.server);
          if (failure === "none") {
            const settings = await request("/api/settings");
            assert.equal(settings.client, "codex");
            assert.equal(settings.register_service, true);
            const page = await request("/");
            assert.match(page, /chatSetup=!data\.register_service;/);
            assert.match(page, /Saving installs a private local service that starts at login/);
            assert.match(page, /id="save"[^>]*>Save and connect/);
            assert.match(page, /Restart ChatGPT desktop.*new Work chat/);
            assert.equal(starts, 0);
            assert.ok((await request("/api/save", form)).connected);
            assert.ok(starts > 0 && fs.existsSync(tokenPath()) && fs.existsSync(state));
            assert.ok(fs.readFileSync(clients.codexConfig(), "utf8").includes("http://127.0.0.1:17853/mcp"));
            assert.equal(keys.readConfig().NCBI_EMAIL, form.email);
            assert.equal(keys.readKeys().SCOPUS_API_KEY, "replacement");
          } else {
            const result = await rejects(request("/api/save", form), 400);
            // Every busy port now surfaces as one error naming them all.
            assert.match(result.error, failure === "connect" ? /Cannot bind 127\.0\.0\.1:17853, 18853, 19853, 27853/ : /private settings/);
            assert.equal(starts, 0);
            assert.ok(!fs.existsSync(tokenPath()) && !fs.existsSync(state) && !fs.existsSync(clients.codexConfig()));
            assert.equal(keys.readConfig().NCBI_EMAIL, "before@example.org");
            assert.equal(keys.readKeys().SCOPUS_API_KEY, "previous");
            assert.notEqual(process.env.SCOPUS_API_KEY, "replacement");
          }
        } finally {
          c.server?.finished.set();
          await worker;
        }
      });
    });
  }

  test("test_invalid_settings_have_no_effect", async () => {
    await setUp();
    for (const data of [
      values({ email: "invalid" }),
      values({ keys: { ncbi: { action: "set", value: "valid-test-key" }, scopus: { action: "set", value: "" } } }),
      values({ keys: { unknown: { action: "remove" } } }),
      values({ keys: { scopus: { action: "invalid" } } }),
    ]) {
      await rejects(request("/api/save", data), 400);
    }
    assert.deepEqual(keys.readConfig(), {});
    assert.deepEqual(keys.readKeys(), {});
    assert.ok(!fs.existsSync(clients.codexConfig()));
  });

  test("test_wrong_token_origin_and_host_cannot_read_or_write", async () => {
    await setUp();
    for (const headers of [{ "X-Med-Lit-Token": "wrong" }, { Origin: "https://example.org" }, { Host: "example.org" }] as Record<string, string>[]) {
      for (const [route, data] of [["/api/settings", null], ["/api/save", values()]] as [string, unknown][]) {
        await rejects(request(route, data, headers), 403);
      }
    }
    assert.deepEqual(keys.readConfig(), {});
  });

  test("test_conflict_is_presented_before_settings_are_changed", async () => {
    await setUp();
    await clients.registerCodex(["different", "server"]);
    const body = await rejects(request("/api/save", values()), 409);
    assert.ok(body.conflict);
    assert.deepEqual(keys.readConfig(), {});
    patch(c, setupUi.hooks, "checkConnection", connected);
    const result = await request("/api/save", values({ replace: true }));
    assert.ok(result.connected);
  });

  test("test_private_save_batches_key_changes_and_skips_unchanged_keys", async () => {
    await setUp({ register: false });
    const keyFile = path.join(keys.configDir(), keys.KEYS_FILE);
    fs.mkdirSync(keys.configDir(), { recursive: true });
    fs.writeFileSync(keyFile, JSON.stringify({
      NCBI_API_KEY: "delete-me",
      OPENALEX_API_KEY: "replace-me",
      SCOPUS_API_KEY: "keep-me",
      MED_LIT_TEST_LEGACY_KEY: "keep-unknown",
    }));
    const rename = fs.renameSync;
    let keyWrites = 0;
    patch(c, fs, "renameSync", (from, to) => {
      if (to === keyFile) keyWrites++;
      rename(from, to);
    });

    const save = values({ keys: {
      ncbi: { action: "remove" },
      openalex: { action: "set", value: "  new-openalex  " },
      "semantic-scholar": { action: "set", value: "new-semantic-scholar" },
      scopus: { action: "keep", value: "ignored" },
    } });
    const expected = {
      OPENALEX_API_KEY: "new-openalex",
      SEMANTIC_SCHOLAR_API_KEY: "new-semantic-scholar",
      SCOPUS_API_KEY: "keep-me",
      MED_LIT_TEST_LEGACY_KEY: "keep-unknown",
    };
    assert.ok((await request("/api/save", save)).complete);
    assert.equal(keyWrites, 1);
    assert.deepEqual(keys.readKeys(), expected);

    await setUp({ register: false });
    assert.ok((await request("/api/save", save)).complete);
    assert.equal(keyWrites, 1);
    assert.deepEqual(keys.readKeys(), expected);
  });

  test("test_connection_failure_is_retryable_and_does_not_echo_secrets", async () => {
    const server = await setUp();
    patch(c, setupUi.hooks, "checkConnection", async () => { throw new Error("private-token"); });
    const result = await request("/api/save", values());
    assert.ok(result.saved);
    assert.equal(result.connected, false);
    assert.ok(!JSON.stringify(result).includes("private-token"));
    assert.ok(!server.finished.isSet());
    patch(c, setupUi.hooks, "checkConnection", connected);
    assert.ok((await request("/api/save", values())).connected);
  });

  test("test_key_check_does_not_save_and_redacts_provider_messages", async () => {
    await setUp();
    patch(c, setupUi.hooks, "testKey", async () => [false, "Rejected secret+123 and secret%2B123"] as [boolean, string]);
    const result = await request("/api/test-key", { name: "scopus", value: "  secret+123  " });
    assert.equal(result.ok, false);
    assert.ok(!JSON.stringify(result).includes("secret"), JSON.stringify(result));
    assert.deepEqual(keys.readKeys(), {});
  });

  test("test_broken_settings_return_a_useful_error_without_contents", async () => {
    await setUp();
    const directory = keys.configDir();
    fs.mkdirSync(directory);
    fs.writeFileSync(path.join(directory, keys.KEYS_FILE), "broken-private-key");
    const result = await rejects(request("/api/settings"), 400);
    assert.ok(result.error.includes("reopen"), result.error);
    assert.ok(!JSON.stringify(result).includes("broken-private-key"));
  });

  test("test_cancel_changes_nothing", async () => {
    const server = await setUp();
    assert.ok((await request("/api/cancel", {})).cancelled);
    assert.ok(await server.finished.wait(1));
    assert.equal(server.succeeded, false);
    assert.ok(!fs.existsSync(clients.codexConfig()));
  });

  test("test_native_handshake", { timeout: 200_000 }, async () => {
    const result = await checkConnection(selfCommand("mcp"));
    assert.deepEqual(result, { connected: true, tools: 43 });
  });

  test("test_folder_selection_and_cancel_leave_settings_unchanged", async () => {
    await setUp();
    const folder = path.join(c.root, "reviews with spaces 한글");
    patch(c, setupUi.hooks, "chooseFolder", async () => folder);
    assert.deepEqual(await request("/api/choose-folder", { folder: "" }), { folder, cancelled: false });
    patch(c, setupUi.hooks, "chooseFolder", async () => null);
    assert.ok((await request("/api/choose-folder", { folder })).cancelled);
    assert.deepEqual(keys.readConfig(), {});
    assert.ok(!fs.existsSync(clients.codexConfig()));
  });

  test("test_private_save_reports_a_folder_that_cannot_be_created", async () => {
    await setUp({ register: false });
    const file = path.join(c.root, "file where a folder should be 한글");
    fs.writeFileSync(file, "");
    const body = await rejects(request("/api/save", values({ folder: path.join(file, "reviews") })), 400);
    assert.match(body.error, /Choose a folder you can write to/);
    assert.ok(!body.error.includes(file));
    assert.deepEqual(keys.readConfig(), {});
  });

  test("test_private_save_reports_settings_permission_failure_without_private_values_and_can_retry", async () => {
    const server = await setUp({ register: false });
    const folder = path.join(c.root, "reviews 한글");
    const email = "fake-contact@example.org";
    const key = "fake-secret-for-test";
    const save = { folder, email, keys: { scopus: { action: "set", value: key } } };
    const configFile = path.join(keys.configDir(), keys.CONFIG_FILE);
    const rename = fs.renameSync;
    patch(c, fs, "renameSync", (from, to) => {
      if (to === configFile) throw new PermissionError_(`Access denied for ${configFile}, ${folder}, ${email}, ${key}`);
      rename(from, to);
    });

    const body = await rejects(request("/api/save", save), 400);
    assert.match(body.error, /private settings folder.*change its permissions.*retry/);
    assert.match(body.error, /Some settings may have been saved/);
    if (process.platform === "win32") assert.match(body.error, /Windows PowerShell is allowed to run/);
    for (const value of [configFile, keys.CONFIG_FILE, folder, email, key]) assert.ok(!body.error.includes(value));
    assert.equal(server.finished.isSet(), false);
    assert.deepEqual(keys.readConfig(), {});
    assert.deepEqual(keys.readKeys(), {});

    fs.renameSync = rename;
    assert.ok((await request("/api/save", save)).complete);
    assert.deepEqual(keys.readConfig(), { NCBI_EMAIL: email, MED_LIT_PROJECTS_DIR: folder });
    assert.deepEqual(keys.readKeys(), { SCOPUS_API_KEY: key });
    assert.ok(!fs.existsSync(clients.codexConfig()));
  });

  test("test_unwritable_folder_and_malformed_client_config_keep_credentials", async () => {
    await setUp();
    const real = setupUi.hooks.temporaryFile;
    patch(c, setupUi.hooks, "temporaryFile", () => { throw new PermissionError_(""); });
    const body = await rejects(request("/api/save", values()), 400);
    assert.ok(body.error.includes("Cannot write"), body.error);
    setupUi.hooks.temporaryFile = real;
    const config = clients.codexConfig();
    fs.mkdirSync(path.dirname(config), { recursive: true });
    fs.writeFileSync(config, "broken = [");
    const second = await send(c.server!.origin, "/api/save", values(), { "X-Med-Lit-Token": c.server!.token, "Content-Type": "application/json" });
    assert.ok(second.status >= 400);
    assert.deepEqual(keys.readConfig(), {});
    assert.equal(fs.readFileSync(config, "utf8"), "broken = [");
  });
});

describe("BrowserStartupTests", () => {
  const c = useCase();

  test("test_blocking_browser_launcher_does_not_block_settings_http", async () => {
    let browserStarted!: () => void, releaseBrowser!: (value: boolean) => void, serverCreated!: (server: SetupServer) => void;
    const started = new Promise<void>(resolve => { browserStarted = resolve; });
    const release = new Promise<boolean>(resolve => { releaseBrowser = resolve; });
    const created = new Promise<SetupServer>(resolve => { serverCreated = resolve; });
    let released = false;
    patch(c, setupUi.hooks, "createServer", async (command: string[], options: setupUi.SetupServerOptions) => {
      const server = await SetupServer.open(command, options);
      serverCreated(server);
      return server;
    });
    patch(c, setupUi.hooks, "uiCommand", () => [process.execPath]);
    patch(c, setupUi.hooks, "openBrowser", async () => {
      browserStarted();
      return release;
    });
    const { out } = await capture(async () => {
      const worker = setupUi.main({ client: ["codex"], local_http: true, no_register: true, email: "test@example.org", projects_dir: path.join(c.root, "reviews") });
      const server = await created;
      await started;
      try {
        const page = await send(server.origin, "/");
        assert.ok(String(page.body).includes("Evidence Review"));
        const settings = await send(server.origin, "/api/settings", null, { "X-Med-Lit-Token": server.token });
        assert.equal(settings.body.email, "test@example.org");
        assert.equal(settings.body.register_service, false);
        assert.equal(released, false);
        const cancelled = await send(server.origin, "/api/cancel", {}, { "Content-Type": "application/json", "X-Med-Lit-Token": server.token });
        assert.ok(cancelled.body.cancelled);
        assert.equal(await worker, 1);
      } finally {
        released = true;
        releaseBrowser(true);
        server.finished.set();
        await worker;
      }
    });
    assert.ok(out.includes("Evidence Review settings: http://127.0.0.1:"));
  });
});

describe("UICommandTests", () => {
  const c = useCase();

  test("test_the_form_registers_the_matching_pypi_release_with_an_absolute_uv", () => {
    // Port: the matching npm release through an absolute npx (Python: uv tool run --from med-lit-mcp==<version>).
    const npx = path.join(c.root, "bin", "npx");
    fs.mkdirSync(path.dirname(npx));
    fs.writeFileSync(npx, "");
    patch(c, cliSetup.hooks, "which", () => npx);
    const command = uiCommand({ dev: null });
    assert.deepEqual(command, [npx, "-y", `evidence-review@${VERSION}`, "mcp"]);
  });

  test("test_missing_uv_is_reported_before_anything_is_saved", () => {
    patch(c, cliSetup.hooks, "which", () => null);
    assert.throws(() => uiCommand({ dev: null }), (e: Error) => e instanceof SettingsError && /install script/.test(e.message));
    assert.deepEqual(keys.readConfig(), {});
  });

  test("test_a_source_checkout_needs_uv_on_path", () => {
    // Port: a checkout runs with this Node, so it needs nothing on PATH (Python: "uv was not found").
    patch(c, cliSetup.hooks, "which", () => null);
    assert.doesNotThrow(() => cliSetup.serverCommand(c.root));
    assert.equal(cliSetup.serverCommand(c.root)[0], process.execPath);
  });
});
