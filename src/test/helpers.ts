import type { ElementKind, ElementSample, ElementTrack, Timeline } from "../core/ir.js";

export const easeInOutCubic = (t: number) => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2);
export const linear = (t: number) => t;

/** Interpolate x over [f0, f1] with an easing, clamped. */
export function tween(frame: number, f0: number, f1: number, from: number, to: number, ease = easeInOutCubic) {
  const t = Math.min(1, Math.max(0, (frame - f0) / (f1 - f0)));
  return from + (to - from) * ease(t);
}

export function track(
  id: string,
  frames: number,
  fn: (f: number) => Partial<ElementSample> & { x: number; y: number },
  extra: Partial<ElementTrack> & { kind?: ElementKind; w?: number; h?: number } = {},
): ElementTrack {
  const w = extra.w ?? 100;
  const h = extra.h ?? 100;
  const samples: ElementSample[] = [];
  for (let f = 0; f < frames; f++) {
    const r = fn(f);
    samples.push({
      frame: f,
      box: r.box ?? { x: r.x, y: r.y, w, h },
      opacity: r.opacity ?? 1,
      ...(r.text !== undefined ? { text: r.text } : {}),
    });
  }
  const { w: _w, h: _h, ...rest } = extra;
  return { id, label: id, kind: "box", samples, ...rest };
}

export function timeline(elements: ElementTrack[], frames = 60, fps = 30): Timeline {
  return {
    composition: "test",
    fps,
    width: 1920,
    height: 1080,
    durationInFrames: frames,
    frames: Array.from({ length: frames }, (_, i) => i),
    elements,
  };
}
