# Figure AI Browser Agent Challenge

## Overview

Build a browser automation agent that solves 30 challenges in under 5 minutes.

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

## Challenge Characteristics

Based on initial observation of Step 1:

| Element | Description |
|---------|-------------|
| Modal dialogs | Scrollable modals with radio button selections |
| Fake close buttons | "You have won a prize!" popups with deceptive X buttons |
| Correct answer identification | Options like "The right choice", "Option B - Correct Choice" |
| Distractor popups | "Limited time offer!" overlays requiring dismissal |
| Long scroll areas | Content blocks with navigation buttons hidden at bottom |
| Multi-section forms | Sequential sections requiring scroll + interaction |

## Architecture Considerations

- **Speed:** ~10 seconds per challenge average to hit 5-minute target
- **Reliability:** Must handle popups, modals, scroll-into-view, hidden elements
- **Observability:** Track per-challenge timing, total tokens, cost

## Project Structure

```
/
├── claude.md          # This file
├── src/               # Agent implementation
├── results/           # Run outputs and metrics
└── README.md          # Reproduction instructions
```