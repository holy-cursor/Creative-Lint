# AGENTS.md: using creative-lint from a coding agent

creative-lint checks code-generated video (Remotion, HyperFrames) for measurable motion and layout bugs by stepping
through every frame in headless Chrome. It does not render video. Use it after you edit a composition.

## 1. Install (once)

```sh
git clone https://github.com/holy-cursor/Creative-Lint.git creative-lint
cd creative-lint && npm install && npm run build
```

Needs Node 20.19 or newer and Chrome or Edge (or Remotion's cached chrome-headless-shell in the project).
On Node 22.0 to 22.12, npm prints an `EBADENGINE` warning for `eslint-visitor-keys`. It is expected and harmless:
install, build, the code rules and the probe all run on 22.12. Do not install another Node for it.
If no browser is found, set `CREATIVE_LINT_CHROME` to the path of a Chrome or Chromium executable.
Below, `CL` means `node <absolute path to this checkout>/dist/cli.js`. Not on npm yet: do not run `npx creative-lint`.

## 2. Check a project

Two steps, and you need both: they catch different bugs.

Find the composition ids first: `CL compositions <projectDir>` lists them (id, size, fps, frames). Running the
probe without `--composition` on a Remotion project also prints the list.

1. Code rules (Remotion source): `CL lint <projectDir>/src`. Reads the code only, in seconds. Finds bad
   `interpolate` ranges, hardcoded fps, eased stops between moves, Series duration mismatches.
2. Frame probe: steps through every frame in headless Chrome. Finds motion and layout bugs.
   - Remotion: `CL <projectDir> --composition <id>` (add `--from N --to N` for a frame range).
   - HyperFrames (index.html with `data-composition-id`): `CL <projectDir>` for the whole video, `--composition <sceneId>` for one scene.

Mind the paths: `lint` takes the source folder (`<projectDir>/src`) or files; the probe and `compositions` take the
project root. Both take `--json`. Exit code 1 means at least one error. Progress lines are printed only on an interactive
terminal (add `--verbose` to force them). A `render-error` finding means the composition threw or showed
nothing: fix that first, since no other frame finding can be trusted until it renders.

## 3. Read a finding

`<file>:<line>:<col> <severity> [<rule>] [t=<s0>-<s1>s] (frames a-b): <what was measured>. Related animation expressions: <file:line>, ... Fix: <how>`

- `file:line` is the element; "Related animation expressions" are the lines that animate it. Edit those.
- Frames are composition frames. On HyperFrames, `t=` is seconds, the same seconds as the GSAP position argument.

## 4. Fix by rule

- off-canvas-at-rest: move or shrink the element so it rests inside the frame.
- offscreen-change: keep text on screen while it changes, or move the camera to it.
- blank-frames: close the gap between clips/sequences, or start content earlier.
- flash-frame: fix the off-by-one clip window or give the element real entrance and exit animation.
- freeze-frame / momentum-reset: remove the stop between two moves (one move, or continuous easing).
- clock-animation: replace CSS transitions/animations with frame-driven animation.
- linear-motion: add easing.
- sequential-siblings: overlap the animations slightly.
- jitter: find the second writer of the property and remove it.
- unsettled-at-cut / match-cut-continuity: let motion settle before the cut, or match position and speed across it.
- cursor-click: rest the cursor on its target long enough to read.
- tween-conflict: start the second tween when the first ends, or merge them.
- tween-waypoint-stop: make it one tween, or ease-in then ease-out across the seam.
- render-error: the composition crashed while rendering (the message has the error) or rendered nothing. Fix it, re-run.
- Code rules (interpolate-*, no-hardcoded-fps, eased-waypoint-stop, series-duration-mismatch): follow the message.

## 5. Resolve every finding, warnings included

Fix it. Only if the brief or design asks for that motion, mark it intended with a one-line reason:

- Code finding: `// eslint-disable-next-line creative-lint/<rule> -- intended: <reason>`
- Frame finding (JSX): `data-lint-allow="<rule>"` on the element at the reported line, with a comment giving the reason.
- Frame finding (HyperFrames HTML): `data-lint-allow="<rule>"` on the element, with `<!-- intended: <reason> -->` above it.

Then re-run the check and report which findings you fixed and which you marked.

## 6. Automatic feedback (optional)

Run `CL watch <projectDir> --out <projectDir>/.creative-lint/latest.json` in the background and register
`CL hook --runtime .creative-lint/latest.json --wait 30` as a post-edit hook. Setup for Claude Code, Codex and
Hermes is in README.md, section "Feedback after edits". A timeout or failure means unchecked, never clean.
