/**
 * Framework-specific fix hints. Rules write Remotion hints (Sequence, interpolate, spring); for other
 * frameworks the same finding gets the fix in that framework's terms. Matched on rule id plus the start of
 * the original hint, because some rules have several hints.
 */
import type { Finding, Framework } from "./ir.js";

interface HintOverride { rule: string; when?: string; hint: string }

const HYPERFRAMES: HintOverride[] = [
  { rule: "linear-motion", when: "Ease the scale", hint: "Give the scale tween an ease (e.g. ease: \"power2.inOut\"); GSAP's \"none\" is linear. Mark data-lint-allow=\"linear-motion\" if constant speed is intended." },
  { rule: "linear-motion", hint: "Give the tween an ease that fits its role (arrival \"expo.out\"/\"power4.out\", camera \"power2.inOut\", exit \"power3.in\"); ease: \"none\" is only for constant speed that is the point. Mark data-lint-allow=\"linear-motion\" if it is." },
  { rule: "blank-frames", when: "Overlap", hint: "Make the next scene's data-start meet the previous one's end (clips show over [start, start + duration)), or overlap them; check \"id + offset\" start expressions for a typo, which resolves to 0." },
  { rule: "flash-frame", when: "Check the Sequence", hint: "Check data-start/data-duration of this clip and its neighbours for an off-by-one-frame window ([start, start + duration) ends before its end), or give it a real entrance and exit tween." },
  { rule: "flash-frame", when: "Look for a Sequence gap", hint: "Look for two clips whose windows leave a gap of a frame, a scene host slot shorter than its timeline, or an opacity tween that dips to 0; animate a child with autoAlpha, never visibility/display on the .clip." },
  { rule: "flash-frame", when: "A keyframe", hint: "A tween position is off for this frame: check the position argument (absolute seconds) and from/to values of the tweens on this element, and prefer fromTo inside a scene (from records its start once and drifts on seek-back)." },
  { rule: "unsettled-at-cut", hint: "Let the move land before the clip ends: end the tween earlier (end state just before start + duration) or lengthen the scene's data-duration." },
  { rule: "momentum-reset", hint: "Make it one tween (or GSAP keyframes with one ease) instead of two that ease to a stop and start again, or match speeds at the seam (\"power2.in\" then \"power2.out\"). Mark data-lint-allow=\"momentum-reset\" if the pause is intended." },
  { rule: "freeze-frame", hint: "A value that holds for a frame mid-move: look for a stepped value (Math.floor of time, a lower-fps update in onUpdate) or a zero-length gap between two tweens; place tweens at absolute seconds." },
  { rule: "jitter", when: "Check for two", hint: "Check for two tweens or an onUpdate writing the same property (x from one tween and a transform set from another), layout measured inside onUpdate, or a value that alternates with frame parity; mark a deliberate shake with data-lint-allow=\"jitter\"." },
  { rule: "clock-animation", hint: "Remove the CSS transition (or the running animation) and drive the value from the composition's GSAP timeline; CSS @keyframes are fine when finite with animation-fill-mode: both, because the runtime seeks them." },
  { rule: "off-canvas-at-rest", hint: "Move it inside the frame (or the 90% action-safe box), make it smaller, or mark data-lint-allow=\"off-canvas-at-rest\" if the crop is intended (HyperFrames' own layout check also has data-layout-allow-overflow)." },
  { rule: "offscreen-change", hint: "Keep the changing text on screen while it changes: tween the camera/wrapper to it first, or change the text after it has arrived." },
];

const TABLE: Partial<Record<Framework, HintOverride[]>> = { hyperframes: HYPERFRAMES };

export function frameworkHint(framework: Framework, f: Pick<Finding, "rule" | "hint">): string | undefined {
  const list = TABLE[framework];
  if (!list) return undefined;
  const original = f.hint ?? "";
  return list.find((o) => o.rule === f.rule && (!o.when || original.startsWith(o.when)))?.hint ?? undefined;
}
