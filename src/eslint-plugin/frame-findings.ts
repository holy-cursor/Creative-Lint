/**
 * Editor underlines for frame findings.
 *
 * `creative-lint watch` writes its latest frame findings, with source locations, to
 * `.creative-lint/latest.json`. These two rules read that file and report each finding on the JSX element
 * line and on the interpolate()/spring() lines that feed it, so the ESLint (or oxlint) editor extension
 * underlines them like any other lint problem. Split by severity because ESLint severity is per rule.
 *
 * Only a complete check taken after the file's last save is used, so lines never point at stale code.
 */
import type { Rule } from "eslint";
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

interface Loc { file: string; line: number; column: number }
interface FrameFinding {
  rule: string; severity: string; message: string; frames?: [number, number]; hint?: string;
  composition?: string; source?: Loc; animationSources?: Loc[];
}
interface Latest { status: string; snapshotAt: number; findings?: FrameFinding[] }

const cache = new Map<string, { mtime: number; data: Latest | undefined }>();

function findLatest(file: string, explicit?: string): string | undefined {
  if (explicit) return resolve(explicit);
  let dir = dirname(resolve(file));
  for (;;) {
    const candidate = join(dir, ".creative-lint", "latest.json");
    if (existsSync(candidate)) return candidate;
    const up = dirname(dir);
    if (up === dir) return undefined;
    dir = up;
  }
}

function readLatest(path: string): Latest | undefined {
  let mtime: number;
  try { mtime = statSync(path).mtimeMs; } catch { return undefined; }
  const hit = cache.get(path);
  if (hit && hit.mtime === mtime) return hit.data;
  let data: Latest | undefined;
  try {
    const raw: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (typeof raw === "object" && raw !== null && "status" in raw && "snapshotAt" in raw) data = raw as Latest;
  } catch { data = undefined; }
  cache.set(path, { mtime, data });
  return data;
}

const norm = (p: string) => (process.platform === "win32" ? resolve(p).toLowerCase() : resolve(p));

function frameRule(severity: "error" | "warning"): Rule.RuleModule {
  return {
    meta: {
      type: "problem",
      docs: { description: `Show creative-lint watch frame ${severity}s on the source lines that produced them.` },
      schema: [{ type: "object", properties: { path: { type: "string" } }, additionalProperties: false }],
      messages: { frame: "{{text}}" },
    },
    create(context) {
      const file = context.filename;
      const opts = (context.options[0] ?? {}) as { path?: string };
      return {
        Program() {
          const latestPath = findLatest(file, opts.path);
          if (!latestPath) return;
          const latest = readLatest(latestPath);
          if (!latest || latest.status !== "complete" || !Array.isArray(latest.findings)) return;
          try {
            if (statSync(file).mtimeMs > latest.snapshotAt) return; // saved after the check: lines may have moved
          } catch { return; } // unsaved new file
          const me = norm(file);
          const lines = context.sourceCode.lines.length;
          const seen = new Set<string>();
          for (const f of latest.findings) {
            if (f.severity !== severity) continue;
            const where = f.frames ? ` (frames ${f.frames[0]}-${f.frames[1]}${f.composition ? `, ${f.composition}` : ""})` : "";
            const base = `[frame ${f.rule}] ${f.message}${where}${f.hint ? ` Fix: ${f.hint}` : ""}`;
            const targets: [Loc, string][] = [];
            if (f.source) targets.push([f.source, base]);
            for (const a of f.animationSources ?? []) targets.push([a, `${base} (animation feeding this element)`]);
            for (const [loc, text] of targets) {
              if (norm(loc.file) !== me || loc.line < 1 || loc.line > lines) continue;
              const key = `${loc.line}:${loc.column}:${f.rule}:${f.message}`;
              if (seen.has(key)) continue;
              seen.add(key);
              context.report({ loc: { line: loc.line, column: Math.max(0, loc.column - 1) }, messageId: "frame", data: { text } });
            }
          }
        },
      };
    },
  };
}

export const frameErrors = frameRule("error");
export const frameWarnings = frameRule("warning");
