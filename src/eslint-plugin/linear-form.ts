/**
 * Symbolic evaluation of frame expressions into a linear form: c + sum(coef_i * name_i).
 * Resolves `const` bindings in scope, so `[CLICK - 1, CLICK + 2]` and
 * `SPLIT_END = 80; COVER_START = 80` can be compared without running the code.
 */
import type { Rule } from "eslint";
import type * as ESTree from "estree";
import { symbolContext, type AnyNode, type SymbolContext } from "./easing.js";

export interface LinearForm {
  c: number;
  terms: Map<string, number>;
}

const MAX_DEPTH = 12;

function unwrap(node: ESTree.Node): ESTree.Node {
  // TS wrappers that do not change the value: `x as const`, `x!`, `x satisfies T`, parens
  let n: any = node;
  while (n && (n.type === "TSAsExpression" || n.type === "TSNonNullExpression" || n.type === "TSSatisfiesExpression" || n.type === "TSTypeAssertion" || n.type === "ParenthesizedExpression")) {
    n = n.expression;
  }
  return n as ESTree.Node;
}


function add(a: LinearForm, b: LinearForm, sign = 1): LinearForm {
  const terms = new Map(a.terms);
  for (const [k, v] of b.terms) {
    const nv = (terms.get(k) ?? 0) + sign * v;
    if (nv === 0) terms.delete(k);
    else terms.set(k, nv);
  }
  return { c: a.c + sign * b.c, terms };
}

function scale(a: LinearForm, k: number): LinearForm {
  const terms = new Map<string, number>();
  if (k !== 0) for (const [n, v] of a.terms) terms.set(n, v * k);
  return { c: a.c * k, terms };
}

/**
 * Constants are resolved in the linted file and, through relative imports, in the files they come from
 * (`import { SPLIT_END } from "./timing"`). Anything unresolved stays a named term.
 */
export function toLinearForm(
  context: Rule.RuleContext,
  node: ESTree.Node,
): LinearForm | undefined {
  return lf(symbolContext(context), node, 0);
}

function lf(env: SymbolContext, node: ESTree.Node, depth: number): LinearForm | undefined {
  if (depth > MAX_DEPTH) return undefined;
  const n = unwrap(node);
  switch (n.type) {
    case "Literal":
      return typeof n.value === "number" ? { c: n.value, terms: new Map() } : undefined;
    case "UnaryExpression": {
      if (n.operator !== "-" && n.operator !== "+") return undefined;
      const inner = lf(env, n.argument, depth);
      return inner && (n.operator === "-" ? scale(inner, -1) : inner);
    }
    case "BinaryExpression": {
      // depth limits const-to-const hops only; long sums (A + B + ... + L) are fine
      if (n.left.type === "PrivateIdentifier") return undefined;
      const l = lf(env, n.left, depth);
      const r = lf(env, n.right, depth);
      if (!l || !r) return undefined;
      if (n.operator === "+") return add(l, r);
      if (n.operator === "-") return add(l, r, -1);
      if (n.operator === "*") {
        if (l.terms.size === 0) return scale(r, l.c);
        if (r.terms.size === 0) return scale(l, r.c);
        return undefined;
      }
      if (n.operator === "/" && r.terms.size === 0 && r.c !== 0) return scale(l, 1 / r.c);
      return undefined;
    }
    case "Identifier": {
      const target = env.lookup(n.name, n as AnyNode);
      if (target) {
        const resolved = lf(target.ctx, target.node, depth + 1);
        if (resolved) return resolved;
      }
      // unknown but stable symbol: keep it as a term so offsets can still be compared
      return { c: 0, terms: new Map([[env.key(n.name, n as AnyNode), 1]]) };
    }
    case "MemberExpression": {
      // `T.click`, `CLIPS[0].delay`: opaque but stable within one array literal
      const text = env.text(n as AnyNode);
      if (/\(/.test(text)) return undefined; // contains a call: not stable
      return { c: 0, terms: new Map([[`member:${text}`, 1]]) };
    }
    default:
      return undefined;
  }
}

/** b - a if it is a known constant, else undefined. */
export function constantDifference(a: LinearForm, b: LinearForm): number | undefined {
  const d = add(b, a, -1);
  return d.terms.size === 0 ? d.c : undefined;
}

export function formatForm(f: LinearForm): string {
  const parts = [...f.terms].map(
    ([k, v]) => `${v === 1 ? "" : v === -1 ? "-" : `${v}*`}${k.replace(/^member:/, "").split("#")[0]}`,
  );
  if (f.c !== 0 || parts.length === 0) parts.push(String(f.c));
  return parts.join(" + ").replace(/\+ -/g, "- ");
}
