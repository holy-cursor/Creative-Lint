import type { Rule } from "eslint";
import type * as ESTree from "estree";
import { constantDifference, formatForm, toLinearForm } from "./linear-form.js";
import { getProp, isRemotionCall } from "./util.js";
import { classifyEasing, type EasingEnds } from "./easing.js";

const INTERP = ["interpolate", "interpolateColors"];

function arrayArg(call: ESTree.CallExpression, i: number): ESTree.ArrayExpression | undefined {
  const a = call.arguments[i];
  return a && a.type === "ArrayExpression" && a.elements.every((e) => e && e.type !== "SpreadElement")
    ? a
    : undefined;
}

/**
 * interpolate-strictly-increasing [error]
 * Remotion throws at runtime when inputRange is not strictly increasing. This catches it while
 * typing, including when the values come from named constants (`SPLIT_END = COVER_START = 80`)
 * or offsets of the same constant (`CLICK + 2, CLICK + 1`).
 */
export const interpolateStrictlyIncreasing: Rule.RuleModule = {
  meta: {
    type: "problem",
    docs: {
      description: "Require interpolate() inputRange to be strictly increasing, resolving const offsets.",
      recommended: true,
    },
    schema: [],
    messages: {
      notIncreasing:
        "inputRange is not strictly increasing: entry {{i}} ({{a}}) -> entry {{j}} ({{b}}) changes by {{diff}}. Remotion throws on this frame range.",
    },
  },
  create(context) {
    return {
      CallExpression(node) {
        if (!isRemotionCall(context, node, INTERP)) return;
        const input = arrayArg(node, 1);
        if (!input) return;
        const forms = input.elements.map((e) => (e ? toLinearForm(context, e) : undefined));
        for (let i = 0; i + 1 < forms.length; i++) {
          const a = forms[i];
          const b = forms[i + 1];
          if (!a || !b) continue;
          const diff = constantDifference(a, b);
          if (diff !== undefined && diff <= 0) {
            context.report({
              node: input.elements[i + 1]!,
              messageId: "notIncreasing",
              data: { i: String(i), j: String(i + 1), a: formatForm(a), b: formatForm(b), diff: String(diff) },
            });
          }
        }
      },
    };
  },
};

/**
 * interpolate-range-length [error]
 * inputRange and outputRange must have the same number of entries.
 */
export const interpolateRangeLength: Rule.RuleModule = {
  meta: {
    type: "problem",
    docs: { description: "Require interpolate() inputRange and outputRange to have equal length.", recommended: true },
    schema: [],
    messages: {
      mismatch: "inputRange has {{inLen}} entries but outputRange has {{outLen}}.",
    },
  },
  create(context) {
    return {
      CallExpression(node) {
        if (!isRemotionCall(context, node, INTERP)) return;
        const input = arrayArg(node, 1);
        const output = arrayArg(node, 2);
        if (!input || !output || input.elements.length === output.elements.length) return;
        context.report({
          node: output,
          messageId: "mismatch",
          data: { inLen: String(input.elements.length), outLen: String(output.elements.length) },
        });
      },
    };
  },
};

/**
 * no-hardcoded-fps [error]
 * `spring({ fps: 30 })` drifts when the composition runs at another frame rate.
 */
export const noHardcodedFps: Rule.RuleModule = {
  meta: {
    type: "problem",
    docs: { description: "Disallow literal fps in spring()/measureSpring(); read it from useVideoConfig().", recommended: true },
    hasSuggestions: true,
    schema: [],
    messages: {
      literalFps: "fps is hard-coded to {{value}}. Use `fps` from useVideoConfig() so timing follows the composition.",
      useFps: "Replace with `fps`.",
    },
  },
  create(context) {
    return {
      CallExpression(node) {
        if (!isRemotionCall(context, node, ["spring", "measureSpring"])) return;
        const arg = node.arguments[0];
        if (!arg || arg.type !== "ObjectExpression") return;
        const prop = getProp(arg, "fps");
        if (!prop || prop.value.type !== "Literal" || typeof prop.value.value !== "number") return;
        const value = prop.value;
        // offer the fix only when an `fps` binding is visible here
        let s: ReturnType<typeof context.sourceCode.getScope> | null = context.sourceCode.getScope(node);
        let hasFps = false;
        while (s && !hasFps) {
          hasFps = s.set.has("fps");
          s = s.upper;
        }
        context.report({
          node: value,
          messageId: "literalFps",
          data: { value: String(value.value) },
          suggest: hasFps
            ? [
                {
                  messageId: "useFps",
                  fix: (fixer) => (prop.shorthand ? null : fixer.replaceText(prop, "fps")),
                },
              ]
            : [],
        });
      },
    };
  },
};

function referencesFrame(context: Rule.RuleContext, node: ESTree.Node): boolean {
  const text = context.sourceCode.getText(node);
  return /\bframe\b|useCurrentFrame\s*\(/.test(text);
}

/**
 * interpolate-clamp [warning]
 * interpolate(frame, ...) without clamping keeps extrapolating after the last keyframe
 * (opacity above 1, positions drifting past their target). Remotion's default is "extend".
 */
export const interpolateClamp: Rule.RuleModule = {
  meta: {
    type: "problem",
    docs: { description: "Require extrapolate clamping on frame-driven interpolate() calls.", recommended: true },
    schema: [],
    messages: {
      unclamped:
        "interpolate() over frame is not clamped on the {{side}}; the value keeps changing past the {{edge}} keyframe. Add extrapolate{{Side}}: 'clamp' or set it explicitly to 'extend'.",
    },
  },
  create(context) {
    return {
      CallExpression(node) {
        if (isRemotionCall(context, node, ["interpolate"]) !== "interpolate") return;
        const first = node.arguments[0];
        if (!first || first.type === "SpreadElement" || !referencesFrame(context, first)) return;
        const opts = node.arguments[3];
        if (opts && opts.type !== "ObjectExpression") return; // options built elsewhere: cannot tell
        for (const [side, edge] of [
          ["Right", "last"],
          ["Left", "first"],
        ] as const) {
          const p = opts ? getProp(opts, `extrapolate${side}`) : undefined;
          if (p) continue; // any explicit choice is intent
          context.report({
            node: opts ?? node,
            messageId: "unclamped",
            data: { side: side.toLowerCase(), Side: side, edge },
          });
        }
      },
    };
  },
};

/** A named easing reference (helper, import, call) the rule could not classify. Inline functions are not "named". */
function isEasingReference(node: ESTree.Node | undefined | null): boolean {
  return !!node && (node.type === "Identifier" || node.type === "MemberExpression" || node.type === "CallExpression");
}

/**
 * eased-waypoint-stop [warning]
 * interpolate() applies `easing` to each segment separately. With ease-in/out and 3+ keyframes, the
 * value comes to a full stop at every inner keyframe, even when it keeps moving the same way.
 * Two connected moves then read as separate stop-start animations (momentum reset).
 */
export const easedWaypointStop: Rule.RuleModule = {
  meta: {
    type: "problem",
    docs: {
      description: "Flag inner interpolate() keyframes where per-segment easing stops a value that keeps moving in the same direction.",
      recommended: true,
    },
    schema: [],
    messages: {
      stops:
        "Motion stops at keyframe {{i}} ({{at}}): it moves the same way before and after, but per-segment easing brings velocity to zero there. Pass an easing array (e.g. Easing.in for the first segment, Easing.out for the next) or drive both segments from one eased progress value.",
      maybeStops:
        "Motion may stop at keyframe {{i}} ({{at}}): it moves the same way before and after, and creative-lint cannot tell whether easing `{{easing}}` eases in or out. If it does, velocity drops to zero there. Pass an easing array with a non-stopping easing on one side, or drive both segments from one eased progress value.",
    },
  },
  create(context) {
    return {
      CallExpression(node) {
        if (isRemotionCall(context, node, ["interpolate"]) !== "interpolate") return;
        const input = arrayArg(node, 1);
        const output = arrayArg(node, 2);
        const opts = node.arguments[3];
        if (!input || !output || input.elements.length < 3 || output.elements.length !== input.elements.length) return;
        if (!opts || opts.type !== "ObjectExpression") return;
        const easingProp = getProp(opts, "easing");
        if (!easingProp) return; // default linear: no stop
        const segCount = input.elements.length - 1;
        const easingNodes: (ESTree.Node | undefined)[] = easingProp.value.type === "ArrayExpression"
          ? easingProp.value.elements.map((e) => (e && e.type !== "SpreadElement" ? e : undefined))
          : Array.from({ length: segCount }, () => easingProp.value as ESTree.Node);
        const cache = new Map<ESTree.Node, EasingEnds | undefined>();
        const ends = easingNodes.map((e) => {
          if (!e) return undefined;
          if (!cache.has(e)) cache.set(e, classifyEasing(context, e));
          return cache.get(e);
        });
        const outs = output.elements.map((e) => (e ? toLinearForm(context, e) : undefined));
        for (let i = 1; i < segCount; i++) {
          const a = outs[i - 1];
          const b = outs[i];
          const c = outs[i + 1];
          if (!a || !b || !c) continue;
          const d1 = constantDifference(a, b);
          const d2 = constantDifference(b, c);
          if (d1 === undefined || d2 === undefined || d1 * d2 <= 0) continue; // hold or reversal: stopping is right
          const before = ends[i - 1];
          const after = ends[i];
          const at = context.sourceCode.getText(input.elements[i]!);
          if (before?.endZero || after?.startZero) {
            context.report({ node: output.elements[i]!, messageId: "stops", data: { i: String(i), at } });
            continue;
          }
          // Unknown named easing: say so at lower confidence instead of staying silent.
          const unknown = [i - 1, i].filter((s) => ends[s] === undefined && isEasingReference(easingNodes[s]));
          if (unknown.length) {
            const name = context.sourceCode.getText(easingNodes[unknown[0]!]!);
            context.report({ node: output.elements[i]!, messageId: "maybeStops", data: { i: String(i), at, easing: name } });
          }
        }
      },
    };
  },
};

type JSXNode = { type: string; [k: string]: any };

function jsxName(n: JSXNode | undefined): string | undefined {
  if (!n) return undefined;
  if (n.type === "JSXIdentifier") return n.name;
  if (n.type === "JSXMemberExpression") return `${jsxName(n.object)}.${n.property.name}`;
  return undefined;
}

function jsxAttr(el: JSXNode, name: string): ESTree.Node | undefined | null {
  const attr = el.openingElement.attributes.find((a: JSXNode) => a.type === "JSXAttribute" && a.name.name === name);
  if (!attr) return undefined; // absent
  const v = attr.value;
  if (v?.type === "JSXExpressionContainer" && v.expression.type !== "JSXEmptyExpression") return v.expression;
  return null; // present but not an expression we can read
}

/**
 * series-duration-mismatch [error]
 * A total-length constant (e.g. COMBO_DURATION = A + B + C - OVERLAP * 2) that does not equal what the
 * <Series> in the same file actually runs (sum of durations plus offsets). Too long leaves dead frames at
 * the end; too short cuts the last scene. Compared symbolically, so imported scene lengths still cancel.
 */
export const seriesDurationMismatch: Rule.RuleModule = {
  meta: {
    type: "problem",
    docs: { description: "Require a total-duration constant to equal the <Series> it describes.", recommended: true },
    schema: [],
    messages: {
      mismatch:
        "{{name}} is {{diff}} frame(s) {{dir}} than the <Series> on line {{line}} ({{name}} = {{declared}}, Series runs {{actual}}). {{effect}}",
      sceneMismatch: "{{name}} does not match the <Series> on line {{line}}: {{detail}}.",
    },
  },
  create(context) {
    const totals: { name: string; node: ESTree.VariableDeclarator }[] = [];
    const series: JSXNode[] = [];
    return {
      VariableDeclarator(node) {
        const decl = (node as any).parent as ESTree.VariableDeclaration;
        if (decl.kind !== "const" || node.id.type !== "Identifier" || !node.init) return;
        if (/DURATION|LENGTH|TOTAL|FRAMES/i.test(node.id.name)) totals.push({ name: node.id.name, node });
      },
      JSXElement(node: any) {
        if (jsxName(node.openingElement.name) === "Series") series.push(node);
      },
      "Program:exit"() {
        for (const s of series) {
          const seqs = (s.children as JSXNode[]).filter(
            (c) => c.type === "JSXElement" && jsxName(c.openingElement.name) === "Series.Sequence",
          );
          if (seqs.length < 2) continue;
          let total: ReturnType<typeof toLinearForm> = { c: 0, terms: new Map() };
          for (const q of seqs) {
            const d = jsxAttr(q, "durationInFrames");
            const o = jsxAttr(q, "offset");
            if (!d || o === null) {
              total = undefined;
              break;
            }
            const df = toLinearForm(context, d);
            const of = o ? toLinearForm(context, o) : { c: 0, terms: new Map<string, number>() };
            if (!df || !of || !total) {
              total = undefined;
              break;
            }
            total = addForms(addForms(total, df), of);
          }
          if (!total) continue;
          // names used as scene durations, read from the source (resolved or not)
          const ident = /[A-Za-z_$][\w$]*/g;
          const durationNames = new Set(
            seqs.flatMap((q) => context.sourceCode.getText(jsxAttr(q, "durationInFrames") as ESTree.Node).match(ident) ?? []),
          );
          for (const { name, node } of totals) {
            const declared = toLinearForm(context, node.init!);
            if (!declared) continue;
            // only compare a constant built from the same scene lengths (2+ of the same names)
            const used = new Set(context.sourceCode.getText(node.init!).match(ident) ?? []);
            const shared = [...used].filter((n) => durationNames.has(n)).length;
            if (shared < Math.min(2, durationNames.size)) continue;
            const diff = constantDifference(total, declared);
            if (diff === undefined) {
              // symbolic difference: a scene length counted in one but not the other
              const missing = [...total.terms].filter(([k, v]) => (declared.terms.get(k) ?? 0) < v).map(([k]) => k.split("#")[0]);
              const extra = [...declared.terms].filter(([k, v]) => (total!.terms.get(k) ?? 0) < v).map(([k]) => k.split("#")[0]);
              if (missing.length + extra.length === 0) continue;
              context.report({
                node: node.id,
                messageId: "sceneMismatch",
                data: {
                  name,
                  line: String(s.loc.start.line),
                  detail: [
                    missing.length ? `missing ${missing.join(", ")} (in the Series, not in ${name})` : "",
                    extra.length ? `counts ${extra.join(", ")} (not in the Series)` : "",
                  ]
                    .filter(Boolean)
                    .join("; "),
                },
              });
              continue;
            }
            if (diff === 0) continue;
            context.report({
              node: node.id,
              messageId: "mismatch",
              data: {
                name,
                diff: String(Math.abs(diff)),
                dir: diff > 0 ? "longer" : "shorter",
                line: String(s.loc.start.line),
                declared: formatForm(declared),
                actual: formatForm(total),
                effect:
                  diff > 0
                    ? "The composition will end on dead frames after the last scene."
                    : "The last scene will be cut off before it finishes.",
              },
            });
          }
        }
      },
    } as Rule.RuleListener;
  },
};

function addForms(a: NonNullable<ReturnType<typeof toLinearForm>>, b: NonNullable<ReturnType<typeof toLinearForm>>) {
  const terms = new Map(a.terms);
  for (const [k, v] of b.terms) {
    const nv = (terms.get(k) ?? 0) + v;
    if (nv === 0) terms.delete(k);
    else terms.set(k, nv);
  }
  return { c: a.c + b.c, terms };
}

export const rules: Record<string, Rule.RuleModule> = {
  "series-duration-mismatch": seriesDurationMismatch,
  "eased-waypoint-stop": easedWaypointStop,
  "interpolate-strictly-increasing": interpolateStrictlyIncreasing,
  "interpolate-range-length": interpolateRangeLength,
  "no-hardcoded-fps": noHardcodedFps,
  "interpolate-clamp": interpolateClamp,
};
