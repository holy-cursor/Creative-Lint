import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildSceneIndex, affectedCompositions } from "../project.js";
import { instrumentSource } from "../adapters/remotion/instrument.js";
import { runRules } from "../core/rules.js";
import { timeline, track } from "./helpers.js";

async function fixture(fn: (dir: string, put: (name: string, text: string) => Promise<void>) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), "creative-lint-project-"));
  await mkdir(join(dir, "src"));
  const put = (name: string, text: string) => writeFile(join(dir, "src", name), text);
  try {
    await put("index.tsx", `import {Composition as C} from 'remotion'; import {A} from './A'; import {B} from './B'; export const Root = () => <><C id="A" component={A}/><C id="B" component={B}/></>;`);
    await put("A.tsx", `import {x} from './shared'; export const A = () => <div>{x}</div>;`);
    await put("B.tsx", `import {x} from './shared'; export const B = () => <div>{x}</div>;`);
    await put("shared.ts", "export const x = 1;");
    await fn(dir, put);
  } finally { await rm(dir, { recursive: true, force: true }); }
}

test("automatic selection isolates scene edits and expands shared edits", async () => fixture(async (dir) => {
  const index = buildSceneIndex(dir);
  assert.deepEqual(affectedCompositions(["A", "B"], [join(dir, "src/A.tsx")], index), ["A"]);
  assert.deepEqual(affectedCompositions(["A", "B"], [join(dir, "src/shared.ts")], index), ["A", "B"]);
  assert.deepEqual(affectedCompositions(["A", "B"], [index.entry], index), ["A", "B"]);
  assert.deepEqual(affectedCompositions(["A", "B"], [join(dir, "src/unused.ts")], index), []);
}));

test("previous dependencies and unknown runtime compositions cannot be silently skipped", async () => fixture(async (dir, put) => {
  const previous = buildSceneIndex(dir);
  await put("A.tsx", "export const A = () => <div/>;");
  const index = buildSceneIndex(dir);
  assert.deepEqual(affectedCompositions(["A", "B", "Dynamic"], [join(dir, "src/shared.ts")], index, previous), ["A", "B", "Dynamic"]);
  await put("A.tsx", "const path = './optional'; export const A = () => import(path);");
  assert.deepEqual(affectedCompositions(["A", "B"], [join(dir, "src/unused.ts")], buildSceneIndex(dir)), ["A", "B"]);
}));

test("bootstrap effects and indirect registration constants invalidate their compositions", async () => fixture(async (dir, put) => {
  await put("Root.tsx", `import {Composition} from 'remotion'; import {A} from './A'; import {FPS} from './settings'; const rate=FPS; export const Root=()=> <Composition id="A" component={A} fps={rate}/>;`);
  await put("index.tsx", "import './initialize'; export {Root} from './Root';");
  await put("initialize.ts", "export const initialized=true;");
  await put("settings.ts", "export const FPS=30;");
  const index=buildSceneIndex(dir);
  assert.deepEqual(affectedCompositions(["A"], [join(dir,"src/initialize.ts")], index), ["A"]);
  assert.deepEqual(affectedCompositions(["A"], [join(dir,"src/settings.ts")], index), ["A"]);
}));

test("probe instrumentation preserves JSX lines and links referenced animation expressions", async () => fixture(async (dir) => {
  const text = `import {interpolate} from 'remotion';\nexport const Scene = () => {\n const x = interpolate(frame, [0, 10], [0, 100]);\n const unused = interpolate(frame, [0, 10], [5, 6]);\n return <div style={{left:x}}>Text</div>;\n};`;
  const transformed = instrumentSource(text, join(dir, "src/Scene.tsx"), dir);
  const encoded = transformed.match(/data-creative-lint-source=\{("(?:\\.|[^"\\])*")\}/)?.[1];
  assert.ok(encoded);
  const metadata = JSON.parse(JSON.parse(encoded));
  assert.equal(metadata.source.line, 5);
  assert.deepEqual(metadata.animationSources.map((s: {line: number}) => s.line), [3]);
  assert.equal(transformed.split("\n").length, text.split("\n").length);
}));

test("instrumentation traces an imported motion helper and handles local shadowing", async () => fixture(async (dir, put) => {
  await put("motion.ts", "export const motion = () => interpolate(frame, [0, 10], [0, 100]);");
  const text = `import {motion} from './motion'; const x = interpolate(f,[0,1],[0,1]); export const Scene=()=>{ const x=motion(); return <div style={{left:x}}/>; };`;
  const transformed = instrumentSource(text, join(dir, "src/Scene.tsx"), dir);
  assert.ok(transformed.includes("motion.ts"));
}));

test("frame findings retain the measured element's source and related animation", () => {
  const source = { file: "Scene.tsx", line: 10, column: 3 };
  const animationSources = [{ file: "Scene.tsx", line: 7, column: 9 }];
  const t = track("card", 60, () => ({ x: -50, y: 200 }), { source, animationSources });
  const finding = runRules(timeline([t]), {}, ["off-canvas-at-rest"])[0];
  assert.deepEqual(finding?.source, source);
  assert.deepEqual(finding?.animationSources, animationSources);
});
