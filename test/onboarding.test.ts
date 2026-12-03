/** tests/test_onboarding.py */
import assert from "node:assert/strict";
import http from "node:http";
import path from "node:path";
import { describe, test } from "node:test";
import { ValueError } from "../src/compat/py.ts";
import * as keys from "../src/keys.ts";
import { makeServer } from "../src/mcp/protocol.ts";
import * as onboarding from "../src/onboarding.ts";
import { definition } from "../src/server.ts";
import * as settings from "../src/settings.ts";
import { patch, useCase } from "./helpers.ts";

/** create_connected_server_and_client_session: the server's own request handler, in process. */
function connect() {
  const server = makeServer(definition());
  let id = 0;
  const request = async (method: string, params: unknown = {}) => ((await server.handle({ jsonrpc: "2.0", id: ++id, method, params } as any)) as any).result;
  return { callTool: (name: string, args: Record<string, unknown>) => request("tools/call", { name, arguments: args }) };
}

function send(url: string, token: string, data: unknown = null): Promise<any> {
  const target = new URL(url);
  const body = data === null ? null : Buffer.from(JSON.stringify(data));
  return new Promise((resolve, reject) => {
    const request = http.request({
      host: target.hostname, port: target.port, path: target.pathname, method: body ? "POST" : "GET", timeout: 5000,
      headers: { "X-Med-Lit-Token": token, "Content-Type": "application/json", ...(body ? { "Content-Length": String(body.length) } : {}) },
    }, response => {
      const chunks: Buffer[] = [];
      response.on("data", chunk => chunks.push(chunk));
      response.on("end", () => resolve(JSON.parse(Buffer.concat(chunks).toString("utf8"))));
    });
    request.on("error", reject);
    if (body) request.write(body);
    request.end();
  });
}

describe("PrivateSettingsTests", () => {
  const c = useCase();
  const closeForm = () => onboarding.closeForm();

  test("test_private_form_saves_without_putting_values_or_access_token_in_mcp_results", async () => {
    c.cleanups.push(closeForm);
    delete process.env.NCBI_EMAIL;
    const urls: string[] = [];
    patch(c, onboarding.hooks, "openBrowser", async (url: string) => { urls.push(url); return true; });
    const client = connect();
    const initial = await client.callTool("med_lit_settings", {});
    assert.equal(initial.structuredContent.configured, false);
    const required = await client.callTool("research_next", {});
    assert.equal(required.structuredContent.step, "setup");
    const opened = await client.callTool("med_lit_settings", { action: "open" });
    assert.equal(opened.structuredContent.form, "open");
    const [origin, token] = urls[0].split("/#");
    const [email, secret] = ["private.person@example.org", "private-api-key-7149"];
    const payload = { email, folder: path.join(c.root, "reviews"), keys: { scopus: { action: "set", value: secret } } };
    assert.ok((await send(origin + "/api/save", token, payload)).complete);
    const saved = await client.callTool("med_lit_settings", { action: "status" });
    assert.ok(saved.structuredContent.configured);
    assert.ok(saved.structuredContent.providers.scopus);
    const transcript = JSON.stringify([initial, required, opened, saved]);
    for (const value of [email, secret, "7149", token, origin]) assert.ok(!transcript.includes(value), value);
    assert.equal(process.env.NCBI_EMAIL, email);
    assert.equal(keys.readKeys().SCOPUS_API_KEY, secret);
    delete process.env.SCOPUS_API_KEY;
  });

  test("test_changed_and_removed_keys_refresh_without_overwriting_client_environment", () => {
    delete process.env.SCOPUS_API_KEY;
    const provider = keys.BY_NAME.scopus;
    keys.setKey(provider, "first-private-key");
    keys.loadIntoEnviron();
    assert.equal(process.env[provider.env], "first-private-key");
    keys.setKey(provider, "second-private-key");
    keys.loadIntoEnviron();
    assert.equal(process.env[provider.env], "second-private-key");
    keys.removeKey(provider);
    keys.loadIntoEnviron();
    assert.ok(!(provider.env in process.env));
    process.env[provider.env] = "client-supplied-key";
    keys.setKey(provider, "saved-key");
    keys.loadIntoEnviron();
    assert.equal(process.env[provider.env], "client-supplied-key");
    delete process.env[provider.env];
  });

  test("test_browser_failure_keeps_private_url_out_of_result", async () => {
    c.cleanups.push(closeForm);
    patch(c, onboarding.hooks, "openBrowser", async () => false);
    const result = await onboarding.openForm();
    assert.equal(result.form, "unavailable");
    assert.ok(!JSON.stringify(result).includes("127.0.0.1"));
    assert.ok(String(result.command).includes("--terminal"));
  });

  test("test_private_form_uses_the_connected_client_name", async () => {
    c.cleanups.push(closeForm);
    for (const [client, label] of [["claude-code", "Claude Code"], ["codex", "Codex"], ["hermes", "Hermes"], ["unknown", "your agent"]]) {
      process.env.MED_LIT_CLIENT = client;
      patch(c, onboarding.hooks, "openBrowser", async () => true);
      await onboarding.openForm();
      const server = onboarding.currentForm()!;
      assert.equal(server.register, false);
      assert.equal((await send(server.origin + "/api/settings", server.token)).client_name, label, client);
      onboarding.closeForm();
    }
    delete process.env.MED_LIT_CLIENT;
  });

  test("test_defaults_are_conversational_but_cannot_store_credentials", () => {
    const before = settings.loadSettings(c.project.root);
    const result = onboarding.defaults("interactive", { "search.per_source": 35 }) as any;
    assert.equal(result.settings.search.per_source, 35);
    assert.equal(settings.newSettings().search.per_source, 35);
    assert.deepEqual(settings.loadSettings(c.project.root), before);
    assert.throws(() => onboarding.defaults("interactive", { NCBI_EMAIL: "secret@example.org" }), ValueError);
    assert.deepEqual(keys.readConfig(), {});
  });

  test("test_bot_scope_rejects_configuration_tools_even_when_called_directly", async () => {
    process.env.MED_LIT_SCOPE = "bot";
    const client = connect();
    for (const [name, args] of [
      ["med_lit_settings", { action: "open" }],
      ["review_defaults", { changes: { "bot.max_new_articles": 8 }, mode: "bot" }],
      ["bot_sources", {}],
    ] as [string, Record<string, unknown>][]) {
      const result = await client.callTool(name, args);
      assert.equal(result.isError, true, name);
    }
  });
});
