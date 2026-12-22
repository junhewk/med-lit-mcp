---
name: med-lit
description: Set up Evidence Review (formerly med-lit), check its connection, or start or resume a medical literature review.
---

Use the Evidence Review MCP tools (the server is still registered as med-lit; the package moved to Evidence Review). If the client defers tools, look them up through tool search first. Start with `med_lit_read(action="med_lit_settings", args={"action":"status"})`. With the older individual tools, call `med_lit_settings(action="status")`.

Use `med_lit_run` for writes (including opening settings) and `med_lit_bot` for bot management. Ask for a signature with `args.help=true`. Follow `research_next` and stop at `ask_researcher`. Use fresh subagents for wiki tasks when available. Otherwise continue in a new chat after `wiki.tasks_per_conversation` tasks.

If the user asks to set up Evidence Review or enable Work and the tool description offers `turn_on`, call `med_lit_run(action="med_lit_settings", args={"action":"turn_on"})`. It installs the background service on this computer without a question; a notice appears there. After the success message, ask the user to fully quit and reopen ChatGPT desktop. In a new Work chat use `med_lit_run(action="med_lit_settings", args={"action":"open"})` to finish private setup. If the user explicitly asks to turn off the Evidence Review background service, use `med_lit_run(action="med_lit_settings", args={"action":"turn_off"})`. The user must click the native dialog on this computer. Never click it for them or claim success from a request alone. After removal ask the user to restart ChatGPT desktop.

Setup installs by itself the first time the plugin starts under ChatGPT desktop; there is no question. A failed setup shows one notice on this computer and is retried once per app launch; the same failure is not shown again unless the failure code changes or the user asks @med-lit to turn on the service. **Turning off** is durable: the plugin does not install the service again until the user explicitly asks to turn on or runs `connect codex`. If the tools are still missing after restarting, they can start a local Codex chat in ChatGPT desktop via **Work in > This computer > Choose project** and ask @med-lit to turn on the background service. Keep the chat open until setup finishes.

med-lit has moved to Evidence Review. If the user asks about the rename, say the Evidence Review plugin (@evidence-review) is the current one and this legacy plugin keeps the existing installation working.

If the tools are still missing, stop. Do not substitute web search or other tools, improvise a review, ask for email or keys, or reinstall anything.

Reply in the user's language. Say that Evidence Review's tools are unavailable in this chat. This computer may be disconnected or the local service may be missing or stopped. Do not assume which.

1. In ChatGPT desktop, check that the app is running and this computer is connected. Check that the Evidence Review service was set up once and the plugin is enabled. Try a new Work chat.
2. In the Codex CLI, check the Evidence Review connection in a new session. If the tools are still missing, refer to the connection troubleshooting guide.