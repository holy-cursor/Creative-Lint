import { RuleTester } from "eslint";
import tsParser from "@typescript-eslint/parser";
import { describe, it, after } from "node:test";
import { rules } from "../eslint-plugin/rules.js";

// RuleTester needs describe/it hooks; wire it to node:test.
(RuleTester as any).describe = describe;
(RuleTester as any).it = it;
(RuleTester as any).itOnly = it;
(RuleTester as any).afterAll = after;

const tester = new RuleTester({
  languageOptions: {
    parser: tsParser,
    ecmaVersion: "latest",
    sourceType: "module",
    parserOptions: { ecmaFeatures: { jsx: true } },
  },
});

const IMPORT = `import { interpolate, spring, useVideoConfig } from 'remotion';\n`;

tester.run("interpolate-strictly-increasing", rules["interpolate-strictly-increasing"]!, {
  valid: [
    IMPORT + `const f = 0; interpolate(f, [0, 10, 20], [0, 1, 0]);`,
    IMPORT + `const CLICK = 40; interpolate(frame, [CLICK - 1, CLICK + 2, CLICK + 5], [0, 1, 0]);`,
    IMPORT + `interpolate(frame, [start, end], [0, 1]);`, // unknown, unrelated symbols: no claim
    IMPORT + `interpolate(frame, [T.a, T.a + 4], [0, 1]);`,
    // a local function with the same name is not Remotion's
    `function interpolate(a, b, c) {} interpolate(0, [5, 1], [0, 1]);`,
  ],
  invalid: [
    {
      // a real project bug: two named constants with the same value
      code:
        IMPORT +
        `export const SPLIT_END = 80; export const COVER_START = 80; export const COVER_END = 96; export const EXIT_START = 96;
         const x = interpolate(frame, [0, 60, SPLIT_END, COVER_START, COVER_END, EXIT_START, 124], [0, 0, 380, 380, -140, -140, 1680]);`,
      errors: [{ messageId: "notIncreasing" }, { messageId: "notIncreasing" }],
    },
    {
      code: IMPORT + `const CLICK = 40; interpolate(frame, [CLICK + 2, CLICK + 1], [0, 1]);`,
      errors: [{ messageId: "notIncreasing" }],
    },
    {
      code: IMPORT + `const A = 10; const B = A + 5; const C = B - 5; interpolate(frame, [A, C], [0, 1]);`,
      errors: [{ messageId: "notIncreasing" }],
    },
    {
      code: IMPORT + `const D = 12 as const; interpolate(frame, [D, 12], [0, 1]);`,
      errors: [{ messageId: "notIncreasing" }],
    },
    {
      code: `import * as R from 'remotion'; R.interpolate(frame, [10, 10], [0, 1]);`,
      errors: [{ messageId: "notIncreasing" }],
    },
  ],
});

tester.run("interpolate-range-length", rules["interpolate-range-length"]!, {
  valid: [IMPORT + `interpolate(frame, [0, 10], [0, 1]);`, IMPORT + `interpolate(frame, input, [0, 1, 2]);`],
  invalid: [
    {
      code: IMPORT + `interpolate(frame, [0, 10, 20], [0, 1]);`,
      errors: [{ messageId: "mismatch" }],
    },
  ],
});

tester.run("no-hardcoded-fps", rules["no-hardcoded-fps"]!, {
  valid: [
    IMPORT + `const { fps } = useVideoConfig(); spring({ frame, fps });`,
    IMPORT + `spring({ frame, fps: config.fps });`,
  ],
  invalid: [
    {
      code: IMPORT + `const { fps } = useVideoConfig(); spring({ frame, fps: 30, config: { damping: 12 } });`,
      errors: [
        {
          messageId: "literalFps",
          suggestions: [
            {
              messageId: "useFps",
              output: IMPORT + `const { fps } = useVideoConfig(); spring({ frame, fps, config: { damping: 12 } });`,
            },
          ],
        },
      ],
    },
    {
      code: IMPORT + `spring({ frame, fps: 30 });`,
      errors: [{ messageId: "literalFps", suggestions: [] }],
    },
  ],
});

const EASE = `import { interpolate, Easing } from 'remotion';\n`;
tester.run("eased-waypoint-stop", rules["eased-waypoint-stop"]!, {
  valid: [
    // hold between moves: stopping is intended
    EASE + `interpolate(frame, [0, 10, 20, 30], [0, 100, 100, 300], { easing: Easing.inOut(Easing.cubic) });`,
    // reversal: must stop
    EASE + `interpolate(frame, [0, 10, 20], [0, 100, 0], { easing: Easing.inOut(Easing.cubic) });`,
    // no easing (linear default)
    EASE + `interpolate(frame, [0, 10, 20], [0, 100, 200]);`,
    // easing array that carries velocity through the waypoint
    EASE + `interpolate(frame, [0, 10, 20], [0, 100, 200], { easing: [Easing.in(Easing.cubic), Easing.linear] });`,
    // only 2 keyframes
    EASE + `interpolate(frame, [0, 10], [0, 100], { easing: Easing.inOut(Easing.cubic) });`,
    // linear helper keeps velocity through the waypoint
    EASE + `const lin = (t: number) => t; interpolate(frame, [0, 10, 20], [0, 1, 2], { easing: lin });`,
    // ease-in then ease-out helpers: moving at full speed through the waypoint
    EASE + `const H = { in: (t: number) => t * t, out: (t: number) => 1 - (1 - t) * (1 - t) };
      interpolate(frame, [0, 10, 20], [0, 1, 2], { easing: [H.in, H.out] });`,
  ],
  invalid: [
    {
      // a real chat camera pattern: one eased call through several same-direction waypoints
      code:
        EASE +
        `const A = 100; const B = 400; const C = 700;
         interpolate(frame, [0, 20, 40], [A, B, C], { easing: Easing.inOut(Easing.cubic) });`,
      errors: [{ messageId: "stops" }],
    },
    {
      code: EASE + `interpolate(frame, [0, 10, 20, 30], [0, 50, 80, 90], { easing: Easing.out(Easing.quad) });`,
      errors: [{ messageId: "stops" }, { messageId: "stops" }],
    },
    {
      // project helper object of plain math functions (a real anim.ts EASE helper), measured numerically
      code:
        EASE +
        `const HELP = { inOut: (t: number) => t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2 } as const;
         interpolate(frame, [0, 20, 40, 60], [80, 48, 18, 0], { easing: HELP.inOut });`,
      errors: [{ messageId: "stops" }, { messageId: "stops" }],
    },
    {
      code: EASE + `const easeOut = (t: number) => 1 - Math.pow(1 - t, 3);
        interpolate(frame, [0, 10, 20], [0, 1, 2], { easing: easeOut });`,
      errors: [{ messageId: "stops" }],
    },
    {
      // named easing from a package it cannot read: lower-confidence warning, not silence
      code: `import { interpolate } from 'remotion'; import { smooth } from 'some-easing-lib';
        interpolate(frame, [0, 10, 20], [0, 1, 2], { easing: smooth });`,
      errors: [{ messageId: "maybeStops" }],
    },
    {
      code: EASE + `interpolate(frame, [0, 10, 20], [0, 1, 2], { easing: Easing.bezier(0.42, 0, 0.58, 1) });`,
      errors: [{ messageId: "stops" }],
    },
  ],
});

const SERIES = `import { Series } from 'remotion'; import { A_DUR, B_DUR, C_DUR } from './scenes';\n`;
const seriesJsx = `
  export const V = () => (
    <Series>
      <Series.Sequence durationInFrames={A_DUR}><div /></Series.Sequence>
      <Series.Sequence durationInFrames={B_DUR} offset={-OVERLAP}><div /></Series.Sequence>
      <Series.Sequence durationInFrames={C_DUR} offset={-OVERLAP}><div /></Series.Sequence>
    </Series>
  );`;
tester.run("series-duration-mismatch", rules["series-duration-mismatch"]!, {
  valid: [
    { code: SERIES + `const OVERLAP = 6; export const TOTAL_DURATION = A_DUR + B_DUR + C_DUR - OVERLAP * 2;` + seriesJsx, filename: "v.tsx" },
    // a duration constant unrelated to the series
    { code: SERIES + `const OVERLAP = 6; const FADE_DURATION = 12;` + seriesJsx, filename: "v.tsx" },
  ],
  invalid: [
    {
      // a real project pattern: overlap count off by one after adding a scene
      code: SERIES + `const OVERLAP = 6; export const TOTAL_DURATION = A_DUR + B_DUR + C_DUR - OVERLAP * 1;` + seriesJsx,
      filename: "v.tsx",
      errors: [{ messageId: "mismatch" }],
    },
    {
      // a scene added to the Series but not to the total
      code: SERIES + `const OVERLAP = 6; export const TOTAL_DURATION = A_DUR + B_DUR - OVERLAP * 2;` + seriesJsx,
      filename: "v.tsx",
      errors: [{ messageId: "sceneMismatch" }],
    },
    {
      // long sum of local constants (12+ terms) must still resolve: regression for a depth bug
      code: `import { Series } from 'remotion';
        const S1 = 10, S2 = 10, S3 = 10, S4 = 10, S5 = 10, S6 = 10, S7 = 10, S8 = 10, S9 = 10, S10 = 10, S11 = 10, S12 = 10;
        export const LONG_DURATION = S1 + S2 + S3 + S4 + S5 + S6 + S7 + S8 + S9 + S10 + S11 + S12 + X_DUR + X_DUR;
        export const V = () => (<Series>
          ${Array.from({ length: 12 }, (_, i) => `<Series.Sequence durationInFrames={S${i + 1}}><div /></Series.Sequence>`).join("")}
          <Series.Sequence durationInFrames={X_DUR}><div /></Series.Sequence>
          <Series.Sequence durationInFrames={Y_DUR}><div /></Series.Sequence>
        </Series>);`,
      filename: "v.tsx",
      // only the real difference (X_DUR counted twice instead of Y_DUR), not the 12 resolved constants
      errors: [{ messageId: "sceneMismatch" }],
    },
  ],
});

tester.run("interpolate-clamp", rules["interpolate-clamp"]!, {
  valid: [
    IMPORT + `interpolate(frame, [0, 10], [0, 1], { extrapolateLeft: 'clamp', extrapolateRight: 'clamp' });`,
    IMPORT + `interpolate(frame, [0, 10], [0, 1], { extrapolateLeft: 'extend', extrapolateRight: 'extend' });`,
    IMPORT + `interpolate(progress, [0, 1], [0, 100]);`, // not frame-driven
    IMPORT + `interpolate(frame, [0, 10], [0, 1], opts);`, // options built elsewhere
  ],
  invalid: [
    {
      code: IMPORT + `interpolate(frame, [0, 10], [0, 1]);`,
      errors: [{ messageId: "unclamped" }, { messageId: "unclamped" }],
    },
    {
      code: IMPORT + `interpolate(frame - 20, [0, 10], [0, 1], { extrapolateRight: 'clamp' });`,
      errors: [{ messageId: "unclamped", data: { side: "left", Side: "Left", edge: "first" } }],
    },
  ],
});
