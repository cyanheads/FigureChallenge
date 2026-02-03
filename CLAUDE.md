# Figure AI Browser Agent Challenge

## Overview

CTF-style browser agent that reverse-engineers the Figure AI challenge app's JS bundle via a two-stage LLM pipeline, then exploits all 30 steps through token forging and direct code injection. Completes in ~56s.

**Challenge URL:** https://serene-frangipane-7fd25b.netlify.app
**Submission:** agents@brettadcock.com
**Source:** [Brett Adcock on X](https://x.com/adcock_brett) (Figure AI founder/CEO)

## Requirements

1. Solve all 30 challenges in under 5 minutes
2. Provide a zip with:
   - Agent code
   - Instructions to reproduce
   - Run statistics (time, token usage, token cost)
3. Agent must use browser automation (not raw HTTP)

## Architecture

| Phase | What happens | Time |
|-------|-------------|------|
| Recon Stage 1 (Triage) | Claude scans chunked JS bundle, identifies key code regions via markers | ~10s |
| Recon Stage 2 (Extraction) | Claude analyzes focused snippets, returns executable JS function bodies | ~13s |
| Exploit | Forge sessionStorage tokens + inject precomputed codes for all 30 steps | ~20s |
| Report | Write per-step timing, token usage, cost to results/run.json | <1s |

Key techniques: `new Function()` dynamic compilation, React input injection via native value setter, SPA navigation via `pushState`/`popstate`, `window.open` neutralization.

## Running

```bash
npm install && npx playwright install chromium
npm start                # headless
npm run start:headed     # watch the browser
npm run start:debug      # verbose + headed

# Disable prompt caching (for deterministic benchmarking)
DISABLE_PROMPT_CACHING=1 npm start

# Lint and format
npx biome format --write . && npx biome lint --write .
```

## Project Structure

```
├── CLAUDE.md             # This file
├── CHANGELOG.md          # Version history
├── README.md             # Detailed docs and reproduction instructions
├── package.json          # Dependencies and scripts
├── tsconfig.json         # TypeScript config
├── docs/
│   └── tweet.md          # Original challenge tweet
├── src/
│   └── agent.ts          # Main agent (~800 lines)
└── results/              # Run outputs (gitignored)
    ├── run.json
    ├── extracted-bundle.js
    ├── focused-snippets.txt
    ├── recon-stage1.txt
    └── recon-stage2.txt
```
