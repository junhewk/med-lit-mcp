/**
 * `med-lit-mcp connect <agent>` registers med-lit with one agent; `med-lit-mcp remove <agent>` takes
 * that registration out. New in the TypeScript port, for the npm package's one-line install and the
 * upgrade from 0.4.0: connect replaces an earlier med-lit registration without asking (the uvx
 * command 0.4.0 and earlier wrote, a development checkout, another version), since the command
 * names the agent. Neither touches saved settings, keys, reviews or bots.
 *
 * Registration is setup's own (cli_setup.registerClient and clients.ts): Hermes and Claude Code
 * through their CLIs, Codex and pi by editing their configuration files, which needs neither CLI
 * (the ChatGPT desktop app reads the same Codex configuration).
 */
import { CLIENT_NAMES } from "./clients.ts";
import { COMMAND } from "./config.ts";
import { ValueError, errorText, isOSError } from "./compat/py.ts";

const AGENTS = ["hermes", "claude-code", "codex", "pi"] as const;
type Agent = (typeof AGENTS)[number];

const USAGE = `usage: med-lit-mcp connect AGENT [--dev CHECKOUT]
       med-lit-mcp remove AGENT

Register med-lit with one agent, replacing an earlier med-lit registration, or remove it.
AGENT is one of: ${AGENTS.join(", ")}.
Saved settings, keys, reviews and bots are kept either way.

options:
  -h, --help        show this help message and exit
  --dev CHECKOUT    register a development checkout's build (CHECKOUT/server/med-lit-mcp.mjs)
`;

const print = (text = "") => { process.stdout.write(text + "\n"); };

function usageError(message: string): number {
  process.stderr.write(USAGE.split("\n\n")[0] + "\n");
  process.stderr.write(`med-lit-mcp: error: ${message}\n`);
  return 2;
}

/** Where the agent's own program is, for the agents registered through their CLI. */
async function program(agent: Agent): Promise<string | null> {
  const { hooks } = await import("./cli_setup.ts");
  if (agent === "hermes") return hooks.findHermes();
  if (agent === "claude-code") return hooks.which("claude");
  return ""; // Codex and pi: their configuration files are edited directly
}

/** What to do after connecting. */
function nextStep(agent: Agent): string {
  if (agent === "pi") {
    return `Next: save your email and keys with \`${COMMAND} setup --terminal --no-register\` in your own terminal, `
      + "then start a new pi session (or /reload).";
  }
  if (agent === "hermes") {
    return 'In a new or reloaded Hermes chat, say "Set up med-lit". Enter email and keys only in the private form it opens.';
  }
  const plugin = agent === "codex"
    ? "\nIf you installed the med-lit plugin in Codex or ChatGPT, you do not need this entry: it takes the plugin's place. "
      + `\`${COMMAND} remove codex\` gives the place back to the plugin.`
    : "";
  return `Next: start a new conversation in ${CLIENT_NAMES[agent]}, then say "Set up med-lit". `
    + `Enter email and keys only in the private form it opens, never in chat.${plugin}`;
}

async function connect(agent: Agent, dev: string | null): Promise<number> {
  const setup = await import("./cli_setup.ts");
  const command = setup.serverCommand(dev);
  const found = await program(agent);
  if (found === null) {
    process.stderr.write(`${CLIENT_NAMES[agent]} was not found. Install it before connecting med-lit.\n`);
    return 1;
  }
  // assumeYes: an existing med-lit registration is replaced.
  const message = await setup.hooks.registerClient(agent, found, command, new setup.Console(true));
  print(`${CLIENT_NAMES[agent]}: ${message}`);
  if (message.includes("failed")) return 1;
  print(nextStep(agent));
  return 0;
}

async function remove(agent: Agent): Promise<number> {
  const setup = await import("./cli_setup.ts");
  const clients = await import("./clients.ts");
  const found = await program(agent);
  if (found === null) {
    print(`${CLIENT_NAMES[agent]} was not found; nothing to remove.`);
    return 0;
  }
  const removed = agent === "hermes" ? await setup.unregisterHermes(found)
    : agent === "claude-code" ? await setup.unregisterClaudeCode(found)
    : agent === "codex" ? await clients.unregisterCodex()
    : await clients.unregisterPi();
  if (!removed) {
    print(`${CLIENT_NAMES[agent]} had no med-lit server.`);
    return 0;
  }
  print(`Removed med-lit from ${CLIENT_NAMES[agent]}. Saved settings, keys and reviews are kept.`);
  if (agent === "codex") print("If you installed the med-lit plugin in Codex or ChatGPT, it now starts med-lit.");
  return 0;
}

export async function main(argv: string[]): Promise<number> {
  const [command, ...rest] = argv;
  if (rest.includes("-h") || rest.includes("--help")) {
    process.stdout.write(USAGE);
    return 0;
  }
  let dev: string | null = null;
  const positional: string[] = [];
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    if (command === "connect" && (arg === "--dev" || arg.startsWith("--dev="))) {
      dev = arg === "--dev" ? rest[++i] ?? null : arg.slice("--dev=".length);
      if (!dev) return usageError("argument --dev: expected one argument");
    } else if (arg.startsWith("-")) {
      return usageError(`unrecognized arguments: ${arg}`);
    } else {
      positional.push(arg);
    }
  }
  if (positional.length !== 1) return usageError(positional.length ? `unrecognized arguments: ${positional.slice(1).join(" ")}` : "the following arguments are required: AGENT");
  const agent = positional[0] as Agent;
  if (!AGENTS.includes(agent)) return usageError(`argument AGENT: invalid choice: '${agent}' (choose from ${AGENTS.map(a => `'${a}'`).join(", ")})`);
  try {
    return command === "connect" ? await connect(agent, dev) : await remove(agent);
  } catch (error) {
    if (isOSError(error) || error instanceof ValueError) {
      process.stderr.write(`${command === "connect" ? "Connecting" : "Removing"} med-lit failed: ${errorText(error)}\n`);
      return 1;
    }
    throw error;
  }
}
