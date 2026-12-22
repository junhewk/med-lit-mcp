/** Register one client. Codex shares a per-user HTTP service with ChatGPT desktop. */
import { CLIENT_NAMES } from "./clients.ts";
import { VERSION } from "./version.ts";
import { COMMAND } from "./config.ts";
import { ValueError, errorText, isOSError } from "./compat/py.ts";

const AGENTS = ["hermes", "claude-code", "codex", "pi"] as const;
type Agent = (typeof AGENTS)[number];

const USAGE = `usage: evidence-review connect AGENT [--dev CHECKOUT]
       evidence-review remove AGENT

Register Evidence Review with one agent, or remove it. Codex installs a local background service.
AGENT is one of: ${AGENTS.join(", ")}.
Saved settings, keys, reviews and bots are kept either way.

options:
  -h, --help        show this help message and exit
  --dev CHECKOUT    register a development checkout's build (CHECKOUT/server/evidence-review.mjs)
`;

const print = (text = "") => { process.stdout.write(text + "\n"); };

function usageError(message: string): number {
  process.stderr.write(USAGE.split("\n\n")[0] + "\n");
  process.stderr.write(`evidence-review: error: ${message}\n`);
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
function nextStep(agent: Agent, dev: string | null = null): string {
  if (agent === "pi") {
    return `Next: save your email and keys with \`${COMMAND} setup --terminal --no-register\` in your own terminal, `
      + "then start a new pi session (or /reload).";
  }
  if (agent === "hermes") {
    return 'In a new or reloaded Hermes chat, say "Set up Evidence Review". Enter email and keys only in the private form it opens.';
  }
  const setup = 'say "Set up Evidence Review". Enter email and keys only in the private form it opens, never in chat.';
  if (agent === "codex") {
    const removal = dev || String(VERSION) === "0.5.6" ? "from the built checkout run node server/evidence-review.mjs remove codex"
      : "run npx -y evidence-review@" + VERSION + " remove codex";
    return "Restart ChatGPT desktop and keep this computer connected. In a new Work chat or Codex session, "
      + setup + "\nTo stop and remove the service, " + removal + ".";
  }
  return `Next: start a new conversation in ${CLIENT_NAMES[agent]}, then ${setup}`;
}

async function connect(agent: Agent, dev: string | null): Promise<number> {
  if (agent === "codex") {
    const warning = (await import("./local_service.ts")).serviceWarning();
    if (warning) print(warning);
    // An explicit connect is new consent: installWork clears an earlier opt-out once the
    // entry passes validation, and clears the failure memory on success.
    const changed = await (await import("./work_dialog.ts")).installWork(dev);
    print(changed ? "Codex: registered Evidence Review." : "Codex: already registered.");
    if ((await import("./local_service.ts")).readState()?.startWithChatGPT) {
      print("Windows did not allow sign-in startup. The service starts with ChatGPT desktop.");
    }
    print(nextStep(agent, dev));
    return 0;
  }
  const setup = await import("./cli_setup.ts");
  const command = setup.serverCommand(dev);
  const found = await program(agent);
  if (found === null) {
    process.stderr.write(`${CLIENT_NAMES[agent]} was not found. Install it before connecting Evidence Review.\n`);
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
  let removed: boolean;
  if (agent === "codex") {
    // The opt-out must stick: the still installed plugin must not start the service again.
    // removeWork writes it after validation and before anything stops, so a refused
    // removal leaves none and a failed stop keeps it.
    removed = await (await import("./work_dialog.ts")).removeWork();
  } else {
    removed = agent === "hermes" ? await setup.unregisterHermes(found)
      : agent === "claude-code" ? await setup.unregisterClaudeCode(found)
      : await clients.unregisterPi();
  }
  if (!removed) {
    print(`${CLIENT_NAMES[agent]} had no Evidence Review server.`);
    return 0;
  }
  print(`Removed Evidence Review from ${CLIENT_NAMES[agent]}. Saved settings, keys and reviews are kept.`);
  if (agent === "codex") print("If you installed the Evidence Review plugin in Codex or ChatGPT, it can still start Evidence Review in local sessions.");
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
      process.stderr.write(`${command === "connect" ? "Connecting" : "Removing"} Evidence Review failed: ${errorText(error)}\n`);
      return 1;
    }
    throw error;
  }
}
