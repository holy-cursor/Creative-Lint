import { test } from "node:test";
import assert from "node:assert/strict";
import {
  dampingRatio,
  overlapFraction,
  peakToMeanRatio,
  springOvershoot,
  springSettleFrames,
  motionSegments,
  insideFraction,
} from "../core/math.js";
import { runRules } from "../core/rules.js";
import { easeInOutCubic, linear, timeline, track, tween } from "./helpers.js";

/* ---------- math ---------- */

test("peak-to-mean ratio separates linear from eased motion", () => {
  const sample = (ease: (t: number) => number) => {
    const xs = Array.from({ length: 31 }, (_, i) => ease(i / 30) * 600);
    return xs.slice(1).map((x, i) => x - xs[i]!);
  };
  assert.ok(Math.abs(peakToMeanRatio(sample(linear)) - 1) < 1e-9);
  const cubic = peakToMeanRatio(sample(easeInOutCubic));
  assert.ok(cubic > 2.5 && cubic <= 3.0, `cubic ratio ${cubic}`);
});

test("spring formulas: critical damping has no overshoot, underdamped overshoots", () => {
  const critical = { mass: 1, stiffness: 100, damping: 20 };
  assert.ok(Math.abs(dampingRatio(critical) - 1) < 1e-12);
  assert.equal(springOvershoot(critical), 0);
  const bouncy = { mass: 1, stiffness: 100, damping: 4 }; // zeta = 0.2
  const os = springOvershoot(bouncy);
  assert.ok(Math.abs(os - Math.exp((-Math.PI * 0.2) / Math.sqrt(1 - 0.04))) < 1e-12);
  // underdamped settles slower than critical
  assert.ok(springSettleFrames(bouncy, 30) > springSettleFrames(critical, 30));
  // Remotion default-ish config (mass 1, stiffness 100, damping 10) settles in a finite time
  assert.ok(Number.isFinite(springSettleFrames({ mass: 1, stiffness: 100, damping: 10 }, 30)));
});

test("overlap fraction: overlap, touch, gap", () => {
  assert.ok(overlapFraction({ start: 0, end: 9 }, { start: 5, end: 14 }) > 0);
  assert.equal(overlapFraction({ start: 0, end: 9 }, { start: 10, end: 19 }), 0);
  assert.ok(overlapFraction({ start: 0, end: 9 }, { start: 15, end: 24 }) < 0);
});

test("motion segments split on rests", () => {
  const segs = motionSegments([0, 2, 3, 0, 0, 4, 4, 0], 0.25);
  assert.deepEqual(segs, [
    { start: 1, end: 2 },
    { start: 5, end: 6 },
  ]);
});

test("inside fraction", () => {
  const canvas = { x: 0, y: 0, w: 100, h: 100 };
  assert.equal(insideFraction({ x: 10, y: 10, w: 10, h: 10 }, canvas), 1);
  assert.equal(insideFraction({ x: 95, y: 0, w: 10, h: 10 }, canvas), 0.5);
  assert.equal(insideFraction({ x: 200, y: 0, w: 10, h: 10 }, canvas), 0);
});

/* ---------- rules ---------- */

const ids = (tl: ReturnType<typeof timeline>) => runRules(tl).map((f) => `${f.rule}:${f.element ?? ""}`);

test("off-canvas-at-rest flags a card parked half off the edge, not one sliding out", () => {
  const parked = track("parked", 60, () => ({ x: 1870, y: 400 })); // 50% outside on the right
  const exiting = track("exiting", 60, (f) => ({ x: tween(f, 0, 59, 800, 2100), y: 100 }));
  const found = ids(timeline([parked, exiting]));
  assert.ok(found.includes("off-canvas-at-rest:parked"));
  assert.ok(!found.includes("off-canvas-at-rest:exiting"));
});

test("off-canvas-at-rest ignores content inside a zoomed camera", () => {
  const cam = track("cam", 60, () => ({ x: -1000, y: -600, box: { x: -1000, y: -600, w: 4000, h: 2400 } }), {
    kind: "container",
  });
  const field = track("field", 60, () => ({ x: 1870, y: 400 }), { parent: "cam" });
  assert.ok(!ids(timeline([cam, field])).includes("off-canvas-at-rest:field"));
});

test("off-canvas-at-rest reports the outermost cropped element once, and parent opt-out covers children", () => {
  const panel = track("panel", 40, () => ({ x: 1500, y: 200 }), { kind: "container", w: 800, h: 600 });
  const card = track("card", 40, () => ({ x: 1600, y: 250 }), { parent: "panel", w: 500, h: 200 });
  const found = runRules(timeline([panel, card], 40), {}, ["off-canvas-at-rest"]);
  assert.deepEqual(found.map((f) => f.element), ["panel"]);
  const allowedPanel = { ...panel, allow: ["off-canvas-at-rest"] };
  assert.equal(runRules(timeline([allowedPanel, card], 40), {}, ["off-canvas-at-rest"]).length, 0);
});

test("offscreen-change uses the glyph box, not the wide element box", () => {
  const word = "campaign name";
  const wide = track(
    "wide",
    60,
    (f) => ({ x: -1500, y: 500, text: word.slice(0, Math.max(0, f - 10)) }),
    { kind: "text", w: 2000, h: 60 },
  );
  // glyphs sit on screen at the right end of a box that is mostly off-canvas
  for (const s of wide.samples) s.textBox = { x: 100, y: 510, w: 300, h: 40 };
  assert.equal(runRules(timeline([wide]), {}, ["offscreen-change"]).length, 0);
});

test("momentum-reset ignores one-frame steps (typing caret)", () => {
  const caret = track("caret", 60, (f) => ({ x: 100 + Math.floor(f / 3) * 18, y: 500 }), { w: 2, h: 30 });
  assert.equal(runRules(timeline([caret]), {}, ["momentum-reset"]).length, 0);
});

const easeIn = (t: number) => t * t * t;
const easeOut = (t: number) => 1 - Math.pow(1 - t, 3);
const between = (t: ReturnType<typeof track>, f0: number, f1: number) => ({
  ...t,
  samples: t.samples.filter((s) => s.frame >= f0 && s.frame <= f1),
});

test("match-cut-continuity flags finish-stop-start across a cut", () => {
  // outgoing eases to rest by frame 20, holds, disappears at 29; incoming appears at 30 from rest
  const a = between(track("out", 70, (f) => ({ x: tween(f, 0, 20, 100, 900), y: 400 }), { match: "card" }), 0, 29);
  const b = between(track("in", 70, (f) => ({ x: tween(f, 34, 54, 900, 1500), y: 400 }), { match: "card" }), 30, 69);
  const found = runRules(timeline([a, b], 70), {}, ["match-cut-continuity"]);
  assert.equal(found.length, 1, JSON.stringify(found));
  assert.match(found[0]!.message, /comes to rest/);
});

test("match-cut-continuity passes a move that carries its speed through the cut", () => {
  const a = between(track("out", 70, (f) => ({ x: tween(f, 0, 30, 0, 900, easeIn), y: 400 }), { match: "card" }), 0, 29);
  const b = between(track("in", 70, (f) => ({ x: tween(f, 30, 60, 900, 1800, easeOut), y: 400 }), { match: "card" }), 30, 69);
  const found = runRules(timeline([a, b], 70), {}, ["match-cut-continuity"]);
  assert.equal(found.length, 0, JSON.stringify(found));
});

test("match-cut-continuity flags a position jump on a declared match", () => {
  const a = between(track("out", 70, (f) => ({ x: tween(f, 0, 30, 0, 900, easeIn), y: 400 }), { match: "card" }), 0, 29);
  const b = between(track("in", 70, (f) => ({ x: tween(f, 30, 60, 1300, 2200, easeOut), y: 400 }), { match: "card" }), 30, 69);
  const found = runRules(timeline([a, b], 70), {}, ["match-cut-continuity"]);
  assert.ok(found.some((f) => /position jumps/.test(f.message)), JSON.stringify(found));
});

test("unsettled-at-cut flags a spring cut before it settles, not a finished move", () => {
  const spring = between(track("spring", 60, (f) => ({ x: 100 + 800 * (1 - Math.exp(-f / 8)), y: 300 })), 0, 25);
  const done = between(track("done", 60, (f) => ({ x: tween(f, 0, 15, 100, 900), y: 600 })), 0, 25);
  const keepGoing = track("bg", 60, () => ({ x: 10, y: 10 })); // keeps the timeline alive past frame 25
  const found = runRules(timeline([spring, done, keepGoing], 60), {}, ["unsettled-at-cut"]);
  assert.deepEqual(found.map((f) => f.element), ["spring"]);
});

test("jitter flags frame-to-frame back-and-forth, respects allow", () => {
  const shaky = track("shaky", 40, (f) => ({ x: f >= 10 && f <= 20 ? 500 + (f % 2 ? 3 : -3) : 500, y: 300 }));
  const shakeOk = track("shakeOk", 40, (f) => ({ x: f >= 10 && f <= 20 ? 500 + (f % 2 ? 3 : -3) : 500, y: 600 }), {
    allow: ["jitter"],
  });
  const found = runRules(timeline([shaky, shakeOk], 40), {}, ["jitter"]);
  assert.deepEqual(found.map((f) => f.element), ["shaky"]);
});

test("a partial probe ending is not treated as an animation cut", () => {
  const spring = track("spring", 60, (f) => ({ x: 100 + 800 * (1 - Math.exp(-f / 8)), y: 300 }));
  const partial = timeline([{ ...spring, samples: spring.samples.slice(0, 26) }], 60);
  partial.frames = partial.frames.slice(0, 26);
  assert.deepEqual(runRules(partial, {}, ["unsettled-at-cut"]), []);
});

test("offscreen-change flags typing that happens off-canvas", () => {
  const word = "campaign name";
  const typing = track(
    "input",
    60,
    (f) => ({ x: -300, y: 500, text: word.slice(0, Math.max(0, f - 10)) }),
    { kind: "text", w: 400, h: 60 },
  );
  const onScreen = track("visible", 60, (f) => ({ x: 500, y: 500, text: word.slice(0, Math.max(0, f - 10)) }), {
    kind: "text",
    w: 400,
    h: 60,
  });
  const found = ids(timeline([typing, onScreen]));
  assert.ok(found.includes("offscreen-change:input"));
  assert.ok(!found.includes("offscreen-change:visible"));
});

test("momentum-reset flags stop-and-go in one direction, not a continuous move", () => {
  const stopGo = track("stopgo", 60, (f) => ({
    x: f < 20 ? tween(f, 0, 19, 100, 600) : tween(f, 24, 43, 600, 1100),
    y: 300,
  }));
  const smooth = track("smooth", 60, (f) => ({ x: tween(f, 0, 43, 100, 1100), y: 600 }));
  const found = ids(timeline([stopGo, smooth]));
  assert.ok(found.includes("momentum-reset:stopgo"), found.join(","));
  assert.ok(!found.includes("momentum-reset:smooth"));
});

test("momentum-reset ignores a reversal (different direction)", () => {
  const back = track("back", 60, (f) => ({
    x: f < 20 ? tween(f, 0, 19, 100, 600) : tween(f, 23, 42, 600, 100),
    y: 300,
  }));
  assert.ok(!ids(timeline([back])).includes("momentum-reset:back"));
});

test("linear-motion flags constant speed, respects eased and allowed tracks", () => {
  const lin = track("lin", 60, (f) => ({ x: tween(f, 10, 40, 100, 900, linear), y: 100 }));
  const eased = track("eased", 60, (f) => ({ x: tween(f, 10, 40, 100, 900), y: 400 }));
  const allowedLin = track("ok", 60, (f) => ({ x: tween(f, 10, 40, 100, 900, linear), y: 700 }), {
    allow: ["linear-motion"],
  });
  const found = ids(timeline([lin, eased, allowedLin]));
  assert.ok(found.includes("linear-motion:lin"));
  assert.ok(!found.includes("linear-motion:eased"));
  assert.ok(!found.includes("linear-motion:ok"));
});

test("children moving with a flagged parent are not reported twice", () => {
  const parent = track("parent", 60, (f) => ({ x: tween(f, 10, 40, 100, 900, linear), y: 100 }), { w: 400, h: 400 });
  const child = track("child", 60, (f) => ({ x: tween(f, 10, 40, 120, 920, linear), y: 120 }), { parent: "parent" });
  const found = ids(timeline([parent, child]));
  assert.ok(found.includes("linear-motion:parent"));
  assert.ok(!found.includes("linear-motion:child"));
});

test("sequential-siblings flags back-to-back entrances, not overlapping ones", () => {
  const mk = (id: string, parent: string, start: number) =>
    track(id, 80, (f) => ({ x: 100, y: tween(f, start, start + 9, 900, 300) }), { parent });
  const seqParent = track("list", 80, () => ({ x: 0, y: 0, box: { x: 0, y: 0, w: 1920, h: 1080 } }), {
    kind: "container",
  });
  const ovParent = track("list2", 80, () => ({ x: 0, y: 0, box: { x: 0, y: 0, w: 1920, h: 1080 } }), {
    kind: "container",
  });
  const tl = timeline(
    [seqParent, mk("a", "list", 0), mk("b", "list", 11), mk("c", "list", 22), ovParent, mk("d", "list2", 0), mk("e", "list2", 4), mk("f", "list2", 8)],
    80,
  );
  const found = ids(tl);
  assert.ok(found.includes("sequential-siblings:list"), found.join(","));
  assert.ok(!found.includes("sequential-siblings:list2"));
});

test("blank-frames finds a gap between scenes", () => {
  const a = track("a", 60, (f) => ({ x: 100, y: 100, opacity: f < 25 ? 1 : 0 }));
  const b = track("b", 60, (f) => ({ x: 100, y: 100, opacity: f >= 30 ? 1 : 0 }));
  const blanks = runRules(timeline([a, b]), {}, ["blank-frames"]);
  assert.equal(blanks.length, 1);
  assert.deepEqual(blanks[0]!.frames, [25, 29]);
  assert.equal(blanks[0]!.severity, "error");
});

test("cursor-click: off-target rest and too-brief rest", () => {
  const button = track("btn", 60, () => ({ x: 150, y: 380, box: { x: 150, y: 380, w: 200, h: 60 } }), {
    role: "target",
  });
  // cursor goes to card center (900,400) instead of the button, rests 10 frames, then leaves
  const cursor = track(
    "cursor",
    60,
    (f) => ({ x: f < 20 ? tween(f, 0, 19, 1500, 900) : tween(f, 30, 45, 900, 1700), y: 400 }),
    { role: "cursor", w: 24, h: 24 },
  );
  const found = runRules(timeline([button, cursor]), {}, ["cursor-click"]);
  assert.ok(found.some((f) => f.message.includes("not on any target")));
  const brief = track(
    "cursor2",
    60,
    (f) => ({ x: f < 20 ? tween(f, 0, 19, 1500, 160) : tween(f, 21, 40, 160, 1700), y: 390 }),
    { role: "cursor", w: 24, h: 24 },
  );
  const found2 = runRules(timeline([button, brief]), {}, ["cursor-click"]);
  assert.ok(found2.some((f) => f.message.includes("too brief")), JSON.stringify(found2));
  assert.ok(!found2.some((f) => f.message.includes("not on any target")));
});

/* ---------- flash-frame / freeze-frame ---------- */

const only = (t: ReturnType<typeof track>, keep: (f: number) => boolean) => ({ ...t, samples: t.samples.filter((s) => keep(s.frame)) });

test("flash-frame: element visible for one frame between scenes", () => {
  const main = track("main", 60, () => ({ x: 900, y: 500 }));
  const leftover = only(track("leftover", 60, () => ({ x: 200, y: 200 })), (f) => f === 30);
  const found = runRules(timeline([main, leftover]), {}, ["flash-frame"]);
  assert.deepEqual(found.map((f) => [f.element, f.frames]), [["leftover", [30, 30]]]);
});

test("flash-frame: one-frame drop-out and jump-and-return; normal entrances are clean", () => {
  const dropout = only(track("dropout", 60, () => ({ x: 300, y: 800 })), (f) => f !== 25);
  const glitch = track("glitch", 60, (f) => ({ x: 900, y: f === 40 ? 100 : 500 }));
  const enter = only(track("enter", 60, (f) => ({ x: tween(f, 10, 30, 0, 900), y: 500 })), (f) => f >= 10);
  const found = runRules(timeline([dropout, glitch, enter]), {}, ["flash-frame"]);
  assert.deepEqual(found.map((f) => f.element).sort(), ["dropout", "glitch"]);
  const allowedTrack = { ...dropout, allow: ["flash-frame"] };
  assert.equal(runRules(timeline([allowedTrack]), {}, ["flash-frame"]).length, 0);
});

test("freeze-frame: one duplicated frame mid-move, and half-rate stutter", () => {
  const dup = track("dup", 60, (f) => ({ x: (f >= 21 ? f - 1 : f) * 20, y: 500 }));
  const half = track("half", 60, (f) => ({ x: Math.floor(f / 2) * 30, y: 300 }));
  const smooth = track("smooth", 60, (f) => ({ x: tween(f, 0, 50, 0, 1200), y: 700 }));
  const hold = track("hold", 60, (f) => ({ x: f < 20 ? f * 20 : f < 35 ? 400 : 400 + (f - 35) * 20, y: 900 }));
  const found = runRules(timeline([dup, half, smooth, hold]), {}, ["freeze-frame"]);
  const byId = new Map(found.map((f) => [f.element, f]));
  assert.ok(byId.get("dup")?.message.includes("freezes"), JSON.stringify(found));
  assert.ok(byId.get("half")?.message.includes("stutters"), JSON.stringify(found));
  assert.ok(!byId.has("smooth") && !byId.has("hold"), JSON.stringify(found));
});

/* ---------- clock-animation / jitter cause ---------- */

test("clock-animation flags a running CSS transition and jitter names it as the proven cause", () => {
  const shaky = track("shaky", 40, (f) => ({ x: 500 + (f % 2 ? 6 : 0) + f * 2, y: 500, clockAnimations: ["transition:transform"] } as never));
  shaky.samples.forEach((s) => { s.clockAnimations = ["transition:transform"]; });
  const plain = track("plain", 40, (f) => ({ x: 300 + (f % 2 ? 6 : 0) + f * 2, y: 200 }));
  const found = runRules(timeline([shaky, plain], 40), {}, ["clock-animation", "jitter"]);
  const clock = found.filter((f) => f.rule === "clock-animation");
  assert.deepEqual(clock.map((f) => f.element), ["shaky"]);
  const j = new Map(found.filter((f) => f.rule === "jitter").map((f) => [f.element, f]));
  assert.equal(j.get("shaky")?.severity, "error");
  assert.match(j.get("shaky")!.message, /Cause confirmed: .*transition:transform/);
  assert.equal(j.get("plain")?.severity, "warning");
  assert.match(j.get("plain")!.message, /No second writer was found/);
});

test("freeze-frame and flash-frame ignore typing cadence and size-threshold crossings", () => {
  // caret follows typed text: moves only when a character lands; one frame without a new character
  const chars = (f: number) => Math.floor(f * 0.9);
  const text = track("typed", 40, (f) => ({ x: 400, y: 500, text: "x".repeat(chars(f)) }), { kind: "text" });
  const caret = track("caret", 40, (f) => ({ x: 400 + chars(f) * 30, y: 500 }), { w: 3, h: 40 });
  // a full-screen panel shrinking through the 90%-of-canvas background threshold while fading out
  const panel = track("panel", 40, (f) => ({ box: { x: 100 + f * 5, y: 0, w: 1900 - f * 10, h: 1080 }, x: 0, y: 0, opacity: 1 - f / 45 } as never));
  const found = runRules(timeline([text, caret, panel], 40), {}, ["freeze-frame", "flash-frame"]);
  assert.deepEqual(found, []);
});

test("flash/freeze ignore a right-aligned counter, a coin spinning edge-on, fast scroll and a same-look handover", () => {
  // counter grows leftwards with its right edge fixed, digits added on uneven frames
  const counter = track("counter", 40, (f) => { const w = 20 + Math.floor(f / 2) * 8; return { box: { x: 1000 - w, y: 400, w, h: 20 }, x: 0, y: 0 } as never; });
  // coin spinning: width passes through 0 for one frame
  const coin = track("coin", 40, (f) => ({ box: { x: 700, y: 600, w: f === 20 ? 0 : 80, h: 80 }, x: 0, y: 0 } as never));
  // card scrolling past the top edge fast, visible 2 frames
  const card = only(track("card", 40, (f) => ({ x: 300, y: 60 - (f - 10) * 60 })), (f) => f >= 8 && f <= 14);
  // bubble A shown at frame 20 only, replaced by identical bubble B from 21
  const a = only(track("bubbleA", 40, () => ({ x: 1200, y: 800, text: "hello" })), (f) => f === 20);
  const b = only(track("bubbleB", 40, () => ({ x: 1200, y: 790, text: "hello" })), (f) => f >= 21);
  a.kind = "text"; b.kind = "text";
  assert.deepEqual(runRules(timeline([counter, coin, card, a, b], 40), {}, ["freeze-frame", "flash-frame"]), []);
});

test("render-error: a composition that threw is an error, and its blank frames are not reported", () => {
  const a = track("a", 30, () => ({ x: 100, y: 100 }));
  const tl = { ...timeline([a], 60), pageErrors: ["Cannot read properties of undefined"] };
  const out = runRules(tl, {}, ["blank-frames"]);
  assert.equal(out.length, 1);
  assert.equal(out[0]!.rule, "render-error");
  assert.equal(out[0]!.severity, "error");
  assert.match(out[0]!.message, /Cannot read properties/);
});

test("render-error: a video with no elements is an error instead of a blank-frames warning", () => {
  const out = runRules(timeline([], 60));
  assert.deepEqual(out.map((f) => [f.rule, f.severity]), [["render-error", "error"]]);
  // one scene alone may hold nothing tracked
  assert.deepEqual(runRules({ ...timeline([], 60), partial: true }).filter((f) => f.rule === "render-error"), []);
});
