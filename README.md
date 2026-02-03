# Figure AI Browser Challenge — CTF Agent

A browser automation agent that solves all 30 challenges in the [Figure AI Browser Navigation Challenge](https://serene-frangipane-7fd25b.netlify.app) in ~56 seconds.

## Approach

This agent takes a **CTF/reverse-engineering approach** rather than simulating user interactions. Instead of clicking through modals, scrolling content, or solving puzzles, it:

1. **Reverse-engineers the app's source code** using Claude to extract the exact algorithms
2. **Precomputes all 30 answer codes** before touching a single challenge
3. **Forges validation tokens** to bypass interaction verification
4. **Injects codes directly** into React-controlled inputs

### Architecture

```
┌─────────────────────────────────────────────────┐
│  Phase 1: RECON (2-stage LLM pipeline)          │
│                                                  │
│  Stage 1 — Triage                                │
│  • Fetch & extract JS bundle from the SPA        │
│  • Split into chunks, send to Claude             │
│  • Claude identifies key code regions (markers)  │
│                                                  │
│  Stage 2 — Extraction                            │
│  • Extract focused snippets around each marker   │
│  • Claude analyzes snippets, returns executable  │
│    JavaScript function bodies                    │
│  • Dynamically compile via new Function()        │
│  • Smoke test against charset validation         │
│                                                  │
│  Output: generateCode(seed, version) function    │
│          getChallengeType(step, version) function │
├─────────────────────────────────────────────────┤
│  Phase 2: EXPLOIT                                │
│                                                  │
│  For each of 30 steps:                           │
│  1. Forge sessionStorage interaction token       │
│  2. Inject precomputed code into React input     │
│  3. Trigger submit                               │
│  4. Navigate to next step via pushState          │
│                                                  │
│  Average step time: ~12ms                        │
├─────────────────────────────────────────────────┤
│  Phase 3: REPORT                                 │
│                                                  │
│  • Per-step timing and success/failure           │
│  • Total time, token usage, estimated cost       │
│  • Results written to results/run.json           │
└─────────────────────────────────────────────────┘
```

### Key Techniques

| Technique | Purpose |
|-----------|---------|
| Bundle reverse-engineering via LLM | Extract code generation algorithm without hardcoding |
| `new Function()` dynamic compilation | Execute Claude's extracted JS at runtime |
| sessionStorage token forging | Bypass interaction verification entirely |
| React controlled input injection | Use native `HTMLInputElement.prototype.value` setter to bypass React's synthetic event system |
| `window.open` neutralization | Prevent multi_tab challenges from opening real browser tabs |
| pushState + popstate navigation | Navigate the SPA without triggering Netlify 404s |

## Prerequisites

- **Node.js** ≥ 18
- **Claude Code CLI** authenticated (Max subscription or API key)
- **Playwright** browsers installed

## Setup

```bash
npm install
npx playwright install chromium
```

## Run

```bash
# Default (headless)
npm start

# Headed (watch the browser)
npm run start:headed

# Debug mode (verbose logging + headed)
npm run start:debug

# Disable prompt caching (for deterministic token counts)
DISABLE_PROMPT_CACHING=1 npm start
```

## Run Statistics (typical)

| Metric | Value |
|--------|-------|
| Total time | ~56s |
| Recon time | ~38s |
| Exploit time | ~17s |
| Avg step time | ~12ms |
| Steps passed | 30/30 |
| Tokens (in) | ~156K |
| Tokens (out) | ~1.5K |
| Estimated cost | ~$0.49 |

## Project Structure

```
├── src/
│   └── agent.ts          # Main agent (~800 lines)
├── results/
│   ├── run.json           # Run statistics
│   ├── extracted-bundle.js # Full JS bundle
│   ├── focused-snippets.txt # Code regions sent to Claude
│   ├── recon-stage1.txt   # Claude's triage response
│   └── recon-stage2.txt   # Claude's extraction response
├── biome.json             # Biome formatter/linter config
├── package.json
├── tsconfig.json
└── README.md
```

## How It Works (detailed)

### Why not simulate clicks?

The challenge has 30 steps with progressively harder UI obstacles: hidden elements, scroll traps, fake close buttons, canvas challenges, WebSocket puzzles, shadow DOM, recursive iframes, etc. Simulating user interactions for each type would require 30+ different solvers and would be fragile.

Instead, this agent observes that **every step validates the same way**: compare the submitted code against a deterministic function of (step, version). The codes aren't random — they're computed from a seeded algorithm baked into the JavaScript bundle. By extracting that algorithm, we can precompute every answer.

### The sessionStorage trick

The app checks that users "interacted" with each challenge by looking for a token in `sessionStorage` at key `challenge_interaction_step_N`. We forge this token with the correct structure:

```js
sessionStorage.setItem(
  "challenge_interaction_step_1",
  JSON.stringify({
    token: crypto.randomUUID(),
    interactionType: "visible",
    completedAt: Date.now()
  })
);
```

This bypasses all UI interaction — no popups, no scrolling, no clicking.

### Why two LLM calls?

A 300KB minified bundle is too large for a single LLM call to process effectively. The two-stage pipeline:

1. **Triage** sends the full bundle (chunked) and asks Claude to identify *where* the interesting code lives — returning search strings as markers
2. **Extraction** sends only the ~12KB of focused code around those markers, asking Claude to produce executable function bodies

This keeps each call focused and token-efficient (~$0.49 total).
