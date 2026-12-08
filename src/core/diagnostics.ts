import type { SourceLocation } from "./ir.js";

export function formatLocation(source: SourceLocation): string {
  return `${source.file}:${source.line}:${source.column}`;
}

export function formatFrameFinding(f: {
  rule: string; severity: string; message: string; source?: SourceLocation;
  animationSources?: SourceLocation[]; composition?: string; frames?: [number, number]; seconds?: [number, number]; hint?: string;
}): string {
  const prefix = f.source ? `${formatLocation(f.source)} ` : "";
  const range = f.seconds && f.frames ? `t=${f.seconds[0]}-${f.seconds[1]}s (frames ${f.frames[0]}-${f.frames[1]}): ` : f.frames ? `frames ${f.frames[0]}-${f.frames[1]}: ` : "";
  const related = f.animationSources?.length ? ` Related animation expressions: ${f.animationSources.map(formatLocation).join(", ")}.` : "";
  return `${prefix}${f.severity} [${f.rule}] ${f.composition ? `${f.composition} ` : ""}${range}${f.message}${related}${f.hint ? ` Fix: ${f.hint}` : ""}`;
}

export function isSourceLocation(value: unknown): value is SourceLocation {
  return typeof value === "object" && value !== null && "file" in value && typeof value.file === "string" &&
    "line" in value && typeof value.line === "number" && Number.isInteger(value.line) && value.line > 0 &&
    "column" in value && typeof value.column === "number" && Number.isInteger(value.column) && value.column > 0;
}
