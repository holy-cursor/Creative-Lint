/**
 * Static index of a HyperFrames project's HTML: where each element id is written, which composition
 * each file declares, and where each GSAP call (`tl.to("#id", {...})`) sits, so frame findings can point
 * at file:line. Reads files only; nothing is written.
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import type { SourceLocation } from "../../core/ir.js";

export interface TweenCall {
  /** Selector string as written, e.g. "#title" or ".card". */
  selector: string;
  method: "to" | "from" | "fromTo" | "set";
  /** Property names written in the vars object(s), loosely parsed. */
  props: string[];
  /** Literal position argument (seconds in the timeline), when written as a number. */
  at?: number;
  source: SourceLocation;
}

export interface HtmlFileInfo {
  file: string;
  /** First data-composition-id declared in the file. */
  composition?: string;
  ids: Map<string, SourceLocation>;
  /** class name -> every tag that carries it. */
  classes: Map<string, SourceLocation[]>;
  calls: TweenCall[];
  /** Project-relative paths this file references (src/href/url()), for watch scene selection. */
  references: Set<string>;
}

export interface HtmlIndex {
  files: Map<string, HtmlFileInfo>;
  /** composition id -> file that declares it. */
  compositionFile: Map<string, string>;
}

const SKIP_DIRS = /^(node_modules|\.git|\.creative-lint|dist|build|out|renders|\.hyperframes)$/;

export function listHtmlFiles(projectDir: string): string[] {
  const out: string[] = [];
  const walk = (dir: string, depth: number) => {
    if (depth > 6) return;
    let entries: string[] = [];
    try { entries = readdirSync(dir); } catch { return; }
    for (const name of entries) {
      const p = join(dir, name);
      let st;
      try { st = statSync(p); } catch { continue; }
      if (st.isDirectory()) { if (!SKIP_DIRS.test(name)) walk(p, depth + 1); }
      else if (/\.html?$/i.test(name)) out.push(resolve(p));
    }
  };
  walk(resolve(projectDir), 0);
  return out;
}

/** 1-based line/column of an offset. */
function locator(text: string): (offset: number) => { line: number; column: number } {
  const starts = [0];
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) starts.push(i + 1);
  return (offset) => {
    let lo = 0, hi = starts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (starts[mid]! <= offset) lo = mid; else hi = mid - 1;
    }
    return { line: lo + 1, column: offset - starts[lo]! + 1 };
  };
}

/** Text of a call's argument list starting at the "(" at `open`, bracket-matched, strings skipped. */
function argText(text: string, open: number): string {
  let depth = 0;
  for (let i = open; i < text.length && i < open + 4000; i++) {
    const c = text[i]!;
    if (c === '"' || c === "'" || c === "`") {
      const q = c;
      for (i++; i < text.length && text[i] !== q; i++) if (text[i] === "\\") i++;
      continue;
    }
    if (c === "(" || c === "{" || c === "[") depth++;
    else if (c === ")" || c === "}" || c === "]") { depth--; if (depth === 0) return text.slice(open + 1, i); }
  }
  return text.slice(open + 1, open + 400);
}

/** Split an argument list at top-level commas. */
function topLevelArgs(args: string): string[] {
  const out: string[] = [];
  let depth = 0, start = 0;
  for (let i = 0; i < args.length; i++) {
    const c = args[i]!;
    if (c === '"' || c === "'" || c === "`") { const q = c; for (i++; i < args.length && args[i] !== q; i++) if (args[i] === "\\") i++; continue; }
    if (c === "(" || c === "{" || c === "[") depth++;
    else if (c === ")" || c === "}" || c === "]") depth--;
    else if (c === "," && depth === 0) { out.push(args.slice(start, i).trim()); start = i + 1; }
  }
  out.push(args.slice(start).trim());
  return out.filter((a) => a.length > 0);
}

const NOT_PROPS = new Set(["duration", "ease", "delay", "stagger", "repeat", "yoyo", "repeatDelay", "onUpdate", "onComplete", "onStart",
  "overwrite", "immediateRender", "paused", "id", "each", "from", "amount", "grid", "axis", "keyframes", "startAt", "runBackwards", "lazy", "inherit"]);

export function indexHtmlFile(file: string, projectDir: string): HtmlFileInfo {
  const text = readFileSync(file, "utf8");
  const at = locator(text);
  const rel = relative(projectDir, file).replace(/\\/g, "/");
  const loc = (offset: number): SourceLocation => ({ file, ...at(offset) });
  const info: HtmlFileInfo = { file, ids: new Map(), classes: new Map(), calls: [], references: new Set() };
  const comp = /\bdata-composition-id\s*=\s*["']([^"']+)["']/.exec(text);
  if (comp) info.composition = comp[1]!;
  // Element ids: the tag that carries id="..." (first occurrence wins).
  const tag = /<([a-zA-Z][\w:-]*)\b[^<>]*?\sid\s*=\s*["']([^"']+)["']/g;
  for (let m; (m = tag.exec(text)); ) if (!info.ids.has(m[2]!)) info.ids.set(m[2]!, loc(m.index));
  const cls = /<([a-zA-Z][\w:-]*)\b[^<>]*?\sclass\s*=\s*["']([^"']+)["']/g;
  for (let m; (m = cls.exec(text)); ) for (const name of m[2]!.split(/\s+/).filter(Boolean)) {
    info.classes.set(name, [...(info.classes.get(name) ?? []), loc(m.index)]);
  }
  // Names bound to a selector in this file: `const ring = ".ring"`, `{ tl: ".logo-tl" }`,
  // `const card = root.querySelector(".card")`. Last binding of a name wins.
  const bound = new Map<string, string>();
  const looksLikeSelector = (s: string) => /^[.#[]|^[a-z][\w-]*(?:[.#[\s>]|$)/i.test(s.trim()) && !/^(?:power|expo|sine|back|elastic|bounce|circ|quad|cubic|quart|quint|none|linear)\b/i.test(s.trim());
  for (const m of text.matchAll(/([A-Za-z_$][\w$]*)\s*[:=]\s*(?:[\w$.]*\.(?:querySelector|querySelectorAll)\s*\(\s*|gsap\.utils\.toArray\s*\(\s*)?(["'`])((?:(?!\2)[^\\$\n])+)\2/g)) {
    if (looksLikeSelector(m[3]!)) bound.set(m[1]!, m[3]!.trim());
  }
  // GSAP calls: tl.to("#a", ...), gsap.fromTo('.b', ...), tl.to(card, ...), tl.set(pieces.tl, ...).
  const call = /\.(fromTo|from|to|set)\s*\(\s*(?:(["'`])((?:(?!\2)[^\\$\n])+)\2|([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*)\s*,)/g;
  for (let m; (m = call.exec(text)); ) {
    const selector = m[3] ?? bound.get(m[4]!.split(".").pop()!);
    if (!selector) continue;
    const open = text.indexOf("(", m.index);
    const args = argText(text, open);
    const props = new Set<string>();
    for (const k of args.matchAll(/[{,]\s*["']?([A-Za-z_$][\w$]*)["']?\s*:/g)) if (!NOT_PROPS.has(k[1]!)) props.add(k[1]!);
    const entry: TweenCall = { selector: selector.trim(), method: m[1] as TweenCall["method"], props: [...props], source: loc(m.index + 1) };
    const parts = topLevelArgs(args);
    const objects = m[1] === "fromTo" ? 3 : 2;
    const last = parts.length > objects ? parts[parts.length - 1]! : "";
    if (/^\d+(?:\.\d+)?$/.test(last)) entry.at = Number(last);
    info.calls.push(entry);
  }
  for (const m of text.matchAll(/(?:src|href|data-composition-src)\s*=\s*["']([^"'#?]+)["']|url\(\s*["']?([^"')#?]+)["']?\s*\)/g)) {
    const ref = (m[1] ?? m[2] ?? "").trim();
    if (!ref || /^(?:https?:|data:|blob:|\/\/)/.test(ref)) continue;
    info.references.add(ref.replace(/^\.\//, "").replace(/^\//, ""));
  }
  info.references.delete(rel);
  return info;
}

export function buildHtmlIndex(projectDir: string): HtmlIndex {
  const dir = resolve(projectDir);
  const files = new Map<string, HtmlFileInfo>();
  const compositionFile = new Map<string, string>();
  for (const f of listHtmlFiles(dir)) {
    const info = indexHtmlFile(f, dir);
    files.set(f, info);
    if (info.composition && !compositionFile.has(info.composition)) compositionFile.set(info.composition, f);
  }
  return { files, compositionFile };
}

/** Is this a HyperFrames project? index.html at the root declaring a composition. */
export function isHyperframesProject(projectDir: string): boolean {
  const index = join(resolve(projectDir), "index.html");
  if (!existsSync(index)) return false;
  try { return /\bdata-composition-id\s*=/.test(readFileSync(index, "utf8")); } catch { return false; }
}
