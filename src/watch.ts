/**
 * Watch mode: keep one warm probe session, rebuild on every save under src/, re-check the frames,
 * print what is new and what got fixed, and write the latest findings to a JSON file that the agent
 * hook can attach to its feedback.
 */
import { existsSync, statSync, watch as fsWatch } from "node:fs";
import { mkdir, writeFile, rename } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import type { Finding } from "./core/ir.js";
import { runRules } from "./core/rules.js";
import { formatFrameFinding } from "./core/diagnostics.js";
import { bundleProject, ProbeSession, sweepStaleBundles, type ProbeRange } from "./adapters/remotion/probe.js";
import { affectedCompositions, buildSceneIndex, type SceneIndex } from "./project.js";
import { HyperframesSession, type HfComposition } from "./adapters/hyperframes/probe.js";
import { buildHtmlIndex, isHyperframesProject } from "./adapters/hyperframes/source-map.js";
import type { Framework } from "./core/ir.js";

export interface WatchOptions {
  projectDir: string;
  composition?: string;
  from?: number;
  to?: number;
  entryPoint?: string;
  /** Where to write the latest findings (read by `creative-lint hook --runtime`). */
  out: string;
  signal?: AbortSignal;
}

export type LatestFindings = {
  projectDir: string;
  /** Which adapter checked the project; selects the agent's fix instructions. */
  framework?: Framework;
  composition: string;
  /** ms since epoch when the code snapshot was taken (save time). */
  snapshotAt: number;
  checkedCompositions?: string[];
  changedFiles?: string[];
} & (
  | { status: "checking" }
  | { status: "complete"; finishedAt: number; findings: Finding[] }
  | { status: "error"; finishedAt: number; error: string }
);

const key = (f: Finding) => `${f.composition ?? ""}|${f.rule}|${f.element ?? ""}|${f.frames?.join("-") ?? ""}|${f.message}`;

export async function runWatch(o: WatchOptions): Promise<void> {
  const log = (m: string) => console.error(`[creative-lint watch] ${m}`);
  const projectDir = resolve(o.projectDir);
  const swept = isHyperframesProject(projectDir) ? 0 : sweepStaleBundles();
  if (swept) log(`removed ${swept} temp bundle(s) left by earlier creative-lint runs`);
  const bundleOpts = { projectDir, composition: o.composition ?? "automatic", ...(o.entryPoint ? { entryPoint: o.entryPoint } : {}) };
  let session: ProbeSession | undefined;
  let index: SceneIndex | undefined;
  let cached = new Map<string, Finding[]>();
  const changedFiles = new Set<string>();

  let previous = new Map<string, Finding>();
  let running = false;
  let pending = true;
  let revision = 0;
  let stopping = false;
  let active: Promise<void> = Promise.resolve();
  let timer: NodeJS.Timeout | undefined;
  const publish = async (latest: LatestFindings) => {
    await mkdir(dirname(o.out), { recursive: true });
    const temp = `${o.out}.${process.pid}.tmp`;
    await writeFile(temp, JSON.stringify(latest, null, 2));
    await rename(temp, o.out);
  };

  const hyperframes = isHyperframesProject(projectDir);
  let hf: HyperframesSession | undefined;

  const report = (findings: Finding[], selected: string[], buildMs: number, framesMs: number) => {
    const now = new Map(findings.map((f) => [key(f), f]));
    const added = findings.filter((f) => !previous.has(key(f)));
    const fixed = [...previous.entries()].filter(([k]) => !now.has(k)).map(([, f]) => f);
    previous = now;
    const errors = findings.filter((f) => f.severity === "error").length;
    console.log(
      `\n${new Date().toLocaleTimeString()}  checked ${selected.join(", ") || "no affected compositions"}  ` +
        `build ${(buildMs / 1000).toFixed(1)}s + frames ${(framesMs / 1000).toFixed(1)}s  ` +
        `-> ${findings.length} finding(s), ${errors} error(s)`,
    );
    for (const f of added) console.log(`  + ${formatFrameFinding(f)}`);
    for (const f of fixed) console.log(`  - fixed   ${f.rule}  ${f.message}`);
    if (!added.length && !fixed.length && findings.length) console.log("  (no change)");
  };

  /**
   * HyperFrames: one warm page; a save recompiles. Scenes are the compositions mounted from index.html.
   * A scene file re-checks that scene, an asset re-checks the scenes that reference it, and index.html or any
   * file no scene references re-checks every scene plus the clips that live directly in the root.
   */
  const hyperframesCycle = async (changed: string[], stale: () => boolean) => {
    const t0 = Date.now();
    if (hf) await hf.refresh();
    else hf = await HyperframesSession.open(projectDir, log);
    const comps = await hf.compositions();
    const t1 = Date.now();
    const root = comps.find((c) => c.root)!;
    const ids = comps.map((c) => c.id);
    if (o.composition && !ids.includes(o.composition)) throw new Error(`Composition "${o.composition}" not found. Available: ${ids.join(", ")}`);
    const selected = o.composition ? [o.composition] : selectHyperframes(comps, root, changed, cached.size === 0);
    const nextCache = new Map([...cached].filter(([id]) => ids.includes(id)));
    for (const id of selected) {
      const range: Parameters<HyperframesSession["probe"]>[0] = { composition: id };
      if (id === root.id && !o.composition) range.ownOnly = true;
      if (o.from !== undefined) range.from = o.from;
      if (o.to !== undefined) range.to = o.to;
      const tl = await hf.probe(range);
      nextCache.set(id, runRules(tl).map((f) => ({ ...f, composition: id })));
      if (stale()) return undefined;
    }
    cached = nextCache;
    return { selected, findings: [...nextCache.values()].flat(), buildMs: t1 - t0, framesMs: Date.now() - t1 };
  };

  const selectHyperframes = (comps: HfComposition[], root: HfComposition, changed: string[], first: boolean): string[] => {
    const all = comps.map((c) => c.id);
    if (first || changed.length === 0) return all;
    const norm = (f: string) => (process.platform === "win32" ? resolve(f).toLowerCase() : resolve(f));
    const html = buildHtmlIndex(projectDir);
    const fileOf = (c: HfComposition) => (c.file ? resolve(projectDir, c.file) : html.compositionFile.get(c.id));
    const picked = new Set<string>();
    const allRefs = [...html.files.values()].flatMap((f) => [...f.references]);
    for (const file of changed) {
      const key = norm(file);
      const relName = resolve(file).slice(projectDir.length + 1).replace(/\\/g, "/");
      // an editor's or sed's temp file that is already gone, and that nothing loads, cannot change the video
      // Windows also reports the folder that holds a changed file; the file's own event follows
      if (existsSync(file) && statSync(file).isDirectory()) continue;
      if (!existsSync(file) && !allRefs.includes(relName) && !comps.some((c) => fileOf(c) && norm(fileOf(c)!) === key)) continue;
      if (key === norm(join(projectDir, "index.html"))) return all;
      const owners = comps.filter((c) => !c.root && fileOf(c) && norm(fileOf(c)!) === key);
      if (owners.length) { for (const c of owners) picked.add(c.id); continue; }
      const rel = resolve(file).slice(projectDir.length + 1).replace(/\\/g, "/");
      const users = comps.filter((c) => !c.root && fileOf(c) && html.files.get(fileOf(c)!)?.references.has(rel));
      const rootFile = html.files.get(resolve(projectDir, "index.html"));
      if (rootFile?.references.has(rel) || users.length === 0) return all; // root uses it, or no proof any scene is unaffected
      for (const c of users) picked.add(c.id);
    }
    return all.filter((id) => picked.has(id) && id !== root.id);
  };

  const cycle = async () => {
    running = true;
    pending = false;
    const snapshotAt = Date.now();
    const startedRevision = revision;
    const changed = [...changedFiles];
    changedFiles.clear();
    let completed = false;
    const base = { projectDir, framework: (hyperframes ? "hyperframes" : "remotion") as Framework, composition: o.composition ?? "automatic", snapshotAt, changedFiles: changed };
    try {
      await publish({ ...base, status: "checking" });
      if (hyperframes) {
        const r = await hyperframesCycle(changed, () => stopping || revision !== startedRevision);
        if (!r) return;
        await publish({ ...base, checkedCompositions: r.selected, status: "complete", finishedAt: Date.now(), findings: r.findings });
        completed = true;
        report(r.findings, r.selected, r.buildMs, r.framesMs);
        return;
      }
      const t0 = Date.now();
      const bundle = await bundleProject(bundleOpts);
      if (session) session.setBundle(bundle);
      else session = await ProbeSession.open(projectDir, bundle, log);
      const t1 = Date.now();
      const compositions = await session.compositions();
      const ids = compositions.map((c) => c.id);
      if (o.composition && !ids.includes(o.composition)) throw new Error(`Composition "${o.composition}" not found`);
      const nextIndex = buildSceneIndex(projectDir, o.entryPoint);
      const forceAll = !index || changed.some((file) => file.startsWith(join(projectDir, "public")) || /(?:tsconfig.*\.json|package(?:-lock)?\.json|remotion\.config\.[cm]?[jt]s)$/.test(file));
      const selected = o.composition ? [o.composition] : forceAll ? ids : affectedCompositions(ids, changed, nextIndex, index);
      const nextCache = new Map([...cached].filter(([id]) => ids.includes(id)));
      for (const id of selected) {
        const range: ProbeRange = { composition: id };
        if (o.from !== undefined) range.from = o.from;
        if (o.to !== undefined) range.to = o.to;
        const tl = await session.probe(range);
        nextCache.set(id, runRules(tl).map((f) => ({ ...f, composition: id })));
        if (stopping || revision !== startedRevision) return;
      }
      if (stopping || revision !== startedRevision) return;
      const findings = [...nextCache.values()].flat();
      const t2 = Date.now();
      index = nextIndex;
      cached = nextCache;
      await publish({ ...base, checkedCompositions: selected, status: "complete", finishedAt: Date.now(), findings });
      completed = true;
      report(findings, selected, t1 - t0, t2 - t1);
    } catch (e) {
      const error = e instanceof Error ? e.message : String(e);
      if (!stopping && revision === startedRevision) {
        await publish({ ...base, status: "error", finishedAt: Date.now(), error });
        console.log(`\n${new Date().toLocaleTimeString()}  check failed: ${error}`);
      }
    } finally {
      if (!completed || revision !== startedRevision) for (const file of changed) changedFiles.add(file);
      running = false;
    }
  };
  const start = () => {
    if (running || stopping || !pending) return;
    active = (async () => {
      do { await cycle(); } while (pending && !stopping);
    })();
    void active.catch((e: unknown) => log(`could not write watch results: ${String(e)}`));
  };
  // Register before the first build, so saves during startup are not lost.
  const watcher = fsWatch(projectDir, { recursive: true }, (_ev, file) => {
    if (!file || /(^|[\\/])(node_modules|\.git|\.creative-lint|\.hyperframes|dist|build|out|renders)([\\/]|$)/.test(String(file))) return;
    if (resolve(projectDir, String(file)) === resolve(o.out) || String(file).endsWith(".tmp")) return;
    changedFiles.add(resolve(projectDir, String(file)));
    revision++;
    pending = true;
    clearTimeout(timer);
    timer = setTimeout(start, 300);
  });
  let finish: () => void = () => {};
  const stopped = new Promise<void>((done) => { finish = done; });
  const stop = () => { stopping = true; clearTimeout(timer); watcher.close(); finish(); };
  watcher.on("error", (e) => { log(`file watcher failed: ${e.message}`); stop(); });
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  o.signal?.addEventListener("abort", stop, { once: true });
  log(`watching ${projectDir} (${o.composition ?? "automatic composition selection"}; Ctrl+C to stop)`);
  if (o.signal?.aborted) stop();
  else start();
  try { await stopped; await active; }
  finally {
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
    o.signal?.removeEventListener("abort", stop);
    await session?.close();
    await hf?.close();
  }
}
