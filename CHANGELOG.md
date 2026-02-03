# Changelog

## 0.1.3 — 2026-02-03

### Changed

- Switched LLM model from Claude Opus 4.5 to Claude Sonnet 4.5 for recon stages (faster, lower cost)
- Updated performance stats: ~56s total, ~38s recon, ~17s exploit, ~$0.49 cost

### Added

- `DISABLE_PROMPT_CACHING=1` environment variable for deterministic benchmarking
- Lint/format instructions to CLAUDE.md

### Fixed

- Applied Biome formatting to package.json and tsconfig.json (spaces → tabs)

## 0.1.2 — 2026-02-02

### Fixed

- Token accounting now correctly includes cache tokens (`cacheReadInputTokens` + `cacheCreationInputTokens`) via SDK's `modelUsage` field

### Changed

- Removed per-run token stats from README (input/output counts vary per run and were misleading)

## 0.1.1 — 2026-02-02

### Changed

- Removed hardcoded `extractAppCode` markers — the full JS bundle is now passed to Claude's triage stage, making recon fully dynamic
- Fixed cost reporting to use the SDK's `total_cost_usd` accumulated across both recon stages instead of broken manual token-based math
- Removed stale `PRICE_PER_M_INPUT` / `PRICE_PER_M_OUTPUT` constants
- Increased `maxTurns` for stage 1 triage (1 → 3) to handle larger bundle analysis

### Added

- Biome for formatting and linting (recommended rules, tab indentation, double quotes)
- `npm run check` and `npm run check:fix` scripts

## 0.1.0 — 2026-02-02

### Added

- Initial CTF-style browser agent for the Figure AI Browser Navigation Challenge
- Two-stage LLM recon pipeline: triage (identify key code regions) + extraction (produce executable JS)
- Dynamic code generation via `new Function()` compilation of Claude-extracted algorithms
- SessionStorage token forging to bypass UI interaction verification
- React controlled input injection via native `HTMLInputElement.prototype.value` setter
- SPA navigation via `pushState` + `popstate` to avoid Netlify 404s
- Auto-recovery: full SPA reload fallback when React state gets stale
- `window.open` neutralization for multi-tab challenges
- Per-step timing, token usage, and cost reporting (results/run.json)
- Headed and debug run modes via environment variables
- Project documentation (README.md, CLAUDE.md)
