import fs from "node:fs";
import path from "node:path";

/** Exercise the CLI and MCP bot paths with the same profile and command log. */
export function fakeHermes(
  root: string,
  options: { timeoutFlag?: boolean; failure?: "timeout" | "disabled" } = {},
) {
  const profileDir = path.join(root, "hermes", "profiles", "medlitbot");
  fs.mkdirSync(profileDir, { recursive: true });
  fs.writeFileSync(path.join(profileDir, "profile.yaml"), "description: Scheduled med-lit literature bots\n");
  const timeoutFlag = options.timeoutFlag ? "[--connect-timeout SECONDS]" : "";
  const savedSuffix = options.failure === "disabled" ? " to config (disabled)" : "";
  const setTimeoutResult = options.failure === "timeout" ? 'echo "Could not write config" >&2; exit 1' : "exit 0";
  const script = `#!/bin/sh
echo "$*" >> "${path.join(root, "hermes.log")}"
[ "$1" = "-p" ] && shift 2
case "$1 $2" in
  "profile list") echo " default   model   running" ;;
  "profile show") echo "Profile: $3"; echo "Path:    ${profileDir}" ;;
  "mcp list") printf '  Name   Transport\\n  ────   ─────\\n  med-lit   uv run   all\\n  github   npx   all\\n' ;;
  "mcp add")
    if [ "$3" = "--help" ]; then
      echo "usage: hermes mcp add [--command COMMAND] ${timeoutFlag} name"
    else
      echo "  Saved '$3'${savedSuffix}"
    fi ;;
  "config get") echo "Config key not set: $3" >&2; exit 1 ;;
  "config set")
    if [ "$3" = "mcp_servers.med-lit.connect_timeout" ]; then
      ${setTimeoutResult}
    fi ;;
  "cron create") echo "Created job 0123456789ab" ;;
esac
`;
  const bin = path.join(root, "bin");
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, "hermes"), script, { mode: 0o755 });
  fs.writeFileSync(path.join(bin, "npx"), "#!/bin/sh\n", { mode: 0o755 });
  process.env.PATH = `${bin}${path.delimiter}${process.env.PATH}`;
  return { bin, profileDir };
}
