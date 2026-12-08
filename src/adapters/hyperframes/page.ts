/**
 * Functions that run inside the HyperFrames page. Each is serialized by Playwright: self-contained,
 * no imports, no closures over Node values. Element ids come from the probe's WeakMap (window.__clIds),
 * so they must run after probeFrame has walked the DOM.
 */

export interface RawTweenProp { p: string; s: number; c: number; target?: string }

export interface RawTween {
  /** Registered timeline key (composition id). */
  tl: string;
  /** Absolute seconds in the video. */
  start: number;
  /** Start in the owning timeline's own seconds (what a literal position argument says). */
  local: number;
  end: number;
  targets: string[];
  ease: string;
  d0: number;
  d1: number;
  /** Ease progress at 21 evenly spaced points (0, 0.05, ... 1), to know the value at any moment. */
  curve: number[];
  props: RawTweenProp[];
}

export interface RawComposition {
  id: string;
  file?: string;
  start: number;
  end: number;
  width: number;
  height: number;
  root: boolean;
}

export interface PageInfo {
  compositions: RawComposition[];
  duration: number;
  fps: number;
}

export function readPageInfo(): PageInfo {
  const w = window as any;
  const all = Array.from(document.querySelectorAll("[data-composition-id]"));
  const root = all[0];
  const num = (v: string | null | undefined, d: number) => {
    const n = parseFloat(v ?? "");
    return Number.isFinite(n) ? n : d;
  };
  let playerDuration = 0;
  try { playerDuration = Number(w.__player?.getDuration?.()) || 0; } catch { /* none */ }
  // The video's length is the root's data-duration (overrun is cut); the runtime values are fallbacks.
  const duration = num(root?.getAttribute("data-duration"), 0) || Number(w.__hf?.duration) || playerDuration;
  const fps = num(root?.getAttribute("data-fps"), 30) || 30;
  const out: RawComposition[] = [];
  const seen = new Set<string>();
  for (const el of all) {
    const id = el.getAttribute("data-composition-id")!;
    if (seen.has(id)) continue; // a scene's inner root repeats its host's id
    seen.add(id);
    const isRoot = el === root;
    let start = isRoot ? 0 : num(el.getAttribute("data-start"), 0);
    let end = isRoot ? duration : start + num(el.getAttribute("data-duration") ?? el.getAttribute("data-hf-authored-duration"), duration - start);
    if (!isRoot) try {
      const win = w.__hf?.clipWindow?.(el);
      if (win && Number.isFinite(win.start) && Number.isFinite(win.end) && win.end > win.start) { start = win.start; end = win.end; }
    } catch { /* attribute fallback */ }
    const c: RawComposition = {
      id, start, end: Math.min(end, duration || end), root: isRoot,
      width: num(el.getAttribute("data-width"), num(root?.getAttribute("data-width"), 1920)),
      height: num(el.getAttribute("data-height"), num(root?.getAttribute("data-height"), 1080)),
    };
    const file = el.getAttribute("data-composition-file") ?? el.getAttribute("data-composition-src");
    if (file) c.file = file;
    out.push(c);
  }
  return { compositions: out, duration, fps };
}

/** Seek like the HyperFrames renderer: renderSeek also applies clip windows (data-start/data-duration). */
export async function seekTo(t: number): Promise<void> {
  const w = window as any;
  const p = w.__player;
  if (p && typeof p.renderSeek === "function") p.renderSeek(t);
  else if (w.__hf && typeof w.__hf.seek === "function") w.__hf.seek(t);
  else if (p && typeof p.seek === "function") p.seek(t);
  w.gsap?.ticker?.tick?.();
  const wait = w.__hfWaitForSeekCompletion;
  if (typeof wait === "function") await wait.call(w, { videoFrames: false, timeoutMs: 2000 });
}

export function collectTweens(arg: { calls: { comp?: string; selector: string }[] }): { tweens: RawTween[]; callTargets: string[][] } {
  const w = window as any;
  const ids: WeakMap<Element, string> | undefined = w.__clIds;
  const idOf = (el: unknown): string | undefined =>
    el instanceof Element ? (el.getAttribute("data-lint-id") ?? ids?.get(el)) : undefined;
  const starts = new Map<string, number>();
  const startOf = (key: string): number => {
    if (starts.has(key)) return starts.get(key)!;
    let s = 0;
    const root = document.querySelector("[data-composition-id]");
    const el = document.querySelector(`[data-composition-id="${CSS.escape(key)}"]`);
    if (el && el !== root) {
      s = parseFloat(el.getAttribute("data-start") ?? "") || 0;
      try {
        const win = w.__hf?.clipWindow?.(el);
        if (win && Number.isFinite(win.start)) s = win.start;
      } catch { /* attribute fallback */ }
    }
    starts.set(key, s);
    return s;
  };
  const call = (fn: unknown, self: unknown, d: number): number => (typeof fn === "function" ? Number(fn.call(self)) : d);
  const toRoot = (root: any, anim: any, local: number): number => {
    let time = local;
    let node = anim;
    while (node && node !== root) {
      time = call(node.startTime, node, 0) + time / (call(node.timeScale, node, 1) || 1);
      node = node.parent;
    }
    return time;
  };
  const tweens: RawTween[] = [];
  // The runtime nests scene timelines inside the root's, so one tween is reachable from several registered
  // timelines. Each tween belongs to its nearest registered ancestor, and is read once.
  const registered = new Map<any, string>();
  for (const [key, tl] of Object.entries<any>(w.__timelines ?? {})) if (tl && !registered.has(tl)) registered.set(tl, key);
  const done = new Set<any>();
  for (const [key, tl] of Object.entries<any>(w.__timelines ?? {})) {
    let kids: any[] = [];
    try { kids = tl?.getChildren?.(true, true, false) ?? []; } catch { continue; }
    const base = startOf(key);
    for (const t of kids) {
      if (done.has(t)) continue;
      let owner = t.parent;
      while (owner && !registered.has(owner)) owner = owner.parent;
      if (owner && owner !== tl) continue; // read when its owner is visited
      done.add(t);
      const dur = call(t.duration, t, 0);
      if (!(dur > 0)) continue;
      const e = t._ease as ((x: number) => number) | undefined;
      const h = 1e-3;
      const d0 = e ? (e(h) - e(0)) / h : 1;
      const d1 = e ? (e(1) - e(1 - h)) / h : 1;
      const named = typeof t.vars?.ease === "string" ? t.vars.ease : t.vars?.ease ? "custom" :
        typeof t.parent?.vars?.defaults?.ease === "string" ? t.parent.vars.defaults.ease : "power1.out (default)";
      const targets: string[] = [];
      let list: unknown[] = [];
      try { list = t.targets?.() ?? []; } catch { /* none */ }
      for (const el of list) { const id = idOf(el); if (id) targets.push(id); }
      const props: RawTweenProp[] = [];
      for (let pt = t._pt; pt; pt = pt._next) {
        const plugin = pt.d;
        if (plugin && plugin._pt) {
          // the plugin PropTween is created per target with t = that target
          const target = idOf(pt.t) ?? idOf(plugin.target) ?? (targets.length === 1 ? targets[0] : undefined);
          for (let q = plugin._pt; q; q = q._next) {
            if (typeof q.p !== "string" || q.p === "transform" || typeof q.s !== "number" || typeof q.c !== "number") continue;
            const prop: RawTweenProp = { p: q.p, s: q.s, c: q.c };
            if (target) prop.target = target;
            props.push(prop);
          }
        } else if (typeof pt.p === "string" && typeof pt.s === "number" && typeof pt.c === "number") {
          const prop: RawTweenProp = { p: pt.p, s: pt.s, c: pt.c };
          const target = idOf(pt.t) ?? (targets.length === 1 ? targets[0] : undefined);
          if (target) prop.target = target;
          props.push(prop);
        }
      }
      if (!targets.length || !props.length) continue;
      const start = base + toRoot(tl, t, 0);
      const end = base + toRoot(tl, t, dur);
      const curve = Array.from({ length: 21 }, (_, k) => { const v = e ? e(k / 20) : k / 20; return Math.round(v * 10000) / 10000; });
      tweens.push({ tl: key, start, end, local: start - base, targets, ease: named, d0, d1, curve, props });
    }
  }
  const callTargets = arg.calls.map((c) => {
    const scope: ParentNode = (c.comp && document.querySelector(`[data-composition-id="${CSS.escape(c.comp)}"]`)) || document;
    const found: string[] = [];
    try {
      const els = Array.from(scope.querySelectorAll(c.selector));
      if (scope instanceof Element && scope.matches(c.selector)) els.unshift(scope);
      for (const el of els) { const id = idOf(el); if (id) found.push(id); }
    } catch { /* selector not valid CSS (e.g. a GSAP-only form) */ }
    return found;
  });
  return { tweens, callTargets };
}
