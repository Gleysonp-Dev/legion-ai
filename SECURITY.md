# Security policy

## Reporting a vulnerability

Please report security issues privately, not in a public issue:

- Preferred: GitHub **Security → Report a vulnerability** (private advisory) on
  this repository.
- If that is unavailable, open an issue titled "Security contact request"
  **without** technical details, and you will be contacted for the details.

You should get an acknowledgement within a few days. Please allow time for a
fix and a release before disclosing publicly.

## What Legion accesses on your machine

Legion is local-first and has zero runtime dependencies. Installing it:

- Writes agents, skills and instruction blocks into the folders of the AI
  tools you chose (`~/.claude`, `~/.codex`, `~/.gemini`, `~/.cursor`,
  `~/.agents/skills`) and its own runtime into `~/.legion`. It never
  overwrites your own agents, skills or instruction content, and uninstall
  removes only what it installed (deletion is restricted to those folders,
  even if the install manifest is tampered with).
- Registers **hooks** in Claude Code and Cursor that run
  `node ~/.legion/bin/memory.js` on session start, on each prompt and around
  subagent calls. The hooks read the prompt text to learn lasting preferences
  and approvals/corrections, and record activity (agent/skill names, timing,
  token counts, a short prompt snippet) in `~/.legion/events.jsonl`.
- Mission Control reads Claude Code transcripts, Codex session logs and
  Gemini CLI chat logs **locally** to show activity and cost. It listens on
  `127.0.0.1` only, behind a per-run access token.

## What leaves your machine

- **AI Council reviews:** the diff (or plan/question) is sent to the
  reviewer's AI provider through that tool's own CLI and your account with
  it. Known secret formats are redacted before sending and sensitive files
  (`.env`, keys, credentials) are withheld, but redaction is best-effort,
  not a guarantee. Do not put real secrets in code, plans or questions.
- **Your AI tools themselves** behave as they always do; Legion adds no
  telemetry, no analytics and no network calls of its own.

## What never leaves / is never stored

- Memory, lessons, scores and council reports live only in `~/.legion`.
- Passwords, API keys, tokens, card/account numbers, government IDs and
  health data are refused by the memory store and are never written to it.
  This is pattern-based and best-effort — it is a safety net, not a vault.

## Supported versions

Only the latest release is supported. Update with
`git pull && node install.js` (or your tool's plugin update).
