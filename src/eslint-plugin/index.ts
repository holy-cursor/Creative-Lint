import type { ESLint, Linter } from "eslint";
import { rules as codeRules } from "./rules.js";
import { frameErrors, frameWarnings } from "./frame-findings.js";

const rules = { ...codeRules, "frame-errors": frameErrors, "frame-warnings": frameWarnings };

const plugin: ESLint.Plugin & { configs: Record<string, Linter.Config> } = {
  meta: { name: "eslint-plugin-creative-lint", version: "0.1.0" },
  rules,
  configs: {},
};

plugin.configs.recommended = {
  name: "creative-lint/recommended",
  plugins: { "creative-lint": plugin },
  rules: {
    "creative-lint/interpolate-strictly-increasing": "error",
    "creative-lint/interpolate-range-length": "error",
    "creative-lint/no-hardcoded-fps": "error",
    "creative-lint/interpolate-clamp": "warn",
    "creative-lint/eased-waypoint-stop": "warn",
    "creative-lint/series-duration-mismatch": "error",
  },
};

/** For editors: the code rules plus frame findings from `creative-lint watch` on their source lines. */
plugin.configs.editor = {
  name: "creative-lint/editor",
  plugins: { "creative-lint": plugin },
  rules: {
    ...plugin.configs.recommended.rules,
    "creative-lint/frame-errors": "error",
    "creative-lint/frame-warnings": "warn",
  },
};

export default plugin;
export { rules };
