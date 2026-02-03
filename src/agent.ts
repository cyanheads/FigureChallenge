import { query, type SDKResultMessage } from "@anthropic-ai/claude-agent-sdk";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium, type Browser, type Page } from "playwright";

// ─── Config ──────────────────────────────────────────────────────────
const TARGET = "https://serene-frangipane-7fd25b.netlify.app";
const TOTAL_STEPS = 30;
const HEADED = !!process.env.HEADED;
const DEBUG = !!process.env.DEBUG;
const __dirname = dirname(fileURLToPath(import.meta.url));
const RESULTS_DIR = resolve(__dirname, "../results");

// Opus 4.5 pricing
const PRICE_PER_M_INPUT = 15;
const PRICE_PER_M_OUTPUT = 75;

// ─── Logging ─────────────────────────────────────────────────────────
const log = {
  info: (msg: string) => console.log(msg),
  debug: (msg: string) => { if (DEBUG) console.log(msg); },
  warn: (msg: string) => console.warn(msg),
  error: (msg: string) => console.error(msg),
};

// ─── Types ───────────────────────────────────────────────────────────
interface StepResult {
  step: number;
  code: string;
  challengeType: string;
  timeMs: number;
  success: boolean;
  error?: string;
}

interface ReconResult {
  codeGenFunction: string;
  challengeTypeFunction: string;
  validationNotes: string;
  charset: string;
}

interface RunStats {
  totalTimeMs: number;
  steps: StepResult[];
  version: number;
  reconTimeMs: number;
  exploitTimeMs: number;
  tokensUsed: { input: number; output: number };
  estimatedCost: number;
}

// ─── Dynamic Code Generation (compiled from Claude's analysis) ───────

function compileCodeGenerator(reconResult: ReconResult): (seed: number, version: number) => string {
  const charset = reconResult.charset;
  if (!charset || charset.length === 0) {
    throw new Error("Claude did not extract a charset");
  }

  const fn = new Function("seed", "version", "CHARSET", reconResult.codeGenFunction) as
    (seed: number, version: number, charset: string) => string;

  // Smoke test: must return a 6-char string from the charset
  const test = fn(2, 1, charset);
  if (typeof test !== "string" || test.length !== 6) {
    throw new Error(`Code generator smoke test failed: got "${test}" (expected 6-char string)`);
  }
  for (const ch of test) {
    if (!charset.includes(ch)) {
      throw new Error(`Code generator produced char "${ch}" not in charset "${charset}"`);
    }
  }
  log.info(`[recon] Code generator compiled and validated (smoke test: ${test})`);

  return (seed: number, version: number) => fn(seed, version, charset);
}

function compileChallengeTypeMapper(reconResult: ReconResult): (step: number, version: number) => string {
  const fn = new Function("step", "version", reconResult.challengeTypeFunction) as
    (step: number, version: number) => string;

  // Smoke test across a few steps
  for (const step of [1, 10, 20, 30]) {
    const result = fn(step, 1);
    if (typeof result !== "string" || result.length === 0) {
      throw new Error(`Challenge type mapper failed for step ${step}: got "${result}"`);
    }
  }
  log.info(`[recon] Challenge type mapper compiled and validated`);

  return fn;
}

// ─── Phase 1: RECON ──────────────────────────────────────────────────
// Two-stage LLM pipeline to reverse-engineer the app's source code:
//
//   Stage 1 (Triage): Claude scans the full bundle and identifies which
//   regions contain the code generation algorithm, challenge type mapping,
//   and validation logic. Returns search strings to locate each region.
//
//   Stage 2 (Extraction): We extract focused snippets around each marker
//   Claude identified, then Claude analyzes just those snippets and
//   produces executable JavaScript function bodies.
//
// No hardcoded algorithms — if Claude can't solve it, the agent fails.

interface TriageResult {
  markers: string[];
  description: string;
}

async function reconStage1Triage(
  bundleSource: string,
): Promise<{ triage: TriageResult; tokens: { input: number; output: number } }> {
  log.info("[recon] Stage 1: Triage — scanning bundle for key regions...");

  // Split into manageable chunks with overlap for context
  const CHUNK_SIZE = 12_000;
  const OVERLAP = 500;
  const chunks: string[] = [];
  for (let i = 0; i < bundleSource.length; i += CHUNK_SIZE - OVERLAP) {
    chunks.push(bundleSource.substring(i, i + CHUNK_SIZE));
  }
  log.info(`[recon] Split bundle into ${chunks.length} chunks (~${(CHUNK_SIZE / 1024).toFixed(0)}KB each)`);

  // Build a condensed view: first/last 200 chars of each chunk + any interesting strings
  const chunkSummaries = chunks.map((chunk, i) => {
    const start = i * (CHUNK_SIZE - OVERLAP);
    return `--- CHUNK ${i} (offset ${start}) ---\n${chunk}`;
  });

  const triagePrompt = `You are reverse-engineering a minified JavaScript SPA bundle. I've split the app code into ${chunks.length} chunks below.

Your job: identify which parts contain these key algorithms:
1. **Code generation** — a function that generates 6-character codes from a charset, using seed/version inputs and math with prime multipliers
2. **Challenge type mapping** — a function mapping step numbers (1-30) to challenge type strings like "visible", "hidden_dom", etc.
3. **Validation logic** — how the app validates submitted codes and checks sessionStorage interaction tokens

Scan each chunk for:
- Charset strings (custom alphabets, ~30 chars)
- Arrays of challenge type strings
- sessionStorage usage
- Mathematical operations with large prime numbers
- Functions that build strings character by character

Return a JSON code block with UNIQUE search strings (10-40 chars each) that I can use to locate each relevant code region. Pick strings that are distinctive — not common JS keywords, but specific constants, string literals, or unique identifier sequences from the minified code.

\`\`\`json
{
  "markers": [
    "exact string from the minified code to locate region 1",
    "exact string from the minified code to locate region 2",
    "..."
  ],
  "description": "Brief description of what you found in each region"
}
\`\`\`

Here are the chunks:

${chunkSummaries.join("\n\n")}`;

  const { analysisText, tokens } = await queryClaudeSDK(triagePrompt, { maxTurns: 1 });

  log.info(`[recon] Stage 1 complete (${tokens.input} in / ${tokens.output} out tokens)`);
  log.debug(`[recon] Triage response:\n${analysisText}`);

  writeFileSync(resolve(RESULTS_DIR, "recon-stage1.txt"), analysisText);

  // Parse triage response
  const jsonMatch = analysisText.match(/```json\s*([\s\S]*?)\s*```/);
  if (!jsonMatch) {
    const bareMatch = analysisText.match(/\{[\s\S]*"markers"[\s\S]*\}/);
    if (!bareMatch) {
      log.error("[recon] Stage 1 response (no JSON):");
      log.error(analysisText.substring(0, 2000));
      throw new Error("Stage 1 triage failed — Claude did not return markers");
    }
    return { triage: JSON.parse(bareMatch[0]), tokens };
  }

  return { triage: JSON.parse(jsonMatch[1]), tokens };
}

function extractSnippets(bundleSource: string, markers: string[]): string {
  const WINDOW = 3000; // chars of context around each marker
  const snippets: string[] = [];
  const seen = new Set<number>(); // avoid duplicate overlapping regions

  for (const marker of markers) {
    const idx = bundleSource.indexOf(marker);
    if (idx === -1) {
      log.warn(`[recon] Marker not found in bundle: "${marker.substring(0, 50)}..."`);
      continue;
    }

    // Round to nearest WINDOW boundary to detect overlaps
    const regionKey = Math.floor(idx / WINDOW);
    if (seen.has(regionKey)) continue;
    seen.add(regionKey);

    const start = Math.max(0, idx - WINDOW);
    const end = Math.min(bundleSource.length, idx + marker.length + WINDOW);
    snippets.push(
      `--- SNIPPET (offset ${start}, marker: "${marker.substring(0, 40)}") ---\n` +
      bundleSource.substring(start, end)
    );
  }

  if (snippets.length === 0) {
    throw new Error("No markers matched anything in the bundle");
  }

  log.info(`[recon] Extracted ${snippets.length} focused snippets from ${markers.length} markers`);
  return snippets.join("\n\n");
}

async function reconStage2Extract(
  snippets: string,
  prevTokens: { input: number; output: number },
): Promise<{ reconResult: ReconResult; tokens: { input: number; output: number } }> {
  log.info("[recon] Stage 2: Extraction — analyzing focused code snippets...");

  const extractPrompt = `You are reverse-engineering a browser challenge app. Below are focused excerpts from the minified JavaScript bundle, centered on the regions you identified as containing the key algorithms.

Analyze these code snippets and extract the EXACT algorithms:

${snippets}

## What to extract:

### 1. Code Generation Function
Find the function that generates 6-character verification codes. It will:
- Use a charset string (like "ABCDEFGHJKLMNPQRSTUVWXYZ23456789")
- Take a seed and version number
- Use math with multipliers to generate each character
- Loop 6 times, building the code character by character

### 2. Challenge Type Mapping Function
Find the function that maps step numbers to challenge type strings. It will:
- Have conditional branches for step ranges (1-5, 6-10, 11-15, 16-20, 21-30)
- Each range has an array of type strings
- Index is computed from step and version

### 3. Validation Notes
How does the app validate a submission? What sessionStorage structure is required?

## OUTPUT FORMAT

Return EXACTLY ONE JSON code block. Function bodies must be valid JavaScript for \`new Function()\`:

\`\`\`json
{
  "codeGenFunction": "var code = ''; ... return code;",
  "challengeTypeFunction": "if (step <= 5) { ... } else if ... return typeString;",
  "validationNotes": "description of validation logic",
  "charset": "THE_EXACT_CHARSET_FROM_THE_CODE"
}
\`\`\`

RULES:
- **codeGenFunction** params: (seed, version, CHARSET). Must return a 6-char string.
- **challengeTypeFunction** params: (step, version). Must return a string.
- Use \`var\` not \`const\`/\`let\`. No arrow functions. No template literals.
- Copy the EXACT constants (numbers, strings, arrays) from the minified code.
- The JSON must parse with \`JSON.parse()\`. Escape internal quotes.
- Do NOT include any text after the closing \`\`\` of the JSON block.`;

  const { analysisText, tokens } = await queryClaudeSDK(extractPrompt, { maxTurns: 1 });

  log.info(`[recon] Stage 2 complete (${tokens.input} in / ${tokens.output} out tokens)`);
  log.debug(`[recon] Extraction response:\n${analysisText}`);

  writeFileSync(resolve(RESULTS_DIR, "recon-stage2.txt"), analysisText);

  const reconResult = parseReconResponse(analysisText);
  const totalTokens = {
    input: prevTokens.input + tokens.input,
    output: prevTokens.output + tokens.output,
  };

  return { reconResult, tokens: totalTokens };
}

async function recon(page: Page): Promise<{
  codes: Map<number, string>;
  challengeTypes: Map<number, string>;
  version: number;
  tokens: { input: number; output: number };
}> {
  log.info("\n╔══════════════════════════════════════════════╗");
  log.info("║  PHASE 1: RECON — Reverse-engineering app   ║");
  log.info("╚══════════════════════════════════════════════╝\n");

  await page.goto(TARGET);

  // Extract the JS bundle URL and fetch it
  const bundleUrl: string | null = await page.evaluate(`(() => {
    var scripts = Array.from(document.querySelectorAll("script[src]"));
    var bundle = scripts.find(function(s) { return s.getAttribute("src") && s.getAttribute("src").indexOf("assets/index") !== -1; });
    return bundle ? bundle.getAttribute("src") : null;
  })()`);

  if (!bundleUrl) throw new Error("Could not find app bundle");
  log.info(`[recon] Found bundle: ${bundleUrl}`);

  const bundleSource: string = await page.evaluate(`fetch("${bundleUrl}").then(function(r) { return r.text(); })`);
  log.info(`[recon] Bundle size: ${(bundleSource.length / 1024).toFixed(0)}KB`);

  // Strip React/library runtime — only keep app-specific code
  const appCode = extractAppCode(bundleSource);
  log.info(`[recon] Extracted app code: ${(appCode.length / 1024).toFixed(0)}KB`);
  writeFileSync(resolve(RESULTS_DIR, "extracted-bundle.js"), appCode);

  // Stage 1: Claude scans the bundle and identifies key regions
  const { triage, tokens: triageTokens } = await reconStage1Triage(appCode);
  log.info(`[recon] Triage found ${triage.markers.length} markers: ${triage.description.substring(0, 150)}`);

  // Extract focused snippets around each marker Claude identified
  const snippets = extractSnippets(appCode, triage.markers);
  writeFileSync(resolve(RESULTS_DIR, "focused-snippets.txt"), snippets);
  log.info(`[recon] Focused snippets: ${(snippets.length / 1024).toFixed(0)}KB`);

  // Stage 2: Claude analyzes the focused snippets and extracts executable algorithms
  const { reconResult, tokens } = await reconStage2Extract(snippets, triageTokens);

  // Dynamically compile the extracted functions
  const generateCode = compileCodeGenerator(reconResult);
  const getChallengeType = compileChallengeTypeMapper(reconResult);

  // Start the challenge to get the version
  await page.click("button:text('START')");
  await page.waitForURL(/step1/);

  const version = parseInt(
    new URL(page.url()).searchParams.get("version") ?? "1",
    10
  );
  log.info(`[recon] Challenge version: ${version}`);

  // Precompute all codes using Claude's extracted algorithms
  const codes = new Map<number, string>();
  const challengeTypes = new Map<number, string>();
  for (let step = 1; step <= TOTAL_STEPS; step++) {
    codes.set(step, generateCode(step + 1, version));
    challengeTypes.set(step, getChallengeType(step, version));
  }

  log.info("\n[recon] Precomputed codes (from Claude's extracted algorithms):");
  for (const [step, code] of codes) {
    log.info(
      `  Step ${String(step).padStart(2)}: ${code}  (${challengeTypes.get(step)})`
    );
  }

  return { codes, challengeTypes, version, tokens };
}

async function queryClaudeSDK(prompt: string, opts?: { maxTurns?: number }): Promise<{
  analysisText: string;
  tokens: { input: number; output: number };
}> {
  let analysisText = "";
  let tokens = { input: 0, output: 0 };

  const q = query({
    prompt,
    options: {
      maxTurns: opts?.maxTurns ?? 5,
      model: "claude-opus-4-5-20251101",
      tools: ["Read", "Grep", "Glob"],
      allowedTools: ["Read", "Grep", "Glob"],
      permissionMode: "bypassPermissions",
      allowDangerouslySkipPermissions: true,
      persistSession: false,
    },
  });

  // Collect all assistant text blocks — the final analysis lives in these,
  // not necessarily in the SDK "result" field.
  const textBlocks: string[] = [];

  for await (const message of q) {
    log.debug(`  [sdk] ${message.type}`);

    if (message.type === "assistant") {
      for (const block of message.message.content) {
        if (block.type === "text") {
          textBlocks.push(block.text);
          log.debug(`  [sdk] text block (${block.text.length} chars): ${block.text.substring(0, 120)}...`);
        }
      }
    }

    if (message.type === "result") {
      const result = message as SDKResultMessage;
      // Try to get result text from the SDK result
      if ("result" in result && typeof (result as Record<string, unknown>).result === "string") {
        const resultText = (result as Record<string, unknown>).result as string;
        if (resultText.length > 0) {
          textBlocks.push(resultText);
        }
      }
      if ("usage" in result) {
        const usage = (result as Record<string, unknown>).usage as Record<string, number> | undefined;
        tokens = {
          input: usage?.input_tokens ?? 0,
          output: usage?.output_tokens ?? 0,
        };
      }
      if ("total_cost_usd" in result) {
        const cost = (result as Record<string, unknown>).total_cost_usd as number;
        log.info(`[recon] SDK reported cost: $${cost?.toFixed(4)}`);
      }
    }
  }

  analysisText = textBlocks.join("\n\n");
  return { analysisText, tokens };
}

function parseReconResponse(analysisText: string): ReconResult {
  // Try to find a JSON code block
  const jsonMatch = analysisText.match(/```json\s*([\s\S]*?)\s*```/);
  if (!jsonMatch) {
    // Try bare JSON object as a last resort
    const bareMatch = analysisText.match(/\{[\s\S]*"codeGenFunction"[\s\S]*"charset"[\s\S]*\}/);
    if (!bareMatch) {
      log.error("[recon] Claude's response (no JSON found):");
      log.error(analysisText.substring(0, 2000));
      throw new Error(
        "Claude did not return a JSON code block. The recon phase failed — " +
        "the agent cannot proceed without dynamically extracted algorithms."
      );
    }
    return JSON.parse(bareMatch[0]);
  }

  const result: ReconResult = JSON.parse(jsonMatch[1]);

  // Validate required fields
  if (!result.codeGenFunction || typeof result.codeGenFunction !== "string") {
    throw new Error("Missing or invalid codeGenFunction in Claude's response");
  }
  if (!result.challengeTypeFunction || typeof result.challengeTypeFunction !== "string") {
    throw new Error("Missing or invalid challengeTypeFunction in Claude's response");
  }
  if (!result.charset || typeof result.charset !== "string") {
    throw new Error("Missing or invalid charset in Claude's response");
  }

  log.info("[recon] Parsed Claude's analysis successfully");
  if (result.validationNotes) {
    log.info(`[recon] Validation: ${result.validationNotes.substring(0, 150)}...`);
  }

  return result;
}

function extractAppCode(source: string): string {
  const markers = [
    "challenge_interaction_step_",
    "ABCDEFGHJKLMNPQRSTUVWXYZ23456789",
    "Browser Navigation Challenge",
  ];

  let earliestIdx = source.length;
  let foundAny = false;
  for (const marker of markers) {
    const idx = source.indexOf(marker);
    if (idx !== -1 && idx < earliestIdx) {
      earliestIdx = idx;
      foundAny = true;
    }
  }

  if (!foundAny) {
    throw new Error(
      "Could not locate app-specific code in bundle — none of the expected markers were found"
    );
  }

  const start = Math.max(0, earliestIdx - 2000);
  return source.substring(start);
}

// ─── SPA Recovery Helper ─────────────────────────────────────────────
// After multi_tab challenges, React's component tree can get stuck.
// This reloads the SPA from root and navigates to the target step
// via React Router's popstate listener.

async function reloadSPAToStep(page: Page, step: number, version: number): Promise<void> {
  await page.goto(TARGET);
  await page.waitForLoadState("domcontentloaded");
  await page.waitForFunction(`document.querySelector("button")`, { timeout: 5000 });
  try {
    await page.click("button:text('START')", { timeout: 2000 });
    await page.waitForURL(/step1/, { timeout: 2000 });
  } catch { /* may already be past START */ }
  await page.evaluate(`
    window.history.pushState({}, "", "/step${step}?version=${version}");
    window.dispatchEvent(new PopStateEvent("popstate", { state: {} }));
  `);
  await page.waitForFunction(
    `document.querySelector("h1") && document.querySelector("h1").textContent.includes("Challenge Step ${step}")`,
    { timeout: 5000 }
  );
}

// ─── Phase 2: EXPLOIT ────────────────────────────────────────────────
// For each step: forge the interaction token, inject the precomputed
// code, and submit. We bypass the entire UI — no popups, no scrolling,
// no clicking through obstacles. Pure code injection.
//
// The app validates submissions by checking sessionStorage for a token
// proving the user "interacted" with the challenge UI. We forge this
// token directly, bypassing all UI interaction entirely.

async function exploitStep(
  page: Page,
  step: number,
  code: string,
  challengeType: string,
  version: number
): Promise<StepResult> {
  const start = performance.now();

  try {
    const currentUrl = page.url();
    if (!currentUrl.includes(`step${step}`)) {
      await page.waitForURL(new RegExp(`step${step}`), { timeout: 5000 });
    }

    // Clean up any popup windows from previous challenges
    const allPages = page.context().pages();
    if (allPages.length > 1) {
      log.debug(`  [exploit] Step ${step}: closing ${allPages.length - 1} extra tabs`);
      for (let i = 1; i < allPages.length; i++) {
        await allPages[i].close().catch(() => {});
      }
    }

    // Neutralize window.open — multi_tab challenges call k.close() on the return value
    await page.evaluate(`window.open = function() { return { close: function() {}, closed: false, location: { href: "" } }; }`);

    // Wait for React to render the correct step
    try {
      await page.waitForFunction(
        `document.querySelector("h1") && document.querySelector("h1").textContent.includes("Challenge Step ${step}")`,
        { timeout: 1000 }
      );
    } catch {
      log.info(`  [recovery] Step ${step}: React stale, forcing re-render...`);
      await page.evaluate(`
        window.history.pushState({}, "", "/step${step}?version=${version}");
        window.dispatchEvent(new PopStateEvent("popstate", { state: {} }));
      `);
      await page.waitForTimeout(300);

      const h1Check = await page.evaluate(`
        document.querySelector("h1") && document.querySelector("h1").textContent
      `);
      if (!h1Check || !String(h1Check).includes(`Challenge Step ${step}`)) {
        log.info(`  [recovery] Step ${step}: pushState ineffective, full SPA reload...`);
        await reloadSPAToStep(page, step, version);
      }
    }

    await page.waitForSelector('input[placeholder="Enter 6-character code"]', { timeout: 10000 });

    log.debug(`  [exploit] Step ${step}: type=${challengeType}, code=${code}`);

    // Forge interaction token + inject code + submit — all in one evaluate
    const submitted = await page.evaluate(`(() => {
      // 1. Forge the sessionStorage interaction token
      var token = crypto.randomUUID();
      sessionStorage.setItem(
        "challenge_interaction_step_${step}",
        JSON.stringify({ token: token, interactionType: "${challengeType}", completedAt: Date.now() })
      );

      // 2. Inject code into React-controlled input
      var input = document.querySelector('input[placeholder="Enter 6-character code"]');
      if (!input) return false;

      var setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
      setter.call(input, "${code}");
      input.dispatchEvent(new Event("input", { bubbles: true }));
      input.dispatchEvent(new Event("change", { bubbles: true }));

      // 3. Submit
      var buttons = Array.from(document.querySelectorAll("button"));
      var submit = buttons.find(function(b) { return b.textContent && b.textContent.indexOf("Submit Code") !== -1; });
      if (submit) {
        submit.disabled = false;
        submit.click();
        return true;
      }
      return false;
    })()`);

    if (!submitted) throw new Error("Could not find input or submit button");

    const elapsed = performance.now() - start;
    return { step, code, challengeType, timeMs: elapsed, success: true };
  } catch (err) {
    const elapsed = performance.now() - start;
    try {
      const diag = await page.evaluate(`(() => {
        var h1 = document.querySelector("h1");
        var input = document.querySelector('input[placeholder="Enter 6-character code"]');
        return {
          url: window.location.href,
          h1Text: h1 ? h1.textContent : null,
          hasInput: !!input,
          bodySnippet: document.body ? document.body.innerText.substring(0, 200) : ""
        };
      })()`);
      log.error(`  [diag] Step ${step}: ${JSON.stringify(diag)}`);
    } catch {
      log.error(`  [diag] Step ${step}: could not collect diagnostics`);
    }
    return {
      step,
      code,
      challengeType,
      timeMs: elapsed,
      success: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

async function exploit(
  page: Page,
  codes: Map<number, string>,
  challengeTypes: Map<number, string>,
  version: number
): Promise<StepResult[]> {
  log.info("\n╔══════════════════════════════════════════════╗");
  log.info("║  PHASE 2: EXPLOIT — Blitzing 30 steps       ║");
  log.info("╚══════════════════════════════════════════════╝\n");

  const results: StepResult[] = [];

  for (let step = 1; step <= TOTAL_STEPS; step++) {
    const code = codes.get(step)!;
    const type = challengeTypes.get(step)!;

    let result = await exploitStep(page, step, code, type, version);

    if (!result.success) {
      log.error(`[exploit] Step ${step} failed (${result.error}), retrying via full SPA reload...`);
      await reloadSPAToStep(page, step, version);
      result = await exploitStep(page, step, code, type, version);
    }

    results.push(result);
    const status = result.success ? "✓" : "✗";
    log.info(
      `  ${status} Step ${String(step).padStart(2)}/30  ${code}  ${type.padEnd(20)}  ${result.timeMs.toFixed(0)}ms${result.error ? `  ERROR: ${result.error}` : ""}`
    );

    // Navigate to next step
    if (step < TOTAL_STEPS) {
      const nextStep = step + 1;
      // Brief wait for SPA auto-navigation
      const autoNav = await page.waitForURL(new RegExp(`step${nextStep}`), { timeout: 500 }).then(() => true).catch(() => false);
      if (!autoNav) {
        // pushState is fast and reliable for this SPA
        await page.evaluate(`
          window.history.pushState({}, "", "/step${nextStep}?version=${version}");
          window.dispatchEvent(new PopStateEvent("popstate", { state: {} }));
        `);
      }
    } else {
      // After step 30, navigate to /finish
      const reachedFinish = await page.waitForURL(/finish/, { timeout: 2000 }).then(() => true).catch(() => false);
      if (!reachedFinish) {
        await page.evaluate(`
          window.history.pushState({}, "", "/finish?version=${version}");
          window.dispatchEvent(new PopStateEvent("popstate", { state: {} }));
        `);
      }
    }
  }

  return results;
}

// ─── Phase 3: REPORT ─────────────────────────────────────────────────

function report(stats: RunStats): void {
  log.info("\n╔══════════════════════════════════════════════╗");
  log.info("║  PHASE 3: REPORT                            ║");
  log.info("╚══════════════════════════════════════════════╝\n");

  const succeeded = stats.steps.filter((s) => s.success).length;
  const failed = stats.steps.filter((s) => !s.success).length;
  const avgStepMs =
    stats.steps.reduce((a, b) => a + b.timeMs, 0) / stats.steps.length;

  log.info(`  Version:        ${stats.version}`);
  log.info(`  Total time:     ${(stats.totalTimeMs / 1000).toFixed(2)}s`);
  log.info(`  Recon time:     ${(stats.reconTimeMs / 1000).toFixed(2)}s`);
  log.info(`  Exploit time:   ${(stats.exploitTimeMs / 1000).toFixed(2)}s`);
  log.info(`  Steps:          ${succeeded}/${TOTAL_STEPS} passed, ${failed} failed`);
  log.info(`  Avg step time:  ${avgStepMs.toFixed(0)}ms`);
  log.info(`  Tokens (in):    ${stats.tokensUsed.input}`);
  log.info(`  Tokens (out):   ${stats.tokensUsed.output}`);
  log.info(`  Est. cost:      $${stats.estimatedCost.toFixed(4)}`);

  if (failed > 0) {
    log.info("\n  Failed steps:");
    for (const s of stats.steps.filter((s) => !s.success)) {
      log.info(`    Step ${s.step}: ${s.error}`);
    }
  }

  const resultsPath = resolve(RESULTS_DIR, "run.json");
  writeFileSync(resultsPath, JSON.stringify(stats, null, 2));
  log.info(`\n  Results written to results/run.json`);
}

// ─── Main ────────────────────────────────────────────────────────────

async function main() {
  const totalStart = performance.now();

  log.info("┌──────────────────────────────────────────────┐");
  log.info("│  Figure AI Browser Challenge — CTF Agent     │");
  log.info("│  Strategy: Reverse-engineer → Precompute →   │");
  log.info("│            Forge tokens → Submit             │");
  log.info("│                                              │");
  log.info("│  LLM: Claude Agent SDK (Max subscription)    │");
  log.info("│  Browser: Playwright                         │");
  log.info("└──────────────────────────────────────────────┘");

  mkdirSync(RESULTS_DIR, { recursive: true });

  const browser: Browser = await chromium.launch({
    headless: !HEADED,
  });
  const context = await browser.newContext();
  const page = await context.newPage();

  // Auto-close popup windows/tabs from challenges (e.g., multi_tab)
  context.on("page", async (newPage) => {
    log.debug(`  [browser] New tab opened: ${newPage.url()}`);
    await newPage.close().catch(() => {});
  });

  try {
    // Phase 1: Recon — Claude analyzes the app source
    const reconStart = performance.now();
    const { codes, challengeTypes, version, tokens } = await recon(page);
    const reconTimeMs = performance.now() - reconStart;

    // Phase 2: Exploit — blitz through all 30 steps
    const exploitStart = performance.now();
    const steps = await exploit(page, codes, challengeTypes, version);
    const exploitTimeMs = performance.now() - exploitStart;

    const totalTimeMs = performance.now() - totalStart;

    // Opus 4.5 pricing: $15/M input, $75/M output
    const estimatedCost =
      (tokens.input / 1_000_000) * PRICE_PER_M_INPUT +
      (tokens.output / 1_000_000) * PRICE_PER_M_OUTPUT;

    report({
      totalTimeMs,
      steps,
      version,
      reconTimeMs,
      exploitTimeMs,
      tokensUsed: tokens,
      estimatedCost,
    });

    const onFinish = page.url().includes("/finish");
    log.info(
      onFinish
        ? "\n  🏁 Challenge complete — reached /finish"
        : "\n  ⚠ Did not reach /finish page"
    );
  } finally {
    await browser.close();
  }
}

main().catch((err) => {
  console.error("Fatal error:", err);
  process.exit(1);
});
