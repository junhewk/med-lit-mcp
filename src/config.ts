/** Environment settings, read at call time so the MCP client's env block is authoritative. */
import os from "node:os";
import path from "node:path";
import { ValueError } from "./compat/py.ts";

/**
 * os.path.expandvars: $NAME and ${NAME} with the variable's value; unknown variables stay as
 * written (on Windows %NAME% too).
 */
export function expandvars(value: string): string {
  let out = value.replace(/\$(\w+|\{[^}]*\})/g, (all, name: string) => {
    const key = name.startsWith("{") ? name.slice(1, -1) : name;
    const v = process.env[key];
    return v === undefined ? all : v;
  });
  if (process.platform === "win32") {
    out = out.replace(/%([^%]+)%/g, (all, name: string) => process.env[name] ?? all);
  }
  return out;
}

/** os.path.expanduser: a leading ~ or ~/ is the home folder ($HOME, else the account's). */
export function expanduser(value: string): string {
  if (value !== "~" && !value.startsWith("~/") && !(process.platform === "win32" && value.startsWith("~\\"))) return value;
  return home() + value.slice(1);
}

/** Path.home(): $HOME (USERPROFILE on Windows), else the account's home folder. */
export function home(): string {
  const env = process.platform === "win32" ? process.env.USERPROFILE || process.env.HOME : process.env.HOME;
  return env || os.homedir();
}

/**
 * A folder setting as an absolute path: expands $VARS and ~; relative means under base or home.
 *
 * MCP clients start servers from arbitrary working directories (Claude Desktop uses the extension's
 * install folder) and may pass defaults such as "${HOME}/med-lit" unexpanded.
 */
export function userPath(value: string, base?: string): string {
  const p = expanduser(expandvars(value.trim()));
  // Path() drops a trailing separator and "." parts; path.normalize does the same.
  const joined = path.isAbsolute(p) ? p : path.join(base ?? home(), p);
  return stripTrailing(path.normalize(joined));
}

function stripTrailing(p: string): string {
  const root = path.parse(p).root;
  return p.length > root.length ? p.replace(/[\\/]+$/, "") : p;
}

/** Where the registry of projects lives (not the projects themselves). */
export function stateDir(): string {
  const configured = (process.env.MED_LIT_STATE_DIR ?? "").trim();
  if (configured) return userPath(configured);
  return path.join(userPath(process.env.XDG_DATA_HOME || "~/.local/share"), "med-lit-mcp");
}

/** Default parent folder for new projects. */
export function projectsDir(): string {
  return userPath((process.env.MED_LIT_PROJECTS_DIR ?? "").trim() || "~/med-lit");
}

/** The command that starts med-lit from the researcher's terminal, for messages that name it. */
export const COMMAND = "npx -y evidence-review";

export function ncbiEmail(options: { required?: boolean } = {}): string | null {
  const value = (process.env.NCBI_EMAIL ?? "").trim() || null;
  if (options.required && !value) {
    throw new ValueError(
      "Contact email is not configured. Call med_lit_settings(action='open') to open the private settings form; "
      // 2.2 exception: was "uvx med-lit-mcp setup --terminal" and "In ChatGPT desktop Work/Codex, reopen the
      // med-lit installer." The ChatGPT plugin has no installer; its users take the form above.
      + `never ask for email or API keys in chat. Alternatively, run \`${COMMAND} setup --terminal\` in your own terminal. `
      + "Claude Desktop extension users can enter it in Settings → Extensions → Evidence Review.",
    );
  }
  return value;
}

export function ncbiApiKey(): string | null {
  return (process.env.NCBI_API_KEY ?? "").trim() || null;
}

export const STAGES = ["search", "screening", "fetch", "wiki"] as const;
export type Stage = (typeof STAGES)[number];

/** MED_LIT_STAGES (e.g. 'fetch') exposes that stage and the stages it depends on. */
export function enabledStages(): Stage[] {
  const raw = (process.env.MED_LIT_STAGES ?? "").trim();
  if (!raw) return [...STAGES];
  const wanted = new Set(raw.split(",").map(p => p.trim().toLowerCase()).filter(Boolean));
  const unknown = [...wanted].filter(s => !(STAGES as readonly string[]).includes(s)).sort();
  if (unknown.length) throw new ValueError(`Unknown MED_LIT_STAGES ${unknown.join(", ")}; use ${STAGES.join(", ")}`);
  const last = Math.max(...[...wanted].map(s => STAGES.indexOf(s as Stage)));
  return STAGES.slice(0, last + 1);
}
