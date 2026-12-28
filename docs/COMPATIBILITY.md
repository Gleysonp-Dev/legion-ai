# Compatibility

Last checked: 2026-12-28, for Legion 2.4.0.

Legion installs into four tools whose extension formats change often. This page
records what was actually verified for this release — and, just as important,
what was not.

| Tool | Version checked | How | Result |
|---|---|---|---|
| Codex | codex-cli 0.164.0-alpha.9 | Live: installed into a sandbox home (80 agents in `~/.codex/agents`, 35 skills in `~/.agents/skills`, instructions block in `AGENTS.md`); all 80 agent TOML files parsed and checked for `name`, `description`, `developer_instructions` | ✅ install + format |
| Claude Code | — | Format check against current plugin documentation: `.claude-plugin/plugin.json` + `marketplace.json`, `agents/*.md`, `skills/*/SKILL.md`, `hooks/hooks.json` with `${CLAUDE_PLUGIN_ROOT}` — layout unchanged | ⚠️ format only, not live-tested for 2.4.0 |
| Gemini CLI | docs at v0.72–0.74 | Format check: user subagents in `~/.gemini/agents/*.md` with YAML frontmatter (`name`, `description`, `tools`, `model: inherit`) — matches current schema. Subagents are experimental; `experimental.enableAgents` defaults to `true` — if you turned it off in `~/.gemini/settings.json`, Legion agents will not load until you turn it back on | ⚠️ format only, not live-tested for 2.4.0 |
| Cursor | docs checked 2026-12 | Format check: user subagents in `~/.cursor/agents/*.md`, user hooks in `~/.cursor/hooks.json` (`sessionStart`, `beforeSubmitPrompt`, `subagentStart`, `subagentStop`, `stop`) — events and locations unchanged | ⚠️ format only, not live-tested for 2.4.0 |
| Node.js | 24.x (CI: 20, 22 on Windows/macOS/Linux) | Full test suite | ✅ |

## What "format only" means

The generated files match each tool's currently documented format, and the
installer/uninstaller behaviour is covered by tests in a sandbox home. What
was **not** done for 2.4.0 is a live session inside Claude Code, Gemini CLI or
Cursor confirming that an agent answers, memory hooks fire and the dashboard
shows the activity. If something does not load in your tool, that is a bug —
please open an issue with the tool name and version.

## Fragile points, by design

- **Model tiers** (`haiku`/`sonnet`/`opus` for Claude Code, reasoning effort
  for Codex) are names the vendors can retire. If an agent fails to start with
  a model error, that is the first suspect.
- **Session-log reading** (Codex and Gemini CLI activity/cost in Mission
  Control) depends on those tools' internal log formats, which are not a
  public API. A tool update can silently empty the dashboard panels; agents,
  memory and the council keep working.
- **Gemini subagents are experimental** and may change format or defaults
  between releases.
