/** tests/test_clients.py, plus tomlkit's own output for config.toml shapes and the registered command without Node on PATH. */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { describe, test } from "node:test";
import { parse as parseToml } from "smol-toml";
import * as cliSetup from "../src/cli_setup.ts";
import * as clients from "../src/clients.ts";
import { dumps } from "../src/compat/json.ts";
import { removeTable } from "../src/compat/tomlkit.ts";
import * as keys from "../src/keys.ts";
import { VERSION } from "../src/version.ts";
import { patch, useCase } from "./helpers.ts";
import { capture } from "./capture.ts";

const c = useCase();

/** A parsed value as plain data (smol-toml's tables have no prototype). */
const plain = (v: unknown) => JSON.parse(JSON.stringify(v));
const toml = (file: string) => plain(parseToml(fs.readFileSync(file, "utf8")));

/** Run fn with what it prints captured. */
const quiet = async <T>(fn: () => Promise<T>): Promise<T> => (await capture(fn)).value;

const whichFrom = (table: Record<string, string>) => (name: string) => (Object.hasOwn(table, name) ? table[name] : null);

describe("ClientTests", () => {
  test("test_registration_preserves_other_configuration_and_is_idempotent", async () => {
    const file = clients.codexConfig();
    fs.mkdirSync(path.dirname(file));
    const original = '# Keep this comment\nmodel = "example"\n\n[mcp_servers.other]\ncommand = "other" # Keep this too\n';
    fs.writeFileSync(file, original);
    const command = [path.join(c.root, "folder with spaces", "uv"), "tool", "run", "med-lit-mcp"];
    await clients.registerCodex(command);
    const saved = fs.readFileSync(file, "utf8");
    const value = toml(file);
    assert.ok(saved.includes("# Keep this comment"));
    assert.ok(saved.includes("# Keep this too"));
    assert.equal(value.mcp_servers.other.command, "other");
    assert.deepEqual(value.mcp_servers["med-lit"], plain(clients.registration(command)));
    assert.match(await clients.registerCodex(command), /already registered/);
    assert.equal(fs.readFileSync(file, "utf8"), saved);
  });

  test("test_conflict_requires_replacement_and_invalid_toml_is_untouched", async () => {
    const file = clients.codexConfig();
    fs.mkdirSync(path.dirname(file));
    fs.writeFileSync(file, '[mcp_servers.med-lit]\nurl = "https://example.org/mcp"\n');
    const original = fs.readFileSync(file, "utf8");
    await assert.rejects(clients.registerCodex(["uvx", "med-lit-mcp"]), clients.RegistrationConflict);
    assert.equal(fs.readFileSync(file, "utf8"), original);
    await clients.registerCodex(["uvx", "med-lit-mcp"], { replace: true });
    assert.ok(!("url" in toml(file).mcp_servers["med-lit"]));
    fs.writeFileSync(file, "invalid = [\n");
    await assert.rejects(clients.registerCodex(["uvx", "med-lit-mcp"]), (e: Error) => e instanceof clients.ClientConfigurationError && /file was not changed/.test(e.message));
    assert.equal(fs.readFileSync(file, "utf8"), "invalid = [\n");
  });

  test("test_policy_is_preserved_when_updating_timeouts", async () => {
    const file = clients.codexConfig();
    fs.mkdirSync(path.dirname(file));
    fs.writeFileSync(file, '[mcp_servers.med-lit]\ncommand="uvx"\nargs=["med-lit-mcp"]\nenabled_tools=["guide"]\n');
    await clients.registerCodex(["uvx", "med-lit-mcp"]);
    const entry = toml(file).mcp_servers["med-lit"];
    assert.deepEqual(entry.enabled_tools, ["guide"]);
    assert.equal(entry.startup_timeout_sec, 180);
    assert.equal(entry.tool_timeout_sec, 600);
    assert.equal(entry.env.MED_LIT_CLIENT, "codex");
  });

  test("test_registration_forwards_routing_and_launcher_without_credentials", () => {
    const command = ["/usr/bin/uvx", "med-lit-mcp"];
    process.env.SCOPUS_API_KEY = "private-key";
    process.env.BROWSER = "/tmp/private-browser %s";
    const env = clients.registration(command).env;
    assert.equal(env.MED_LIT_LAUNCH_COMMAND, dumps(command));
    assert.equal(env.MED_LIT_CLIENT, "codex");
    assert.equal(env.BROWSER, "/tmp/private-browser %s");
    for (const name of ["MED_LIT_CONFIG_DIR", "MED_LIT_STATE_DIR", "MED_LIT_PROJECTS_DIR"]) assert.equal(env[name], process.env[name]);
    assert.ok(!("NCBI_EMAIL" in env));
    assert.ok(!("SCOPUS_API_KEY" in env));
  });

  test("test_registration_metadata_is_idempotent_and_custom_environment_needs_confirmation", async () => {
    const command = ["uvx", "med-lit-mcp"];
    await clients.registerCodex(command);
    assert.match(await clients.registerCodex(command), /already registered/);
    const file = clients.codexConfig();
    // tomlkit.dumps of the document with one more env value: the value appended to the env table.
    fs.writeFileSync(file, fs.readFileSync(file, "utf8") + 'CUSTOM_VALUE = "keep-until-confirmed"\n');
    assert.equal(toml(file).mcp_servers["med-lit"].env.CUSTOM_VALUE, "keep-until-confirmed");
    const before = fs.readFileSync(file, "utf8");
    await assert.rejects(clients.registerCodex(command), clients.RegistrationConflict);
    assert.equal(fs.readFileSync(file, "utf8"), before);
  });

  test("test_codex_cli_setup_keeps_keys_out_of_native_configuration", async () => {
    const launcher = path.join(c.root, "npx");
    keys.setKey(keys.BY_NAME.scopus, "private-scopus-key");
    patch(c, cliSetup.hooks, "which", whichFrom({ npx: launcher, codex: "codex" }));
    const code = await quiet(() => cliSetup.main(["setup", "--email", "me@example.org", "--yes", "--client", "codex"]));
    assert.equal(code, 0);
    const config = fs.readFileSync(clients.codexConfig(), "utf8");
    assert.ok(!config.includes("private-scopus-key"));
    assert.ok(!config.includes("NCBI_EMAIL"));
    assert.equal(keys.readConfig().NCBI_EMAIL, "me@example.org");
  });

  test("test_codex_is_discovered_and_missing_explicit_client_fails", async () => {
    patch(c, cliSetup.hooks, "which", whichFrom({ npx: "npx", codex: "codex" }));
    assert.equal(await quiet(() => cliSetup.main(["setup", "--email", "me@example.org", "--yes"])), 0);
    assert.ok(fs.statSync(clients.codexConfig()).isFile());
    patch(c, cliSetup.hooks, "which", whichFrom({ npx: "npx" }));
    assert.equal(await quiet(() => cliSetup.main(["setup", "--email", "me@example.org", "--yes", "--client", "codex"])), 1);
  });

  test("test_real_codex_reads_the_generated_configuration", async t => {
    const codex = cliSetup.which("codex");
    if (!codex) {
      t.skip("Codex CLI is not installed");
      return;
    }
    const command = [path.join(c.root, "npx"), "-y", `evidence-review@${VERSION}`, "mcp"];
    await clients.registerCodex(command);
    const result = spawnSync(codex, ["mcp", "get", "med-lit", "--json"], { encoding: "utf8", timeout: 20_000, env: process.env });
    assert.equal(result.status, 0, result.stderr);
    const entry = JSON.parse(result.stdout);
    assert.equal(entry.transport.command, command[0]);
    assert.equal(entry.startup_timeout_sec, 180);
    assert.equal(entry.tool_timeout_sec, 600);
  });
});

describe("PiRegistrationTests", () => {
  test("test_pi_registration_writes_only_its_entry_and_is_idempotent", async () => {
    const file = clients.piConfig();
    assert.equal(file, path.join(c.root, "pi-agent", "mcp.json"));
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const original = { autoEnableCodemode: false, mcpServers: { other: { command: "other", exposure: "codemode" } } };
    fs.writeFileSync(file, JSON.stringify(original));
    const command = ["/usr/bin/uvx", "med-lit-mcp"];
    assert.match(await clients.registerPi(command), /pi install/);
    const saved = JSON.parse(fs.readFileSync(file, "utf8"));
    assert.equal(saved.autoEnableCodemode, false);
    assert.deepEqual(saved.mcpServers.other, original.mcpServers.other);
    assert.deepEqual(saved.mcpServers["evidence-review"], clients.piRegistration(command));
    assert.equal(saved.mcpServers["evidence-review"].exposure, "direct");
    // The researcher's own change to the entry survives a repeated setup.
    saved.mcpServers["evidence-review"].exposure = "codemode";
    fs.writeFileSync(file, JSON.stringify(saved));
    assert.match(await clients.registerPi(command), /already registered/);
    assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).mcpServers["evidence-review"].exposure, "codemode");
  });

  test("test_a_different_pi_registration_needs_confirmation_and_bad_json_is_untouched", async () => {
    const file = clients.piConfig();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ mcpServers: { "med-lit": { command: "old", args: [] } } }));
    await assert.rejects(clients.registerPi(["uvx", "evidence-review"]), clients.RegistrationConflict);
    await clients.registerPi(["uvx", "evidence-review"], { replace: true });
    const migrated = JSON.parse(fs.readFileSync(file, "utf8")).mcpServers;
    assert.equal(migrated["evidence-review"].command, "uvx");
    // The legacy med-lit entry is migrated away once the new registration is written.
    assert.equal(migrated["med-lit"], undefined);
    fs.writeFileSync(file, "{not json");
    await assert.rejects(clients.registerPi(["uvx", "med-lit-mcp"]), clients.ClientConfigurationError);
    assert.equal(fs.readFileSync(file, "utf8"), "{not json");
  });

  test("test_pi_agent_directory_follows_its_environment_variable", async () => {
    process.env.PI_CODING_AGENT_DIR = path.join(c.root, "other-pi");
    await clients.registerPi(["uvx", "med-lit-mcp"]);
    assert.ok(fs.statSync(path.join(c.root, "other-pi", "mcp.json")).isFile());
    process.env.HOME = path.join(c.root, "home");
    process.env.USERPROFILE = path.join(c.root, "home");
    delete process.env.PI_CODING_AGENT_DIR;
    assert.equal(clients.piConfig(), path.join(c.root, "home", ".pi", "agent", "mcp.json"));
  });

  test("test_setup_registers_with_pi_when_found", async () => {
    patch(c, cliSetup.hooks, "which", whichFrom({ npx: "/usr/bin/npx-not-here", pi: "/usr/bin/pi" }));
    const code = await quiet(() => cliSetup.main(["setup", "--email", "me@example.org", "--yes", "--client", "pi"]));
    assert.equal(code, 0);
    const entry = JSON.parse(fs.readFileSync(clients.piConfig(), "utf8")).mcpServers["evidence-review"];
    assert.equal(entry.command, "/usr/bin/npx-not-here");
    assert.ok(!("env" in entry)); // keys stay in med-lit's own config folder
  });
});

describe("tomlkit formatting (new in the port)", () => {
  // Generated with tomlkit 0.15.1 from the edits register_codex makes (see the fixture's cases).
  const fixture = JSON.parse(fs.readFileSync(new URL("./fixtures/tomlkit-codex.json", import.meta.url), "utf8"));
  const desired = fixture.desired as clients.CodexRegistration;
  const command = [desired.command, ...desired.args];
  // Shapes tomlkit edits but this port refuses, leaving the file unchanged (port-notes/agent-c.md).
  const refused = new Set(["inline_servers (register)", "inline_servers (replace)", "inline_servers (remove)", "medlit_scalar (remove)"]);

  for (const entry of fixture.cases) {
    const operation = entry.remove ? "remove" : entry.replace ? "replace" : "register";
    test(`${entry.name} (${operation})`, () => {
      const expected = { ...entry };
      for (const key of ["name", "input", "replace", "remove"]) delete expected[key];
      if (expected.skip || expected.exception) return; // tomlkit could not parse it, or raised
      let got: Record<string, unknown>;
      try {
        if (entry.remove) {
          const text = removeTable(entry.input, "mcp_servers", "med-lit");
          got = text === null ? { absent: true } : { text };
        } else {
          const text = clients.codexEdit(entry.input, command, desired, entry.replace);
          got = text === null ? { same: true } : { text };
        }
      } catch (error) {
        got = error instanceof clients.RegistrationConflict ? { conflict: true } : { error: (error as Error).message };
      }
      if (refused.has(`${entry.name} (${operation})`)) {
        assert.ok("error" in got, JSON.stringify(got));
        return;
      }
      if (entry.remove && "text" in expected && "text" in got && got.text !== expected.text) {
        // The port's remove also drops the blank line register put before the table: one "\n" fewer.
        const want = expected.text as string, have = got.text as string;
        const dropped = [...want].some((ch, i) => ch === "\n" && want.slice(0, i) + want.slice(i + 1) === have);
        assert.ok(dropped, JSON.stringify({ have, want }));
        return;
      }
      assert.deepEqual(got, expected);
    });
  }
});

describe("registered command (new in the port)", () => {
  test("the registered command starts when the client's PATH lacks Node's folder", { skip: process.platform === "win32" }, () => {
    // A Node installation like nvm's: bin/node, and bin/npx as a link to npm's npx-cli.js.
    const prefix = path.join(c.root, "nvm", "versions", "node", "v22");
    const bin = path.join(prefix, "bin");
    const cli = path.join(prefix, "lib", "node_modules", "npm", "bin", "npx-cli.js");
    fs.mkdirSync(bin, { recursive: true });
    fs.mkdirSync(path.dirname(cli), { recursive: true });
    fs.symlinkSync(process.execPath, path.join(bin, "node"));
    // The stand-in for npx: it starts the package's bin as npm does, through `#!/usr/bin/env node`.
    const program = path.join(c.root, "evidence-review-bin");
    fs.writeFileSync(program, "#!/usr/bin/env node\nprocess.stdout.write('started ' + process.argv.slice(2).join(' '));\n", { mode: 0o755 });
    fs.writeFileSync(cli, `const { spawnSync } = require("node:child_process");\n`
      + `const r = spawnSync(${JSON.stringify(program)}, process.argv.slice(2), { encoding: "utf8" });\n`
      + "process.stdout.write(r.stdout || ''); process.exit(r.status ?? 1);\n");
    fs.symlinkSync(path.join("..", "lib", "node_modules", "npm", "bin", "npx-cli.js"), path.join(bin, "npx"));
    patch(c, cliSetup.hooks, "which", whichFrom({ npx: path.join(bin, "npx") }));
    // The setup terminal's PATH has no Node either: only an empty folder (and /usr/bin/env is absolute).
    const empty = path.join(c.root, "empty");
    fs.mkdirSync(empty);
    process.env.PATH = empty;

    const command = cliSetup.serverCommand(null);
    assert.deepEqual(command, [path.join(bin, "node"), fs.realpathSync(cli), "-y", `evidence-review@${VERSION}`, "mcp"]);
    const env = clients.registration(command).env;
    assert.equal(env.PATH, [bin, empty].join(path.delimiter));
    // As a desktop client starts it: the registered command and env, nothing else on PATH.
    const started = spawnSync(command[0], command.slice(1), { encoding: "utf8", env: { PATH: env.PATH }, timeout: 20_000 });
    assert.equal(started.status, 0, started.stderr);
    assert.equal(started.stdout, `started -y evidence-review@${VERSION} mcp`);
    // Without the registration's PATH the bin's `env node` fails: the PATH entry is what makes it work.
    const bare = spawnSync(command[0], command.slice(1), { encoding: "utf8", env: { PATH: empty }, timeout: 20_000 });
    assert.notEqual(bare.status, 0);
  });

  test("Hermes Desktop's bundled Node is used when npx is not on PATH", { skip: process.platform === "win32" }, () => {
    const bin = path.join(process.env.HOME!, ".hermes", "tools", "node-v22.12.0-linux-x64", "bin");
    const cli = path.join(bin, "..", "lib", "node_modules", "npm", "bin", "npx-cli.js");
    fs.mkdirSync(path.dirname(cli), { recursive: true });
    fs.mkdirSync(bin, { recursive: true });
    fs.writeFileSync(cli, "");
    fs.writeFileSync(path.join(bin, "node"), "#!/bin/sh\n", { mode: 0o755 });
    fs.symlinkSync(path.join("..", "lib", "node_modules", "npm", "bin", "npx-cli.js"), path.join(bin, "npx"));
    fs.chmodSync(cli, 0o755);
    patch(c, cliSetup.hooks, "which", () => null);
    assert.deepEqual(cliSetup.serverCommand(null), [path.join(bin, "node"), fs.realpathSync(cli), "-y", `evidence-review@${VERSION}`, "mcp"]);
  });

  test("no Node at all is reported", () => {
    patch(c, cliSetup.hooks, "which", () => null);
    assert.throws(() => cliSetup.serverCommand(null), /npx was not found\. Install Node\.js first/);
  });

  test("unregister removes only Evidence Review entries", async () => {
    const file = clients.codexConfig();
    fs.mkdirSync(path.dirname(file));
    fs.writeFileSync(file, 'model = "x"\n\n[mcp_servers.other]\ncommand = "o"\n');
    await clients.registerCodex(["/usr/bin/npx", "-y", "evidence-review", "mcp"]);
    assert.equal(await clients.unregisterCodex(), true);
    assert.equal(fs.readFileSync(file, "utf8"), 'model = "x"\n\n[mcp_servers.other]\ncommand = "o"\n');
    assert.equal(await clients.unregisterCodex(), false);
    await clients.registerPi(["/usr/bin/npx", "-y", "evidence-review", "mcp"]);
    assert.equal(await clients.unregisterPi(), true);
    assert.deepEqual(JSON.parse(fs.readFileSync(clients.piConfig(), "utf8")), { mcpServers: {} });
    assert.equal(await clients.unregisterPi(), false);
  });
});
