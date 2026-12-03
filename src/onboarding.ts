/** Configuration status for the model; private values stay in the local settings form (onboarding.py). */
import { ValueError, truthy } from "./compat/py.ts";
import * as clients from "./clients.ts";
import { COMMAND, ncbiEmail } from "./config.ts";
import * as keys from "./keys.ts";
import * as projects from "./projects.ts";
import { Event, SetupServer, openBrowser as webbrowserOpen } from "./setup_ui.ts";
import * as settings from "./settings.ts";

let form: SetupServer | null = null;

/** onboarding._form: the private form this server opened, if any. */
export const currentForm = (): SetupServer | null => form;

export function requireInteractive(): void {
  if (projects.scope() === "bot") throw new ValueError("Scheduled bots cannot change configuration. Use a normal researcher chat.");
}

const strip = (s: string): string => s.replace(/^[\s\x1c-\x1f\x85]+|[\s\x1c-\x1f\x85]+$/gu, "");

/** No email address, keys (including suffixes), folder or private session URL in this result. */
export function status(): Record<string, unknown> {
  keys.loadIntoEnviron();
  const configured = Boolean(ncbiEmail());
  const result: Record<string, unknown> = {
    configured,
    email_configured: configured,
    providers: Object.fromEntries(keys.PROVIDERS.map(p => [p.name, Boolean(strip(process.env[p.env] ?? ""))])),
    next: configured ? "Start a review." : "Open the private form with med_lit_settings(action='open').",
    privacy: "Enter email and API keys only in the private form or your own terminal, never in chat.",
  };
  if (form !== null) {
    result.form = form.succeeded ? "saved" : form.browserFailed ? "unavailable" : form.finished.isSet() ? "closed" : "open";
    // 2.2 exception: was "uvx med-lit-mcp setup --terminal --no-register"
    if (result.form === "unavailable") result.command = `${COMMAND} setup --terminal --no-register`;
  }
  return result;
}

export function closeForm(): void {
  if (form !== null) form.finished.set();
}

/**
 * Open the form in a browser. Python ran webbrowser in a separate Python process so browser helpers
 * could not write to the MCP stdio stream; here every program the opener starts has its output
 * discarded. False after 30 seconds, as Python's subprocess timeout.
 */
async function openBrowser(url: string): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  const limit = new Promise<boolean>(resolve => {
    timer = setTimeout(() => resolve(false), 30_000);
    timer.unref();
  });
  try {
    return await Promise.race([webbrowserOpen(url).catch(() => false), limit]);
  } finally {
    clearTimeout(timer);
  }
}

/** Launch the form without exposing its bearer URL to the model or the chat transcript. */
export async function openForm(): Promise<Record<string, unknown>> {
  requireInteractive();
  if (form !== null && !form.finished.isSet()) {
    return { form: "open", message: "The private settings form is already open in your browser." };
  }
  const client = process.env.MED_LIT_CLIENT ?? "agent";
  // The form serves in this process without keeping it alive (Python used daemon threads).
  const server = new SetupServer([], { register: false, client: Object.hasOwn(clients.CLIENT_NAMES, client) ? client : "agent", unref: true });
  form = server;
  await server.listen();

  const watch = setInterval(() => {
    if (server.idle()) server.finished.set();
  }, 500);
  watch.unref();
  void server.finished.wait().then(() => {
    clearInterval(watch);
    void server.close();
  });

  const browserDone = new Event();
  const opened: boolean[] = [];
  void (async () => {
    try {
      const success = await hooks.openBrowser(`${server.origin}/#${server.token}`);
      opened.push(success);
      if (!success) {
        server.browserFailed = true;
        server.finished.set();
      }
    } finally {
      browserDone.set();
    }
  })();
  await browserDone.wait(2);
  if (browserDone.isSet() && !opened[0]) {
    server.finished.set();
    return {
      form: "unavailable",
      message: "A browser could not be opened on the machine running med-lit. Run the following in your own terminal there.",
      // 2.2 exception: was "uvx med-lit-mcp setup --terminal --no-register"
      command: `${COMMAND} setup --terminal --no-register`,
    };
  }
  return {
    form: "open",
    message: "Complete the private settings form in your browser, then call med_lit_settings(action='status'). Do not read, capture or automate the form or credential files.",
  };
}

export function defaults(mode: string, changes: Record<string, unknown> | null = null): Record<string, unknown> {
  requireInteractive();
  let current = settings.newSettings(mode);
  if (truthy(changes)) {
    current = settings.applyChanges(current, changes!);
    const { mode: _mode, version: _version, ...values } = current;
    settings.saveUserDefaults(mode, values);
  }
  return { mode, settings: current, note: "Defaults apply only to new projects; existing reviews are unchanged." };
}

/** Functions tests replace (Python patched onboarding._open_browser). */
export const hooks = { openBrowser };
