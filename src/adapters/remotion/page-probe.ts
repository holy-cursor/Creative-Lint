/**
 * Runs inside the browser page. Walks the DOM once per frame and returns compact element samples.
 * Must be self-contained (it is serialized by Playwright): no imports, no closures over Node values.
 */
import type { SourceLocation } from "../../core/ir.js";

export interface RawSample {
  id: string;
  x: number;
  y: number;
  w: number;
  h: number;
  o: number;
  t?: string;
  /** Box of the glyphs themselves (union of the element's own text nodes), when it has text. */
  tb?: [number, number, number, number];
  /** Region ancestors' overflow clipping leaves visible (x, y, w, h), only when it actually crops this element. */
  cb?: [number, number, number, number];
  /** Running wall-clock animations on this element: "transition:<property>" or "animation:<name>". */
  ca?: string[];
}

export interface RawMeta {
  source?: SourceLocation;
  animationSources?: SourceLocation[];
  id: string;
  label: string;
  kind: "text" | "media" | "svg" | "box" | "container";
  role?: string;
  allow?: string[];
  match?: string;
  parent?: string;
  /** The element's own HTML id attribute (source mapping for HTML frameworks). */
  domId?: string;
  /** The element's class names (source mapping for HTML frameworks). */
  domClasses?: string[];
  /** Composition the element belongs to (nearest ancestor carrying opts.groupAttr). */
  group?: string;
}

export interface ProbeFrameOptions {
  /** Animation playStates that count as wall-clock writers. HyperFrames pauses and seeks its own: ["running"]. */
  clockStates?: string[];
  /** Attribute naming the composition an element belongs to (HyperFrames: data-composition-id). */
  groupAttr?: string;
}

export interface RawFrame {
  samples: RawSample[];
  meta: RawMeta[];
}

export function probeFrame(opts?: ProbeFrameOptions): RawFrame {
  const clockStates = opts?.clockStates ?? ["running", "paused"];
  // Identity = the DOM node itself. React keeps the same node while an element stays mounted,
  // so a WeakMap gives stable ids across frames; a remount gets a new id (a new element).
  const w = window as unknown as { __clSeen?: Record<string, true>; __clIds?: WeakMap<Element, string>; __clNext?: number };
  const seen = (w.__clSeen ??= {});
  const ids = (w.__clIds ??= new WeakMap<Element, string>());
  const nodeId = (el: Element): string => {
    let id = ids.get(el);
    if (!id) {
      w.__clNext = (w.__clNext ?? 0) + 1;
      id = `n${w.__clNext}`;
      ids.set(el, id);
    }
    return id;
  };
  const samples: RawSample[] = [];
  const meta: RawMeta[] = [];
  // CSS transitions/animations run on the browser clock, not the frame: a second writer to the same
  // property. getAnimations() lists only the ones actually running now, with their target and property.
  const clock = new Map<Element, string[]>();
  try {
    for (const a of document.getAnimations()) {
      if (!clockStates.includes(a.playState)) continue;
      const target = (a.effect as KeyframeEffect | null)?.target;
      if (!target) continue;
      const anyA = a as unknown as { transitionProperty?: string; animationName?: string };
      const desc = anyA.transitionProperty ? `transition:${anyA.transitionProperty}` : anyA.animationName ? `animation:${anyA.animationName}` : "web-animation";
      clock.set(target, [...(clock.get(target) ?? []), desc]);
    }
  } catch { /* getAnimations unsupported: no evidence either way */ }
  const MEDIA = new Set(["IMG", "VIDEO", "CANVAS", "PICTURE", "IFRAME"]);
  const isLocation = (value: unknown): value is SourceLocation => typeof value === "object" && value !== null &&
    "file" in value && typeof value.file === "string" && "line" in value && Number.isInteger(value.line) &&
    typeof value.line === "number" && value.line > 0 && "column" in value && typeof value.column === "number" && Number.isInteger(value.column) && value.column > 0;

  const ownText = (el: Element): string => {
    let s = "";
    for (const n of Array.from(el.childNodes)) if (n.nodeType === 3) s += n.textContent ?? "";
    return s.replace(/\s+/g, " ").trim();
  };

  const kindOf = (el: Element, cs: CSSStyleDeclaration, text: string): RawMeta["kind"] => {
    if (MEDIA.has(el.tagName)) return "media";
    if (el.tagName.toLowerCase() === "svg") return "svg";
    if (text.length > 0) return "text";
    const hasPaint =
      (cs.backgroundColor !== "rgba(0, 0, 0, 0)" && cs.backgroundColor !== "transparent") ||
      cs.backgroundImage !== "none" ||
      (cs.borderStyle !== "none" && parseFloat(cs.borderWidth) > 0) ||
      cs.boxShadow !== "none";
    return hasPaint ? "box" : "container";
  };

  type Clip = { l: number; t: number; r: number; b: number } | undefined;
  const walk = (el: Element, path: string, parentId: string | undefined, parentOpacity: number, clip: Clip) => {
    const cs = getComputedStyle(el);
    if (cs.display === "none") return;
    let opacity = parentOpacity * parseFloat(cs.opacity || "1");
    if (cs.visibility === "hidden") opacity = 0;
    const lintId = el.getAttribute("data-lint-id");
    const id = lintId ?? nodeId(el);
    const r = el.getBoundingClientRect();
    const text = ownText(el);
    const isSvg = el.tagName.toLowerCase() === "svg";
    if (r.width > 0 && r.height > 0) {
      if (!seen[id]) {
        seen[id] = true;
        const snippet = text ? ` "${text.slice(0, 32)}${text.length > 32 ? "..." : ""}"` : "";
        const cls = typeof el.className === "string" && el.className ? `.${el.className.split(/\s+/)[0]}` : "";
        const m: RawMeta = {
          id,
          label: lintId ? `#${lintId}` : `<${el.tagName.toLowerCase()}${cls}>${snippet || ` @${path}`}`,
          kind: kindOf(el, cs, text),
        };
        const origin = el.getAttribute("data-creative-lint-source");
        if (origin) try {
          const data: unknown = JSON.parse(origin);
          if (typeof data === "object" && data !== null && "source" in data && isLocation(data.source)) {
            m.source = data.source;
            if ("animationSources" in data && Array.isArray(data.animationSources) && data.animationSources.every(isLocation)) m.animationSources = data.animationSources;
          }
        } catch { /* No trusted source metadata on this element. */ }
        const role = el.getAttribute("data-lint-role");
        if (role) m.role = role;
        const allow = el.getAttribute("data-lint-allow");
        if (allow) m.allow = allow.split(",").map((s) => s.trim()).filter(Boolean);
        const match = el.getAttribute("data-lint-match");
        if (match) m.match = match;
        if (parentId) m.parent = parentId;
        if (el.id) m.domId = el.id;
        if (opts?.groupAttr && typeof el.className === "string" && el.className.trim()) m.domClasses = el.className.trim().split(/\s+/);
        if (opts?.groupAttr) {
          const host = el.closest(`[${opts.groupAttr}]`);
          const g = host?.getAttribute(opts.groupAttr);
          if (g) m.group = g;
        }
        meta.push(m);
      }
      const s: RawSample = {
        id,
        x: Math.round(r.left * 100) / 100,
        y: Math.round(r.top * 100) / 100,
        w: Math.round(r.width * 100) / 100,
        h: Math.round(r.height * 100) / 100,
        o: Math.round(opacity * 1000) / 1000,
      };
      if (text) {
        s.t = text;
        let l = Infinity, t = Infinity, rr = -Infinity, b = -Infinity;
        for (const n of Array.from(el.childNodes)) {
          if (n.nodeType !== 3 || !(n.textContent ?? "").trim()) continue;
          const range = document.createRange();
          range.selectNodeContents(n);
          const q = range.getBoundingClientRect();
          if (q.width === 0 && q.height === 0) continue;
          l = Math.min(l, q.left); t = Math.min(t, q.top); rr = Math.max(rr, q.right); b = Math.max(b, q.bottom);
        }
        if (l !== Infinity) s.tb = [Math.round(l), Math.round(t), Math.round(rr - l), Math.round(b - t)];
      }
      const running = clock.get(el);
      if (running) s.ca = running;
      if (clip && (r.left < clip.l - 0.5 || r.top < clip.t - 0.5 || r.right > clip.r + 0.5 || r.bottom > clip.b + 0.5)) {
        const w = Math.max(0, clip.r - clip.l), h = Math.max(0, clip.b - clip.t);
        s.cb = [Math.round(clip.l), Math.round(clip.t), Math.round(w), Math.round(h)];
      }
      samples.push(s);
    }
    if (isSvg) return; // treat an svg as one drawable
    // overflow other than visible clips descendants to this box (a mask reveal hides what is outside it)
    let childClip: Clip = clip;
    // a clip as large as the viewport is the frame edge itself, not a mask
    const frameSized = r.left <= 0.5 && r.top <= 0.5 && r.right >= innerWidth - 0.5 && r.bottom >= innerHeight - 0.5;
    if ((cs.overflowX !== "visible" || cs.overflowY !== "visible") && !frameSized) {
      const own = { l: r.left, t: r.top, r: r.right, b: r.bottom };
      childClip = clip ? { l: Math.max(clip.l, own.l), t: Math.max(clip.t, own.t), r: Math.min(clip.r, own.r), b: Math.min(clip.b, own.b) } : own;
    }
    const counts: Record<string, number> = {};
    for (const child of Array.from(el.children)) {
      const tag = child.tagName.toLowerCase();
      if (tag === "script" || tag === "style" || tag === "audio") continue;
      const n = (counts[tag] = (counts[tag] ?? 0) + 1);
      walk(child, `${path}/${tag}${n}`, r.width > 0 && r.height > 0 ? id : parentId, opacity, childClip);
    }
  };

  walk(document.body, "body", undefined, 1, undefined);
  return { samples, meta };
}
