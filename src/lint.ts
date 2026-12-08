/**
 * `creative-lint lint <file|dir>...`: the code rules on source files, printed for a person or an agent.
 * The same rules the `hook` command runs after an agent edit, without the hook's JSON envelope.
 */
import { readdirSync, statSync } from "node:fs";
import { extname, join, relative, resolve } from "node:path";
import { lintFile, type HookResult } from "./hook.js";

const SOURCE = new Set([".ts", ".tsx", ".js", ".jsx", ".mts", ".mjs"]);
const SKIP_DIRS = new Set(["node_modules", "dist", "build", "out"]);

/** Source files under the given paths; directories are walked, skipping build output and dot folders. */
export function sourceFiles(paths: string[]): string[] {
  const out: string[] = [];
  const walk = (p: string): void => {
    const st = statSync(p);
    if (st.isFile()) {
      if (SOURCE.has(extname(p)) && !p.endsWith(".d.ts")) out.push(p);
      return;
    }
    for (const name of readdirSync(p)) {
      if (name.startsWith(".") || SKIP_DIRS.has(name)) continue;
      walk(join(p, name));
    }
  };
  for (const p of paths) walk(resolve(p));
  return out;
}

export async function runLint(argv: string[]): Promise<number> {
  const asJson = argv.includes("--json");
  const paths = argv.filter((a) => !a.startsWith("--"));
  if (paths.length === 0) {
    console.error("usage: creative-lint lint <file|dir>... [--json]");
    return 2;
  }
  let files: string[];
  try {
    files = sourceFiles(paths);
  } catch (e) {
    console.error(`creative-lint: ${(e as Error).message}`);
    return 2;
  }
  const results: HookResult[] = [];
  for (const f of files) results.push(await lintFile(f));
  const problems = results.flatMap((r) => r.problems.map((p) => ({ file: (relative(process.cwd(), r.file!) || r.file!).split("\\").join("/"), ...p })));
  const errors = problems.filter((p) => p.severity === "error").length;
  if (asJson) {
    process.stdout.write(JSON.stringify({ files: files.length, problems }, null, 2) + "\n");
  } else {
    for (const p of problems) console.log(`${p.file}:${p.line}:${p.column} ${p.severity} [${p.rule}] ${p.message}`);
    console.log(`${problems.length ? "\n" : ""}${files.length} file(s), ${problems.length} problem(s): ${errors} error(s), ${problems.length - errors} warning(s)`);
  }
  return errors > 0 ? 1 : 0;
}
