/**
 * HyperFrames adapter: compile the project with HyperFrames' own compiler (bundleToSingleHtml), open it in
 * headless Chrome, seek frame by frame through the runtime the renderer uses (__player.renderSeek /
 * __hf.seek) and record element boxes plus every GSAP tween the timelines declare. No pixels, no video.
 *
 * Verified against @hyperframes/core 0.10.18. The page globals (__player, __hf, __timelines, __renderReady)
 * are the ones the HyperFrames CLI's own layout audit drives.
 */
import { createRequire } from "node:module";
import { createServer, type Server } from "node:http";
import { readFile, stat } from "node:fs/promises";
import { extname, join, normalize, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import type { Browser, Page } from "playwright-core";
import type { ElementTrack, SourceLocation, Timeline, Tween } from "../../core/ir.js";
import { probeFrame, type RawMeta } from "../remotion/page-probe.js";
import { launch, MIME } from "../remotion/probe.js";
import { collectTweens, readPageInfo, seekTo, type RawComposition, type RawTween } from "./page.js";
import { buildHtmlIndex, type HtmlIndex, type TweenCall } from "./source-map.js";

export interface HfProbeRange {
  composition: string;
  /** Root composition only: keep just the clips that live directly in the root (scenes are checked on their own). */
  ownOnly?: boolean;
  /** Frames local to the composition (0 = its start). */
  from?: number;
  to?: number;
  snapFrames?: number[];
  snapDir?: string;
}

export interface HfComposition extends RawComposition { fps: number }

type Compile = (projectDir: string) => Promise<string>;

/** HyperFrames' compiler: the project's own @hyperframes/core first, else the one creative-lint ships with. */
async function loadCompiler(projectDir: string): Promise<Compile> {
  const candidates: string[] = [];
  try { candidates.push(pathToFileURL(createRequire(join(resolve(projectDir), "package.json")).resolve("@hyperframes/core/compiler")).href); } catch { /* not in project */ }
  candidates.push("@hyperframes/core/compiler");
  let last: unknown;
  for (const spec of candidates) {
    try {
      const mod = (await import(spec)) as { bundleToSingleHtml?: Compile };
      if (typeof mod.bundleToSingleHtml === "function") return mod.bundleToSingleHtml;
    } catch (e) { last = e; }
  }
  throw new Error(`@hyperframes/core is not installed (needed to compile the HyperFrames project): ${last instanceof Error ? last.message : String(last)}. Run npm install in creative-lint.`);
}

function serve(projectDir: string, html: { current: string }): Promise<{ server: Server; port: number }> {
  const root = resolve(projectDir);
  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? "/", "http://x");
      if (url.pathname === "/" || url.pathname === "/index.html") {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(html.current);
        return;
      }
      const p = normalize(join(root, decodeURIComponent(url.pathname)));
      if (!p.startsWith(root + sep)) { res.writeHead(403).end(); return; }
      if (!(await stat(p).catch(() => null))?.isFile()) { res.writeHead(404).end(); return; }
      const body = await readFile(p);
      res.writeHead(200, { "content-type": MIME[extname(p).toLowerCase()] ?? "application/octet-stream" });
      res.end(body);
    } catch {
      if (!res.headersSent) res.writeHead(500);
      res.end();
    }
  });
  return new Promise((ok) => server.listen(0, "127.0.0.1", () => ok({ server, port: (server.address() as { port: number }).port })));
}

const TRACKED_PROPS = new Set(["x", "y", "xPercent", "yPercent", "scale", "scaleX", "scaleY", "rotation", "rotationX", "rotationY", "rotationZ",
  "opacity", "autoAlpha", "left", "top", "right", "bottom", "width", "height", "skewX", "skewY", "z"]);

export class HyperframesSession {
  private index: HtmlIndex;
  /** Uncaught page errors since the current probe's page load finished. */
  private pageErrors: string[] = [];
  private ready = false;
  private constructor(
    private projectDir: string,
    private compile: Compile,
    private html: { current: string },
    private browser: Browser,
    private server: Server,
    private port: number,
    private page: Page,
    private log: (m: string) => void,
  ) {
    this.index = buildHtmlIndex(projectDir);
  }

  static async open(projectDir: string, log: (m: string) => void = () => {}): Promise<HyperframesSession> {
    const dir = resolve(projectDir);
    const compile = await loadCompiler(dir);
    const html = { current: await compile(dir) };
    const { server, port } = await serve(dir, html);
    const browser = await launch(dir);
    const page = await browser.newPage({ viewport: { width: 1920, height: 1080 } });
    const session = new HyperframesSession(dir, compile, html, browser, server, port, page, log);
    page.on("pageerror", (e) => { log(`page error: ${e.message}`); session.pageErrors.push(e.message); });
    return session;
  }

  /** Recompile after a source change. The next probe reloads the page. */
  async refresh(): Promise<void> {
    this.html.current = await this.compile(this.projectDir);
    this.index = buildHtmlIndex(this.projectDir);
    this.ready = false;
  }

  /**
   * Load the compiled page. A script that fails to load (GSAP from a CDN, say) leaves no timelines, and the
   * probe would then see one still frame and report a false "no findings": retry once, then fail loudly.
   */
  private async load(): Promise<void> {
    const page = this.page;
    let problems: string[] = [];
    for (let attempt = 1; attempt <= 2; attempt++) {
      problems = [];
      const onFail = (r: import("playwright-core").Request) => {
        if (r.resourceType() === "script") problems.push(`script ${r.url()} failed to load (${r.failure()?.errorText ?? "error"})`);
      };
      const onResponse = (r: import("playwright-core").Response) => {
        if (r.request().resourceType() === "script" && r.status() >= 400) problems.push(`script ${r.url()} returned HTTP ${r.status()}`);
      };
      const onError = (e: Error) => problems.push(`page error: ${e.message}`);
      page.on("requestfailed", onFail);
      page.on("response", onResponse);
      page.on("pageerror", onError);
      try {
        await page.goto(`http://127.0.0.1:${this.port}/`);
        await page.waitForFunction(() => (window as any).__renderReady || typeof (window as any).__hfStartupError === "string", null, { timeout: 60000 });
        const startupError = await page.evaluate(() => (window as any).__hfStartupError);
        if (typeof startupError === "string") throw new Error(`HyperFrames runtime failed to start: ${startupError}`);
        await page.evaluate(() => document.fonts.ready.then(() => true));
      } finally {
        page.off("requestfailed", onFail);
        page.off("response", onResponse);
        page.off("pageerror", onError);
      }
      if (problems.length === 0) { this.ready = true; return; }
      this.log(`page load attempt ${attempt} had problems: ${problems.join("; ")}`);
    }
    throw new Error(`The composition did not load cleanly, so frames cannot be checked: ${problems.join("; ")}`);
  }

  async compositions(): Promise<HfComposition[]> {
    if (!this.ready) await this.load();
    const info = await this.page.evaluate(readPageInfo);
    return info.compositions.map((c) => ({ ...c, fps: info.fps }));
  }

  private fileOf(comp: HfComposition | undefined, id: string): string | undefined {
    if (comp?.file) return resolve(this.projectDir, comp.file);
    return this.index.compositionFile.get(id);
  }

  async probe(range: HfProbeRange): Promise<Timeline> {
    // fresh page load each probe: clean element ids, no state from an earlier seek order
    await this.load();
    this.pageErrors = [];
    const page = this.page;
    const info = await page.evaluate(readPageInfo);
    const comps = info.compositions.map((c) => ({ ...c, fps: info.fps }));
    const comp = comps.find((c) => c.id === range.composition);
    if (!comp) throw new Error(`Composition "${range.composition}" not found. Available: ${comps.map((c) => c.id).join(", ")}`);
    const rootComp = comps.find((c) => c.root)!;
    await page.setViewportSize({ width: Math.round(rootComp.width), height: Math.round(rootComp.height) });
    await page.evaluate(() => { const w = window as any; delete w.__clSeen; delete w.__clIds; delete w.__clNext; });
    const fps = info.fps;
    const total = Math.max(1, Math.round((comp.end - comp.start) * fps));
    const from = Math.max(0, range.from ?? 0);
    const to = Math.min(total - 1, range.to ?? total - 1);
    const tracks = new Map<string, ElementTrack>();
    const metas = new Map<string, RawMeta>();
    const frames: number[] = [];
    const t0 = Date.now();
    const probeOpts = { clockStates: ["running"], groupAttr: "data-composition-id" };
    for (let f = from; f <= to; f++) {
      await page.evaluate(seekTo, comp.start + f / fps);
      const raw = await page.evaluate(probeFrame, probeOpts);
      for (const m of raw.meta) metas.set(m.id, m);
      for (const s of raw.samples) {
        const m = metas.get(s.id)!;
        if ((!comp.root || range.ownOnly) && m.group !== comp.id) continue;
        let t = tracks.get(s.id);
        if (!t) {
          t = { id: m.id, label: m.domId && !m.label.startsWith("#") ? `#${m.domId}` : m.label, kind: m.kind, samples: [] };
          if (m.role) t.role = m.role;
          if (m.allow) t.allow = m.allow;
          if (m.match) t.match = m.match;
          if (m.parent) t.parent = m.parent;
          tracks.set(s.id, t);
        }
        const sample: ElementTrack["samples"][number] = { frame: f, box: { x: s.x, y: s.y, w: s.w, h: s.h }, opacity: s.o };
        if (s.t !== undefined) { sample.text = s.t; t.kind = "text"; }
        if (s.tb) sample.textBox = { x: s.tb[0], y: s.tb[1], w: s.tb[2], h: s.tb[3] };
        if (s.cb) sample.clipBox = { x: s.cb[0], y: s.cb[1], w: s.cb[2], h: s.cb[3] };
        if (s.ca?.length) sample.clockAnimations = s.ca;
        t.samples.push(sample);
      }
      if (range.snapFrames?.includes(f) && range.snapDir) {
        await page.screenshot({ path: join(range.snapDir, `${comp.id}-f${String(f).padStart(5, "0")}.png`) });
      }
      frames.push(f);
      if ((f - from) % 90 === 89) this.log(`probed ${f - from + 1}/${to - from + 1} frames (${Math.round((Date.now() - t0) / (f - from + 1))} ms/frame)`);
    }
    // parents outside this composition's group are not tracked: drop dangling links
    for (const t of tracks.values()) if (t.parent && !tracks.has(t.parent)) delete t.parent;

    // Static calls with their composition, then resolve their selectors in the page.
    const calls: { call: TweenCall; comp?: string }[] = [];
    for (const fileInfo of this.index.files.values()) for (const call of fileInfo.calls) {
      const entry: { call: TweenCall; comp?: string } = { call };
      if (fileInfo.composition) entry.comp = fileInfo.composition;
      calls.push(entry);
    }
    const { tweens: rawTweens, callTargets } = await page.evaluate(collectTweens, {
      calls: calls.map((c) => (c.comp ? { comp: c.comp, selector: c.call.selector } : { selector: c.call.selector })),
    });

    // Source locations for elements: their id attribute in the composition's file, else anywhere unique.
    for (const t of tracks.values()) {
      const m = metas.get(t.id)!;
      const own = this.fileOf(comps.find((c) => c.id === m.group), m.group ?? "");
      const ownInfo = own ? this.index.files.get(own) : undefined;
      let loc: SourceLocation | undefined = m.domId ? ownInfo?.ids.get(m.domId) : undefined;
      if (!loc && m.domId) {
        const all = [...this.index.files.values()].map((fi) => fi.ids.get(m.domId!)).filter((x): x is SourceLocation => !!x);
        if (all.length === 1) loc = all[0];
      }
      // no id: a class written on exactly one tag of its composition's file
      if (!loc && ownInfo) for (const name of m.domClasses ?? []) {
        if (name === "clip") continue;
        const tags = ownInfo.classes.get(name);
        if (tags?.length === 1) { loc = tags[0]; break; }
      }
      if (loc) t.source = loc;
      const related = calls.filter((_, i) => callTargets[i]!.includes(t.id)).map((c) => c.call.source).slice(0, 6);
      if (related.length) t.animationSources = related;
    }

    const tweens = this.toTweens(rawTweens, calls, callTargets, comp, fps, tracks, from, to);
    const tl: Timeline = {
      framework: "hyperframes",
      composition: comp.id,
      fps,
      width: Math.round(rootComp.width),
      height: Math.round(rootComp.height),
      durationInFrames: total,
      frames,
      elements: [...tracks.values()],
    };
    if (tweens.length) tl.tweens = tweens;
    if (this.pageErrors.length) tl.pageErrors = [...new Set(this.pageErrors)];
    if (!comp.root || range.ownOnly) tl.partial = true;
    return tl;
  }

  private toTweens(
    raw: RawTween[], calls: { call: TweenCall; comp?: string }[], callTargets: string[][],
    comp: HfComposition, fps: number, tracks: Map<string, ElementTrack>, from: number, to: number,
  ): Tween[] {
    const out: Tween[] = [];
    // order of tweens per (timeline, target, property): the k-th maps to the k-th matching call in source order
    const seenOrder = new Map<string, number>();
    const sorted = [...raw].sort((a, b) => a.start - b.start);
    for (const r of sorted) {
      for (const p of r.props) {
        if (!TRACKED_PROPS.has(p.p)) continue;
        const targets = (p.target ? [p.target] : r.targets).filter((id) => tracks.has(id));
        if (!targets.length) continue;
        const start = (r.start - comp.start) * fps;
        const end = (r.end - comp.start) * fps;
        if (end < from - 1 || start > to + 1) continue;
        const tween: Tween = {
          targets, property: p.p, start, end, from: p.s, to: p.s + p.c, ease: r.ease,
          easeStartSlope: Math.round(r.d0 * 1000) / 1000, easeEndSlope: Math.round(r.d1 * 1000) / 1000, timeline: r.tl, easeCurve: r.curve,
        };
        const file = this.index.compositionFile.get(r.tl);
        const candidates = calls.map((c, i) => ({ c, i })).filter(({ c, i }) =>
          (!file || c.call.source.file === file) && callTargets[i]!.some((id) => targets.includes(id)) && c.call.method !== "set");
        const withProp = candidates.filter(({ c }) => c.call.props.includes(p.p) || (p.p === "opacity" && c.call.props.includes("autoAlpha")));
        const pool = withProp.length ? withProp : candidates.length === 1 ? candidates : [];
        const timed = pool.filter(({ c }) => c.call.at !== undefined && Math.abs(c.call.at - r.local) < 0.02);
        if (timed.length === 1) tween.source = timed[0]!.c.call.source;
        else if (pool.length) {
          const key = `${r.tl}|${targets.join(",")}|${p.p}`;
          const k = seenOrder.get(key) ?? 0;
          seenOrder.set(key, k + 1);
          tween.source = (pool[Math.min(k, pool.length - 1)] ?? pool[0])!.c.call.source;
        }
        out.push(tween);
      }
    }
    return out;
  }

  async close(): Promise<void> {
    // Closing the browser with the runtime's page still open takes ~1 min (measured); close the page first.
    await this.page.close({ runBeforeUnload: false }).catch(() => {});
    await this.browser.close().catch(() => {});
    this.server.closeAllConnections();
    this.server.close();
  }
}

export interface HfProbeOptions extends HfProbeRange {
  projectDir: string;
  onLog?: (msg: string) => void;
}

export async function probeHyperframes(opts: HfProbeOptions): Promise<Timeline> {
  const session = await HyperframesSession.open(opts.projectDir, opts.onLog);
  try {
    const { projectDir: _p, onLog: _l, ...range } = opts;
    return await session.probe(range);
  } finally {
    await session.close();
  }
}
