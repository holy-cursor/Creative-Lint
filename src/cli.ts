#!/usr/bin/env node
/**
 * creative-lint CLI
 *   creative-lint probe <projectDir> --composition <id> [--from N] [--to N] [--out timeline.json] [--bundle dir]
 *   creative-lint check <timeline.json> [--json] [--rules a,b]
 *   creative-lint <projectDir> --composition <id> ...   (probe + check)
 *   creative-lint lint <file|dir>... [--json]            (code rules on source files)
 * Exit code: 1 if any error-severity finding, else 0.
 */
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import type { Finding, Timeline } from "./core/ir.js";
import { runRules } from "./core/rules.js";
import { formatFrameFinding } from "./core/diagnostics.js";

interface Args {
  cmd: "probe" | "check" | "run" | "compositions";
  target: string;
  flags: Record<string, string | true>;
}

function parse(argv: string[]): Args {
  const flags: Record<string, string | true> = {};
  const pos: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a.startsWith("--")) {
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith("--")) {
        flags[a.slice(2)] = next;
        i++;
      } else flags[a.slice(2)] = true;
    } else pos.push(a);
  }
  const first = pos[0];
  if (first === "probe" || first === "check" || first === "compositions") return { cmd: first, target: pos[1] ?? "", flags };
  return { cmd: "run", target: first ?? "", flags };
}

const USAGE = `usage:
  creative-lint compositions <projectDir> [--json]   (list composition ids for --composition)
  creative-lint lint <file|dir>... [--json]   (the 6 code rules on source files; run this and the frame probe)
  creative-lint <projectDir> --composition <id> [--from N] [--to N] [--out timeline.json] [--json] [--verbose]
    (HyperFrames projects: --composition is optional, default = the whole video; a scene id checks one scene)
  creative-lint probe <projectDir> --composition <id> --out timeline.json
  creative-lint check <timeline.json> [--json] [--rules off-canvas-at-rest,linear-motion]
  creative-lint watch <projectDir> [--composition <id>] [--from N] [--to N] [--out latest.json]
  creative-lint hook [file] [--runtime latest.json] [--wait 30] [--exit2]   (agent post-edit feedback: Claude Code, Codex, Hermes)`;

function num(v: string | true | undefined): number | undefined {
  return typeof v === "string" && v.trim() !== "" ? Number(v) : undefined;
}

function report(tl: Timeline, findings: Finding[], asJson: boolean): void {
  if (asJson) {
    process.stdout.write(JSON.stringify({ composition: tl.composition, fps: tl.fps, findings }, null, 2) + "\n");
    return;
  }
  const errors = findings.filter((f) => f.severity === "error").length;
  console.log(`\n${tl.composition}  ${tl.width}x${tl.height} @ ${tl.fps}fps  frames ${tl.frames[0]}-${tl.frames[tl.frames.length - 1]}  elements ${tl.elements.length}`);
  if (findings.length === 0) {
    console.log("no findings");
    return;
  }
  for (const f of findings) {
    console.log(formatFrameFinding(f));
  }
  console.log(`\n${findings.length} finding(s): ${errors} error(s), ${findings.length - errors} warning(s)`);
}

async function listCompositions(dir: string, hyperframes: boolean, entry: string | undefined, log: (m: string) => void) {
  if (hyperframes) {
    const { HyperframesSession } = await import("./adapters/hyperframes/probe.js");
    const session = await HyperframesSession.open(dir, log);
    try {
      return (await session.compositions()).map((c) => ({ id: c.id, width: Math.round(c.width), height: Math.round(c.height), fps: c.fps,
        durationInFrames: Math.max(1, Math.round((c.end - c.start) * c.fps)), root: c.root }));
    } finally {
      await session.close();
    }
  }
  const { listRemotionCompositions } = await import("./adapters/remotion/probe.js");
  const opts: Parameters<typeof listRemotionCompositions>[0] = { projectDir: dir, composition: "", onLog: log };
  if (entry) opts.entryPoint = entry;
  return (await listRemotionCompositions(opts)).map((c) => ({ ...c, root: false }));
}

async function main(): Promise<number> {
  const argv = process.argv.slice(2);
  if (argv[0] === "lint") {
    const { runLint } = await import("./lint.js");
    return runLint(argv.slice(1));
  }
  if (argv[0] === "hook") {
    const { runHook } = await import("./hook.js");
    return runHook(argv.slice(1));
  }
  const args = parse(argv);
  if (args.target && argv[0] === "watch") {
    const project = argv[1] ?? "";
    const composition = args.flags.composition;
    if (!project || (composition !== undefined && typeof composition !== "string")) {
      console.error("usage: creative-lint watch <projectDir> [--composition <id>] [--from N] [--to N] [--out latest.json]");
      return 2;
    }
    const { runWatch } = await import("./watch.js");
    const w: Parameters<typeof runWatch>[0] = {
      projectDir: project,
      ...(typeof composition === "string" ? { composition } : {}),
      out: resolve(typeof args.flags.out === "string" ? args.flags.out : ".creative-lint/latest.json"),
    };
    const from = num(args.flags.from);
    const to = num(args.flags.to);
    if (from !== undefined) w.from = from;
    if (to !== undefined) w.to = to;
    if (typeof args.flags.entry === "string") w.entryPoint = args.flags.entry;
    await runWatch(w);
    return 0;
  }
  if (!args.target || args.flags.help) {
    console.error(USAGE);
    return 2;
  }
  const asJson = args.flags.json === true;
  const only = typeof args.flags.rules === "string" ? args.flags.rules.split(",") : undefined;
  // Progress only on an interactive terminal (or --verbose): PowerShell turns any stderr from a native
  // command into a red NativeCommandError block, which makes a passing run look failed. Problems are findings.
  const progress = !asJson && (process.stderr.isTTY === true || args.flags.verbose === true);
  const log = (m: string) => {
    if (progress) console.error(`[creative-lint] ${m}`);
  };

  let tl: Timeline;
  if (args.cmd === "check") {
    tl = JSON.parse(await readFile(resolve(args.target), "utf8")) as Timeline;
  } else {
    const composition = args.flags.composition;
    const { isHyperframesProject } = await import("./adapters/hyperframes/source-map.js");
    const hyperframes = isHyperframesProject(resolve(args.target));
    if (args.cmd === "compositions" || (typeof composition !== "string" && !hyperframes)) {
      const list = await listCompositions(resolve(args.target), hyperframes, typeof args.flags.entry === "string" ? args.flags.entry : undefined, log);
      if (args.cmd === "compositions") {
        if (asJson) process.stdout.write(JSON.stringify(list, null, 2) + "\n");
        else for (const c of list) console.log(`${c.id}  ${c.width}x${c.height} @ ${c.fps}fps  ${c.durationInFrames} frames${c.root ? "  (whole video, the default)" : ""}`);
        return 0;
      }
      console.error(`--composition <id> is required. Compositions in this project: ${list.map((c) => c.id).join(", ") || "(none found)"}`);
      return 2;
    }
    const t0 = Date.now();
    const from = num(args.flags.from);
    const to = num(args.flags.to);
    let snapFrames: number[] | undefined;
    let snapDir: string | undefined;
    if (typeof args.flags.snap === "string") {
      snapFrames = args.flags.snap.split(",").map(Number);
      snapDir = resolve(typeof args.flags["snap-dir"] === "string" ? args.flags["snap-dir"] : ".creative-lint/snaps");
      await mkdir(snapDir, { recursive: true });
    }
    if (hyperframes) {
      const { HyperframesSession } = await import("./adapters/hyperframes/probe.js");
      const session = await HyperframesSession.open(resolve(args.target), log);
      try {
        const comps = await session.compositions();
        const id = typeof composition === "string" ? composition : comps.find((c) => c.root)!.id;
        const range: Parameters<typeof session.probe>[0] = { composition: id };
        if (from !== undefined) range.from = from;
        if (to !== undefined) range.to = to;
        if (snapFrames && snapDir) { range.snapFrames = snapFrames; range.snapDir = snapDir; }
        tl = await session.probe(range);
      } finally {
        await session.close();
      }
    } else {
      const { probeRemotion } = await import("./adapters/remotion/probe.js");
      const probeOpts: Parameters<typeof probeRemotion>[0] = { projectDir: resolve(args.target), composition: composition as string, onLog: log };
      if (from !== undefined) probeOpts.from = from;
      if (to !== undefined) probeOpts.to = to;
      if (typeof args.flags.entry === "string") probeOpts.entryPoint = args.flags.entry;
      if (typeof args.flags.bundle === "string") probeOpts.bundleDir = resolve(args.flags.bundle);
      if (snapFrames && snapDir) { probeOpts.snapFrames = snapFrames; probeOpts.snapDir = snapDir; }
      tl = await probeRemotion(probeOpts);
    }
    log(`probed ${tl.frames.length} frames, ${tl.elements.length} elements in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
    if (typeof args.flags.out === "string") {
      const out = resolve(args.flags.out);
      await mkdir(dirname(out), { recursive: true });
      await writeFile(out, JSON.stringify(tl));
      log(`timeline written to ${out}`);
    }
    if (args.cmd === "probe") return 0;
  }
  const findings = runRules(tl, {}, only);
  report(tl, findings, asJson);
  return findings.some((f) => f.severity === "error") ? 1 : 0;
}

main().then(
  (code) => process.exit(code),
  (e) => {
    console.error(`[creative-lint] ${e instanceof Error ? e.message : String(e)}`);
    process.exit(2);
  },
);
