# creative-lint

**creative-lint: lint rules for code-generated video.** It catches the motion bugs that pass a code review and
ruin the render: an element resting half off-canvas, a one-frame flash, a duplicated frame, two animations
fighting over the same property, a move that stops dead mid-travel.

It works on [Remotion](https://www.remotion.dev/) and HeyGen's [HyperFrames](https://github.com/heygen-com/hyperframes),
and feeds its findings straight back to Claude Code, Codex and Hermes through post-edit hooks, so the agent that
wrote the bug is the one that fixes it.

No video is rendered and no pixels are captured. creative-lint builds the project, steps through every frame in
headless Chrome, and measures element boxes, opacity and text. It has 21 rules (6 code rules that read the source,
15 frame rules that read the measured frames). Each one flags something measurably broken, or something that
contradicts what the code itself declares. No taste calls.

It catches off-canvas elements, flash frames, freeze frames, blank frames, tween conflicts, momentum resets,
CSS transitions that follow the browser clock instead of the frame, and timeline math that does not add up.

## What a finding looks like

Real output from a HyperFrames test project with planted bugs (`creative-lint .`; paths shortened to the project folder):

```text
compositions\moves.html:18:8 warning [tween-waypoint-stop] t=1-1.03s (frames 30-30): #stopper x stops dead at frame 30 between two tweens moving the same way: power2.out 0 -> 500 over frames 15-30 at moves.html:17 ends at rest, then power2.in 500 -> 1000 over frames 30-45 at moves.html:18 starts from rest. Related animation expressions: compositions\moves.html:17:8, compositions\moves.html:18:8. Fix: Make it one move: a single tween from 0 to 1000 (or GSAP keyframes with one ease), or keep speed at the seam with an ease-in on the first ("power2.in") and an ease-out on the second ("power2.out"). If the pause is the point, hold it for several frames and mark data-lint-allow="tween-waypoint-stop".
compositions\layout.html:12:5 error [flash-frame] t=4.5-4.57s (frames 135-136): #blink is visible for only 2 frame(s) (135-136) with nothing before or after: a flash frame. Fix: Check data-start/data-duration of this clip and its neighbours for an off-by-one-frame window ([start, start + duration) ends before its end), or give it a real entrance and exit tween.

4 finding(s): 2 error(s), 2 warning(s)
```

Every finding carries the element's `file:line:column`, the frame range (and seconds on HyperFrames), the measured
values, the source lines of the animation that caused it, and a fix. `--json` gives the same as structured data,
so an agent can act without rendering anything.

## Install

creative-lint is not on npm yet. Install it from this repository:

```sh
git clone https://github.com/holy-cursor/Creative-Lint.git creative-lint
cd creative-lint
npm install
npm run build
```

Requirements: Node 20.19 or newer (on Node 22.0 to 22.12 npm prints an `EBADENGINE` warning for `eslint-visitor-keys`; it is harmless, and everything was verified on 22.12), and a Chromium: Remotion's cached
`chrome-headless-shell` in the project, or an installed Chrome or Edge.

## Quick start

```sh
# list composition ids (for --composition)
node <path-to>/creative-lint/dist/cli.js compositions <projectDir>

# 1. code rules on Remotion source (seconds, no browser); takes the source folder, not the project root
node <path-to>/creative-lint/dist/cli.js lint <projectDir>/src

# 2. frame probe: a Remotion composition, or a whole HyperFrames video
node <path-to>/creative-lint/dist/cli.js <projectDir> --composition <id>
node <path-to>/creative-lint/dist/cli.js <hyperframesProjectDir>

# keep checking on every save and write the latest findings for the agent hook
node <path-to>/creative-lint/dist/cli.js watch <projectDir> --out <projectDir>/.creative-lint/latest.json
```

Run both: `lint` checks the code rules only and the frame probe checks the frame rules only. Exit code 1 when any
error-severity finding exists. A composition that throws while rendering, or shows nothing, is reported as a
`render-error` finding with exit code 1, never as a pass. Progress lines go to stderr only on an interactive
terminal (`--verbose` forces them). Agent setup is under [Feedback after edits](#feedback-after-edits).

## How it compares

- **`@remotion/eslint-plugin`** reads Remotion source and already covers `Math.random()` and CSS transitions.
  creative-lint's code rules add interpolation, easing and timeline-math checks; use both.
- **`hyperframes check`** (HyperFrames' own CLI) runs static lint, layout overflow and WCAG contrast checks on a set
  of sampled moments (9 by default, optionally every tween boundary). creative-lint steps through every frame and
  compares frames with each other, which is what catches motion bugs a single still cannot show: flashes,
  duplicated frames, stops mid-move, two tweens fighting over one property. They complement each other; run both.
- **Rendering and reviewing the video** catches everything, slowly. creative-lint checks in seconds and does not
  replace a human review of taste, pacing or story.

## Code rules

| Rule | Default | Catches |
|---|---|---|
| `interpolate-strictly-increasing` | error | inputRange that is not strictly increasing, resolving `const` values and offsets (`SPLIT_END = COVER_START = 80`, `CLICK + 2, CLICK + 1`) |
| `interpolate-range-length` | error | inputRange and outputRange of different length |
| `no-hardcoded-fps` | error | `spring({ fps: 30 })`; suggests `fps` from `useVideoConfig()` |
| `interpolate-clamp` | warn | frame-driven `interpolate()` without explicit extrapolation (Remotion defaults to `extend`) |
| `eased-waypoint-stop` | warn | 3+ keyframes with ease-in/out: Remotion eases each segment separately, so the value stops dead at an inner keyframe it passes through in the same direction |
| `series-duration-mismatch` | error | a declared duration and its Series sum disagree, including offsets; resolves constants and symbolic sums |
| `frame-errors` / `frame-warnings` | off in `recommended`, on in `editor` | frame findings from `creative-lint watch`, reported on the JSX element and animation lines that produced them |

Constants resolve in the linted file and through relative imports (`import { SPLIT_END } from "./timing"`,
followed up to 3 files deep). Package imports and anything computed at runtime stay unknown, so nothing is claimed.

### ESLint (flat config)

```js
// eslint.config.js
import tsParser from "@typescript-eslint/parser";
import creativeLint from "creative-lint/eslint-plugin";

export default [
  {
    files: ["src/**/*.{ts,tsx}"],
    languageOptions: { parser: tsParser },
    ...creativeLint.configs.recommended,
  },
];
```

Install this checkout as a local dependency (`npm install <path-to>/creative-lint`) so `creative-lint/eslint-plugin` resolves.

**Editor underlines for frame findings.** Use `creativeLint.configs.editor` instead of `recommended` and keep
`creative-lint watch` running with `--out .creative-lint/latest.json`. The ESLint (or oxlint) editor extension then
underlines frame errors and warnings on their JSX element and on the `interpolate()`/`spring()` lines that feed it.
The rules find the nearest `.creative-lint/latest.json` above the file (or take `{ path }`), and use it only when the
check finished after the file's last save, so an underline never points at code that has since moved. The editor
re-lints when the file changes, so a fresh frame result appears on the next edit or when the file is reopened.

### oxlint

```json
{
  "jsPlugins": ["creative-lint/eslint-plugin"],
  "rules": {
    "creative-lint/interpolate-strictly-increasing": "error",
    "creative-lint/interpolate-range-length": "error",
    "creative-lint/no-hardcoded-fps": "error",
    "creative-lint/interpolate-clamp": "warn",
    "creative-lint/eased-waypoint-stop": "warn",
    "creative-lint/series-duration-mismatch": "error",
    "creative-lint/frame-errors": "error",
    "creative-lint/frame-warnings": "warn"
  }
}
```

Tested with oxlint 1.95.0, including the frame rules. Oxlint JS plugins are alpha upstream.

## Frame probe (Remotion)

```sh
creative-lint <projectDir> --composition <id> [--from N] [--to N] [--out timeline.json] [--json]
creative-lint probe <projectDir> --composition <id> --out timeline.json [--snap 120,340]
creative-lint check timeline.json [--rules off-canvas-at-rest,linear-motion] [--json]
```

(`creative-lint` here means `node <path-to>/creative-lint/dist/cli.js`.) `--snap` saves PNGs of chosen frames as evidence.

| Rule | Severity | Catches |
|---|---|---|
| `off-canvas-at-rest` | error | a visible element that would fit on canvas rests partly outside it (exits, zoomed cameras and canvas-sized layers excluded) |
| `offscreen-change` | error | text changes (typing, counters) while its glyphs are mostly off-canvas |
| `blank-frames` | error mid-video, warning at the edges | frames with nothing but background visible |
| `flash-frame` | error | content visible for only 1-2 frames (3 at 50/60 fps), content that drops out for 1-2 frames and returns, or an element that jumps away and snaps back |
| `freeze-frame` | warning | a moving element holds exactly still for 1-2 frames, then continues the same way (a duplicated frame); 3+ in one move is reported as stutter |
| `clock-animation` | error | a CSS transition, CSS animation or Web Animation actually running on an element (read from `document.getAnimations()`), so the value follows the browser clock, not the frame |
| `momentum-reset` | warning | an element moves, stops dead for a few frames, then continues the same direction |
| `linear-motion` | warning | constant-speed position moves or constant-rate zooms (no easing) |
| `sequential-siblings` | warning | 3+ sibling animations strictly back-to-back with no overlap |
| `cursor-click` | warning | cursor rests off its target or too briefly to read (needs `data-lint-role`) |
| `match-cut-continuity` | warning | declared matching elements jump in position, reset momentum, or change velocity across a cut |
| `unsettled-at-cut` | warning | an element disappears while its recent motion is still settling; this observes motion, not spring parameters |
| `jitter` | warning, error when the cause is proven | repeated frame-to-frame direction flips. When a wall-clock animation runs on the element or a parent during the flips, the second writer is named and it becomes an error; otherwise the message says the cause is in the frame code |


One guard sits outside the rules: when the composition throws while rendering, or no element appears on any frame,
the probe reports a single `render-error` (error) with the thrown message instead of a misleading `blank-frames`, and
the exit code is 1. It runs even with `--rules`.

### Annotations (optional)

| Attribute | Effect |
|---|---|
| `data-lint-id="hero"` | stable name in reports |
| `data-lint-allow="linear-motion,off-canvas-at-rest"` | intended exception; covers children for off-canvas |
| `data-lint-role="cursor"` / `"target"` | enables `cursor-click` |
| `data-lint-match="hero"` | declares that outgoing and incoming elements continue the same object across a cut |

## Frame probe (HyperFrames)

[HyperFrames](https://github.com/heygen-com/hyperframes) projects (an `index.html` with `data-composition-id`,
scenes loaded through `data-composition-src`, GSAP timelines in `window.__timelines`) are detected automatically.

```sh
creative-lint <projectDir> [--composition <id>] [--from N] [--to N] [--json]
```

Without `--composition` it checks the whole video. With a scene id it checks only that scene, in that scene's
own seconds. It compiles the project with `@hyperframes/core` (an optional dependency, verified with 0.10.18 on
Node 22.12; the HyperFrames CLI itself is not needed), opens the page in headless Chrome and seeks it the way the
HyperFrames renderer does (`__player.renderSeek`, clip windows from `data-start`/`data-duration`). fps comes from
the root's `data-fps`, else 30.

All the Remotion frame rules run on the same Timeline IR. On top of the measured motion, the probe reads each GSAP
tween from the live timelines (targets, property, from/to, start/end, ease curve), which adds two rules:

| Rule | Severity | Catches |
|---|---|---|
| `tween-conflict` | error across compositions, warning in one timeline | two tweens write the same property of the same element at once and the later one makes the value jump (judged from the declared values and ease curves; smooth hand-offs pass) |
| `tween-waypoint-stop` | warning | back-to-back tweens move a property the same way, the first eases out to rest and the second eases in from rest, so the element stops dead mid-move |

HyperFrames findings differ from Remotion's in three ways:

- **Source lines** point at the element in the scene's HTML (by `id`, else class) and at the `gsap.to/from/fromTo/set`
  call lines that write it, matched by selector and position argument.
- **Times** are shown in seconds of the composition (`t=1.5-1.57s`), the same seconds as the GSAP position
  argument, next to the frame range.
- **Fix hints** speak GSAP and clip windows (e.g. a flash frame suggests checking `data-start`/`data-duration`
  for an off-by-one-frame window) instead of `interpolate()`.

Mark an intended finding with `data-lint-allow="<rule>"` on the element, with an `<!-- intended: <reason> -->` comment.
Ancestors with `overflow: hidden` (mask reveals) are taken into account: what the mask hides counts as hidden.

**Watch mode** works the same way (`creative-lint watch <projectDir> --out .creative-lint/latest.json`). A save to a
scene file re-checks only that scene. An asset used only by some scenes re-checks those scenes. A change to
`index.html`, a file the root uses, or a file it cannot place re-checks everything. Temp files that are gone by the
time of the check (`sed -i`, editor swap files) and folder events are ignored. The browser stays warm: a scene
re-check took 1.2-1.7 s on the test project. The hook gives HyperFrames-specific resolve instructions
when the edited file is `.html` or the watcher reports a HyperFrames project.

## Feedback after edits

```sh
node <path-to>/creative-lint/dist/cli.js hook <projectDir>/src/Scene.tsx
node <path-to>/creative-lint/dist/cli.js watch <projectDir> --out <projectDir>/.creative-lint/latest.json
```

`hook` lints one edited file and prints feedback for the agent. `watch` keeps its browser and local server open
and rebuilds on saves in the project.

**Automatic composition selection.** Without `--composition`, it builds an import graph from the Remotion
entry point and re-checks only the compositions whose files changed. A shared helper re-checks every composition
that imports it. It checks all compositions when it cannot prove a composition is unaffected: the first run,
a dynamic `import()`/`require()` with a non-literal path, an unresolved relative import, or a change to
`public/`, `package.json`, `tsconfig*.json` or `remotion.config.*`. Findings for compositions not re-checked
are kept from their last check. Pass `--composition` (and optionally `--from`/`--to`) to pin one.

**Source lines for frame findings.** The probe bundle (never your files) tags each JSX element with its file
and line, plus the lines of the `interpolate()`, `spring()` or `interpolateColors()` calls feeding its `style`,
followed through local variables and imported helpers. Frame findings then start with the element's
`file:line:column` and end with `Related animation expressions: <file:line:column>, ...`; the hook passes
that text to the agent.

It registers before the first build, queues edits made during a check, and reports added and fixed findings.
Stop it with Ctrl+C. Build failures are recorded and the next save retries.

The output file has `checking`, `complete`, or `error` status. Writes replace the file atomically.
With `hook --runtime <same-output-path> --wait 30`, the hook waits for a check that began after the edited
file's modification time. Failure and timeout mean unchecked, never clean. Use one output file per watcher.
CSS and imported helper edits can request runtime feedback even when they have no static findings.

In the hook settings below, replace `<path-to>` with the absolute path of your creative-lint checkout.

### Claude Code

Merge this entry into the project's `.claude/settings.local.json`, preserving existing settings.
Omit `--runtime` for static-only feedback. Start watch mode separately for frame feedback.

```json
{
  "hooks": {
    "PostToolUse": [{
      "matcher": "Write|Edit|MultiEdit",
      "hooks": [{
        "type": "command",
        "command": "node <path-to>/creative-lint/dist/cli.js hook --runtime .creative-lint/latest.json --wait 30",
        "timeout": 45
      }]
    }]
  }
}
```

This uses the documented `decision: block` feedback response. The edit has already happened;
the response asks the agent to address the findings. [Claude Code hook reference](https://code.claude.com/docs/en/hooks).

### Codex

Codex PostToolUse hooks fire after `apply_patch` (matched as `apply_patch`, `Edit` or `Write`) and accept
the same `decision: block` response. The hook reads the file paths from the patch's `*** Update File:` /
`*** Add File:` / `*** Move to:` headers and lints each. Put this in the project's `.codex/hooks.json`
(or `~/.codex/hooks.json`), then trust it with `/hooks` in Codex; untrusted or changed hooks are skipped.
[Codex hook reference](https://developers.openai.com/codex/hooks).

```json
{
  "hooks": {
    "PostToolUse": [{
      "matcher": "apply_patch",
      "hooks": [{
        "type": "command",
        "command": "node <path-to>/creative-lint/dist/cli.js hook --runtime .creative-lint/latest.json --wait 30",
        "timeout": 45
      }]
    }]
  }
}
```

### Hermes Agent

Hermes shell hooks ignore `post_tool_call` output, so feedback goes through a small Python plugin in
`integrations/hermes/creative-lint/`. It uses `transform_tool_result` to append the findings to the
`write_file` or `patch` result the model reads (V4A patch headers are parsed like Codex's).

1. Copy `integrations/hermes/creative-lint` to `~/.hermes/plugins/creative-lint`.
2. Add `config.json` there: `{"cli": "<path-to>/creative-lint/dist/cli.js", "args": ["--runtime", ".creative-lint/latest.json", "--wait", "30"]}`
   (or set `CREATIVE_LINT_CLI` / `CREATIVE_LINT_HOOK_ARGS`).
3. Enable it: `hermes plugins enable creative-lint`. User plugins are off by default.

Relative paths resolve against `TERMINAL_CWD`, as Hermes's file tools do. Any plugin error leaves the result unchanged.

### Other agent platforms

Any platform that can run a command after a file edit and pass its output to the model can use
`hook`: send a JSON event on stdin with `cwd` and either `tool_input.file_path`/`path` or patch text in
`tool_input.command`/`patch`, and read `reason` from the `{"decision":"block"}` output (or use `--exit2`
for plain stderr text with exit code 2).

### Warnings must be resolved

Agents fix errors but skip warnings. Every hook message with findings therefore ends with instructions to
resolve each one: fix it, or mark it intended with a one-line reason, as
`// eslint-disable-next-line creative-lint/<rule> -- intended: <reason>` for code findings or
`data-lint-allow="<rule>"` on the JSX element (or HTML element) for frame findings. A marked finding stays quiet on
later checks, and the reason stays visible in review.

### Verification status

- Claude Code: real headless Claude Code 2.1.220 sessions on a copy of a real Remotion project (28 Nov 2026). Every
  edit got feedback in 4.5-7.8 s with file:line; the agent fixed errors when given a goal but skipped warnings
  (before the resolve instructions were added).
- Hermes Agent v0.14.0: the plugin was loaded by Hermes's own plugin loader in an isolated `HERMES_HOME` and fed
  `patch`, `write_file` and `terminal` calls; findings were appended only for the file edits. No live Hermes model session yet.
- Codex 0.164.0: event handling tested with documented `apply_patch` event JSON only. No live Codex session yet.
- HyperFrames: watch and hook checked on a test project; no live agent session on a HyperFrames project yet.

## How the probe works

**Remotion.** It uses the project's own `@remotion/bundler`, serves the bundle locally, and opens it in Remotion's
cached `chrome-headless-shell` (falls back to Chrome or Edge). It drives the same page globals `@remotion/renderer`
uses: `remotion_setBundleMode`, `remotion_setFrame` and `remotion_renderReady`. These are internal Remotion APIs,
verified against Remotion 4.0.471, and may change between versions.

**HyperFrames.** It compiles the project to one page with `@hyperframes/core`, serves it locally, and seeks it
frame by frame through the runtime's own seek, then reads the GSAP timelines registered in `window.__timelines`.

Both adapters produce the same framework-neutral Timeline IR (`src/core/ir.ts`); the rules only read the IR.
Element identity is the DOM node itself (WeakMap), so an element keeps its id while it stays mounted.

## Limits

- `clock-animation` measures a wall-clock animation, so its frame count for the same bug can differ by a frame
  or two between runs (16 then 15 in one test). Treat the range as approximate; do not snapshot it.
- The browser is found in this order: `CREATIVE_LINT_CHROME` (path to a Chrome/Chromium executable), Remotion's
  cached chrome-headless-shell in the project, then installed Chrome, then Edge.
- Remotion and HyperFrames for the probe. Other frameworks need their own adapter producing the same Timeline IR (`src/core/ir.ts`).
- HyperFrames: scripts loaded from a CDN (GSAP) must load, or the check fails loudly after one retry instead of
  reporting a clean video. Tweens are read from GSAP only; motion from other libraries is still measured, but has
  no declared tweens for `tween-conflict`/`tween-waypoint-stop`. Watch mode re-checks one scene in isolation, so
  `blank-frames` and cross-scene match cuts are judged only on a full check. Editor underlines (`frame-errors`)
  are for JS/TS files, not HTML. The ESLint code rules are Remotion-specific.
- `<OffthreadVideo>` is not supported: it fetches frames from Remotion's renderer-side video server, which the probe's
  static server does not provide, so the probe stops with a fetch error. `<Video>` and images work.
- The code rules resolve top-level `const`s in the file and through relative imports. Package imports,
  `export { A }` re-export lists and values computed at runtime stay unknown, so nothing is claimed about them.
  `eased-waypoint-stop` also measures plain `(t) => …` easing functions; a named easing it still cannot read
  gives a lower-confidence "may stop" warning.
- Boxes are layout boxes. SVG drawing areas are not painted extent, so SVGs are skipped by `off-canvas-at-rest`.
- Thresholds are starting defaults, tuned on four real Remotion projects and nine HyperFrames examples.
  Expect to calibrate on new styles.
- Editor underlines for frame findings need the `editor` config and a running watch; they refresh when the file
  is re-linted, not the moment a check finishes. Motion that does not come through the element's `style`
  (CSS classes, or values traced more than 25 steps away) shows only the element's line.
- Composition selection follows static imports. Anything it cannot resolve makes it check everything, which is
  slower but never skips an affected composition.
- The hook only repeats frame findings for compositions the save re-checked; others are counted, not listed.
- Jitter names a proven second writer only for wall-clock animations (CSS transitions/animations, Web Animations).
  Two frame-driven values fighting over one property are not traced to their expressions; the message says so.
- `clock-animation` sees only animations running at the probed frame. A transition that never fires during the
  probe (e.g. on hover) is not reported, because it never changes the video.
- Camera follow is text-only by design for now (`offscreen-change`): moving elements and clicks are not tracked.
- Cursor is not a supported agent platform.
- Temp bundles: each rebuild deletes the previous bundle, and a normal exit deletes the last one. A hard-killed
  process cannot clean up; its bundles carry a `.creative-lint-owner` marker and the next run removes them.
  Unmarked `remotion-*` temp folders (from Remotion itself or older runs) are never touched.

## Verification

Latest local run (8 Dec 2026): typecheck clean, 97 tests passed.

HyperFrames (7 Dec 2026, HyperFrames 0.10.18):
- A planted project (3 compositions) produced exactly its 4 planted bugs (two tweens fighting over `x`, a waypoint
  stop, a card resting 57% off-canvas, a 2-frame clip) with the right file:line and seconds, and nothing on the
  clean elements. Watch mode reported a fix as fixed after a save; the hook returned the scene's findings with the
  HTML instructions.
- 9 example projects from the HyperFrames repo were probed whole. decision-tree, nyt-graph, product-promo,
  swiss-grid and path-traced-3d: no findings. kinetic-type: 7 blank frames at the start plus a sequential-siblings
  warning; play-mode: 3 blank frames at the start. vignelli: a stat card sliver resting at the right edge
  (confirmed with a screenshot), a tween conflict and a one-frame flash of a word. warm-grain: one-frame caption
  flashes from overlapping fade tweens. Each first pass also gave false alarms (fade-through captions, typing by
  remount, mask reveals, curtain wipes, grain noise, edge stripes, smooth `.to` hand-offs); all were fixed.

Remotion (28 Nov 2026, longest composition of each project):
- A composition with planted bugs (CSS transition, 1-frame leftover element, duplicated frame, half-rate stutter)
  produced exactly those 4 findings and none on the clean element. Editor underlines appeared on the right lines in
  ESLint and oxlint 1.95.
- Four real projects (1651, 802, 3030 and 1600 frames) were probed. The first pass of the new rules gave 14
  flash/freeze findings; 12 were false alarms, confirmed with screenshots and position data, and fixed
  (size-threshold crossing, typing caret and typing-driven layout, right-aligned counter, coin spinning edge-on,
  fast scroll, same-look remount handover). Two real bugs remain flagged: in a 1651-frame project a typing
  caret blinks off for one frame when typing ends, and in a 3030-frame trading-chart video a price line jumps
  ~120px for one frame before a new candle appears.
- Watch mode on a real project covered scene-specific saves, shared-helper saves, source-linked hook output,
  removal of stale findings, a failed build reported without stale results, and recovery while edits arrived
  during a check.

## FAQ

**Does it render video?**
No. It steps the composition frame by frame in headless Chrome and reads element boxes, opacity and text from the
page. No pixels are captured and nothing is encoded, so a check takes seconds.

**Does it work without Remotion?**
Yes, on HyperFrames (HTML + GSAP) projects, detected automatically. Other frameworks need an adapter that produces
the same Timeline IR; the rules themselves are framework-neutral.

**How is this different from `hyperframes check`?**
`hyperframes check` inspects sampled moments for layout overflow, contrast and static problems. creative-lint
compares every frame with its neighbours to catch motion bugs: flash frames, duplicated frames, stops mid-move and
tween conflicts. Run both.

**Can my coding agent use it?**
Yes. Post-edit hooks for Claude Code, Codex and Hermes return findings with `file:line`, measured values and a fix
to the agent after each edit. See [AGENTS.md](AGENTS.md) for the short path an agent should follow.

**Does it replace a human review?**
No. It makes no taste calls: pacing, size, style and story are left to people. It removes the mechanical bugs so
the review can be about the work.

**My pipeline gives me technically correct video with bad pacing. Can a linter help?**
Partly, and it is worth knowing which part. There is no reading-time check and no retention heuristic here. But
several faults that read as bad pacing are mechanical, not taste: stutters, stops mid-move, constant-speed motion,
animations that queue instead of overlapping, and elements cut away while still settling. Those have rules.
[PACING.md](PACING.md) sets out the split and which rule catches what.

**What does it not catch?**
Anything that needs pixels (colour, contrast, image content), audio, and taste. See [Limits](#limits).

## Development

```sh
npm install
npm test   # tsc build + node:test (core math, runtime rules, ESLint RuleTester)
```

`npm run lint:self` currently fails: the repo has no ESLint flat config for its own sources.

## License

MIT, see [LICENSE](LICENSE).
