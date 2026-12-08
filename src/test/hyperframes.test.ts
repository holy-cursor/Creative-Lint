import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Timeline, Tween } from "../core/ir.js";
import { runRules } from "../core/rules.js";
import { formatFrameFinding } from "../core/diagnostics.js";
import { buildHtmlIndex, isHyperframesProject } from "../adapters/hyperframes/source-map.js";
import { timeline, track, tween } from "./helpers.js";

const hf = (tl: Timeline, tweens: Tween[]): Timeline => ({ ...tl, framework: "hyperframes", tweens });

function tw(p: Partial<Tween> & Pick<Tween, "start" | "end" | "from" | "to">): Tween {
  return { targets: ["box"], property: "x", ease: "power2.inOut", easeStartSlope: 0, easeEndSlope: 0, timeline: "scene", ...p };
}

/* ---------- tween-waypoint-stop ---------- */

test("tween-waypoint-stop: ease-out into ease-in the same way is a dead stop", () => {
  const box = track("box", 60, (f) => ({ x: f < 30 ? tween(f, 15, 30, 0, 500) : tween(f, 30, 45, 500, 1000), y: 400 }));
  const tweens = [
    tw({ start: 15, end: 30, from: 0, to: 500, ease: "power2.out", easeStartSlope: 2, easeEndSlope: 0 }),
    tw({ start: 30, end: 45, from: 500, to: 1000, ease: "power2.in", easeStartSlope: 0, easeEndSlope: 2 }),
  ];
  const f = runRules(hf(timeline([box]), tweens));
  const stop = f.filter((x) => x.rule === "tween-waypoint-stop");
  assert.equal(stop.length, 1);
  assert.deepEqual(stop[0]!.frames, [30, 30]);
  // the measured symptom is folded into the declared cause
  assert.equal(f.filter((x) => x.rule === "momentum-reset" || x.rule === "freeze-frame").length, 0);
  // HyperFrames findings carry seconds
  assert.deepEqual(stop[0]!.seconds, [1, 1.03]);
});

test("tween-waypoint-stop: speed kept at the seam, a reversal, or a small settle are not stops", () => {
  const box = track("box", 60, (f) => ({ x: f, y: 400 }));
  const keep = [
    tw({ start: 15, end: 30, from: 0, to: 500, easeEndSlope: 2 }),
    tw({ start: 30, end: 45, from: 500, to: 1000, easeStartSlope: 2 }),
  ];
  const reverse = [tw({ start: 15, end: 30, from: 0, to: 500 }), tw({ start: 30, end: 45, from: 500, to: 0 })];
  const settle = [
    tw({ property: "scale", start: 15, end: 20, from: 1.1, to: 1 }),
    tw({ property: "scale", start: 21, end: 30, from: 1, to: 0 }),
  ];
  for (const set of [keep, reverse, settle]) {
    assert.equal(runRules(hf(timeline([box]), set), {}, ["tween-waypoint-stop"]).length, 0);
  }
});

test("tween-waypoint-stop: a wipe that stops while covering the whole frame is not visible", () => {
  const curtain = track("box", 60, (f) => ({ x: f <= 30 ? tween(f, 15, 30, -1920, 0) : tween(f, 30, 45, 0, 1920), y: 0 }), { w: 1920, h: 1080 });
  const tweens = [
    tw({ property: "xPercent", start: 15, end: 30, from: -100, to: 0 }),
    tw({ property: "xPercent", start: 30, end: 45, from: 0, to: 100 }),
  ];
  assert.equal(runRules(hf(timeline([curtain]), tweens), {}, ["tween-waypoint-stop"]).length, 0);
});

/* ---------- tween-conflict ---------- */

test("tween-conflict: two timelines writing one property is an error", () => {
  const box = track("box", 60, (f) => ({ x: f * 10, y: 400 }));
  const tweens = [tw({ start: 10, end: 30, from: 0, to: 200, timeline: "main" }), tw({ start: 20, end: 40, from: 0, to: 200, timeline: "scene" })];
  const f = runRules(hf(timeline([box]), tweens), {}, ["tween-conflict"]);
  assert.equal(f.length, 1);
  assert.equal(f[0]!.severity, "error");
  assert.match(f[0]!.message, /render contract/);
});

test("tween-conflict: same timeline only when the frames show a jump", () => {
  // smooth handoff: the second tween picks up the live value
  const smooth = track("box", 60, (f) => ({ x: f * 10, y: 400 }));
  const tweens = [tw({ start: 10, end: 30, from: 0, to: 300 }), tw({ start: 20, end: 40, from: 200, to: 400 })];
  assert.equal(runRules(hf(timeline([smooth]), tweens), {}, ["tween-conflict"]).length, 0);
  // the second tween starts from a different value: the box teleports 250px at frame 21
  const jumpy = track("box", 60, (f) => ({ x: f <= 20 ? f * 10 : 450 + (f - 20) * 5, y: 400 }));
  const f = runRules(hf(timeline([jumpy]), tweens), {}, ["tween-conflict"]);
  assert.equal(f.length, 1);
  assert.equal(f[0]!.severity, "warning");
  assert.match(f[0]!.message, /jumps by 255px/);
});

test("jitter names overlapping tweens as the proven cause", () => {
  const box = track("box", 40, (f) => ({ x: 400 + (f % 2 ? 6 : -6), y: 400 }));
  const tweens = [tw({ start: 0, end: 39, from: 400, to: 400 }), tw({ start: 0, end: 39, from: 394, to: 406, timeline: "other" })];
  const j = runRules(hf(timeline([box], 40), tweens), {}, ["jitter"]);
  assert.equal(j.length, 1);
  assert.equal(j[0]!.severity, "error");
  assert.match(j[0]!.message, /two tweens on box x/);
});

/* ---------- clipping and HTML-era false alarms ---------- */

test("off-canvas-at-rest ignores masked parts, unpainted wrappers and edge stripes", () => {
  // title parked off-canvas but behind an overflow:hidden wrapper that is on screen
  const masked = track("title", 30, () => ({ x: -900, y: 400 }), { w: 1000, h: 120, kind: "text" });
  for (const s of masked.samples) { s.text = "HYPERFRAMES"; s.clipBox = { x: 160, y: 380, w: 1200, h: 200 }; }
  const wrapper = track("wrap", 30, () => ({ x: 240, y: 290 }), { w: 1440, h: 900, kind: "container" });
  const stripe = track("stripe", 30, () => ({ x: -168, y: 0 }), { w: 180, h: 1080 });
  const parked = track("card", 30, () => ({ x: 1800, y: 300 }), { w: 400, h: 200 });
  const f = runRules(timeline([masked, wrapper, stripe, parked], 30), {}, ["off-canvas-at-rest"]);
  assert.deepEqual(f.map((x) => x.element), ["card"]);
});

test("flash-frame: a fade-through text swap and typing by remount are not flashes", () => {
  // opacity ramps to 0 at frame 20, text swaps, ramps back
  const caption = track("cap", 40, (f) => ({ x: 400, y: 900, opacity: Math.min(1, Math.abs(f - 20) / 6), text: f < 20 ? "one" : "two" }), { kind: "text" });
  // a new span per keystroke: "P", "Py", "Pyt"... each shown 1-2 frames at the same start
  const word = "Python";
  const spans = Array.from({ length: word.length }, (_, k) => {
    const from = 10 + k * 2;
    const t = track(`s${k}`, 30, () => ({ x: 300, y: 500 }), { kind: "text", w: 30 * (k + 1), h: 60 });
    t.samples = t.samples.filter((s) => s.frame >= from && (k === word.length - 1 || s.frame < from + 2));
    for (const s of t.samples) s.text = word.slice(0, k + 1);
    return t;
  });
  const f = runRules(timeline([caption, ...spans], 40), {}, ["flash-frame"]);
  assert.equal(f.length, 0, f.map(formatFrameFinding).join("\n"));
});

/* ---------- source map ---------- */

test("HTML source map: ids, classes, literal and bound GSAP selectors with positions", () => {
  const dir = mkdtempSync(join(tmpdir(), "cl-hf-"));
  mkdirSync(join(dir, "compositions"));
  writeFileSync(join(dir, "index.html"), `<div id="root" data-composition-id="main" data-duration="4">\n  <div id="intro" data-composition-id="intro" data-composition-src="compositions/intro.html"></div>\n</div>`);
  writeFileSync(join(dir, "compositions", "intro.html"), [
    "<template>",
    '  <div id="root" data-composition-id="intro">',
    '    <h1 id="title" class="clip headline">Hi</h1>',
    '    <img class="logo" src="assets/logo.png">',
    "  </div>",
    "  <script>",
    "    const pieces = { a: '[data-composition-id=\"intro\"] .logo' };",
    "    const tl = gsap.timeline({ paused: true });",
    '    tl.fromTo("#title", { opacity: 0 }, { opacity: 1, y: 0, duration: 0.5, ease: "expo.out" }, 0.4);',
    "    tl.to(pieces.a, { x: 100, duration: 1 }, 1.5);",
    "  </script>",
    "</template>",
  ].join("\n"));
  assert.ok(isHyperframesProject(dir));
  const idx = buildHtmlIndex(dir);
  const intro = idx.files.get(idx.compositionFile.get("intro")!)!;
  assert.equal(intro.ids.get("title")?.line, 3);
  assert.equal(intro.classes.get("logo")?.[0]?.line, 4);
  assert.ok(intro.references.has("assets/logo.png"));
  assert.deepEqual(intro.calls.map((c) => [c.selector, c.method, c.at, c.source.line]), [
    ["#title", "fromTo", 0.4, 9],
    ['[data-composition-id="intro"] .logo', "to", 1.5, 10],
  ]);
  assert.deepEqual(intro.calls[0]!.props.sort(), ["opacity", "y"]);
});
