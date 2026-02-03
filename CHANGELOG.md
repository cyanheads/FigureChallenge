# Changelog

## 1.0.0 — 2026-02-02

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
