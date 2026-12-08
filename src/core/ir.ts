/**
 * Timeline IR: framework-neutral record of what every tracked element looks like at every frame.
 * Adapters (Remotion today) produce it; rules only read it.
 */

export interface Box {
  /** Left edge in output pixels. */
  x: number;
  /** Top edge in output pixels. */
  y: number;
  w: number;
  h: number;
}

export interface ElementSample {
  frame: number;
  box: Box;
  /** Product of the element's and all ancestors' opacity. */
  opacity: number;
  /** Own text content (direct text nodes) for text-bearing elements, otherwise undefined. */
  text?: string;
  /** Box of the rendered glyphs, which can be much smaller than the element box. */
  textBox?: Box;
  /** Region left visible by ancestors' overflow clipping (a mask), only when it crops this element. */
  clipBox?: Box;
  /**
   * Wall-clock animations running on the element at this frame (CSS transitions/animations, Web Animations),
   * e.g. "transition:transform", "animation:pulse". They write properties independently of the frame.
   */
  clockAnimations?: string[];
}

/** What kind of thing an element draws, used to tell content from containers. */
export type ElementKind = "text" | "media" | "svg" | "box" | "container";

export interface SourceLocation { file: string; line: number; column: number }

export interface ElementTrack {
  /** Stable id: `data-lint-id` if set, otherwise a DOM path. */
  id: string;
  /** Human label for messages (tag, text snippet). */
  label: string;
  kind: ElementKind;
  /** Original JSX location inserted into the probe bundle, never the project source. */
  source?: SourceLocation;
  /** Expressions statically referenced by the style. Candidates, not causal proof. */
  animationSources?: SourceLocation[];
  /** Optional role from `data-lint-role` (e.g. "cursor", "target"). */
  role?: string;
  /** Rule ids suppressed on this element via `data-lint-allow="rule-a,rule-b"`. */
  allow?: string[];
  /**
   * Match-cut key from `data-lint-match="name"`: the outgoing and incoming elements that carry the
   * same key are one continuous object across a cut.
   */
  match?: string;
  /** Parent track id, if the parent is tracked. */
  parent?: string;
  /** One entry per frame the element exists in the DOM, in frame order. */
  samples: ElementSample[];
}

/**
 * One property write declared by an animation library (GSAP today), read from the live timeline rather
 * than inferred from motion. Times are in frames of this timeline (fractional), values in the library's units.
 */
export interface Tween {
  /** Track ids of the elements this tween writes. */
  targets: string[];
  /** Property written, e.g. "x", "y", "scale", "rotation", "opacity". */
  property: string;
  start: number;
  end: number;
  from: number;
  to: number;
  /** Ease name for messages ("power2.out"), or "custom". */
  ease: string;
  /** Slope of the ease at its start and end (1 = linear). Near 0 means the value is at rest there. */
  easeStartSlope: number;
  easeEndSlope: number;
  /** Ease progress sampled at 21 even points of the tween, when known. */
  easeCurve?: number[];
  /** Registered timeline (HyperFrames composition id) that owns the tween. */
  timeline: string;
  source?: SourceLocation;
}

export type Framework = "remotion" | "hyperframes";

export interface Timeline {
  /** Which adapter produced it; selects framework-specific fix hints. Absent = remotion. */
  framework?: Framework;
  /**
   * Only part of what is on screen was tracked (one scene, or only the root's own clips): other layers may
   * cover these frames, so whole-frame rules (blank-frames) do not apply.
   */
  partial?: boolean;
  /** Declared animation writes, when the adapter can read them (HyperFrames + GSAP). */
  tweens?: Tween[];
  composition: string;
  fps: number;
  width: number;
  height: number;
  durationInFrames: number;
  /** Frames actually probed, in order. Rules assume a stride of 1 between consecutive entries. */
  frames: number[];
  elements: ElementTrack[];
  /** Uncaught errors the page threw while the frames were probed (the video crashed while rendering). */
  pageErrors?: string[];
}

export type Severity = "error" | "warning";

export interface Finding {
  source?: SourceLocation;
  animationSources?: SourceLocation[];
  composition?: string;
  rule: string;
  severity: Severity;
  message: string;
  element?: string;
  /** Inclusive frame range the finding applies to. */
  frames?: [number, number];
  /** The same range in seconds of the composition (HyperFrames places tweens in seconds). End is exclusive. */
  seconds?: [number, number];
  /** The measured values and thresholds, so the agent can act without a render. */
  measured?: Record<string, number>;
  hint?: string;
}
