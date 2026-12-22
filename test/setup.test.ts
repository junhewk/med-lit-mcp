/** tests/test_setup.py, with the command-line texts Python's argparse printed. */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, test } from "node:test";
import * as cliSetup from "../src/cli_setup.ts";
import { main as connect } from "../src/connect.ts";
import { SystemExit } from "../src/compat/py.ts";
import * as keys from "../src/keys.ts";
import * as settings from "../src/settings.ts";
import { VERSION } from "../src/version.ts";
import { patch, useCase } from "./helpers.ts";
import { capture } from "./capture.ts";

const c = useCase();
const POSIX = process.platform !== "win32";

const FAKE_CLIENT = `#!/bin/sh
echo "$0 $*" >> "{log}"
cat >> "{log}.stdin"
case "$1 $2" in
  "mcp list") echo "  other-server   /usr/bin/x   all   enabled" ;;
  "mcp add")
    if [ "$3" = "--help" ]; then
      echo "usage: hermes mcp add {addOptions} name"
    else
      echo "  Saved 'evidence-review'"
    fi ;;
  "mcp get") exit 1 ;;
esac
`;

const captured = capture;
const quiet = async <T>(fn: () => Promise<T>): Promise<T> => (await captured(fn)).value;
const read = (file: string) => fs.readFileSync(file, "utf8");

/** A response for a stubbed fetch, as keys.ts's request reads it. */
function stubFetch(status: number, body: string, seen: { headers?: Record<string, string> }) {
  return (async (_url: string, init?: { headers?: Record<string, string> }) => {
    seen.headers = init?.headers;
    return new Response(body, { status });
  }) as unknown as typeof fetch;
}

describe("KeyStoreTests", () => {
  test("test_store_is_private_and_the_environment_wins", () => {
    const scopus = keys.BY_NAME.scopus;
    const file = keys.setKey(scopus, "  scopus-secret-1234 ");
    if (POSIX) {
      assert.equal(fs.statSync(file).mode & 0o777, 0o600);
      assert.equal(fs.statSync(path.dirname(file)).mode & 0o777, 0o700);
    }
    assert.deepEqual(JSON.parse(read(file)), { SCOPUS_API_KEY: "scopus-secret-1234" });
    keys.writeConfig({ NCBI_EMAIL: "stored@example.org", MED_LIT_PROJECTS_DIR: "/data/reviews" });
    process.env.NCBI_EMAIL = "client@example.org";
    delete process.env.SCOPUS_API_KEY;
    delete process.env.MED_LIT_PROJECTS_DIR;
    keys.loadIntoEnviron();
    assert.equal(process.env.NCBI_EMAIL, "client@example.org"); // the client's value wins
    assert.equal(process.env.SCOPUS_API_KEY, "scopus-secret-1234");
    assert.equal(process.env.MED_LIT_PROJECTS_DIR, "/data/reviews");
    const row = keys.status().find(r => r.key === "scopus")!;
    assert.deepEqual([row.source, row.value], ["key store", "…1234"]);
    assert.equal(keys.removeKey(scopus), true);
    assert.equal(keys.removeKey(scopus), false);
    delete process.env.SCOPUS_API_KEY;
  });

  test("test_key_checks_distinguish_invalid_from_unauthorized", async () => {
    const scopus = keys.BY_NAME.scopus;
    const cases: [[number, string], boolean, string][] = [
      [[200, "{}"], true, "works"],
      [[401, '{"statusText":"Invalid API Key"}'], false, "invalid"],
      [[403, '{"statusText":"AUTHORIZATION_ERROR"}'], false, "institution"],
    ];
    for (const [[status, body], ok, words] of cases) {
      const seen: { headers?: Record<string, string> } = {};
      patch(c, globalThis, "fetch", stubFetch(status, body, seen));
      const result = await keys.testKey(scopus, "key", { insttoken: "token" });
      assert.equal(result[0], ok);
      assert.ok(result[1].includes(words), result[1]);
      assert.equal(seen.headers!["X-ELS-Insttoken"], "token");
    }
    patch(c, globalThis, "fetch", stubFetch(400, '{"error":"API key invalid"}', {}));
    assert.equal((await keys.testKey(keys.BY_NAME.ncbi, "bad"))[0], false);
    patch(c, globalThis, "fetch", stubFetch(429, "slow down", {}));
    assert.equal((await keys.testKey(keys.BY_NAME.openalex, "k"))[0], null);
  });
});

describe("SetupTests", () => {
  /** Fake hermes, claude and npx that log their arguments. */
  function fakeClients(addOptions = "[--connect-timeout SECONDS] [--command COMMAND]"): string {
    const bin = path.join(c.root, "bin");
    fs.mkdirSync(bin);
    for (const name of ["hermes", "claude", "npx"]) {
      const script = FAKE_CLIENT.replace(/\{log\}/g, path.join(c.root, `${name}.log`)).replace("{addOptions}", addOptions);
      fs.writeFileSync(path.join(bin, name), script, { mode: 0o755 });
    }
    return bin;
  }

  test("test_unattended_setup_saves_settings_and_registers_every_client", { skip: !POSIX && "Hermes and Claude fake executables use a Unix shell" }, async () => {
    const bin = fakeClients();
    process.env.PATH = `${bin}${path.delimiter}${process.env.PATH}`;
    const code = await quiet(() => cliSetup.main(["setup", "--email", "me@example.org", "--projects-dir", "~/reviews", "--yes"]));
    assert.equal(code, 0);
    const stored = JSON.parse(read(path.join(keys.configDir(), keys.CONFIG_FILE)));
    assert.equal(stored.NCBI_EMAIL, "me@example.org");
    assert.equal(stored.MED_LIT_PROJECTS_DIR, path.join(process.env.HOME!, "reviews"));
    const hermes = read(path.join(c.root, "hermes.log"));
    assert.ok(hermes.includes(`mcp add evidence-review --command ${bin}/npx --connect-timeout 180`), hermes);
    assert.ok(!hermes.includes("config set mcp_servers.evidence-review.connect_timeout"), hermes);
    assert.ok(hermes.includes(`--args -y evidence-review@${VERSION} mcp`), hermes);
    assert.ok(!hermes.includes("NCBI_EMAIL")); // settings and keys stay in the Evidence Review config folder
    const claude = read(path.join(c.root, "claude.log"));
    assert.ok(claude.includes("mcp add evidence-review --scope user --env MED_LIT_CLIENT=claude-code"), claude);
    assert.ok(claude.includes(` -- ${bin}/npx -y evidence-review@${VERSION} mcp`), claude);
    for (const name of ["MED_LIT_CONFIG_DIR", "MED_LIT_STATE_DIR", "MED_LIT_PROJECTS_DIR"]) {
      assert.ok(claude.includes(`${name}=${process.env[name]}`), name);
    }
    assert.ok(!claude.includes("NCBI_EMAIL"));
  });

  test("connect sets the timeout after a successful add on Hermes without the flag", { skip: !POSIX && "Hermes fake executable uses a Unix shell" }, async () => {
    const bin = fakeClients("[--command COMMAND] [--env ENV] [--args ARGS]");
    process.env.PATH = `${bin}${path.delimiter}${process.env.PATH}`;
    const result = await captured(() => connect(["connect", "hermes"]));
    assert.equal(result.value, 0);
    assert.match(result.out, /\/reload mcp \(alias \/reload-mcp\)/);

    const commands = read(path.join(c.root, "hermes.log")).split("\n");
    const help = commands.findIndex(line => line.endsWith("mcp add --help"));
    const add = commands.findIndex(line => line.includes(`mcp add evidence-review --command ${bin}/npx`));
    const config = commands.findIndex(line => line.endsWith("config set mcp_servers.evidence-review.connect_timeout 180"));
    assert.ok(help >= 0 && add === help + 1 && config === add + 1, commands.join("\n"));
    assert.doesNotMatch(commands[add], /--connect-timeout/);
  });

  test("connect reports a timeout setting failure after saving the MCP server", async () => {
    patch(c, cliSetup.hooks, "findHermes", () => "hermes");
    patch(c, cliSetup.hooks, "runCommand", async args => {
      const result = { args, returncode: 0, stdout: "", stderr: "" };
      if (args[1] === "config") return { ...result, returncode: 1, stderr: "Could not write config" };
      if (args[3] === "evidence-review") return { ...result, stdout: "Saved 'evidence-review'" };
      return result;
    });
    const result = await captured(() => connect(["connect", "hermes", "--dev", c.root]));
    assert.equal(result.value, 1);
    assert.match(result.out, /Hermes saved evidence-review\. Setting mcp_servers\.evidence-review\.connect_timeout failed/);
    assert.match(result.out, /Could not write config/);
  });

  test("setup --client hermes reports a saved but disabled server as a failure", async () => {
    patch(c, cliSetup.hooks, "findHermes", () => "hermes");
    patch(c, cliSetup.hooks, "runCommand", async args => ({
      args, returncode: 0, stdout: args[3] === "evidence-review" ? "Saved 'evidence-review' to config (disabled)" : "", stderr: "",
    }));
    const result = await captured(() => cliSetup.main(["setup", "--client", "hermes", "--dev", c.root, "--yes"]));
    assert.equal(result.value, 1);
    assert.match(result.out, /registration failed/);
    assert.match(result.out, /saved evidence-review as disabled/);
    assert.doesNotMatch(result.out, /Connected\./);
  });

  test("test_hermes_desktop_launcher_is_found_off_path", { skip: !POSIX && "Hermes fake executable uses a Unix shell" }, async () => {
    const bin = fakeClients();
    fs.renameSync(path.join(bin, "hermes"), path.join(bin, "desktop-hermes"));
    const launcher = path.join(process.env.HOME!, ".local", "bin", "hermes");
    fs.mkdirSync(path.dirname(launcher), { recursive: true });
    fs.symlinkSync(path.join(bin, "desktop-hermes"), launcher);
    process.env.PATH = `${bin}:/usr/bin:/bin`;
    const code = await quiet(() => cliSetup.main(["setup", "--email", "me@example.org", "--yes", "--client", "hermes"]));
    assert.equal(code, 0);
    assert.ok(read(path.join(c.root, "hermes.log")).includes(`${launcher} mcp add evidence-review --command ${bin}/npx`));
  });

  test("test_hermes_desktop_uvx_is_used_when_uv_is_not_on_path", { skip: !POSIX && "Hermes Desktop ships npx.cmd beside node.exe there" }, () => {
    // Port: Hermes Desktop's bundled Node (under ~/.hermes/tools) in place of its uvx in ~/.hermes/bin.
    const bin = path.join(process.env.HOME!, ".hermes", "tools", "node-v22.12.0-linux-x64", "bin");
    const cli = path.join(bin, "..", "lib", "node_modules", "npm", "bin", "npx-cli.js");
    fs.mkdirSync(path.dirname(cli), { recursive: true });
    fs.mkdirSync(bin, { recursive: true });
    fs.writeFileSync(cli, "", { mode: 0o755 });
    fs.writeFileSync(path.join(bin, "node"), "#!/bin/sh\n", { mode: 0o755 });
    fs.symlinkSync(path.join("..", "lib", "node_modules", "npm", "bin", "npx-cli.js"), path.join(bin, "npx"));
    patch(c, cliSetup.hooks, "which", () => null);
    assert.deepEqual(cliSetup.serverCommand(null), [path.join(bin, "node"), fs.realpathSync(cli), "-y", `evidence-review@${VERSION}`, "mcp"]);
  });

  test("test_interactive_keys_are_hidden_tested_and_only_kept_when_valid", async () => {
    const answers = ["n", "n", "n", "y", "n"][Symbol.iterator](); // add a Scopus key only
    const console = new cliSetup.Console(false, () => answers.next().value!, () => "scopus-key-9999");
    patch(c, cliSetup.hooks, "testKey", async () => [false, "Elsevier rejected the key as invalid"] as [boolean, string]);
    await quiet(() => cliSetup.askKey(keys.BY_NAME.scopus, console));
    assert.deepEqual(keys.readKeys(), {}); // rejected and not confirmed
    patch(c, cliSetup.hooks, "testKey", async () => [true, "Scopus search works from this machine"] as [boolean, string]);
    await quiet(() => cliSetup.askKey(keys.BY_NAME.scopus, console));
    assert.deepEqual(keys.readKeys(), { SCOPUS_API_KEY: "scopus-key-9999" });
    delete process.env.SCOPUS_API_KEY;
  });

  test("test_no_register_only_saves_settings", { skip: !POSIX && "fake executables use a Unix shell" }, async () => {
    const bin = fakeClients();
    process.env.PATH = `${bin}${path.delimiter}${process.env.PATH}`;
    await quiet(() => cliSetup.main(["setup", "--email", "me@example.org", "--yes", "--no-register"]));
    assert.ok(fs.statSync(path.join(keys.configDir(), keys.CONFIG_FILE)).isFile());
    assert.ok(!fs.existsSync(path.join(c.root, "hermes.log")));
  });

  test("test_dev_checkout_runs_through_uv_run", () => {
    // Port: a checkout runs its built bundle with this Node (Python: `uv run --directory <checkout>`).
    const command = cliSetup.serverCommand(c.root);
    assert.deepEqual(command, [process.execPath, path.join(fs.realpathSync(c.root), "server", "evidence-review.mjs"), "mcp"]);
  });

  test("test_hermes_connects_without_collecting_or_storing_private_values", { skip: !POSIX && "Hermes fixture uses a Unix shell" }, async () => {
    const bin = fakeClients();
    process.env.PATH = `${bin}${path.delimiter}${process.env.PATH}`;
    patch(c, cliSetup.Console.prototype, "text", async () => { throw new assert.AssertionError({ message: "must not ask for settings" }); });
    patch(c, cliSetup.Console.prototype, "secret", async () => { throw new assert.AssertionError({ message: "must not ask for keys" }); });
    assert.equal(await quiet(() => cliSetup.main(["setup", "--client", "hermes"])), 0);
    assert.deepEqual(keys.readConfig(), {});
    assert.deepEqual(keys.readKeys(), {});
    const registration = read(path.join(c.root, "hermes.log")).split("\n").find(line => line.includes("mcp add evidence-review"))!;
    assert.equal(registration.split("--env").length - 1, 1); // Hermes uses nargs='*', not repeated flags.
    for (const name of ["MED_LIT_CONFIG_DIR", "MED_LIT_STATE_DIR", "MED_LIT_PROJECTS_DIR"]) {
      assert.ok(registration.includes(`${name}=${process.env[name]}`), name);
    }
  });

  test("test_hermes_bootstrap_missing_client_does_not_collect_settings", async () => {
    patch(c, cliSetup.hooks, "findHermes", () => null);
    assert.equal(await quiet(() => cliSetup.main(["setup", "--client", "hermes"])), 1);
    assert.deepEqual(keys.readConfig(), {});
  });

  test("test_claude_and_codex_connect_without_collecting_private_values", { skip: !POSIX && "Claude fixture uses a Unix shell" }, async () => {
    const clients = await import("../src/clients.ts");
    const bin = fakeClients();
    process.env.PATH = `${bin}${path.delimiter}${process.env.PATH}`;
    patch(c, cliSetup.Console.prototype, "text", async () => { throw new assert.AssertionError({ message: "must not ask for settings" }); });
    patch(c, cliSetup.Console.prototype, "secret", async () => { throw new assert.AssertionError({ message: "must not ask for keys" }); });
    patch(c, cliSetup.hooks, "which", (name: string) => path.join(bin, name));
    assert.equal(await quiet(() => cliSetup.main(["setup", "--client", "claude-code", "--client", "codex"])), 0);
    assert.deepEqual(keys.readConfig(), {});
    assert.deepEqual(keys.readKeys(), {});
    assert.ok(read(path.join(c.root, "claude.log")).includes("MED_LIT_CLIENT=claude-code"));
    assert.ok(read(clients.codexConfig()).includes('MED_LIT_CLIENT = "codex"'));
  });

  test("test_missing_claude_or_codex_does_not_collect_settings", async () => {
    patch(c, cliSetup.hooks, "which", (name: string) => (name === "npx" ? "npx" : null));
    for (const name of ["claude-code", "codex"]) assert.equal(await quiet(() => cliSetup.main(["setup", "--client", name])), 1);
    assert.deepEqual(keys.readConfig(), {});
  });

  test("test_terminal_retains_private_prompts_for_chat_clients", async () => {
    for (const name of ["hermes", "claude-code", "codex"]) {
      patch(c, cliSetup.Console.prototype, "text", async () => { throw new cliSetup.KeyboardInterrupt(""); });
      assert.equal(await quiet(() => cliSetup.main(["setup", "--client", name, "--terminal"])), 130, name);
    }
  });

  test("test_ui_registers_each_chat_client_before_opening_the_form", async () => {
    for (const name of ["hermes", "claude-code", "codex"]) {
      const events: string[] = [];
      patch(c, cliSetup.hooks, "findHermes", () => "hermes");
      patch(c, cliSetup.hooks, "which", (executable: string) => executable);
      patch(c, cliSetup.hooks, "registerClient", async () => { events.push("register"); return "registered"; });
      patch(c, cliSetup.hooks, "uiMain", async () => { events.push("form"); return 0; });
      assert.equal(await quiet(() => cliSetup.main(["setup", "--ui", "--client", name])), 0);
      assert.deepEqual(events, ["register", "form"], name);
    }
  });

  test("test_private_hermes_form_can_open_without_registering_a_client", async () => {
    let called = false;
    patch(c, cliSetup.hooks, "uiMain", async () => { called = true; return 0; });
    patch(c, cliSetup.hooks, "findHermes", () => { throw new assert.AssertionError({ message: "registration must be skipped" }); });
    assert.equal(await quiet(() => cliSetup.main(["setup", "--ui", "--client", "hermes", "--no-register"])), 0);
    assert.ok(called);
  });

  test("test_default_settings_are_asked_validated_and_saved", async () => {
    // rejected: years, then a bot cap over 20
    const answers = ["2020-2010", "2020-", "40", "", "30", "", "50", "8"][Symbol.iterator]();
    const console = new cliSetup.Console(false, () => answers.next().value!);
    const { out } = await captured(() => cliSetup.askDefaults(console));
    const saved = settings.userDefaults().interactive;
    assert.deepEqual(saved.search, { years: "2020-", per_source: 40, preprint_allow: false });
    assert.deepEqual([saved.fetch.limit, saved.wiki.max_pages], [30, 3]);
    assert.equal(settings.newSettings().search.years, "2020-");
    assert.equal(settings.newSettings("bot").bot!.max_new_articles, 8);
    const old = settings.validateSettings({ ...settings.newSettings("bot"), bot: { max_new_articles: 100 } });
    assert.equal(old.bot!.max_new_articles, 20); // saved before the session limit: loads at the limit
    assert.ok(out.includes("  Invalid settings: search.years: Value error, years: the end year is before the start year")
      || out.includes("years: the end year is before the start year"), out);
    assert.ok(out.includes("  Choose 1-20: a run screens at most 20 articles"), out);
  });
});

describe("command line (argparse texts, new in the port)", () => {
  // Python 0.4.0's output for each command line, at 80 columns.
  const cases: [string[], number, string, string][] = [
    [["frob"], 2, "", "usage: evidence-review [-h] {setup,keys} ...\nevidence-review: error: argument command: invalid choice: 'frob' (choose from 'setup', 'keys')\n"],
    [[], 2, "", "usage: evidence-review [-h] {setup,keys} ...\nevidence-review: error: the following arguments are required: command\n"],
    [["-x"], 2, "", "usage: evidence-review [-h] {setup,keys} ...\nevidence-review: error: the following arguments are required: command\n"],
    [["keys", "set", "ncbi", "extra"], 2, "", "usage: evidence-review [-h] {setup,keys} ...\nevidence-review: error: unrecognized arguments: extra\n"],
    [["keys", "-x", "set"], 2, "", "usage: evidence-review [-h] {setup,keys} ...\nevidence-review: error: unrecognized arguments: -x\n"],
    [["keys", "set", "--email", "x"], 2, "", "usage: evidence-review [-h] {setup,keys} ...\nevidence-review: error: unrecognized arguments: --email x\n"],
    [["--bogus", "keys"], 2, "", "usage: evidence-review [-h] {setup,keys} ...\nevidence-review: error: unrecognized arguments: --bogus\n"],
    [["keys", "bogus"], 2, "", "usage: evidence-review keys [-h] [{list,set,remove,test}] [name]\nevidence-review keys: error: argument action: invalid choice: 'bogus' (choose from 'list', 'set', 'remove', 'test')\n"],
    [["setup", "--client", "x"], 2, "", "usage: evidence-review setup [-h] [--email EMAIL] [--projects-dir PROJECTS_DIR]\n                         [--client {hermes,claude-code,codex,pi,chatgpt}]\n                         [--ui] [--terminal] [--no-register] [--dev CHECKOUT]\n                         [--yes]\nevidence-review setup: error: argument --client: invalid choice: 'x' (choose from 'hermes', 'claude-code', 'codex', 'pi', 'chatgpt')\n"],
    [["setup", "--proj"], 2, "", "usage: evidence-review setup [-h] [--email EMAIL] [--projects-dir PROJECTS_DIR]\n                         [--client {hermes,claude-code,codex,pi,chatgpt}]\n                         [--ui] [--terminal] [--no-register] [--dev CHECKOUT]\n                         [--yes]\nevidence-review setup: error: argument --projects-dir: expected one argument\n"],
    [["setup", "--yes=1"], 2, "", "usage: evidence-review setup [-h] [--email EMAIL] [--projects-dir PROJECTS_DIR]\n                         [--client {hermes,claude-code,codex,pi,chatgpt}]\n                         [--ui] [--terminal] [--no-register] [--dev CHECKOUT]\n                         [--yes]\nevidence-review setup: error: argument --yes: ignored explicit argument '1'\n"],
    [["setup", "--e=a@b.c", "--yes", "--no", "--bogus"], 2, "", "usage: evidence-review [-h] {setup,keys} ...\nevidence-review: error: unrecognized arguments: --bogus\n"],
    [["setup", "--ui", "--client", "hermes", "--client", "codex"], 2, "", "usage: evidence-review [-h] {setup,keys} ...\nevidence-review: error: --ui supports one --client: hermes, claude-code, codex or chatgpt\n"],
    [["setup", "--ui", "--terminal"], 2, "", "usage: evidence-review [-h] {setup,keys} ...\nevidence-review: error: Choose --ui or --terminal\n"],
    [["setup", "--client", "chatgpt"], 2, "", "usage: evidence-review [-h] {setup,keys} ...\nevidence-review: error: --client chatgpt needs --ui\n"],
    [["setup", "bot", "--nam"], 2, "", "usage: evidence-review setup bot [-h] [--edit PROJECT] [--from-run RUN_ID]\n                             [--name NAME] [--schedule CRON] [--dev CHECKOUT]\n                             [--yes]\nevidence-review setup bot: error: argument --name: expected one argument\n"],
    [["setup", "bot", "--x"], 2, "", "usage: evidence-review setup bot [-h] [--edit PROJECT] [--from-run RUN_ID]\n                             [--name NAME] [--schedule CRON] [--dev CHECKOUT]\n                             [--yes]\nevidence-review setup bot: error: unrecognized arguments: --x\n"],
    [["setup", "bot", "--schedule", "5 * * * *"], 2, "", "usage: evidence-review setup bot [-h] [--edit PROJECT] [--from-run RUN_ID]\n                             [--name NAME] [--schedule CRON] [--dev CHECKOUT]\n                             [--yes]\nevidence-review setup bot: error: --schedule must look like 'M H * * *' (daily) or 'M H * * D' (weekly, D = 0-6, 0 = Sunday)\n"],
  ];
  for (const [argv, code, out, err] of cases) {
    test(argv.join(" ") || "(nothing)", async () => {
      const result = await captured(async () => {
        try {
          return await cliSetup.main(argv);
        } catch (error) {
          if (error instanceof SystemExit) return error.code;
          throw error;
        }
      });
      assert.deepEqual([result.value, result.out, result.err], [code, out, err]);
    });
  }

  test("help texts", async () => {
    for (const [argv, start] of [[["--help"], "usage: evidence-review [-h] {setup,keys} ...\n\npositional arguments:\n"],
      [["setup", "-h", "--bogus"], "usage: evidence-review setup [-h] [--email EMAIL]"], [["keys", "--help", "set"], "usage: evidence-review keys"],
      [["setup", "bot", "--he"], "usage: evidence-review setup bot [-h]"]] as [string[], string][]) {
      const result = await captured(async () => {
        try {
          return await cliSetup.main(argv);
        } catch (error) {
          if (error instanceof SystemExit) return error.code;
          throw error;
        }
      });
      assert.equal(result.value, 0);
      assert.ok(result.out.startsWith(start), result.out);
    }
  });
});
