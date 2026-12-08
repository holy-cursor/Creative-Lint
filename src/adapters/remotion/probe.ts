/**
 * Remotion adapter: bundle the user's project with its own @remotion/bundler, open it in headless
 * Chrome, step through frames and record element boxes. No pixels are captured.
 *
 * Uses Remotion's page globals (remotion_setBundleMode, remotion_setFrame, remotion_renderReady),
 * the same ones @remotion/renderer drives. They are internal: verified against Remotion 4.0.471.
 */
import { createRequire } from "node:module";
import { createServer, type Server } from "node:http";
import { readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { extname, join, normalize, resolve, sep } from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";
import { chromium, type Browser, type Page } from "playwright-core";
import type { ElementTrack, Timeline } from "../../core/ir.js";
import { probeFrame, type RawMeta } from "./page-probe.js";
import { findEntry } from "../../project.js";

export interface ProbeOptions {
  projectDir: string;
  composition: string;
  entryPoint?: string;
  from?: number;
  to?: number;
  /** Reuse an existing bundle directory instead of bundling. */
  bundleDir?: string;
  /** Save a PNG of these frames to snapDir (evidence for findings; not needed for linting). */
  snapFrames?: number[];
  snapDir?: string;
  onLog?: (msg: string) => void;
}

interface StaticComposition {
  id: string;
  width: number;
  height: number;
  fps: number;
  durationInFrames: number;
  serializedResolvedPropsWithCustomSchema: string;
  defaultCodec: string | null;
  defaultOutName: string | null;
  defaultVideoImageFormat: string | null;
  defaultPixelFormat: string | null;
  defaultProResProfile: string | null;
  defaultSampleRate: number | null;
}

export const MIME: Record<string, string> = {
  ".html": "text/html",
  ".js": "text/javascript",
  ".mjs": "text/javascript",
  ".css": "text/css",
  ".json": "application/json",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".svg": "image/svg+xml",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".wav": "audio/wav",
  ".mp3": "audio/mpeg",
};

export async function bundleProject(opts: ProbeOptions): Promise<string> {
  const req = createRequire(join(resolve(opts.projectDir), "package.json"));
  let bundlerPath: string;
  try {
    bundlerPath = req.resolve("@remotion/bundler");
  } catch {
    throw new Error(`@remotion/bundler is not installed in ${opts.projectDir}. It ships with @remotion/cli; run npm install there.`);
  }
  const mod = (await import(pathToFileURL(bundlerPath).href)) as { bundle?: Function; default?: { bundle: Function } };
  const bundle = (mod.bundle ?? mod.default?.bundle) as (o: Record<string, unknown>) => Promise<string>;
  const entryPoint = opts.entryPoint ? resolve(opts.projectDir, opts.entryPoint) : findEntry(opts.projectDir);
  opts.onLog?.(`bundling ${entryPoint}`);
  let lastPct = -10;
  const dir = await bundle({
    entryPoint,
    rootDir: resolve(opts.projectDir),
    publicDir: join(resolve(opts.projectDir), "public"),
    webpackOverride: (config: { module?: { rules?: unknown[] }; [key: string]: unknown }) => ({
      ...config,
      module: { ...config.module, rules: [...(config.module?.rules ?? []), {
        test: /\.[cm]?[jt]sx?$/,
        exclude: /node_modules/,
        enforce: "pre",
        use: [{ loader: fileURLToPath(new URL("./source-loader.cjs", import.meta.url)), options: { projectDir: resolve(opts.projectDir) } }],
      }] },
    }),
    onProgress: (p: number) => {
      if (p - lastPct >= 25) {
        lastPct = p;
        opts.onLog?.(`bundle ${Math.round(p)}%`);
      }
    },
  });
  const abs = resolve(dir);
  if (inTemp(abs)) {
    ownedBundles.add(abs);
    // Owner marker: lets a later run clear bundles left by a crashed or killed creative-lint process.
    try { writeFileSync(join(abs, OWNER_MARKER), String(process.pid)); } catch { /* best effort */ }
  }
  return dir;
}

const OWNER_MARKER = ".creative-lint-owner";
/** Bundle directories this process created. Only these, and marked bundles of dead creative-lint processes, are deleted. */
const ownedBundles = new Set<string>();

function inTemp(abs: string): boolean {
  return abs.toLowerCase().startsWith(resolve(tmpdir()).toLowerCase() + sep);
}

/** Delete a bundle directory if this process created it and it sits in the OS temp dir. */
export async function removeBundle(dir: string | undefined): Promise<void> {
  if (!dir) return;
  const abs = resolve(dir);
  if (!ownedBundles.has(abs) || !inTemp(abs)) return;
  ownedBundles.delete(abs);
  await rm(abs, { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
}

// Normal exits (including Ctrl+C handled by watch) clear what is still owned. A hard kill cannot run this;
// sweepStaleBundles() clears those leftovers on the next run.
process.once("exit", () => {
  for (const dir of ownedBundles) try { rmSync(dir, { recursive: true, force: true }); } catch { /* in use */ }
});

function processAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === "EPERM"; }
}

/** Remove temp bundles marked by creative-lint processes that are no longer running. Unmarked dirs are never touched. */
export function sweepStaleBundles(): number {
  let removed = 0;
  const tmp = tmpdir();
  let entries: string[] = [];
  try { entries = readdirSync(tmp).filter((n) => n.startsWith("remotion-")); } catch { return 0; }
  for (const name of entries) {
    const dir = join(tmp, name);
    const marker = join(dir, OWNER_MARKER);
    if (!existsSync(marker)) continue;
    const pid = Number(readFileSync(marker, "utf8").trim());
    if (!Number.isInteger(pid) || pid === process.pid || processAlive(pid)) continue;
    try { rmSync(dir, { recursive: true, force: true }); removed++; } catch { /* in use */ }
  }
  return removed;
}

function serve(getRoot: () => string): Promise<{ server: Server; port: number }> {
  const server = createServer(async (req, res) => {
    const root = resolve(getRoot());
    try {
      const url = new URL(req.url ?? "/", "http://x");
      let p = normalize(join(root, decodeURIComponent(url.pathname)));
      if (p !== root && !p.startsWith(root + sep)) {
        res.writeHead(403).end();
        return;
      }
      if ((await stat(p).catch(() => null))?.isDirectory()) p = join(p, "index.html");
      const body = await readFile(p);
      res.writeHead(200, { "content-type": MIME[extname(p).toLowerCase()] ?? "application/octet-stream" });
      res.end(body);
    } catch {
      res.writeHead(404).end();
    }
  });
  return new Promise((ok) => server.listen(0, "127.0.0.1", () => ok({ server, port: (server.address() as { port: number }).port })));
}

/** CREATIVE_LINT_CHROME if set, else Remotion's cached chrome-headless-shell, else Chrome or Edge from the system. */
export async function launch(projectDir: string): Promise<Browser> {
  const forced = process.env.CREATIVE_LINT_CHROME;
  if (forced) {
    if (!existsSync(forced)) throw new Error(`CREATIVE_LINT_CHROME points to ${forced}, which does not exist.`);
    return chromium.launch({ executablePath: forced, headless: true });
  }
  const base = join(resolve(projectDir), "node_modules", ".remotion", "chrome-headless-shell");
  if (existsSync(base)) {
    for (const plat of readdirSync(base)) {
      const dir = join(base, plat);
      if (!existsSync(dir) || !(await stat(dir)).isDirectory()) continue;
      for (const sub of readdirSync(dir)) {
        for (const exe of ["chrome-headless-shell.exe", "chrome-headless-shell"]) {
          const p = join(dir, sub, exe);
          if (existsSync(p)) return chromium.launch({ executablePath: p, headless: true });
        }
      }
    }
  }
  for (const channel of ["chrome", "msedge"] as const) {
    try {
      return await chromium.launch({ channel, headless: true });
    } catch {
      /* try next */
    }
  }
  throw new Error("No Chromium found. Install Chrome or Edge, render once with Remotion (it downloads chrome-headless-shell), or set CREATIVE_LINT_CHROME to the path of a Chrome/Chromium executable.");
}

async function waitReady(page: Page, timeoutMs = 60000): Promise<void> {
  const t0 = Date.now();
  for (;;) {
    const state = await page.evaluate(() => {
      const w = window as unknown as { remotion_renderReady?: boolean; remotion_cancelledError?: string };
      return w.remotion_cancelledError ? `error:${w.remotion_cancelledError}` : w.remotion_renderReady === true ? "ready" : "wait";
    });
    if (state === "ready") return;
    if (state.startsWith("error:")) throw new Error(`Render cancelled in page: ${state.slice(6)}`);
    if (Date.now() - t0 > timeoutMs) throw new Error("Timed out waiting for remotion_renderReady");
    await new Promise((r) => setTimeout(r, 5));
  }
}

export interface ProbeRange {
  composition: string;
  from?: number;
  to?: number;
  snapFrames?: number[];
  snapDir?: string;
}

/**
 * A warm probe: browser, page and file server stay open, so a re-probe after a code change only pays
 * for the rebundle and the frames, not for Chrome startup.
 */
export class ProbeSession {
  /** Uncaught page errors since the current probe started. */
  private pageErrors: string[] = [];
  private constructor(
    private browser: Browser,
    private server: Server,
    private port: number,
    private root: { dir: string },
    private page: Page,
    private log: (m: string) => void,
  ) {}

  static async open(projectDir: string, bundleDir: string, log: (m: string) => void = () => {}): Promise<ProbeSession> {
    const root = { dir: bundleDir };
    const { server, port } = await serve(() => root.dir);
    const browser = await launch(projectDir);
    const page = await browser.newPage();
    let session: ProbeSession | undefined;
    page.on("pageerror", (e) => { log(`page error: ${e.message}`); session?.pageErrors.push(e.message); });
    await page.addInitScript(
      ({ port }) => {
        const w = window as any;
        w.remotion_puppeteerTimeout = 60000;
        w.remotion_isMainTab = true;
        w.remotion_mediaCacheSizeInBytes = 512 * 1024 * 1024;
        w.remotion_initialMemoryAvailable = 4 * 1024 * 1024 * 1024;
        w.remotion_sampleRate = 48000;
        w.process ??= {};
        w.process.env ??= {};
        w.process.env.NODE_ENV = "production";
        w.remotion_broadcastChannel = new BroadcastChannel("remotion-video-frame-extraction");
        w.remotion_envVariables = "{}";
        w.remotion_inputProps = "{}";
        w.remotion_initialFrame = 0;
        w.remotion_attempt = 1;
        w.remotion_proxyPort = port;
        w.remotion_audioEnabled = false;
        w.remotion_videoEnabled = true;
        w.remotion_logLevel = "error";
      },
      { port },
    );
    session = new ProbeSession(browser, server, port, root, page, log);
    return session;
  }

  /** Point the session at a new bundle (after a rebuild). The next probe reloads the page. */
  setBundle(dir: string): void {
    const previous = this.root.dir;
    this.root.dir = dir;
    // the page is reloaded from the new bundle before the next probe, so the old one is unused
    if (previous !== dir) void removeBundle(previous);
  }

  async compositions(): Promise<StaticComposition[]> {
    await this.page.goto(`http://127.0.0.1:${this.port}/index.html`);
    await this.page.waitForFunction(() => typeof (window as any).getStaticCompositions === "function", null, { timeout: 60000 });
    await this.page.evaluate(() => (window as any).remotion_setBundleMode({ type: "evaluation" }));
    await waitReady(this.page);
    return this.page.evaluate(() => (window as any).getStaticCompositions());
  }

  async probe(range: ProbeRange): Promise<Timeline> {
    const page = this.page;
    this.pageErrors = [];
    // fresh page load each probe: new bundle, clean element ids
    await page.goto(`http://127.0.0.1:${this.port}/index.html`);
    await page.waitForFunction(() => typeof (window as any).getStaticCompositions === "function", null, { timeout: 60000 });
    await page.evaluate(() => (window as any).remotion_setBundleMode({ type: "evaluation" }));
    await waitReady(page);
    const comps = (await page.evaluate(() => (window as any).getStaticCompositions())) as StaticComposition[];
    const comp = comps.find((c) => c.id === range.composition);
    if (!comp) throw new Error(`Composition "${range.composition}" not found. Available: ${comps.map((c) => c.id).join(", ")}`);
    await page.setViewportSize({ width: comp.width, height: comp.height });
    await page.evaluate((c) => {
      (window as any).remotion_setBundleMode({
        type: "composition",
        compositionName: c.id,
        serializedResolvedPropsWithSchema: c.serializedResolvedPropsWithCustomSchema,
        compositionDurationInFrames: c.durationInFrames,
        compositionFps: c.fps,
        compositionHeight: c.height,
        compositionWidth: c.width,
        compositionDefaultCodec: c.defaultCodec,
        compositionDefaultOutName: c.defaultOutName,
        compositionDefaultVideoImageFormat: c.defaultVideoImageFormat,
        compositionDefaultPixelFormat: c.defaultPixelFormat,
        compositionDefaultProResProfile: c.defaultProResProfile,
        compositionDefaultSampleRate: c.defaultSampleRate,
      });
    }, comp);
    await waitReady(page);

    const from = Math.max(0, range.from ?? 0);
    const to = Math.min(comp.durationInFrames - 1, range.to ?? comp.durationInFrames - 1);
    const tracks = new Map<string, ElementTrack>();
    const metas = new Map<string, RawMeta>();
    const frames: number[] = [];
    const t0 = Date.now();
    for (let f = from; f <= to; f++) {
      await page.evaluate(({ f, id }) => (window as any).remotion_setFrame(f, id, 1), { f, id: comp.id });
      await waitReady(page);
      await page.evaluate(() => document.fonts.ready.then(() => true));
      const raw = await page.evaluate(probeFrame, {});
      for (const m of raw.meta) metas.set(m.id, m);
      for (const s of raw.samples) {
        let t = tracks.get(s.id);
        if (!t) {
          const m = metas.get(s.id)!;
          t = { id: m.id, label: m.label, kind: m.kind, samples: [] };
          if (m.source) t.source = m.source;
          if (m.animationSources?.length) t.animationSources = m.animationSources;
          if (m.role) t.role = m.role;
          if (m.allow) t.allow = m.allow;
          if (m.match) t.match = m.match;
          if (m.parent) t.parent = m.parent;
          tracks.set(s.id, t);
        }
        const sample: ElementTrack["samples"][number] = { frame: f, box: { x: s.x, y: s.y, w: s.w, h: s.h }, opacity: s.o };
        if (s.t !== undefined) {
          sample.text = s.t;
          t.kind = "text"; // typewriter text starts empty: kind is decided by any frame with text
        }
        if (s.tb) sample.textBox = { x: s.tb[0], y: s.tb[1], w: s.tb[2], h: s.tb[3] };
        if (s.cb) sample.clipBox = { x: s.cb[0], y: s.cb[1], w: s.cb[2], h: s.cb[3] };
        if (s.ca?.length) sample.clockAnimations = s.ca;
        t.samples.push(sample);
      }
      if (range.snapFrames?.includes(f) && range.snapDir) {
        await page.screenshot({ path: join(range.snapDir, `${comp.id}-f${String(f).padStart(5, "0")}.png`) });
      }
      frames.push(f);
      if ((f - from) % 60 === 59) this.log(`probed ${f - from + 1}/${to - from + 1} frames (${Math.round((Date.now() - t0) / (f - from + 1))} ms/frame)`);
    }
    return {
      composition: comp.id,
      fps: comp.fps,
      width: comp.width,
      height: comp.height,
      durationInFrames: comp.durationInFrames,
      frames,
      elements: [...tracks.values()],
      ...(this.pageErrors.length ? { pageErrors: [...new Set(this.pageErrors)] } : {}),
    };
  }

  async close(): Promise<void> {
    await this.browser.close().catch(() => {});
    this.server.close();
    await removeBundle(this.root.dir);
  }
}

/** The compositions a Remotion project registers (bundles the project and reads them in the page). */
export async function listRemotionCompositions(opts: ProbeOptions): Promise<{ id: string; width: number; height: number; fps: number; durationInFrames: number }[]> {
  sweepStaleBundles();
  const bundleDir = opts.bundleDir ?? (await bundleProject(opts));
  const session = await ProbeSession.open(opts.projectDir, bundleDir, opts.onLog ?? (() => {}));
  try {
    return (await session.compositions()).map(({ id, width, height, fps, durationInFrames }) => ({ id, width, height, fps, durationInFrames }));
  } finally {
    await session.close();
    if (!opts.bundleDir) await removeBundle(bundleDir);
  }
}

export async function probeRemotion(opts: ProbeOptions): Promise<Timeline> {
  const log = opts.onLog ?? (() => {});
  sweepStaleBundles();
  const bundleDir = opts.bundleDir ?? (await bundleProject(opts));
  const session = await ProbeSession.open(opts.projectDir, bundleDir, log);
  try {
    const range: ProbeRange = { composition: opts.composition };
    if (opts.from !== undefined) range.from = opts.from;
    if (opts.to !== undefined) range.to = opts.to;
    if (opts.snapFrames) range.snapFrames = opts.snapFrames;
    if (opts.snapDir) range.snapDir = opts.snapDir;
    return await session.probe(range);
  } finally {
    await session.close();
  }
}
