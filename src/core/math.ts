/**
 * Pure math primitives. No framework knowledge, no I/O.
 * Units: time in frames unless a function says otherwise; callers normalize by fps or frame height.
 */
import type { Box } from "./ir.js";

export interface Vec2 {
  x: number;
  y: number;
}

/** Central-difference derivative of a uniformly sampled series (one-sided at the ends). */
export function derivative(values: readonly number[], dt = 1): number[] {
  const n = values.length;
  if (n < 2) return values.map(() => 0);
  const out = new Array<number>(n);
  for (let i = 0; i < n; i++) {
    const prev = values[Math.max(0, i - 1)]!;
    const next = values[Math.min(n - 1, i + 1)]!;
    const span = (Math.min(n - 1, i + 1) - Math.max(0, i - 1)) * dt;
    out[i] = (next - prev) / span;
  }
  return out;
}

/** Per-frame speed |v| of a 2D path, using forward differences (speed[i] = |p[i+1]-p[i]|). */
export function speeds(path: readonly Vec2[]): number[] {
  const out: number[] = [];
  for (let i = 0; i + 1 < path.length; i++) {
    const a = path[i]!;
    const b = path[i + 1]!;
    out.push(Math.hypot(b.x - a.x, b.y - a.y));
  }
  return out;
}

/**
 * Peak-to-mean speed ratio of one motion segment.
 * Linear tween = 1.0, easeInOutSine ~1.57, easeInOutQuad 2.0, easeInOutCubic 3.0 (continuous limit).
 */
export function peakToMeanRatio(segmentSpeeds: readonly number[]): number {
  if (segmentSpeeds.length === 0) return NaN;
  const mean = segmentSpeeds.reduce((s, v) => s + v, 0) / segmentSpeeds.length;
  if (mean === 0) return NaN;
  return Math.max(...segmentSpeeds) / mean;
}

export interface Segment {
  /** First frame index (into the speed array) of the motion. */
  start: number;
  /** Last frame index (inclusive) of the motion. */
  end: number;
}

/** Split a speed series into motion segments where speed > eps, separated by rests. */
export function motionSegments(sp: readonly number[], eps: number): Segment[] {
  const segs: Segment[] = [];
  let start = -1;
  for (let i = 0; i < sp.length; i++) {
    const moving = sp[i]! > eps;
    if (moving && start < 0) start = i;
    if (!moving && start >= 0) {
      segs.push({ start, end: i - 1 });
      start = -1;
    }
  }
  if (start >= 0) segs.push({ start, end: sp.length - 1 });
  return segs;
}

/** Unit direction of the net displacement over a segment of a path. */
export function segmentDirection(path: readonly Vec2[], seg: Segment): Vec2 {
  const a = path[seg.start]!;
  const b = path[seg.end + 1] ?? path[seg.end]!;
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const len = Math.hypot(dx, dy);
  return len === 0 ? { x: 0, y: 0 } : { x: dx / len, y: dy / len };
}

export function dot(a: Vec2, b: Vec2): number {
  return a.x * b.x + a.y * b.y;
}

/* ---------------- Springs ---------------- */

export interface SpringConfig {
  mass: number;
  stiffness: number;
  damping: number;
}

/** Damping ratio zeta = c / (2 sqrt(k m)). */
export function dampingRatio(c: SpringConfig): number {
  return c.damping / (2 * Math.sqrt(c.stiffness * c.mass));
}

/** Fractional overshoot for an underdamped spring: exp(-pi zeta / sqrt(1 - zeta^2)); 0 if zeta >= 1. */
export function springOvershoot(c: SpringConfig): number {
  const z = dampingRatio(c);
  if (z >= 1) return 0;
  return Math.exp((-Math.PI * z) / Math.sqrt(1 - z * z));
}

/**
 * Frames until a unit spring (0 -> 1, starting at rest) stays within `tol` of the target,
 * by direct simulation (semi-implicit Euler at 1/(fps*substeps)). Returns Infinity if it never settles
 * within maxFrames.
 */
export function springSettleFrames(c: SpringConfig, fps: number, tol = 0.005, maxFrames = 3000): number {
  const sub = 16;
  const dt = 1 / (fps * sub);
  let x = 0;
  let v = 0;
  let lastOutside = 0;
  for (let f = 0; f <= maxFrames; f++) {
    if (Math.abs(x - 1) > tol || Math.abs(v) / fps > tol) lastOutside = f;
    if (f - lastOutside > fps) return lastOutside + 1;
    for (let s = 0; s < sub; s++) {
      const a = (-c.stiffness * (x - 1) - c.damping * v) / c.mass;
      v += a * dt;
      x += v * dt;
    }
  }
  return Infinity;
}

/* ---------------- Intervals ---------------- */

export interface Interval {
  start: number;
  end: number;
}

/**
 * Signed overlap of consecutive intervals a then b, as a fraction of the shorter one.
 * > 0 overlap, 0 touching, < 0 gap.
 */
export function overlapFraction(a: Interval, b: Interval): number {
  const lenA = a.end - a.start + 1;
  const lenB = b.end - b.start + 1;
  const shorter = Math.max(1, Math.min(lenA, lenB));
  return (a.end - b.start + 1) / shorter;
}

/* ---------------- Geometry ---------------- */

export function area(b: Box): number {
  return Math.max(0, b.w) * Math.max(0, b.h);
}

export function intersect(a: Box, b: Box): Box {
  const x = Math.max(a.x, b.x);
  const y = Math.max(a.y, b.y);
  const r = Math.min(a.x + a.w, b.x + b.w);
  const btm = Math.min(a.y + a.h, b.y + b.h);
  return { x, y, w: Math.max(0, r - x), h: Math.max(0, btm - y) };
}

/** Fraction of box `b` that lies inside `frame`. 1 = fully inside, 0 = fully outside. */
export function insideFraction(b: Box, frame: Box): number {
  const a = area(b);
  if (a === 0) return 1;
  return area(intersect(b, frame)) / a;
}

export function center(b: Box): Vec2 {
  return { x: b.x + b.w / 2, y: b.y + b.h / 2 };
}

export function containsPoint(b: Box, p: Vec2): boolean {
  return p.x >= b.x && p.x <= b.x + b.w && p.y >= b.y && p.y <= b.y + b.h;
}
