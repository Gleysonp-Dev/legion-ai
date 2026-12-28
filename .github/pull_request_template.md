## What this changes

<!-- One or two sentences. Link the issue if there is one. -->

## Checklist

- [ ] Edited sources in `src/` (or `scripts/`/`install.js`), **not** generated files (`agents/`, `skills/`, `codex/`, `gemini/`, `cursor/`, `docs/CATALOG.md`)
- [ ] Ran `npm run build` and committed the regenerated files
- [ ] Ran `npm test` — all green
- [ ] New behaviour has a test that fails without this change
- [ ] No new runtime dependencies (Legion stays zero-dependency)
- [ ] Memory/council changes still refuse to store or send secrets
