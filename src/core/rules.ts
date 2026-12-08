/**
 * Runtime rules over the Timeline IR. Each rule is a pure function Timeline -> Finding[].
 * No taste calls: every rule flags something measurably broken or a declared-intent violation.
 */
import type { Box, ElementSample, ElementTrack, Finding, Timeline, Tween } from "./ir.js";
import { frameworkHint } from "./hints.js";
import {
  center,
  containsPoint,
  dot,
  insideFraction,
  motionSegments,
  overlapFraction,
  peakToMeanRatio,
  segmentDirection,
  speeds,
  type Segment,
  type Vec2,
} from "./math.js";

export interface RuleContext {
  tl: Timeline;
  canvas: Box;
  byId: Map<string, ElementTrack>;
  /** Thresholds, all overridable. */
  opt: RuleOptions;
}

export interface RuleOptions {
  /** Speed (px/frame) below which an element counts as at rest. */
  restSpeed: number;
  /** Minimum rest length (frames) before off-canvas-at-rest fires. */
  minRestFrames: number;
  /** Max stop length (frames) between two same-direction moves for momentum-reset. */
  maxResetGap: number;
  /** Min peak speed of both moves for momentum-reset, as a fraction of frame height per frame. */
  minResetPeak: number;
  /** Linear motion: ratio below this is linear. */
  linearRatio: number;
  /** Linear motion: min segment length in frames. */
  linearMinFrames: number;
  /** Linear motion: min travel as fraction of frame height. */
  linearMinTravel: number;
  /** Min cursor rest (frames) for a click to read. */
  minClickFrames: number;
  /** Min length (frames) of a move for momentum-reset to treat it as a motion. */
  minMoveFrames: number;
  /** sequential-siblings: max gap (frames) between beats for them to count as one sequence. */
  maxSequenceGap: number;
  /** match-cut: frames on each side used to measure velocity. */
  cutWindow: number;
  /** match-cut: max frames between outgoing end and incoming start (negative = overlap allowed). */
  maxCutGap: number;
  /** match-cut: relative velocity mismatch above this is flagged. */
  cutVelocityMismatch: number;
  /** jitter: consecutive direction flips that count as jitter. */
  jitterFlips: number;
  /** flash/freeze: longest event (frames) that counts as a flash or a duplicated frame. */
  maxFlashFrames: number;
  /** flash-frame jump-and-return: min jump as a fraction of frame height. */
  flashJump: number;
}

export function defaultOptions(fps: number): RuleOptions {
  return {
    restSpeed: 0.25,
    minRestFrames: Math.max(3, Math.round(fps * 0.25)),
    maxResetGap: Math.max(2, Math.round(fps * 0.2)),
    minResetPeak: 0.008,
    linearRatio: 1.12,
    linearMinFrames: Math.max(6, Math.round(fps * 0.3)),
    linearMinTravel: 0.03,
    minClickFrames: Math.max(3, Math.round(fps * 0.15)),
    minMoveFrames: Math.max(3, Math.round(fps * 0.12)),
    maxSequenceGap: Math.max(4, Math.round(fps * 0.5)),
    cutWindow: 3,
    maxCutGap: 3,
    cutVelocityMismatch: 0.35,
    jitterFlips: 4,
    maxFlashFrames: fps > 40 ? 3 : 2,
    flashJump: 0.08,
  };
}

export type Rule = (ctx: RuleContext) => Finding[];

/* ---------------- helpers ---------------- */

function allowed(t: ElementTrack, rule: string): boolean {
  return t.allow?.includes(rule) ?? false;
}

function ancestors(ctx: RuleContext, t: ElementTrack): ElementTrack[] {
  const out: ElementTrack[] = [];
  let p = t.parent ? ctx.byId.get(t.parent) : undefined;
  while (p) {
    out.push(p);
    p = p.parent ? ctx.byId.get(p.parent) : undefined;
  }
  return out;
}

/** Split samples into runs of consecutive frames (elements can unmount and remount). */
function contiguousRuns(samples: readonly ElementSample[]): ElementSample[][] {
  const runs: ElementSample[][] = [];
  let cur: ElementSample[] = [];
  for (const s of samples) {
    const last = cur[cur.length - 1];
    if (last && s.frame !== last.frame + 1) {
      runs.push(cur);
      cur = [];
    }
    cur.push(s);
  }
  if (cur.length) runs.push(cur);
  return runs;
}

function sampleAt(t: ElementTrack, frame: number): ElementSample | undefined {
  // samples are frame-ordered; binary search
  let lo = 0;
  let hi = t.samples.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const f = t.samples[mid]!.frame;
    if (f === frame) return t.samples[mid];
    if (f < frame) lo = mid + 1;
    else hi = mid - 1;
  }
  return undefined;
}

/** An opt-out on an element also covers everything inside it. */
function allowedInTree(ctx: RuleContext, t: ElementTrack, rule: string): boolean {
  return allowed(t, rule) || ancestors(ctx, t).some((a) => allowed(a, rule));
}

/** True when some ancestor is larger than the canvas at this frame: we are inside a zoomed camera. */
function insideZoom(ctx: RuleContext, t: ElementTrack, frame: number): boolean {
  const { width, height } = ctx.tl;
  return ancestors(ctx, t).some((a) => {
    const s = sampleAt(a, frame);
    return s !== undefined && (s.box.w > width * 1.05 || s.box.h > height * 1.05);
  });
}

/**
 * Drop findings whose element has an ancestor with a finding of the same rule on overlapping frames.
 * Children that only move with their parent should not repeat the parent's finding.
 */
function dedupeByAncestor(ctx: RuleContext, findings: Finding[]): Finding[] {
  const byEl = new Map<string, Finding[]>();
  for (const f of findings) if (f.element) byEl.set(f.element, [...(byEl.get(f.element) ?? []), f]);
  return findings.filter((f) => {
    if (!f.element || !f.frames) return true;
    const t = ctx.byId.get(f.element);
    if (!t) return true;
    return !ancestors(ctx, t).some((a) =>
      (byEl.get(a.id) ?? []).some(
        (af) => af.frames && af.frames[0] <= f.frames![1] && f.frames![0] <= af.frames[1],
      ),
    );
  });
}

function fmt(n: number, d = 2): number {
  return Number(n.toFixed(d));
}

/* ---------------- rules ---------------- */

/**
 * off-canvas-at-rest [error]
 * A visible element that would fit on the canvas sits partly outside it, not moving, for a while.
 * Moving exits/entries and zoomed-in camera views are excluded.
 */
export const offCanvasAtRest: Rule = (ctx) => {
  const { tl, canvas, opt } = ctx;
  const out: Finding[] = [];
  // An unpainted container is only as wide as what it paints: judge it by its painted descendants' union,
  // so a big transparent wrapper around on-screen cards is not "off-canvas".
  const children = new Map<string, ElementTrack[]>();
  for (const e of tl.elements) if (e.parent) children.set(e.parent, [...(children.get(e.parent) ?? []), e]);
  const paintedUnion = (t: ElementTrack, frame: number): Box | undefined => {
    let l = Infinity, top = Infinity, r = -Infinity, b = -Infinity;
    const visit = (e: ElementTrack) => {
      for (const c of children.get(e.id) ?? []) {
        const s = sampleAt(c, frame);
        if (s && c.kind !== "container" && s.opacity > 0.05) {
          const v = visibleBox(s);
          if (v.w * v.h > 0) { l = Math.min(l, v.x); top = Math.min(top, v.y); r = Math.max(r, v.x + v.w); b = Math.max(b, v.y + v.h); }
        }
        visit(c);
      }
    };
    visit(t);
    return l === Infinity ? undefined : { x: l, y: top, w: r - l, h: b - top };
  };
  for (const t of tl.elements) {
    // svg boxes are drawing areas, not painted extent (a half-drawn stroke sits in a big svg)
    if (t.kind === "svg" || allowedInTree(ctx, t, "off-canvas-at-rest")) continue;
    for (const run of contiguousRuns(t.samples)) {
      let start = -1;
      let minInside = 1;
      const flush = (endIdx: number) => {
        if (start >= 0 && endIdx - start + 1 >= opt.minRestFrames) {
          const a = run[start]!;
          const b = run[endIdx]!;
          out.push({
            rule: "off-canvas-at-rest",
            severity: "error",
            element: t.id,
            frames: [a.frame, b.frame],
            message: `${t.label} rests partly off-canvas (${Math.round((1 - minInside) * 100)}% outside) for ${endIdx - start + 1} frames.`,
            measured: { outsideFraction: fmt(1 - minInside), restFrames: endIdx - start + 1 },
            hint: "Move it inside the frame, make it smaller, or mark data-lint-allow=\"off-canvas-at-rest\" if the crop is intended.",
          });
        }
        start = -1;
        minInside = 1;
      };
      for (let i = 0; i < run.length; i++) {
        const s = run[i]!;
        const prev = run[i - 1];
        // must fit on the canvas, and not be a canvas-sized layer (scene or camera group that pans)
        const fits =
          s.box.w <= tl.width && s.box.h <= tl.height && s.box.w * s.box.h < tl.width * tl.height * 0.9;
        // judge what the viewer can see: a masked part is not off-canvas, a fully masked element is not visible
        const painted = t.kind === "container" ? paintedUnion(t, s.frame) : visibleBox(s);
        const vis = painted ?? { x: 0, y: 0, w: 0, h: 0 };
        const inside = vis.w * vis.h > 0 ? insideFraction(vis, canvas) : 1;
        const still =
          prev !== undefined &&
          Math.hypot(center(s.box).x - center(prev.box).x, center(s.box).y - center(prev.box).y) < opt.restSpeed &&
          Math.abs(s.box.w - prev.box.w) < opt.restSpeed;
        const bad =
          fits && s.opacity >= 0.5 && inside > 0.02 && inside < 0.9 && still && s.box.w * s.box.h > 64 &&
          !insideZoom(ctx, t, s.frame);
        // a bar left peeking along a whole edge on purpose (a border stripe), not a parked card
        if (bad && !s.text && t.kind === "box" && edgeStripe(vis, canvas)) { flush(i - 1); continue; }
        if (bad) {
          if (start < 0) start = i;
          minInside = Math.min(minInside, inside);
        } else flush(i - 1);
      }
      flush(run.length - 1);
    }
  }
  return dedupeByAncestor(ctx, out);
};

/**
 * offscreen-change [error]
 * Text changes (typing, counters) while the element is mostly outside the canvas but visible.
 * The viewer cannot see the change happen.
 */
export const offscreenChange: Rule = (ctx) => {
  const { tl, canvas } = ctx;
  const out: Finding[] = [];
  for (const t of tl.elements) {
    if (allowed(t, "offscreen-change") || !t.samples.some((s) => s.text)) continue;
    let first = -1;
    let last = -1;
    let changes = 0;
    let minInside = 1;
    const flush = () => {
      if (changes >= 2) {
        out.push({
          rule: "offscreen-change",
          severity: "error",
          element: t.id,
          frames: [first, last],
          message: `${t.label} changes ${changes} times while ${Math.round((1 - minInside) * 100)}% off-canvas.`,
          measured: { changes, outsideFraction: fmt(1 - minInside) },
          hint: "Point the camera at the element while its text changes (zoom origin or pan target).",
        });
      }
      first = -1;
      changes = 0;
      minInside = 1;
    };
    for (let i = 1; i < t.samples.length; i++) {
      const s = t.samples[i]!;
      const p = t.samples[i - 1]!;
      if (s.frame !== p.frame + 1) {
        flush();
        continue;
      }
      // judge where the glyphs are, not the (often much wider) element box
      const inside = insideFraction(s.textBox ?? s.box, canvas);
      const vb = visibleBox(s);
      const masked = !!s.clipBox && vb.w * vb.h === 0; // hidden behind a mask, not off screen
      if (s.text !== p.text && s.opacity >= 0.5 && inside < 0.5 && !masked) {
        if (first < 0) first = s.frame;
        last = s.frame;
        changes++;
        minInside = Math.min(minInside, inside);
      } else if (first >= 0 && s.frame - last > 3) flush();
    }
    flush();
  }
  return dedupeByAncestor(ctx, out);
};

interface Motion {
  path: Vec2[];
  frames: number[];
  sp: number[];
}

function motionOf(run: readonly ElementSample[]): Motion {
  const path = run.map((s) => center(s.box));
  return { path, frames: run.map((s) => s.frame), sp: speeds(path) };
}

/**
 * momentum-reset [warning]
 * An element moves, stops completely for a few frames, then moves on in the same direction.
 * Two moves that should read as one continuous motion.
 */
export const momentumReset: Rule = (ctx) => {
  const { tl, opt } = ctx;
  const out: Finding[] = [];
  const minPeak = opt.minResetPeak * tl.height;
  for (const t of tl.elements) {
    if (allowed(t, "momentum-reset") || t.role === "cursor") continue;
    for (const run of contiguousRuns(t.samples)) {
      const m = motionOf(run);
      const segs = motionSegments(m.sp, opt.restSpeed);
      for (let i = 0; i + 1 < segs.length; i++) {
        const a = segs[i]!;
        const b = segs[i + 1]!;
        const gap = b.start - a.end - 1;
        if (gap < 1 || gap > opt.maxResetGap) continue;
        // one-frame jumps (typing caret, counters, stepped motion) are not continuous moves
        if (a.end - a.start + 1 < opt.minMoveFrames || b.end - b.start + 1 < opt.minMoveFrames) continue;
        const peakA = Math.max(...m.sp.slice(a.start, a.end + 1));
        const peakB = Math.max(...m.sp.slice(b.start, b.end + 1));
        if (peakA < minPeak || peakB < minPeak) continue;
        const cos = dot(segmentDirection(m.path, a), segmentDirection(m.path, b));
        if (cos < 0.7) continue;
        out.push({
          rule: "momentum-reset",
          severity: "warning",
          element: t.id,
          frames: [m.frames[a.end + 1]!, m.frames[b.start]!],
          message: `${t.label} stops dead for ${gap} frame(s) between two moves in the same direction.`,
          measured: { stopFrames: gap, peakBefore: fmt(peakA), peakAfter: fmt(peakB), directionCos: fmt(cos) },
          hint: "Overlap the two animations so speed never reaches zero, or carry velocity across (ease-out into ease-in).",
        });
      }
    }
  }
  return dedupeByAncestor(ctx, out);
};

/**
 * linear-motion [warning]
 * A position move with constant speed from start to end (no ease). Allowed with data-lint-allow.
 */
export const linearMotion: Rule = (ctx) => {
  const { tl, opt } = ctx;
  const out: Finding[] = [];
  for (const t of tl.elements) {
    if (allowed(t, "linear-motion") || t.role === "cursor") continue;
    for (const run of contiguousRuns(t.samples)) {
      const m = motionOf(run);
      for (const seg of motionSegments(m.sp, opt.restSpeed)) {
        const len = seg.end - seg.start + 1;
        if (len < opt.linearMinFrames) continue;
        const p0 = m.path[seg.start]!;
        const p1 = m.path[seg.end + 1] ?? m.path[seg.end]!;
        const travel = Math.hypot(p1.x - p0.x, p1.y - p0.y);
        if (travel < opt.linearMinTravel * tl.height) continue;
        // only judge segments that start and end at rest (a full move, not a clipped one)
        if (seg.start === 0 || seg.end >= m.sp.length - 1) continue;
        const ratio = peakToMeanRatio(m.sp.slice(seg.start, seg.end + 1));
        if (!(ratio < opt.linearRatio)) continue;
        out.push({
          rule: "linear-motion",
          severity: "warning",
          element: t.id,
          frames: [m.frames[seg.start]!, m.frames[seg.end + 1] ?? m.frames[seg.end]!],
          message: `${t.label} moves ${Math.round(travel)}px at constant speed (peak/mean ${fmt(ratio)}), so it starts and stops abruptly.`,
          measured: { peakToMean: fmt(ratio), threshold: opt.linearRatio, frames: len, travelPx: Math.round(travel) },
          hint: "Add easing (e.g. Easing.inOut(Easing.cubic)) or a spring; mark data-lint-allow=\"linear-motion\" if constant speed is intended.",
        });
      }
      // size channel: a centered zoom does not move the center, so check scale separately
      const widths = run.map((s) => s.box.w);
      const dw = widths.slice(1).map((w, i) => Math.abs(w - widths[i]!));
      for (const seg of motionSegments(dw, opt.restSpeed)) {
        const len = seg.end - seg.start + 1;
        if (len < opt.linearMinFrames || seg.start === 0 || seg.end >= dw.length - 1) continue;
        const w0 = widths[seg.start]!;
        const w1 = widths[seg.end + 1]!;
        if (Math.abs(w1 - w0) < opt.linearMinTravel * tl.height || Math.min(w0, w1) <= 0) continue;
        // judge constant *relative* rate (log scale): a linear interpolation of scale is what agents write
        const ratio = peakToMeanRatio(dw.slice(seg.start, seg.end + 1));
        if (!(ratio < opt.linearRatio)) continue;
        const frames: [number, number] = [m.frames[seg.start]!, m.frames[seg.end + 1]!];
        if (out.some((f) => f.element === t.id && f.frames && f.frames[0] <= frames[1] && frames[0] <= f.frames[1])) continue;
        out.push({
          rule: "linear-motion",
          severity: "warning",
          element: t.id,
          frames,
          message: `${t.label} scales ${fmt(w1 / w0)}x at a constant rate (peak/mean ${fmt(ratio)}), so the zoom starts and stops abruptly.`,
          measured: { peakToMean: fmt(ratio), threshold: opt.linearRatio, frames: len, scale: fmt(w1 / w0) },
          hint: "Ease the scale interpolation (easing: Easing.inOut(Easing.cubic)) or drive it with a spring.",
        });
      }
    }
  }
  return dedupeByAncestor(ctx, out);
};

/** First activity interval (position, size or opacity change) of a track, in absolute frames. */
function firstActivity(t: ElementTrack, opt: RuleOptions): Segment | undefined {
  const act: number[] = [];
  const frames: number[] = [];
  for (let i = 1; i < t.samples.length; i++) {
    const s = t.samples[i]!;
    const p = t.samples[i - 1]!;
    if (s.frame !== p.frame + 1) break;
    const dPos = Math.hypot(center(s.box).x - center(p.box).x, center(s.box).y - center(p.box).y);
    const dSize = Math.abs(s.box.w - p.box.w) + Math.abs(s.box.h - p.box.h);
    const dOp = Math.abs(s.opacity - p.opacity) * 100;
    act.push(Math.max(dPos, dSize, dOp));
    frames.push(p.frame);
  }
  const seg = motionSegments(act, opt.restSpeed)[0];
  if (!seg) return undefined;
  return { start: frames[seg.start]!, end: frames[seg.end]! + 1 };
}

/**
 * sequential-siblings [warning]
 * Three or more sibling elements animate in strictly back-to-back intervals with no overlap.
 */
export const sequentialSiblings: Rule = (ctx) => {
  const { tl, opt } = ctx;
  const out: Finding[] = [];
  const children = new Map<string, ElementTrack[]>();
  for (const t of tl.elements) {
    if (!t.parent || t.samples.length === 0) continue;
    children.set(t.parent, [...(children.get(t.parent) ?? []), t]);
  }
  for (const [parentId, kids] of children) {
    const parent = ctx.byId.get(parentId);
    if (parent && allowed(parent, "sequential-siblings")) continue;
    const fullCanvas = (k: ElementTrack) =>
      k.samples.some((s) => s.box.w * s.box.h >= tl.width * tl.height * 0.9);
    const acts = kids
      .filter((k) => !allowed(k, "sequential-siblings") && !fullCanvas(k)) // scenes/layers are sequential by design
      .map((k) => ({ k, a: firstActivity(k, opt) }))
      .filter((x): x is { k: ElementTrack; a: Segment } => x.a !== undefined && x.a.end - x.a.start >= 2)
      .sort((x, y) => x.a.start - y.a.start);
    if (acts.length < 3) continue;
    const overlaps = acts.slice(1).map((x, i) =>
      overlapFraction({ start: acts[i]!.a.start, end: acts[i]!.a.end }, { start: x.a.start, end: x.a.end }),
    );
    const gaps = acts.slice(1).map((x, i) => x.a.start - acts[i]!.a.end);
    // beats far apart in time are separate moments, not a candidate for overlapping action
    if (overlaps.every((o) => o <= 0) && gaps.every((g) => g <= opt.maxSequenceGap)) {
      out.push({
        rule: "sequential-siblings",
        severity: "warning",
        element: parentId,
        frames: [acts[0]!.a.start, acts[acts.length - 1]!.a.end],
        message: `${acts.length} sibling animations under ${parent?.label ?? parentId} run strictly one after another with no overlap.`,
        measured: { siblings: acts.length, maxOverlap: fmt(Math.max(...overlaps)) },
        hint: "Start each animation before the previous one ends (overlapping action), or mark data-lint-allow=\"sequential-siblings\" on the parent if the beats must be separate.",
      });
    }
  }
  return out;
};

/** Visible part touches a canvas edge and runs along at least 90% of it. */
function edgeStripe(v: Box, c: Box): boolean {
  const left = v.x <= c.x + 0.5, right = v.x + v.w >= c.x + c.w - 0.5, top = v.y <= c.y + 0.5, bottom = v.y + v.h >= c.y + c.h - 0.5;
  const tall = Math.min(v.y + v.h, c.y + c.h) - Math.max(v.y, c.y) >= c.h * 0.9;
  const wide = Math.min(v.x + v.w, c.x + c.w) - Math.max(v.x, c.x) >= c.w * 0.9;
  return ((left || right) && tall) || ((top || bottom) && wide);
}

/** The part of the box not cut away by an ancestor's overflow clip (mask reveals). Empty box when fully masked. */
function visibleBox(s: ElementSample): Box {
  if (!s.clipBox) return s.box;
  const c = s.clipBox, b = s.box;
  const x = Math.max(b.x, c.x), y = Math.max(b.y, c.y);
  const w = Math.min(b.x + b.w, c.x + c.w) - x, h = Math.min(b.y + b.h, c.y + c.h) - y;
  return w > 0 && h > 0 ? { x, y, w, h } : { x, y, w: 0, h: 0 };
}

function isContent(t: ElementTrack, s: ElementSample, tl: Timeline): boolean {
  if ((s.text ?? "").trim().length > 0) return true;
  if (t.kind === "text") return false;
  if (t.kind === "media" || t.kind === "svg") return true;
  if (t.kind === "box") return s.box.w * s.box.h < tl.width * tl.height * 0.9;
  return false;
}

/**
 * blank-frames [error mid-video, warning at the edges]
 * Frames where no content element is visible on the canvas (only backgrounds or nothing).
 */
export const blankFrames: Rule = (ctx) => {
  if (ctx.tl.partial) return [];
  const { tl, canvas } = ctx;
  const visibleCount = new Map<number, number>();
  for (const f of tl.frames) visibleCount.set(f, 0);
  for (const t of tl.elements) {
    for (const s of t.samples) {
      const vb = visibleBox(s);
      if (s.opacity >= 0.05 && vb.w > 0 && vb.h > 0 && insideFraction(vb, canvas) > 0 && isContent(t, s, tl)) {
        visibleCount.set(s.frame, (visibleCount.get(s.frame) ?? 0) + 1);
      }
    }
  }
  const out: Finding[] = [];
  let start = -1;
  const first = tl.frames[0] ?? 0;
  const last = tl.frames[tl.frames.length - 1] ?? 0;
  // Content that faded or was masked out before the gap is a deliberate dip (fade through the background,
  // a beat of empty stage before a mask reveal). A timing gap is abrupt: content at full strength just vanishes.
  const leftGradually = (gapStart: number): boolean => {
    let any = false;
    for (const t of tl.elements) {
      const s = sampleAt(t, gapStart - 1);
      if (!s || s.opacity < 0.05 || !isContent(t, s, tl)) continue;
      const vb = visibleBox(s);
      if (vb.w * vb.h === 0 || insideFraction(vb, canvas) === 0) continue;
      any = true;
      const masked = vb.w * vb.h < s.box.w * s.box.h * 0.9;
      if (s.opacity >= 0.6 && !masked) return false;
    }
    return any;
  };
  const flush = (end: number) => {
    if (start >= 0 && end - start + 1 >= 2) {
      const edge = start === first || end === last;
      if (!edge && leftGradually(start)) { start = -1; return; }
      out.push({
        rule: "blank-frames",
        severity: edge ? "warning" : "error",
        frames: [start, end],
        message: `${end - start + 1} blank frame(s): nothing but background is visible.`,
        measured: { frames: end - start + 1 },
        hint: edge
          ? "Trim the composition or start content on frame 0."
          : "Overlap the outgoing and incoming scenes, or check Sequence from/duration math for a gap.",
      });
    }
    start = -1;
  };
  for (const f of tl.frames) {
    if ((visibleCount.get(f) ?? 0) === 0) {
      if (start < 0) start = f;
    } else flush(f - 1);
  }
  flush(last);
  return out;
};

/**
 * flash-frame [error]
 * Content that exists for only 1-2 frames: an element visible for a frame or two with nothing either side
 * (a leftover or early-mounted element at a cut), an element that drops out for a frame or two and comes back,
 * or an element that jumps away and snaps back. Nobody can read a 1-2 frame event; it reads as a glitch.
 */
/** The element moves at least its own size per frame around [f0, f1] (mounted samples, not only visible ones). */
function travelling(t: ElementTrack, f0: number, f1: number, frameHeight: number): boolean {
  const near = t.samples.filter((s) => s.frame >= f0 - 1 && s.frame <= f1 + 1);
  for (let k = 1; k < near.length; k++) {
    const a = near[k - 1]!, b = near[k]!;
    if (b.frame !== a.frame + 1) continue;
    const d = Math.hypot(center(b.box).x - center(a.box).x, center(b.box).y - center(a.box).y);
    if (d >= Math.max(frameHeight * 0.02, Math.min(b.box.w, b.box.h) * 0.5)) return true;
  }
  return false;
}

/** At frame `to`, a different visible element covers the box `t` had at frame `from`, with the same text if any. */
function handedOver(ctx: RuleContext, t: ElementTrack, from: number, to: number): boolean {
  const a = sampleAt(t, from);
  if (!a) return false;
  const related = new Set([t.id, ...ancestors(ctx, t).map((x) => x.id)]);
  for (const o of ctx.tl.elements) {
    if (related.has(o.id) || ancestors(ctx, o).some((x) => x.id === t.id)) continue;
    const b = sampleAt(o, to);
    if (!b || b.opacity < 0.3 || !isContent(o, b, ctx.tl)) continue;
    const ib = intersectArea(a.box, b.box);
    const union = a.box.w * a.box.h + b.box.w * b.box.h - ib;
    const sameText = !!a.text && a.text === b.text;
    // same text continuing within about a line of where it was, or the same box shape in place
    const near = Math.hypot(center(a.box).x - center(b.box).x, center(a.box).y - center(b.box).y) <= Math.max(a.box.h, 24);
    if (sameText && near) return true;
    // typing or deleting by replacing the element: one text continues the other from the same start
    const typed = !!a.text && !!b.text && a.text !== b.text && (b.text.startsWith(a.text) || a.text.startsWith(b.text));
    const sameStart = Math.abs(a.box.x - b.box.x) <= Math.max(a.box.h, 24) && Math.abs(a.box.y - b.box.y) <= Math.max(a.box.h, b.box.h) * 0.5;
    if (typed && sameStart) return true;
    if (union > 0 && ib / union >= 0.6 && !a.text && !b.text) return true;
  }
  return false;
}

/** Opacity right next to the gap is well below the element's level on that side: a deliberate dip, not a drop-out. */
function fadesThrough(t: ElementTrack, before: { start: number; end: number }, after: { start: number; end: number }, gap: { start: number; end: number }): boolean {
  const op = (f: number) => sampleAt(t, f)?.opacity ?? 0;
  const peak = (a: number, b: number) => { let m = 0; for (let f = a; f <= b; f++) m = Math.max(m, op(f)); return m; };
  const into = op(gap.start - 1), outOf = op(gap.end + 1);
  return into < 0.75 * peak(before.start, before.end) && outOf < 0.75 * peak(after.start, after.end);
}

function intersectArea(a: Box, b: Box): number {
  const w = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x);
  const h = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
  return w > 0 && h > 0 ? w * h : 0;
}

export const flashFrame: Rule = (ctx) => {
  const { tl, canvas, opt } = ctx;
  const out: Finding[] = [];
  const first = tl.frames[0] ?? 0;
  const last = tl.frames[tl.frames.length - 1] ?? 0;
  const max = opt.maxFlashFrames;
  for (const t of tl.elements) {
    if (allowedInTree(ctx, t, "flash-frame")) continue;
    // Content-ness is decided per element, not per frame: a shrinking full-screen panel crossing the
    // background-size threshold must not read as appearing. Text still needs its text to count as visible.
    if (!t.samples.some((s) => isContent(t, s, tl))) continue;
    const vis = new Map<number, ElementSample>();
    for (const s of t.samples) {
      const hasText = t.kind !== "text" || (s.text ?? "").trim().length > 0;
      const vb = visibleBox(s);
      if (s.opacity >= 0.3 && vb.w > 1 && vb.h > 1 && insideFraction(vb, canvas) > 0.2 && hasText) vis.set(s.frame, s);
    }
    if (vis.size === 0) continue;
    // runs of visible and hidden frames over the whole timeline
    const runs: { on: boolean; start: number; end: number }[] = [];
    for (const f of tl.frames) {
      const on = vis.has(f);
      const r = runs[runs.length - 1];
      if (r && r.on === on && r.end === f - 1) r.end = f;
      else runs.push({ on, start: f, end: f });
    }
    for (let i = 1; i < runs.length - 1; i++) {
      const r = runs[i]!;
      const len = r.end - r.start + 1;
      if (len > max || r.start === first || r.end === last) continue;
      const before = runs[i - 1]!, after = runs[i + 1]!;
      if (r.on) {
        // visible blip between hidden stretches longer than the blip itself
        if (before.end - before.start + 1 <= len || after.end - after.start + 1 <= len) continue;
        // content racing across the frame (fast scroll, particles) is travel, not something appearing in place
        if (travelling(t, r.start, r.end, tl.height)) continue;
        // handover: another element with the same look takes over in place (remount, branch switch)
        if (handedOver(ctx, t, r.start, r.start - 1) || handedOver(ctx, t, r.end, r.end + 1)) continue;
        out.push({
          rule: "flash-frame", severity: "error", element: t.id, frames: [r.start, r.end],
          message: `${t.label} is visible for only ${len} frame(s) (${r.start}${len > 1 ? `-${r.end}` : ""}) with nothing before or after: a flash frame.`,
          measured: { frames: len },
          hint: "Check the Sequence from/durationInFrames of this element and its neighbours for an off-by-one, or give it a real entrance and exit.",
        });
      } else {
        // drop-out: visible, hidden 1-2 frames, visible again
        if (before.end - before.start + 1 <= max || after.end - after.start + 1 <= max) continue;
        // only unmounting or fading counts; shrinking through zero (a coin spinning edge-on, a scale flip) is motion
        const gap = t.samples.filter((s) => s.frame >= r.start && s.frame <= r.end);
        if (gap.length === len && gap.every((s) => s.opacity >= 0.3)) continue;
        if (handedOver(ctx, t, r.start - 1, r.start)) continue;
        // fade-through (fade out, swap, fade in): opacity ramps on both sides, so nothing pops
        if (fadesThrough(t, before, after, r)) continue;
        out.push({
          rule: "flash-frame", severity: "error", element: t.id, frames: [r.start, r.end],
          message: `${t.label} disappears for ${len} frame(s) (${r.start}${len > 1 ? `-${r.end}` : ""}) and comes back: a drop-out flash.`,
          measured: { frames: len },
          hint: "Look for a Sequence gap or remount at this frame (e.g. two Sequences that meet with a gap of one frame) or an opacity keyframe that dips to 0.",
        });
      }
    }
    // jump-and-return: position leaves and comes back within maxFlashFrames
    const runsOn = contiguousRuns([...vis.values()]);
    const jump = canvas.h * opt.flashJump;
    for (const run of runsOn) {
      for (let i = 1; i + 1 < run.length; i++) {
        const a = center(run[i - 1]!.box);
        for (let k = 1; k <= max && i + k - 1 < run.length - 1; k++) {
          const b = center(run[i + k]!.box);
          const mids = run.slice(i, i + k).map((s) => center(s.box));
          const away = mids.every((m) => Math.hypot(m.x - a.x, m.y - a.y) > jump);
          if (away && Math.hypot(b.x - a.x, b.y - a.y) < jump * 0.1) {
            out.push({
              rule: "flash-frame", severity: "error", element: t.id, frames: [run[i]!.frame, run[i + k - 1]!.frame],
              message: `${t.label} jumps ${fmt(Math.hypot(mids[0]!.x - a.x, mids[0]!.y - a.y), 0)}px away for ${k} frame(s) and snaps back: a position glitch.`,
              measured: { frames: k, jumpPx: fmt(Math.hypot(mids[0]!.x - a.x, mids[0]!.y - a.y), 0) },
              hint: "A keyframe or Sequence offset is wrong for this frame; an inputRange edge often lands one frame off.",
            });
            i += k;
            break;
          }
        }
      }
    }
  }
  return dedupeByAncestor(ctx, out);
};

/**
 * freeze-frame [warning]
 * A moving element holds exactly still for 1-2 frames and then continues the same way at speed:
 * a duplicated frame. Repeated holds in one move are stutter (e.g. Math.floor(frame / 2) or a
 * lower-fps value driving a 30/60 fps composition). Not a judgement on holds: only exact zero-motion
 * frames inside an unbroken same-direction move are flagged.
 */
export const freezeFrame: Rule = (ctx) => {
  const { tl, opt } = ctx;
  const out: Finding[] = [];
  const minSpeed = Math.max(opt.restSpeed * 4, tl.height * 0.002);
  // Frames where any text changed. A caret or a box that grows with typed text moves only when a character
  // lands, so a "hold" between two text-change frames is the typing cadence, not a duplicated frame.
  const textChange = new Set<number>();
  for (const e of tl.elements) {
    for (let k = 1; k < e.samples.length; k++) {
      const a = e.samples[k - 1]!, b = e.samples[k]!;
      if (b.frame === a.frame + 1 && (a.text ?? "") !== (b.text ?? "")) textChange.add(b.frame);
    }
    // typing by replacing markup (innerHTML per keystroke) makes a new text element per character instead
    if (e.samples.some((s) => s.text)) for (const run of contiguousRuns(e.samples)) {
      textChange.add(run[0]!.frame);
      textChange.add(run[run.length - 1]!.frame + 1);
    }
  }
  for (const t of tl.elements) {
    if (allowedInTree(ctx, t, "freeze-frame")) continue;
    for (const run of contiguousRuns(t.samples)) {
      if (run.length < 6) continue;
      // A box that grows with one edge fixed (right-aligned counter, text getting longer) resizes; it does not move.
      // Track the edge that actually moves least, per axis, over the run.
      const spread = (vals: number[]) => Math.max(...vals) - Math.min(...vals);
      const xs = { l: run.map((s) => s.box.x), r: run.map((s) => s.box.x + s.box.w), c: run.map((s) => s.box.x + s.box.w / 2) };
      const ys = { t: run.map((s) => s.box.y), b: run.map((s) => s.box.y + s.box.h), c: run.map((s) => s.box.y + s.box.h / 2) };
      const xKey = (["l", "r", "c"] as const).reduce((a, b) => (spread(xs[b]) < spread(xs[a]) ? b : a), "c" as "l" | "r" | "c");
      const yKey = (["t", "b", "c"] as const).reduce((a, b) => (spread(ys[b]) < spread(ys[a]) ? b : a), "c" as "t" | "b" | "c");
      const pts = run.map((_, k) => ({ x: xs[xKey][k]!, y: ys[yKey][k]! }));
      const d = pts.slice(1).map((p, i) => ({ x: p.x - pts[i]!.x, y: p.y - pts[i]!.y }));
      const sp = d.map((v) => Math.hypot(v.x, v.y));
      const holds: [number, number][] = [];
      // Is this element moved by typing here? Most of its nearby moves land on frames where some text changed.
      const moveFrames = d.map((_, k) => (sp[k]! > 0.01 ? run[k + 1]!.frame : -1)).filter((f) => f >= 0);
      const typingDrivenAt = (frame: number) => {
        const near = moveFrames.filter((f) => Math.abs(f - frame) <= 6);
        return near.length >= 3 && near.filter((f) => textChange.has(f)).length / near.length >= 0.7;
      };
      for (let i = 1; i < d.length - 1; i++) {
        if (sp[i]! > 0.01) continue;
        let j = i;
        while (j + 1 < d.length && sp[j + 1]! <= 0.01) j++;
        const len = j - i + 1;
        const pre = d[i - 1]!, post = d[j + 1];
        // d[k] is the change that lands on frame run[k + 1]; a hold with no new character is typing cadence
        const holdFrames = run.slice(i + 1, j + 2).map((s) => s.frame);
        const preFrame = run[i]!.frame, postFrame = run[j + 2]?.frame ?? -1;
        const textDriven = !holdFrames.some((f) => textChange.has(f)) &&
          ((textChange.has(preFrame) && textChange.has(postFrame)) || typingDrivenAt(holdFrames[0]!));
        // a hold inside a smooth move; random per-frame jumps (grain, noise) that land twice on one spot are not
        const teleport = Math.max(sp[i - 1]!, sp[j + 1] ?? 0) > Math.hypot(tl.width, tl.height) * 0.15;
        if (len <= opt.maxFlashFrames && post && !textDriven && !teleport && sp[i - 1]! >= minSpeed && sp[j + 1]! >= minSpeed &&
          dot(pre, post) / (sp[i - 1]! * sp[j + 1]!) > 0.8) holds.push([run[i]!.frame + 1, run[j]!.frame + 1]);
        i = j;
      }
      if (holds.length === 0) continue;
      const stutter = holds.length >= 3;
      out.push({
        rule: "freeze-frame", severity: "warning", element: t.id, frames: [holds[0]![0], holds[holds.length - 1]![1]],
        message: stutter
          ? `${t.label} stutters: it holds still for a frame ${holds.length} times while moving the same way (frames ${holds.slice(0, 4).map((h) => h[0]).join(", ")}${holds.length > 4 ? ", ..." : ""}).`
          : `${t.label} freezes for ${holds[0]![1] - holds[0]![0] + 1} frame(s) at ${holds[0]![0]} in the middle of a move, then continues the same way.`,
        measured: { holds: holds.length },
        hint: stutter
          ? "Something quantises time: look for Math.floor/round on frame, a hard-coded lower fps, or a value sampled every other frame."
          : "A keyframe repeats the same value on consecutive frames, or two segments meet with a one-frame hold. Remove the duplicate keyframe.",
      });
    }
  }
  return dedupeByAncestor(ctx, out);
};

/**
 * cursor-click [warning] (needs data-lint-role="cursor" and data-lint-role="target")
 * At every cursor rest between moves: the hotspot (top-left of the cursor box) must be inside a target,
 * and the rest must last long enough for a click to read.
 */
export const cursorClick: Rule = (ctx) => {
  const { tl, opt } = ctx;
  const cursors = tl.elements.filter((t) => t.role === "cursor");
  const targets = tl.elements.filter((t) => t.role === "target");
  const out: Finding[] = [];
  for (const c of cursors) {
    for (const run of contiguousRuns(c.samples)) {
      const m = motionOf(run);
      const segs = motionSegments(m.sp, opt.restSpeed);
      for (let i = 0; i + 1 < segs.length; i++) {
        const restStart = segs[i]!.end + 1;
        const restEnd = segs[i + 1]!.start; // inclusive index into run
        const restFrames = restEnd - restStart + 1;
        const s = run[restStart]!;
        const hot = { x: s.box.x, y: s.box.y };
        if (restFrames < opt.minClickFrames) {
          out.push({
            rule: "cursor-click",
            severity: "warning",
            element: c.id,
            frames: [s.frame, run[restEnd]!.frame],
            message: `Cursor rests only ${restFrames} frame(s) before moving on; a click there is too brief to read.`,
            measured: { restFrames, min: opt.minClickFrames },
            hint: "Hold the cursor on the target for a few frames before the press and before the next move.",
          });
        }
        if (targets.length === 0) continue;
        const hit = targets.some((tg) => {
          const ts = sampleAt(tg, s.frame);
          return ts !== undefined && ts.opacity >= 0.5 && containsPoint(ts.box, hot);
        });
        if (!hit) {
          out.push({
            rule: "cursor-click",
            severity: "warning",
            element: c.id,
            frames: [s.frame, run[restEnd]!.frame],
            message: `Cursor rests at (${Math.round(hot.x)}, ${Math.round(hot.y)}) but not on any target element.`,
            measured: { x: Math.round(hot.x), y: Math.round(hot.y) },
            hint: "Aim the cursor path at the target's real position (read it from the same layout constants as the target).",
          });
        }
      }
    }
  }
  return out;
};

/* ---------------- match cuts ---------------- */

/** Visible span (opacity >= 0.3) of a track: first and last visible frames. */
function visibleSpan(t: ElementTrack): { first: ElementSample; last: ElementSample } | undefined {
  const vis = t.samples.filter((s) => s.opacity >= 0.3 && s.box.w > 0 && s.box.h > 0);
  if (vis.length < 2) return undefined;
  return { first: vis[0]!, last: vis[vis.length - 1]! };
}

/** Mean screen velocity (px/frame) of a track over [f0, f1]. */
function velocityOver(t: ElementTrack, f0: number, f1: number): Vec2 | undefined {
  const a = sampleAt(t, f0);
  const b = sampleAt(t, f1);
  if (!a || !b || f1 === f0) return undefined;
  const ca = center(a.box);
  const cb = center(b.box);
  return { x: (cb.x - ca.x) / (f1 - f0), y: (cb.y - ca.y) / (f1 - f0) };
}

/** Zoom rate d(ln w)/dframe over [f0, f1]. */
function zoomRateOver(t: ElementTrack, f0: number, f1: number): number | undefined {
  const a = sampleAt(t, f0);
  const b = sampleAt(t, f1);
  if (!a || !b || f1 === f0 || a.box.w <= 0 || b.box.w <= 0) return undefined;
  return Math.log(b.box.w / a.box.w) / (f1 - f0);
}

function peakSpeedBetween(t: ElementTrack, f0: number, f1: number): number {
  let peak = 0;
  for (let f = f0; f < f1; f++) {
    const v = velocityOver(t, f, f + 1);
    if (v) peak = Math.max(peak, Math.hypot(v.x, v.y));
  }
  return peak;
}

const norm = (v: Vec2) => Math.hypot(v.x, v.y);

interface CutPair {
  a: ElementTrack;
  b: ElementTrack;
  declared: boolean;
}

/** Pairs an outgoing element with the incoming one that continues it: by data-lint-match, else same text. */
function findCutPairs(ctx: RuleContext): CutPair[] {
  const { tl, opt } = ctx;
  const spans = new Map(tl.elements.map((t) => [t.id, visibleSpan(t)]));
  const pairs: CutPair[] = [];
  const near = (a: ElementTrack, b: ElementTrack) => {
    const sa = spans.get(a.id);
    const sb = spans.get(b.id);
    if (!sa || !sb) return false;
    const gap = sb.first.frame - sa.last.frame;
    // b must start around a's end, and must not have existed long before it
    return gap <= opt.maxCutGap && gap >= -Math.round(tl.fps * 0.5) && sb.first.frame > sa.first.frame;
  };
  const byMatch = new Map<string, ElementTrack[]>();
  for (const t of tl.elements) if (t.match) byMatch.set(t.match, [...(byMatch.get(t.match) ?? []), t]);
  for (const group of byMatch.values()) {
    for (const a of group) for (const b of group) if (a !== b && near(a, b)) pairs.push({ a, b, declared: true });
  }
  // undeclared: same non-trivial text in two different elements, one replacing the other
  const byText = new Map<string, ElementTrack[]>();
  for (const t of tl.elements) {
    if (t.match) continue;
    const s = visibleSpan(t);
    const text = s?.last.text?.trim();
    if (!text || text.length < 2) continue;
    byText.set(text, [...(byText.get(text) ?? []), t]);
  }
  for (const group of byText.values()) {
    if (group.length < 2 || group.length > 4) continue; // repeated labels (list items) are not continuations
    for (const a of group) for (const b of group) if (a !== b && a.parent !== b.parent && near(a, b)) pairs.push({ a, b, declared: false });
  }
  return pairs;
}

/**
 * match-cut-continuity [warning]
 * An object carried across a cut (data-lint-match, or the same text) must keep its momentum.
 * Flags: outgoing motion comes to rest before the cut and the incoming one restarts from rest
 * (the "finish, stop, start again" failure), speed or direction changes at the cut, and position jumps
 * for declared matches.
 */
export const matchCutContinuity: Rule = (ctx) => {
  const { tl, opt } = ctx;
  const out: Finding[] = [];
  const k = opt.cutWindow;
  const minPeak = opt.minResetPeak * tl.height;
  for (const { a, b, declared } of findCutPairs(ctx)) {
    if (allowed(a, "match-cut-continuity") || allowed(b, "match-cut-continuity")) continue;
    const sa = visibleSpan(a)!;
    const sb = visibleSpan(b)!;
    const T = sb.first.frame;
    const aEnd = Math.min(sa.last.frame, T);
    const vA = velocityOver(a, aEnd - k, aEnd);
    const vB = velocityOver(b, T, T + k);
    if (!vA || !vB) continue;
    const peakA = peakSpeedBetween(a, Math.max(sa.first.frame, aEnd - tl.fps), aEnd);
    const peakB = peakSpeedBetween(b, T, Math.min(sb.last.frame, T + tl.fps));
    const sA = norm(vA);
    const sB = norm(vB);
    const zA = zoomRateOver(a, aEnd - k, aEnd) ?? 0;
    const zB = zoomRateOver(b, T, T + k) ?? 0;
    const base = { element: b.id, frames: [aEnd - k, T + k] as [number, number] };
    const label = `${a.label} -> ${b.label}`;

    // 1. the named failure: outgoing settles, holds, then incoming starts from rest
    const movedBefore = peakA >= minPeak;
    const movesAfter = peakB >= minPeak;
    if (movedBefore && movesAfter && sA < 0.1 * peakA && sB < 0.1 * peakB) {
      let rest = 0;
      for (let f = aEnd; f > sa.first.frame; f--) {
        const v = velocityOver(a, f - 1, f);
        if (!v || norm(v) >= opt.restSpeed) break;
        rest++;
      }
      out.push({
        rule: "match-cut-continuity",
        severity: "warning",
        ...base,
        message: `${label}: the outgoing move comes to rest${rest ? ` ${rest} frame(s)` : ""} before the cut and the incoming move starts from rest, so one motion reads as two.`,
        measured: { outgoingSpeed: fmt(sA), outgoingPeak: fmt(peakA), incomingSpeed: fmt(sB), incomingPeak: fmt(peakB), restFramesBeforeCut: rest },
        hint: "Cut while the outgoing object is still moving and start the incoming one at that speed: end the outgoing ease before it settles (Easing.in) and begin the incoming one fast (Easing.out).",
      });
      continue;
    }
    // 2. both moving: speed and direction must carry over
    const vmax = Math.max(sA, sB);
    if (vmax >= minPeak * 0.5) {
      const mismatch = norm({ x: vB.x - vA.x, y: vB.y - vA.y }) / vmax;
      const cos = sA > 0 && sB > 0 ? dot(vA, vB) / (sA * sB) : 1;
      if (mismatch > opt.cutVelocityMismatch) {
        out.push({
          rule: "match-cut-continuity",
          severity: "warning",
          ...base,
          message: `${label}: velocity changes at the cut (${fmt(sA, 1)} -> ${fmt(sB, 1)} px/frame${cos < 0.8 ? `, direction turns ${Math.round((Math.acos(Math.max(-1, Math.min(1, cos))) * 180) / Math.PI)} deg` : ""}).`,
          measured: { outgoingSpeed: fmt(sA), incomingSpeed: fmt(sB), mismatch: fmt(mismatch), directionCos: fmt(cos), threshold: opt.cutVelocityMismatch },
          hint: "Match the incoming animation's starting speed and direction to the outgoing one's final speed.",
        });
      }
    }
    // 3. zoom carried across the cut
    const zmax = Math.max(Math.abs(zA), Math.abs(zB));
    if (zmax > 0.01 && Math.abs(zB - zA) / zmax > 0.5) {
      out.push({
        rule: "match-cut-continuity",
        severity: "warning",
        ...base,
        message: `${label}: zoom rate changes at the cut (${fmt(zA * 100, 1)}% -> ${fmt(zB * 100, 1)}% per frame).`,
        measured: { outgoingZoomRate: fmt(zA, 4), incomingZoomRate: fmt(zB, 4) },
        hint: "Continue the scale change into the incoming scene at the same rate.",
      });
    }
    // 4. declared matches should line up on screen
    if (declared) {
      // where the outgoing object would be at the cut frame if it kept its velocity
      const pa = center(sampleAt(a, aEnd)!.box);
      const expected = { x: pa.x + vA.x * (T - aEnd), y: pa.y + vA.y * (T - aEnd) };
      const pb = center(sb.first.box);
      const jump = Math.hypot(pb.x - expected.x, pb.y - expected.y);
      if (jump > 0.02 * tl.height) {
        out.push({
          rule: "match-cut-continuity",
          severity: "warning",
          ...base,
          message: `${label}: position jumps ${Math.round(jump)}px at the cut.`,
          measured: { jumpPx: Math.round(jump), threshold: Math.round(0.02 * tl.height) },
          hint: "Start the incoming element where the outgoing one ended (same screen position).",
        });
      }
    }
  }
  return out;
};

/**
 * unsettled-at-cut [warning]
 * An element is cut away (disappears while fully visible, or the video ends) while it is still
 * settling: decelerating toward a target or still oscillating. Typical cause: a spring or ease that is
 * longer than its Sequence.
 */
export const unsettledAtCut: Rule = (ctx) => {
  const { tl, opt } = ctx;
  const out: Finding[] = [];
  const lastFrame = tl.frames[tl.frames.length - 1] ?? 0;
  const outgoing = new Set(findCutPairs(ctx).map((p) => p.a.id));
  for (const t of tl.elements) {
    if (allowed(t, "unsettled-at-cut") || outgoing.has(t.id)) continue;
    for (const run of contiguousRuns(t.samples)) {
      const end = run[run.length - 1]!;
      if (run.length < 8 || end.opacity < 0.5) continue; // faded out first: not a hard cut
      // A --to boundary gives no evidence that the element disappears on the next frame.
      if (end.frame === lastFrame && lastFrame < tl.durationInFrames - 1) continue;
      if (insideFraction(end.box, ctx.canvas) < 0.5) continue; // exiting the frame
      const cutAway = end.frame === lastFrame || !sampleAt(t, end.frame + 1);
      if (!cutAway) continue;
      for (const channel of ["position", "scale"] as const) {
        const series =
          channel === "position"
            ? speeds(run.map((s) => center(s.box)))
            : run.slice(1).map((s, i) => Math.abs(s.box.w - run[i]!.box.w));
        const tail = series.slice(-3);
        const peak = Math.max(...series);
        const last = tail[tail.length - 1] ?? 0;
        if (peak < opt.minResetPeak * tl.height || last <= opt.restSpeed) continue;
        const decelerating = tail.length === 3 && tail[0]! >= tail[1]! && tail[1]! >= tail[2]!;
        if (!(decelerating && last < 0.25 * peak)) continue;
        out.push({
          rule: "unsettled-at-cut",
          severity: "warning",
          element: t.id,
          frames: [run[Math.max(0, run.length - 4)]!.frame, end.frame],
          message: `${t.label} is cut ${end.frame === lastFrame ? "at the end of the video" : "away"} while still settling (${channel} moving ${fmt(last, 2)} px/frame, ${Math.round((last / peak) * 100)}% of its peak).`,
          measured: { lastSpeed: fmt(last), peak: fmt(peak), ratio: fmt(last / peak) },
          hint: "Let the animation finish inside its Sequence: shorten the spring (durationInFrames, more damping) or lengthen the scene.",
        });
        break;
      }
    }
  }
  return dedupeByAncestor(ctx, out);
};

/**
 * jitter [warning]
 * Position or size flips direction on several consecutive frames. Typical causes: two animations
 * writing the same property, rounding to whole pixels against a moving parent, or noise.
 * A deliberate shake should be marked with data-lint-allow="jitter".
 */
export const jitter: Rule = (ctx) => {
  const { tl, opt } = ctx;
  const out: Finding[] = [];
  for (const t of tl.elements) {
    if (allowedInTree(ctx, t, "jitter")) continue;
    for (const run of contiguousRuns(t.samples)) {
      if (run.length < opt.jitterFlips + 2) continue;
      const channels: Record<string, number[]> = {
        x: run.map((s) => center(s.box).x),
        y: run.map((s) => center(s.box).y),
        size: run.map((s) => s.box.w),
      };
      for (const [name, vals] of Object.entries(channels)) {
        const d = vals.slice(1).map((v, i) => v - vals[i]!);
        let flips = 0;
        let start = -1;
        let amp = 0;
        let reported = false;
        for (let i = 1; i < d.length && !reported; i++) {
          const flip = Math.abs(d[i]!) > 0.5 && Math.abs(d[i - 1]!) > 0.5 && Math.sign(d[i]!) !== Math.sign(d[i - 1]!);
          if (flip) {
            if (flips === 0) start = i - 1;
            flips++;
            amp = Math.max(amp, Math.abs(d[i]!));
            if (flips >= opt.jitterFlips) {
              const frames: [number, number] = [run[start]!.frame, run[i + 1]!.frame];
              const writers = [...clockWriters(ctx, t, frames[0], frames[1]), ...tweenWriters(ctx, t, frames[0], frames[1])];
              out.push({
                rule: "jitter",
                // a proven second writer makes this a defect, not a suspicion
                severity: writers.length ? "error" : "warning",
                element: t.id,
                frames,
                message: `${t.label} ${name === "size" ? "size" : `${name} position`} reverses direction ${flips} frames in a row (up to ${fmt(amp, 1)}px per frame).` +
                  (writers.length ? ` Cause confirmed: two writers on one property (${writers.join("; ")}).` : " No second writer was found (no wall-clock animation or overlapping tween), so the cause is in the frame code."),
                measured: { flips, amplitudePx: fmt(amp, 1) },
                hint: writers.length
                  ? "Keep one writer: remove the CSS transition/animation, or the overlapping tween, so only one frame-driven value sets the property."
                  : "Check for two frame-driven values combined on one property (e.g. spring plus interpolate both added to translate), a value that alternates with frame parity, or mark a deliberate shake with data-lint-allow=\"jitter\".",
              });
              reported = true;
            }
          } else {
            flips = 0;
            amp = 0;
          }
        }
      }
    }
  }
  return dedupeByAncestor(ctx, out);
};

/** Wall-clock animations on the element or an ancestor within [f0, f1]. */
function clockWriters(ctx: RuleContext, t: ElementTrack, f0: number, f1: number): string[] {
  const found = new Set<string>();
  for (const e of [t, ...ancestors(ctx, t)]) {
    for (const s of e.samples) if (s.frame >= f0 && s.frame <= f1) for (const a of s.clockAnimations ?? []) found.add(`${a} on ${e.label}`);
  }
  return [...found];
}

/**
 * clock-animation [error]
 * A CSS transition, CSS animation or Web Animation is running on an element. These advance on the browser's
 * clock, not the frame number, so the rendered value depends on render speed: frames differ between renders and
 * fight the frame-driven value (the usual cause of jitter and of motion that looks fine in preview only).
 */
export const clockAnimation: Rule = (ctx) => {
  const out: Finding[] = [];
  for (const t of ctx.tl.elements) {
    if (allowedInTree(ctx, t, "clock-animation")) continue;
    const frames = t.samples.filter((s) => s.clockAnimations?.length);
    if (frames.length === 0) continue;
    const kinds = [...new Set(frames.flatMap((s) => s.clockAnimations!))];
    out.push({
      rule: "clock-animation", severity: "error", element: t.id,
      frames: [frames[0]!.frame, frames[frames.length - 1]!.frame],
      message: `${t.label} has ${kinds.join(", ")} running on the browser clock on ${frames.length} frame(s). It does not follow the frame number, so renders differ and it fights frame-driven values.`,
      measured: { frames: frames.length },
      hint: "Remove the CSS transition/animation (check classes, Tailwind transition-*/animate-* utilities, global CSS) and drive the value from useCurrentFrame() with interpolate() or spring().",
    });
  }
  return dedupeByAncestor(ctx, out);
};

/* ---------------- declared tweens (HyperFrames + GSAP) ---------------- */

const POSITION_PROPS = new Set(["x", "y", "xPercent", "yPercent", "left", "top", "right", "bottom", "z"]);
const SCALE_PROPS = new Set(["scale", "scaleX", "scaleY"]);
const ROTATION_PROPS = new Set(["rotation", "rotationX", "rotationY", "rotationZ"]);

function propKey(p: string): string {
  return p === "autoAlpha" ? "opacity" : p;
}

function tweenLabel(tw: Tween): string {
  const loc = tw.source ? ` at ${tw.source.file.replace(/^.*[\\/]/, "")}:${tw.source.line}` : "";
  return `${tw.ease} ${fmt(tw.from, 2)} -> ${fmt(tw.to, 2)} over frames ${fmt(tw.start, 1)}-${fmt(tw.end, 1)}${loc}`;
}

/** Tweens on (target, property), sorted by start. */
function tweensByTarget(tl: Timeline): Map<string, Tween[]> {
  const out = new Map<string, Tween[]>();
  for (const tw of tl.tweens ?? []) for (const target of tw.targets) {
    const key = `${target}|${propKey(tw.property)}`;
    out.set(key, [...(out.get(key) ?? []), tw]);
  }
  for (const list of out.values()) list.sort((a, b) => a.start - b.start || a.end - b.end);
  return out;
}

/** Pairs of declared tweens writing the same property of t (or an ancestor) at the same time within [f0, f1]. */
function tweenWriters(ctx: RuleContext, t: ElementTrack, f0: number, f1: number): string[] {
  if (!ctx.tl.tweens?.length) return [];
  const found = new Set<string>();
  const byTarget = tweensByTarget(ctx.tl);
  for (const e of [t, ...ancestors(ctx, t)]) {
    for (const [key, list] of byTarget) {
      if (!key.startsWith(`${e.id}|`)) continue;
      const live = list.filter((tw) => tw.start <= f1 + 0.5 && tw.end >= f0 - 0.5);
      for (let i = 0; i < live.length; i++) for (let j = i + 1; j < live.length; j++) {
        const a = live[i]!, b = live[j]!;
        if (Math.min(a.end, b.end) - Math.max(a.start, b.start) > 0.5) found.add(`two tweens on ${e.label} ${a.property} (${tweenLabel(a)}; ${tweenLabel(b)})`);
      }
    }
  }
  return [...found];
}

/** Value of a tween at a frame, from its sampled ease curve. */
function tweenValueAt(tw: Tween, frame: number): number {
  const curve = tw.easeCurve!;
  const p = Math.min(1, Math.max(0, (frame - tw.start) / Math.max(1e-9, tw.end - tw.start))) * (curve.length - 1);
  const i = Math.min(curve.length - 2, Math.floor(p));
  const e = curve[i]! + (curve[i + 1]! - curve[i]!) * (p - i);
  return tw.from + (tw.to - tw.from) * e;
}

/**
 * Where two overlapping tweens hand over: the later one should start from the earlier one's value at that
 * moment (a .to picks up the live value), and if the earlier outlives it, end where the earlier one is then.
 */
function declaredJump(ctx: RuleContext, t: ElementTrack, a: Tween, b: Tween): string | undefined {
  const p = propKey(a.property);
  const thr = p === "opacity" ? 0.1 : SCALE_PROPS.has(p) ? 0.03 : ROTATION_PROPS.has(p) ? 3 : p.endsWith("Percent") ? 2 : Math.max(6, ctx.tl.height * 0.006);
  if (a.from === a.to || b.from === b.to) return undefined; // a no-op tween writes nothing visible
  const atStart = Math.abs(b.from - tweenValueAt(a, b.start));
  const atEnd = a.end > b.end + 0.5 ? Math.abs(tweenValueAt(a, b.end) - b.to) : 0;
  const jump = Math.max(atStart, atEnd);
  if (jump <= thr) return undefined;
  const unit = p === "opacity" ? " opacity" : SCALE_PROPS.has(p) ? "x scale" : ROTATION_PROPS.has(p) ? " deg" : p.endsWith("Percent") ? "%" : "px";
  void t;
  return `${fmt(jump, p === "opacity" || SCALE_PROPS.has(p) ? 2 : 0)}${unit}`;
}

/** Largest one-frame change of the measured value a property drives, if it stands out from the motion around it. */
function measuredJump(ctx: RuleContext, t: ElementTrack, prop: string, f0: number, f1: number): string | undefined {
  const p = propKey(prop);
  const read: ((s: ElementSample) => number) | undefined =
    p === "opacity" ? (s) => s.opacity :
    /^(x|xPercent|left|right)$/.test(p) ? (s) => center(s.box).x :
    /^(y|yPercent|top|bottom)$/.test(p) ? (s) => center(s.box).y :
    SCALE_PROPS.has(p) ? (s) => s.box.w : undefined;
  if (!read) return "an unmeasured amount"; // rotation, skew: cannot tell from boxes, keep the declared overlap
  const delta = (lo: number, hi: number) => {
    const out: number[] = [];
    for (let f = Math.floor(lo); f < Math.ceil(hi); f++) {
      const a = sampleAt(t, f), b = sampleAt(t, f + 1);
      if (a && b) out.push(Math.abs(read(b) - read(a)));
    }
    return out;
  };
  const inside = delta(f0 - 1, f1 + 1);
  if (!inside.length) return undefined;
  const around = [...delta(f0 - 8, f0 - 1), ...delta(f1 + 1, f1 + 8)].sort((x, y) => x - y);
  const base = around.length ? around[Math.floor(around.length / 2)]! : 0;
  const floor = p === "opacity" ? 0.25 : SCALE_PROPS.has(p) ? Math.max(4, (sampleAt(t, Math.round(f0))?.box.w ?? 0) * 0.05) : Math.max(6, ctx.tl.height * 0.006);
  const max = Math.max(...inside);
  if (max <= Math.max(floor, base * 4)) return undefined;
  return p === "opacity" ? `${fmt(max, 2)} opacity` : `${fmt(max, 0)}px`;
}

/**
 * tween-conflict [error across timelines, warning within one]
 * Two declared tweens write the same property of the same element at the same time. Across two registered
 * timelines this breaks the HyperFrames render contract (each composition is seeked on its own, so the frame
 * depends on seek order). Within one timeline the later tween overrides the earlier mid-flight: the value jumps
 * where it starts or where the earlier one ends.
 */
export const tweenConflict: Rule = (ctx) => {
  const out: Finding[] = [];
  for (const [key, list] of tweensByTarget(ctx.tl)) {
    const t = ctx.byId.get(key.slice(0, key.indexOf("|")));
    if (!t || allowedInTree(ctx, t, "tween-conflict")) continue;
    for (let i = 0; i < list.length; i++) for (let j = i + 1; j < list.length; j++) {
      const a = list[i]!, b = list[j]!;
      const overlap = Math.min(a.end, b.end) - Math.max(a.start, b.start);
      if (overlap <= 0.5) continue;
      const cross = a.timeline !== b.timeline;
      // In one timeline the later tween often picks up the live value (a .to mid-flight): a smooth handoff.
      // Report it only when the frames show the value jumping during the overlap.
      const jump = cross ? undefined : a.easeCurve && b.easeCurve
        ? declaredJump(ctx, t, a, b)
        : measuredJump(ctx, t, a.property, Math.max(a.start, b.start), Math.min(a.end, b.end));
      if (!cross && !jump) continue;
      out.push({
        rule: "tween-conflict", severity: cross ? "error" : "warning", element: t.id,
        frames: [Math.floor(Math.max(a.start, b.start)), Math.ceil(Math.min(a.end, b.end))],
        message: `${t.label} ${a.property} is written by two tweens at once for ${fmt(overlap, 1)} frame(s): ${tweenLabel(a)}${cross ? ` (timeline ${a.timeline})` : ""}, and ${tweenLabel(b)}${cross ? ` (timeline ${b.timeline})` : ""}.` +
          (cross ? " Two timelines animating one property break the render contract: the frame depends on seek order." : ` The later tween takes over mid-flight and the value jumps by ${jump}.`),
        measured: { overlapFrames: fmt(overlap, 1) },
        ...(b.source ? { source: b.source } : a.source ? { source: a.source } : {}),
        hint: cross
          ? "Animate this property from one timeline only: move one tween into the other composition's timeline, or animate a wrapper element instead."
          : "Start the second tween when the first ends (or shorten the first), or merge them into one tween; animate a wrapper if both moves are wanted.",
      });
    }
  }
  return out;
};

/**
 * tween-waypoint-stop [warning]
 * Two back-to-back tweens move the same property the same way, and the first eases to a stop (ease ends at
 * zero speed) while the second eases from a stop: the element halts dead mid-move. Exact: read from the
 * declared eases, not measured from motion.
 */
export const tweenWaypointStop: Rule = (ctx) => {
  const { tl, opt } = ctx;
  const out: Finding[] = [];
  const minTravel = (p: string) =>
    SCALE_PROPS.has(p) ? 0.02 : ROTATION_PROPS.has(p) ? 2 : p.endsWith("Percent") ? 1 : tl.height * 0.01;
  for (const [key, list] of tweensByTarget(tl)) {
    const prop = key.slice(key.indexOf("|") + 1);
    if (!POSITION_PROPS.has(prop) && !SCALE_PROPS.has(prop) && !ROTATION_PROPS.has(prop)) continue;
    const t = ctx.byId.get(key.slice(0, key.indexOf("|")));
    if (!t || allowedInTree(ctx, t, "tween-waypoint-stop") || allowedInTree(ctx, t, "momentum-reset")) continue;
    for (let i = 0; i + 1 < list.length; i++) {
      const a = list[i]!, b = list[i + 1]!;
      const gap = b.start - a.end;
      if (gap < -0.5 || gap > opt.maxResetGap) continue;
      const da = a.to - a.from, db = b.to - b.from;
      if (Math.sign(da) === 0 || Math.sign(da) !== Math.sign(db)) continue;
      if (Math.abs(da) < minTravel(prop) || Math.abs(db) < minTravel(prop)) continue;
      // two comparable moves; a small settle (1.1 -> 1) before an exit is a landing, not a waypoint
      if (Math.min(Math.abs(da), Math.abs(db)) / Math.max(Math.abs(da), Math.abs(db)) < 0.25) continue;
      // the second must continue from where the first landed, else it is a jump, not a stop
      if (Math.abs(b.from - a.to) > Math.max(Math.abs(da), Math.abs(db)) * 0.1) continue;
      if (a.easeEndSlope > 0.15 || b.easeStartSlope > 0.15) continue;
      // a wipe that stops while it covers the whole frame: no edge is on screen, so the stop cannot be seen
      const atStop = sampleAt(t, Math.round(a.end));
      if (atStop && atStop.box.x <= 0.5 && atStop.box.y <= 0.5 && atStop.box.x + atStop.box.w >= tl.width - 0.5 && atStop.box.y + atStop.box.h >= tl.height - 0.5) continue;
      const stop = Math.round(a.end);
      out.push({
        rule: "tween-waypoint-stop", severity: "warning", element: t.id, frames: [Math.round(a.end), Math.round(b.start)],
        message: `${t.label} ${prop} stops dead at frame ${stop} between two tweens moving the same way: ${tweenLabel(a)} ends at rest, then ${tweenLabel(b)} starts from rest.`,
        measured: { gapFrames: fmt(gap, 1), endSlope: a.easeEndSlope, startSlope: b.easeStartSlope },
        ...(b.source ? { source: b.source } : a.source ? { source: a.source } : {}),
        hint: `Make it one move: a single tween from ${fmt(a.from, 1)} to ${fmt(b.to, 1)} (or GSAP keyframes with one ease), or keep speed at the seam with an ease-in on the first ("power2.in") and an ease-out on the second ("power2.out"). If the pause is the point, hold it for several frames and mark data-lint-allow="tween-waypoint-stop".`,
      });
    }
  }
  return out;
};

export const ALL_RULES: Record<string, Rule> = {
  "tween-conflict": tweenConflict,
  "tween-waypoint-stop": tweenWaypointStop,
  "clock-animation": clockAnimation,
  "match-cut-continuity": matchCutContinuity,
  "unsettled-at-cut": unsettledAtCut,
  jitter,
  "off-canvas-at-rest": offCanvasAtRest,
  "offscreen-change": offscreenChange,
  "momentum-reset": momentumReset,
  "linear-motion": linearMotion,
  "sequential-siblings": sequentialSiblings,
  "blank-frames": blankFrames,
  "flash-frame": flashFrame,
  "freeze-frame": freezeFrame,
  "cursor-click": cursorClick,
};

export function runRules(
  tl: Timeline,
  opts: Partial<RuleOptions> = {},
  only?: readonly string[],
): Finding[] {
  const ctx: RuleContext = {
    tl,
    canvas: { x: 0, y: 0, w: tl.width, h: tl.height },
    byId: new Map(tl.elements.map((e) => [e.id, e])),
    opt: { ...defaultOptions(tl.fps), ...opts },
  };
  const findings: Finding[] = [];
  for (const [id, rule] of Object.entries(ALL_RULES)) {
    if (only && !only.includes(id)) continue;
    findings.push(...rule(ctx));
  }
  // A 1-2 frame exact hold is reported once, as the more specific freeze-frame.
  const freezes = findings.filter((f) => f.rule === "freeze-frame" && f.frames);
  // A declared cause (tween-waypoint-stop, tween-conflict) replaces the measured momentum-reset / freeze-frame
  // symptoms on the same element and frames.
  const exact = findings.filter((f) => (f.rule === "tween-waypoint-stop" || f.rule === "tween-conflict") && f.frames);
  const near = (a: Finding, b: Finding, pad: number) =>
    a.element === b.element && a.frames![0] <= b.frames![1] + pad && b.frames![0] <= a.frames![1] + pad;
  const deduped = findings.filter((f) => !(f.rule === "momentum-reset" && f.frames && freezes.some((z) => near(f, z, 1))))
    .filter((f) => !((f.rule === "momentum-reset" || f.rule === "freeze-frame") && f.frames && exact.some((z) => near(f, z, ctx.opt.maxResetGap))));
  // A crash, or a video where nothing was found, is reported as its cause; blank frames are its symptom.
  const crashed = !!tl.pageErrors?.length;
  // one scene or the root's own clips may legitimately hold nothing tracked
  const empty = tl.elements.length === 0 && !tl.partial;
  const renderErrors: Finding[] = [];
  // reported even under --rules: a filtered run must not pass a video that crashed
  if (crashed || empty) {
    const first = tl.frames[0] ?? 0;
    renderErrors.push({
      rule: "render-error",
      severity: "error",
      composition: tl.composition,
      frames: [first, tl.frames[tl.frames.length - 1] ?? first],
      message: crashed
        ? `The composition threw while rendering: ${tl.pageErrors!.slice(0, 3).join(" | ")}. Frames after the error cannot be checked; fix the error first, then re-run.`
        : "No elements were found on any probed frame, so nothing could be checked. Check that the composition returns visible content and does not fail silently.",
      measured: { pageErrors: tl.pageErrors?.length ?? 0, elements: tl.elements.length },
    });
  }
  if (empty) return renderErrors;
  const kept = crashed ? deduped.filter((f) => f.rule !== "blank-frames") : deduped;
  return [...renderErrors, ...groupSimilar(kept)].map((finding) => {
    const element = finding.element ? ctx.byId.get(finding.element) : undefined;
    const source = finding.source ?? element?.source;
    const out: Finding = { ...finding, ...(source ? { source } : {}),
      ...(element?.animationSources?.length ? { animationSources: element.animationSources } : {}) };
    if (tl.framework === "hyperframes") {
      if (out.frames) out.seconds = [fmt(out.frames[0] / tl.fps, 2), fmt((out.frames[1] + 1) / tl.fps, 2)];
      const hint = frameworkHint("hyperframes", out);
      if (hint) out.hint = hint;
    }
    return out;
  }).sort((a, b) => (a.frames?.[0] ?? 0) - (b.frames?.[0] ?? 0));
}

/** Merge findings of the same rule on the same frames (e.g. siblings moved by one untracked camera). */
function groupSimilar(findings: Finding[]): Finding[] {
  const groups = new Map<string, Finding[]>();
  for (const f of findings) {
    const key = f.frames ? `${f.rule}|${f.severity}|${f.frames[0]}|${f.frames[1]}` : `${f.rule}|${Math.random()}`;
    groups.set(key, [...(groups.get(key) ?? []), f]);
  }
  return [...groups.values()].map((g) => {
    if (g.length === 1) return g[0]!;
    const first = g[0]!;
    return {
      ...first,
      message: `${first.message} Same on ${g.length - 1} other element(s).`,
      measured: { ...first.measured, elements: g.length },
    };
  });
}
