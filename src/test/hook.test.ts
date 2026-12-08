import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, rm, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawn } from "node:child_process";
import { lintFile } from "../hook.js";

const cli = resolve("dist/cli.js");
async function fixture(fn: (dir: string) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), "creative-lint-hook-"));
  try { await fn(dir); } finally { await rm(dir, { recursive: true, force: true }); }
}
async function hook(args: string[], event?: unknown) {
  const child = spawn(process.execPath, [cli, "hook", ...args], { stdio: ["pipe", "pipe", "pipe"] });
  let out = "", err = "";
  child.stdout.on("data", (c) => { out += c; });
  child.stderr.on("data", (c) => { err += c; });
  child.stdin.end(event === undefined ? "" : JSON.stringify(event));
  const code = await new Promise<number | null>((done, reject) => {
    child.on("error", reject); child.on("close", done);
  });
  return { out, err, code };
}

test("hook lints a file outside the launch directory", async () => fixture(async (dir) => {
  const file = join(dir, "motion.tsx");
  await writeFile(file, "import {spring} from 'remotion'; spring({frame: 0, fps: 30});");
  assert.ok((await lintFile(file)).problems.some((p) => p.rule === "creative-lint/no-hardcoded-fps"));
}));

const FPS = "import {spring} from 'remotion'; spring({frame: 0, fps: 30});";
const WAYPOINT = "import {interpolate, Easing} from 'remotion';\nexport const y = (frame: number) => interpolate(frame, [0, 10, 20], [0, 1, 2], { easing: Easing.inOut(Easing.cubic), extrapolateLeft: 'clamp', extrapolateRight: 'clamp' });\n";

test("Claude Code Write event: block feedback with resolve instructions", async () => fixture(async (dir) => {
  const file = join(dir, "motion.tsx");
  await writeFile(file, FPS);
  const result = await hook([], { cwd: dir, tool_name: "Write", tool_input: { file_path: file } });
  const out = JSON.parse(result.out);
  assert.equal(out.decision, "block");
  assert.match(out.reason, /no-hardcoded-fps/);
  assert.match(out.reason, /warnings included/);
}));

test("Codex apply_patch: lints every file named in the patch, relative to cwd", async () => fixture(async (dir) => {
  await writeFile(join(dir, "a.tsx"), FPS);
  await writeFile(join(dir, "b.ts"), WAYPOINT);
  const command = "*** Begin Patch\n*** Update File: a.tsx\n@@\n-x\n+y\n*** Add File: b.ts\n+z\n*** End Patch";
  const result = await hook([], { cwd: dir, hook_event_name: "PostToolUse", tool_name: "apply_patch", tool_input: { command } });
  const reason = JSON.parse(result.out).reason as string;
  assert.match(reason, /a\.tsx:1:\d+ .*no-hardcoded-fps/);
  assert.match(reason, /b\.ts:2:\d+ warning \[creative-lint\/eased-waypoint-stop\]/);
}));

test("Hermes patch (V4A) and write_file args are both understood", async () => fixture(async (dir) => {
  await writeFile(join(dir, "c.ts"), WAYPOINT);
  const patched = await hook([], { cwd: dir, tool_name: "patch", tool_input: { mode: "patch", patch: "*** Begin Patch\n*** Update File: c.ts\n*** End Patch" } });
  assert.match(JSON.parse(patched.out).reason, /eased-waypoint-stop/);
  const written = await hook([], { cwd: dir, tool_name: "write_file", tool_input: { path: "c.ts", content: "" } });
  assert.match(JSON.parse(written.out).reason, /eased-waypoint-stop/);
}));

test("a warning marked intended with the suggested comment is quiet", async () => fixture(async (dir) => {
  const file = join(dir, "d.ts");
  await writeFile(file, WAYPOINT.replace("export const", "// eslint-disable-next-line creative-lint/eased-waypoint-stop -- intended: two-beat settle\nexport const"));
  const result = await hook([file]);
  assert.equal(result.out, "");
}));

test("runtime findings from compositions not re-checked are counted, not repeated", async () => fixture(async (dir) => {
  const file = join(dir, "e.ts"), latest = join(dir, "latest.json");
  await writeFile(file, "export const x = 1;");
  await writeFile(latest, JSON.stringify({ status: "complete", composition: "automatic", checkedCompositions: ["B"], snapshotAt: Date.now() + 100,
    findings: [{ rule: "linear-motion", severity: "warning", message: "fresh one", composition: "B" }, { rule: "linear-motion", severity: "warning", message: "old one", composition: "A" }] }));
  const reason = JSON.parse((await hook([file, "--runtime", latest, "--wait", "0"])).out).reason as string;
  assert.match(reason, /Frame check of B /);
  assert.match(reason, /fresh one/);
  assert.doesNotMatch(reason, /old one|automatic/);
  assert.match(reason, /1 earlier finding/);
}));

test("CSS edits still receive runtime findings", async () => fixture(async (dir) => {
  const file = join(dir, "style.css"), latest = join(dir, "latest.json");
  await writeFile(file, "div {left: -100px}");
  await writeFile(latest, JSON.stringify({ status: "complete", projectDir: dir, composition: "Demo", snapshotAt: Date.now() + 100, finishedAt: Date.now() + 200,
    findings: [{ rule: "off-canvas-at-rest", severity: "error", message: "card outside" }] }));
  const result = await hook([file, "--runtime", latest, "--wait", "0"]);
  assert.match(JSON.parse(result.out).reason, /card outside/);
}));

test("stale runtime results are not accepted as a clean check", async () => fixture(async (dir) => {
  const file = join(dir, "motion.ts"), latest = join(dir, "latest.json");
  await writeFile(file, "import {spring} from 'remotion';");
  const now = Date.now();
  await utimes(file, new Date(now), new Date(now));
  await writeFile(latest, JSON.stringify({ status: "complete", projectDir: dir, composition: "Demo", snapshotAt: now - 500, finishedAt: now - 100, findings: [] }));
  const result = await hook([file, "--runtime", latest, "--wait", "0"]);
  assert.match(JSON.parse(result.out).reason, /not checked|not completed/i);
}));

test("failed runtime checks are reported rather than silently treated as clean", async () => fixture(async (dir) => {
  const file = join(dir, "motion.ts"), latest = join(dir, "latest.json");
  await writeFile(file, "import {spring} from 'remotion';");
  await writeFile(latest, JSON.stringify({ status: "error", projectDir: dir, composition: "Demo", snapshotAt: Date.now() + 100, finishedAt: Date.now() + 200, error: "bundle failed" }));
  const result = await hook([file, "--runtime", latest, "--wait", "0"]);
  assert.match(JSON.parse(result.out).reason, /bundle failed/);
}));

test("code rules resolve constants imported from another file", async () => fixture(async (dir) => {
  await writeFile(join(dir, "timing.ts"), "import { BASE } from './base';\nexport const SPLIT_END = BASE + 20;\nexport const COVER_START = 80;\n");
  await writeFile(join(dir, "base.ts"), "export const BASE = 60;\n");
  const file = join(dir, "scene.tsx");
  await writeFile(file, "import { interpolate } from 'remotion';\nimport { SPLIT_END, COVER_START } from './timing';\nexport const v = (frame: number) => interpolate(frame, [SPLIT_END, COVER_START], [0, 1], { extrapolateLeft: 'clamp', extrapolateRight: 'clamp' });\n");
  const problems = (await lintFile(file)).problems;
  assert.ok(problems.some((p) => p.rule === "creative-lint/interpolate-strictly-increasing"), JSON.stringify(problems));
  // unresolvable package import stays unknown: no claim
  const pkg = join(dir, "pkg.tsx");
  await writeFile(pkg, "import { interpolate } from 'remotion';\nimport { A, B } from 'timing-lib';\nexport const v = (frame: number) => interpolate(frame, [A, B], [0, 1], { extrapolateLeft: 'clamp', extrapolateRight: 'clamp' });\n");
  assert.ok(!(await lintFile(pkg)).problems.some((p) => p.rule === "creative-lint/interpolate-strictly-increasing"));
}));

test("editor config underlines frame findings on their source lines, only when current", async () => fixture(async (dir) => {
  const { ESLint } = await import("eslint");
  const tsParser = (await import("@typescript-eslint/parser")).default;
  const plugin = (await import("../eslint-plugin/index.js")).default;
  const file = join(dir, "Scene.tsx");
  await writeFile(file, "export const A = () => (\n  <div style={{}}>\n    <span />\n  </div>\n);\n");
  const latest = join(dir, ".creative-lint", "latest.json");
  const { mkdir } = await import("node:fs/promises");
  await mkdir(join(dir, ".creative-lint"));
  const write = (snapshotAt: number) => writeFile(latest, JSON.stringify({ status: "complete", snapshotAt, findings: [
    { rule: "off-canvas-at-rest", severity: "error", message: "card outside", frames: [3, 9], source: { file, line: 2, column: 3 } },
    { rule: "linear-motion", severity: "warning", message: "constant speed", source: { file, line: 3, column: 5 }, animationSources: [{ file, line: 2, column: 10 }] },
    { rule: "blank-frames", severity: "error", message: "elsewhere", source: { file: join(dir, "Other.tsx"), line: 1, column: 1 } },
  ] }));
  const lint = async () => {
    const eslint = new ESLint({ cwd: dir, overrideConfigFile: true, overrideConfig: [{ files: ["**/*.tsx"],
      languageOptions: { parser: tsParser, parserOptions: { ecmaFeatures: { jsx: true } } }, ...plugin.configs.editor }] });
    return (await eslint.lintFiles([file]))[0]!.messages.filter((m) => m.ruleId?.startsWith("creative-lint/frame"));
  };
  await write(Date.now() + 60_000);
  const msgs = await lint();
  assert.deepEqual(msgs.map((m) => [m.ruleId, m.line, m.severity]).sort(), [
    ["creative-lint/frame-errors", 2, 2], ["creative-lint/frame-warnings", 2, 1], ["creative-lint/frame-warnings", 3, 1]]);
  await write(Date.now() - 60_000); // check older than the last save: lines may have moved
  assert.equal((await lint()).length, 0);
}));

test("lint command: walks a folder, prints file:line findings, exits 1 on an error", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cl-lint-"));
  try {
    await writeFile(join(dir, "Bad.tsx"), `import { interpolate } from "remotion";\nexport const x = (f: number) => interpolate(f, [0, 30, 20], [0, 1, 1]);\n`);
    await writeFile(join(dir, "notes.md"), "not source");
    const child = spawn(process.execPath, [cli, "lint", dir], { stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    child.stdout.on("data", (c) => { out += c; });
    const code = await new Promise<number | null>((ok) => child.on("close", ok));
    assert.equal(code, 1);
    assert.match(out, /Bad\.tsx:2:\d+ error \[creative-lint\/interpolate-strictly-increasing\]/);
    assert.match(out, /1 file\(s\), 1 problem\(s\): 1 error\(s\)/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
