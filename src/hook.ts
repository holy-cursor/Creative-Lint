/**
 * Agent hook: lint the file an agent just wrote and hand the problems back to the agent.
 *
 * Claude Code (settings.json):
 *   "hooks": { "PostToolUse": [ { "matcher": "Write|Edit|MultiEdit",
 *       "hooks": [ { "type": "command", "command": "node /path/to/creative-lint/dist/cli.js hook" } ] } ] }
 *
 * Reads the hook event JSON on stdin (tool_input.file_path), lints only that file with the
 * creative-lint code rules, and prints {"decision":"block","reason":...} so the agent sees the problems
 * on its next step. Prints nothing and exits 0 when checks pass.
 * The same {"decision":"block"} output works for Claude Code and Codex PostToolUse hooks; the Hermes
 * plugin in integrations/hermes appends it to the tool result. `--exit2` switches to exit-code-2 + stderr.
 */
import { readFile, stat } from "node:fs/promises";
import { existsSync } from "node:fs";
import { dirname, extname, isAbsolute, resolve } from "node:path";
import type { SourceLocation } from "./core/ir.js";
import { formatFrameFinding, isSourceLocation } from "./core/diagnostics.js";

export interface HookEvent {
  cwd?: string;
  tool_name?: string;
  file_path?: string;
  /** command: Codex apply_patch text; patch: Hermes V4A patch text. */
  tool_input?: { file_path?: string; path?: string; command?: string | string[]; patch?: string };
}

const SOURCE = new Set([".ts", ".tsx", ".js", ".jsx", ".mts", ".mjs"]);

export interface HookResult {
  file?: string;
  problems: { line: number; column: number; severity: "error" | "warning"; rule: string; message: string }[];
}

export async function lintFile(file: string): Promise<HookResult> {
  const { ESLint } = await import("eslint");
  const tsParser = (await import("@typescript-eslint/parser")).default;
  const plugin = (await import("./eslint-plugin/index.js")).default;
  const eslint = new ESLint({
    cwd: dirname(resolve(file)),
    overrideConfigFile: true,
    overrideConfig: [
      {
        files: ["**/*.{ts,tsx,js,jsx,mts,mjs}"],
        languageOptions: { parser: tsParser, parserOptions: { ecmaFeatures: { jsx: true } } },
        linterOptions: { reportUnusedDisableDirectives: "off" },
        ...plugin.configs.recommended,
      },
    ],
  });
  const [res] = await eslint.lintFiles([file]);
  return {
    file,
    problems: (res?.messages ?? []).map((m) => ({
      line: m.line ?? 1,
      column: m.column ?? 1,
      severity: m.severity === 2 ? "error" : "warning",
      rule: m.ruleId ?? "parse",
      message: m.message,
    })),
  };
}

export function formatForAgent(r: HookResult): string {
  const lines = r.problems.map((p) => `${r.file}:${p.line}:${p.column} ${p.severity} [${p.rule}] ${p.message}`);
  return `creative-lint found ${r.problems.length} problem(s) in the file you just edited:\n${lines.join("\n")}`;
}

/**
 * Agents fix errors but skip warnings. Every finding needs an explicit outcome: fixed, or marked
 * intended in the code so the next check is quiet and the choice is visible to a reviewer.
 */
export const RESOLVE_INSTRUCTIONS = [
  "Resolve every finding above before continuing, warnings included. Do not skip any.",
  "- error: fix it.",
  "- warning: fix it, or if the motion is intended, mark it in the code with a one-line reason:",
  "    code finding (file:line [creative-lint/<rule>]): put `// eslint-disable-next-line creative-lint/<rule> -- intended: <reason>` on the line above.",
  "    frame finding ([<rule>] with an element line): add `data-lint-allow=\"<rule>\"` to that JSX element and a `{/* intended: <reason> */}` comment.",
  "Only mark a finding intended when the brief or the design asks for that motion. Report which you fixed and which you marked.",
].join("\n");

/** The same contract for HyperFrames, where scenes are HTML and motion is GSAP. */
export const RESOLVE_INSTRUCTIONS_HYPERFRAMES = [
  "Resolve every finding above before continuing, warnings included. Do not skip any.",
  "- error: fix it.",
  "- warning: fix it, or if the motion is intended, mark it in the scene's HTML with a one-line reason:",
  "    add `data-lint-allow=\"<rule>\"` to the element at the file:line given, with an `<!-- intended: <reason> -->` comment above it.",
  "Times are seconds of that composition (t=...s), the same seconds as the GSAP position argument in its timeline.",
  "Only mark a finding intended when the brief or the design asks for that motion. Report which you fixed and which you marked.",
].join("\n");

/**
 * File paths an agent edit touched, across agent platforms:
 * Claude Code `tool_input.file_path`, Hermes `write_file`/`patch` `path`, and patch text in the
 * Codex `apply_patch` (`tool_input.command`) and Hermes V4A (`tool_input.patch`) formats.
 */
export function editedFiles(ev: HookEvent): string[] {
  const input = ev.tool_input ?? {};
  const files = new Set<string>();
  for (const p of [input.file_path, input.path, ev.file_path]) if (typeof p === "string" && p) files.add(p);
  for (const text of [input.command, input.patch]) {
    const patch = typeof text === "string" ? text : Array.isArray(text) ? text.join("\n") : "";
    for (const m of patch.matchAll(/^\*\*\* (?:Update|Add) File:\s*(.+?)\s*$|^\*\*\* Move to:\s*(.+?)\s*$/gm)) {
      files.add((m[1] ?? m[2])!);
    }
  }
  return [...files];
}

/**
 * Read the watch mode's latest frame findings, waiting until they reflect this save
 * A timeout is reported as unchecked, never as a clean result.
 */
async function readRuntime(path: string, editedAt: number, waitMs: number, seen?: { framework?: string }): Promise<string> {
  const deadline = Date.now() + waitMs;
  for (;;) {
    try {
      const latest: unknown = JSON.parse(await readFile(path, "utf8"));
      if (seen && typeof latest === "object" && latest !== null && "framework" in latest && typeof latest.framework === "string") seen.framework = latest.framework;
      if (isRuntimeReport(latest) && latest.snapshotAt >= editedAt) {
        const checked = latest.checkedCompositions;
        const label = checked ? (checked.length ? checked.join(", ") : "no affected compositions")
          : latest.composition === "automatic" ? "affected compositions" : latest.composition;
        if (latest.status === "error") return `Frame check failed (${label}): ${latest.error}`;
        if (latest.status === "complete") {
          // Findings from compositions this save did not re-check are carried over; the edit cannot have caused them.
          const fresh = checked ? latest.findings.filter((f) => !f.composition || checked.includes(f.composition)) : latest.findings;
          if (fresh.length === 0) return "";
          const carried = latest.findings.length - fresh.length;
          const note = carried ? `\n(${carried} earlier finding(s) in compositions this edit does not affect are not repeated.)` : "";
          const lines = fresh.map(formatFrameFinding);
          return `Frame check of ${label} after this edit found ${lines.length} problem(s):\n${lines.join("\n")}${note}`;
        }
      }
    } catch {
      /* not written yet */
    }
    if (Date.now() >= deadline) return "Frame check not completed for this edit. Check that watch mode is running and retry after it finishes.";
    await new Promise((r) => setTimeout(r, 500));
  }
}

type RuntimeFinding = { rule: string; severity: string; message: string; frames?: [number, number]; seconds?: [number, number]; hint?: string; source?: SourceLocation; animationSources?: SourceLocation[]; composition?: string };
type RuntimeReport = { composition: string; snapshotAt: number; checkedCompositions?: string[] } & (
  | { status: "checking" }
  | { status: "error"; error: string }
  | { status: "complete"; findings: RuntimeFinding[] }
);
function isRuntimeFinding(value: unknown): value is RuntimeFinding {
  return typeof value === "object" && value !== null &&
    "rule" in value && typeof value.rule === "string" &&
    "severity" in value && typeof value.severity === "string" &&
    "message" in value && typeof value.message === "string" &&
    (!("source" in value) || isSourceLocation(value.source)) &&
    (!("animationSources" in value) || (Array.isArray(value.animationSources) && value.animationSources.every(isSourceLocation))) &&
    (!("composition" in value) || typeof value.composition === "string") &&
    (!("hint" in value) || typeof value.hint === "string") &&
    (!("frames" in value) || (Array.isArray(value.frames) && value.frames.length === 2 && value.frames.every(Number.isFinite)));
}
function isRuntimeReport(value: unknown): value is RuntimeReport {
  if (typeof value !== "object" || value === null ||
    !("composition" in value) || typeof value.composition !== "string" ||
    !("snapshotAt" in value) || typeof value.snapshotAt !== "number" || !Number.isFinite(value.snapshotAt) ||
    ("checkedCompositions" in value && !(Array.isArray(value.checkedCompositions) && value.checkedCompositions.every((c) => typeof c === "string"))) ||
    !("status" in value)) return false;
  return value.status === "checking" ||
    (value.status === "error" && "error" in value && typeof value.error === "string") ||
    (value.status === "complete" && "findings" in value && Array.isArray(value.findings) && value.findings.every(isRuntimeFinding));
}

async function readStdin(): Promise<string> {
  if (process.stdin.isTTY) return "";
  const chunks: Buffer[] = [];
  for await (const c of process.stdin) chunks.push(c as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

export async function runHook(argv: string[]): Promise<number> {
  const exit2 = argv.includes("--exit2");
  // positional file argument: skip values that belong to --runtime / --wait
  const valueFlags = new Set(["--runtime", "--wait"]);
  const fileArg = argv.find((a, i) => !a.startsWith("--") && !valueFlags.has(argv[i - 1] ?? ""));
  let files = fileArg ? [fileArg] : [];
  let cwd = process.cwd();
  if (!fileArg) {
    const raw = await readStdin();
    if (!raw.trim()) return 0;
    let ev: HookEvent;
    try {
      ev = JSON.parse(raw) as HookEvent;
    } catch {
      return 0; // never break the agent's loop on bad input
    }
    cwd = ev.cwd ?? cwd;
    files = editedFiles(ev);
  }
  const abs = files.map((f) => (isAbsolute(f) ? f : resolve(cwd, f))).filter((f) => existsSync(f));
  if (abs.length === 0) return 0;
  const editedAt = Math.max(...(await Promise.all(abs.map(async (f) => Math.floor((await stat(f)).mtimeMs)))));
  const results: HookResult[] = [];
  for (const f of abs) if (SOURCE.has(extname(f).toLowerCase())) results.push(await lintFile(f));
  const staticText = results.filter((r) => r.problems.length).map(formatForAgent).join("\n\n");
  // optional: wait for `creative-lint watch` to finish the frame check this save triggered
  const runtimeIdx = argv.indexOf("--runtime");
  let runtime = "";
  const seen: { framework?: string } = {};
  if (runtimeIdx >= 0 && argv[runtimeIdx + 1]) {
    const latestPath = resolve(cwd, argv[runtimeIdx + 1]!);
    const waitIdx = argv.indexOf("--wait");
    const waitMs = (waitIdx >= 0 ? Number(argv[waitIdx + 1]) : 30) * 1000;
    if (!Number.isFinite(waitMs) || waitMs < 0) throw new Error("--wait must be a nonnegative number of seconds");
    runtime = await readRuntime(latestPath, editedAt, waitMs, seen);
  }
  if (!staticText && !runtime) return 0;
  const hasFindings = !!staticText || runtime.startsWith("Frame check of");
  const html = abs.some((f) => /\.html?$/i.test(f));
  const instructions = seen.framework === "hyperframes" || (html && !staticText) ? RESOLVE_INSTRUCTIONS_HYPERFRAMES : RESOLVE_INSTRUCTIONS;
  const message = [staticText, runtime, hasFindings ? instructions : ""].filter(Boolean).join("\n\n");
  if (exit2) {
    process.stderr.write(message + "\n");
    return 2;
  }
  process.stdout.write(JSON.stringify({ decision: "block", reason: message }) + "\n");
  return 0;
}
