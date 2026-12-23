#!/usr/bin/env bash
# Install or update Evidence Review (evidence-review) on macOS and Linux.
#
# Saves your contact email, reviews folder and optional database keys (`evidence-review setup`) and
# registers the server with the MCP clients on this computer (Hermes, Claude Code, Codex, pi). Use
# the same command to install and update. ChatGPT and Codex use a pinned local service that starts
# at login. Other clients use the release this script names from npm.
#
# Usage: scripts/install.sh [options]
#   --client NAME       Register with this client: hermes, claude-code, codex or pi (repeatable).
#                       Default: every one found.
#   --chatgpt           Open the private browser form, then register and test the ChatGPT desktop
#                       connection. Saving installs the local service at login.
#   --email ADDRESS     Contact email for PubMed and Unpaywall.
#   --projects-dir DIR  Folder for your reviews (default ~/med-lit).
#   --yes               Accept defaults without asking (needs --email; keys are skipped).
#   --no-register       Only save the settings and keys.
#   --terminal          Enter settings here (Hermes, Claude Code and Codex can configure from chat).
#   --dev CHECKOUT      Run the server from a built source checkout instead of npm (development).
#   -h, --help          Show this help.
#
# Needs Node.js 22.13 or later with npx (https://nodejs.org/). Written for the bash 3.2 that macOS ships.

set -euo pipefail

clients=()
chatgpt=0
email=""
projects_dir=""
assume_yes=0
no_register=0
terminal=0
dev=""

usage() { sed -n '2,/^$/p' "$0" | sed 's/^# \{0,1\}//'; }

while [ $# -gt 0 ]; do
    case "$1" in
        --client) clients+=("${2:?--client needs a value}"); shift 2 ;;
        --chatgpt) chatgpt=1; shift ;;
        --email) email="${2:?--email needs a value}"; shift 2 ;;
        --projects-dir) projects_dir="${2:?--projects-dir needs a value}"; shift 2 ;;
        --yes) assume_yes=1; shift ;;
        --no-register) no_register=1; shift ;;
        --terminal) terminal=1; shift ;;
        --dev) dev="${2:?--dev needs a checkout folder}"; shift 2 ;;
        -h|--help) usage; exit 0 ;;
        *) echo "Unknown option: $1 (see --help)" >&2; exit 2 ;;
    esac
done

if [ "$chatgpt" -eq 1 ] && { [ ${#clients[@]} -gt 0 ] || [ "$assume_yes" -eq 1 ] || [ "$no_register" -eq 1 ] || [ "$terminal" -eq 1 ]; }; then
    echo "--chatgpt uses the browser form; it cannot be combined with --client, --yes, --no-register or --terminal." >&2
    exit 2
fi

# 1. Node.js with npx, which downloads and runs Evidence Review.
node_ok() {
    command -v node >/dev/null 2>&1 || return 1
    [ -n "$dev" ] || command -v npx >/dev/null 2>&1 || return 1
    node -e 'const [a, b] = process.versions.node.split(".").map(Number); process.exit(a > 22 || (a === 22 && b >= 13) ? 0 : 1)' 2>/dev/null
}
if ! node_ok; then
    echo "Node.js 22.13 or later is not installed. Install the LTS from https://nodejs.org/, open a new terminal, and rerun this script."
    exit 1
fi

# 2. The server: this release from npm, or a built source checkout.
if [ -n "$dev" ]; then
    if [ ! -f "$dev/server/evidence-review.mjs" ]; then
        echo "--dev must name a built evidence-review checkout (no server/evidence-review.mjs in $dev; run pnpm build there)." >&2
        exit 2
    fi
    dev="$(cd "$dev" && pwd)"
    runner=(node "$dev/server/evidence-review.mjs")
else
    runner=(npx -y evidence-review@0.6.1)
fi
echo "==> $("${runner[@]}" --version)"

# 3. Settings, keys and client registration.
setup_args=(setup)
# The last published stdio-only release rejects --local-http, even for mixed installs.
http_supported=1
if [ -z "$dev" ] && [ "${runner[2]#*@}" = "0.5.6" ]; then http_supported=0; fi
if [ "$http_supported" -eq 1 ] && [ "$no_register" -eq 0 ]; then
    if [ "$chatgpt" -eq 1 ] || { [ ${#clients[@]} -eq 0 ] && command -v codex >/dev/null 2>&1; }; then
        setup_args+=(--local-http)
    else
        for name in ${clients[@]+"${clients[@]}"}; do
            if [ "$name" = codex ]; then setup_args+=(--local-http); break; fi
        done
    fi
fi
if [ "$chatgpt" -eq 1 ]; then
    setup_args+=(--ui --client chatgpt)
else
    for name in ${clients[@]+"${clients[@]}"}; do
        setup_args+=(--client "$name")
    done
    if [ -n "$email" ]; then setup_args+=(--email "$email"); fi
    if [ -n "$projects_dir" ]; then setup_args+=(--projects-dir "$projects_dir"); fi
    if [ "$assume_yes" -eq 1 ]; then setup_args+=(--yes); fi
    if [ "$no_register" -eq 1 ]; then setup_args+=(--no-register); fi
    if [ "$terminal" -eq 1 ]; then setup_args+=(--terminal); fi
fi
if [ -n "$dev" ]; then setup_args+=(--dev "$dev"); fi
echo "==> Setting up Evidence Review"
# Prompts read the terminal even when this script itself arrived through a pipe.
if [ ! -t 0 ] && [ "$assume_yes" -eq 0 ] && [ "$chatgpt" -eq 0 ] && (: < /dev/tty) 2>/dev/null; then
    "${runner[@]}" "${setup_args[@]}" < /dev/tty
else
    "${runner[@]}" "${setup_args[@]}"
fi

# 4. Check: the saved configuration as the server reads it.
echo "==> Checking the configuration"
"${runner[@]}" --check
echo ""
if [ "$chatgpt" -eq 1 ] && [ "$http_supported" -eq 0 ]; then
    echo "Done. This release supports local Codex sessions. For ChatGPT Work, use --dev with a built checkout."
elif [ "$chatgpt" -eq 1 ]; then
    echo "Done. Restart ChatGPT desktop. Keep this computer connected and start a new Work chat."
else
    echo "Done. Restart your MCP client, run /reload mcp in Hermes (/reload-mcp on older versions), or run /reload in pi."
    echo "Ask your agent to set up Evidence Review."
    echo "  \"Set up Evidence Review, then help me start a new review on ...\""
fi
echo "To update later, run this script again."
