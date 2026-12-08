import type { Rule, Scope } from "eslint";
import type * as ESTree from "estree";
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { getProp } from "./util.js";

export interface EasingEnds {
  /** Velocity is zero at the start of the segment. */
  startZero: boolean;
  /** Velocity is zero at the end of the segment. */
  endZero: boolean;
}

export type AnyNode = ESTree.Node & { [k: string]: any };
export interface Target { node: AnyNode; ctx: SymbolContext }
/** Resolves names to `const` initialisers in the linted file or, through relative imports, in other files. */
export interface SymbolContext {
  text(node: AnyNode): string;
  lookup(name: string, at: AnyNode): Target | undefined;
  /** Stable identity for a name that cannot be resolved to a value. */
  key(name: string, at: AnyNode): string;
}

const contexts = new WeakMap<Rule.RuleContext, SymbolContext>();
export function symbolContext(context: Rule.RuleContext): SymbolContext {
  let c = contexts.get(context);
  if (!c) contexts.set(context, (c = fileContext(context)));
  return c;
}

/**
 * Classify an easing expression by whether it starts/ends at zero velocity. undefined = unknown.
 * Follows `const` bindings, object members (`EASE.inOut`) and relative imports, and measures
 * plain `(t) => …` math functions numerically. Anything else stays unknown; nothing is guessed.
 */
export function classifyEasing(context: Rule.RuleContext, node: ESTree.Node): EasingEnds | undefined {
  return classify(symbolContext(context), node as AnyNode, 0);
}

function classify(ctx: SymbolContext, raw: AnyNode, depth: number): EasingEnds | undefined {
  if (depth > 8) return undefined;
  const node = unwrap(raw);
  if (node.type === "ArrowFunctionExpression" || node.type === "FunctionExpression") return measure(node);
  if (node.type === "Identifier") {
    const t = ctx.lookup(node.name, node);
    return t ? classify(t.ctx, t.node, depth + 1) : undefined;
  }
  if (node.type === "MemberExpression" && !node.computed && node.property.type === "Identifier" &&
    node.object.type === "Identifier" && node.object.name !== "Easing") {
    const t = ctx.lookup(node.object.name, node);
    const obj = t && unwrap(t.node);
    if (!t || obj?.type !== "ObjectExpression") return undefined;
    const prop = getProp(obj as ESTree.ObjectExpression, node.property.name);
    return prop ? classify(t.ctx, prop.value as AnyNode, depth + 1) : undefined;
  }
  return builtin(ctx, node);
}

const WRAPPERS = new Set(["TSAsExpression", "TSSatisfiesExpression", "TSNonNullExpression", "TSTypeAssertion", "ParenthesizedExpression"]);
function unwrap(n: AnyNode): AnyNode {
  while (n && WRAPPERS.has(n.type as string)) n = (n as AnyNode).expression;
  return n;
}

function builtin(ctx: SymbolContext, node: AnyNode): EasingEnds | undefined {
  if (node.type !== "CallExpression" && node.type !== "MemberExpression") return undefined;
  const text = ctx.text(node).replace(/\s+/g, "");
  if (/^Easing\.inOut\(/.test(text)) return { startZero: true, endZero: true };
  if (/^Easing\.in\(/.test(text)) return { startZero: true, endZero: false };
  if (/^Easing\.out\(/.test(text)) return { startZero: false, endZero: true };
  if (/^Easing\.linear$/.test(text)) return { startZero: false, endZero: false };
  if (node.type === "CallExpression" && /^Easing\.bezier\(/.test(text)) {
    const nums = (node.arguments as AnyNode[]).map((a) => evaluate(a, new Map()));
    if (nums.length !== 4 || nums.some((v) => v === undefined)) return undefined;
    const [x1, y1, x2, y2] = nums as [number, number, number, number];
    return { startZero: y1 === 0 && x1 > 0, endZero: y2 === 1 && x2 < 1 };
  }
  return undefined;
}

/** Numerically measure end velocities of a one-parameter math function. */
function measure(fn: AnyNode): EasingEnds | undefined {
  const param = fn.params?.[0];
  if (fn.params.length !== 1 || param?.type !== "Identifier") return undefined;
  let body: AnyNode | undefined = fn.body;
  if (body?.type === "BlockStatement") {
    const only = (body as AnyNode).body as AnyNode[];
    body = only.length === 1 && only[0]!.type === "ReturnStatement" ? (only[0]!.argument ?? undefined) : undefined;
  }
  if (!body) return undefined;
  const f = (t: number) => evaluate(body!, new Map([[param.name, t]]));
  const h = 1e-3;
  const [f0, fh, f1h, f1] = [f(0), f(h), f(1 - h), f(1)];
  if ([f0, fh, f1h, f1].some((v) => v === undefined || !Number.isFinite(v))) return undefined;
  const span = f1! - f0!;
  if (Math.abs(span) < 1e-6) return undefined;
  // Velocity relative to the average (1.0 for linear). Under 5% reads as a stop.
  const v0 = (fh! - f0!) / h / span, v1 = (f1! - f1h!) / h / span;
  return { startZero: Math.abs(v0) < 0.05, endZero: Math.abs(v1) < 0.05 };
}

const MATH_FNS: Record<string, (...a: number[]) => number> = {
  pow: Math.pow, sqrt: Math.sqrt, sin: Math.sin, cos: Math.cos, abs: Math.abs, min: Math.min, max: Math.max, exp: Math.exp, cbrt: Math.cbrt,
};

/** Evaluates a whitelisted pure arithmetic expression. Never runs user code. */
function evaluate(n: AnyNode, vars: Map<string, number>): number | undefined {
  n = unwrap(n);
  switch (n.type) {
    case "Literal": return typeof n.value === "number" ? n.value : undefined;
    case "Identifier": return vars.get(n.name);
    case "UnaryExpression": {
      const v = evaluate(n.argument, vars);
      return v === undefined ? undefined : n.operator === "-" ? -v : n.operator === "+" ? v : undefined;
    }
    case "BinaryExpression": {
      const a = evaluate(n.left, vars), b = evaluate(n.right, vars);
      if (a === undefined || b === undefined) return undefined;
      switch (n.operator) {
        case "+": return a + b; case "-": return a - b; case "*": return a * b; case "/": return a / b;
        case "**": return a ** b; case "<": return +(a < b); case "<=": return +(a <= b);
        case ">": return +(a > b); case ">=": return +(a >= b);
        default: return undefined;
      }
    }
    case "ConditionalExpression": {
      const c = evaluate(n.test, vars);
      return c === undefined ? undefined : evaluate(c ? n.consequent : n.alternate, vars);
    }
    case "MemberExpression":
      return n.object.type === "Identifier" && n.object.name === "Math" && n.property.type === "Identifier" && n.property.name === "PI" ? Math.PI : undefined;
    case "CallExpression": {
      const c = n.callee;
      if (c.type !== "MemberExpression" || c.object.type !== "Identifier" || c.object.name !== "Math" || c.property.type !== "Identifier") return undefined;
      const fn = MATH_FNS[c.property.name];
      const args = (n.arguments as AnyNode[]).map((a) => evaluate(a, vars));
      return fn && args.every((a) => a !== undefined) ? fn(...(args as number[])) : undefined;
    }
    default: return undefined;
  }
}

function fileContext(context: Rule.RuleContext): SymbolContext {
  const sc = context.sourceCode;
  return {
    text: (node) => sc.getText(node as ESTree.Node),
    lookup(name, at) {
      let s: Scope.Scope | null = sc.getScope(at as ESTree.Node);
      while (s) {
        const v = s.set.get(name);
        if (v) {
          const def = v.defs[0];
          if (!def || v.defs.length !== 1) return undefined;
          if (def.type === "Variable" && def.parent.kind === "const" && def.node.id.type === "Identifier" && def.node.init) {
            return { node: def.node.init as AnyNode, ctx: this };
          }
          if (def.type === "ImportBinding" && def.node.type === "ImportSpecifier" && def.node.imported.type === "Identifier") {
            return importTarget(context, String((def.parent as ESTree.ImportDeclaration).source.value), def.node.imported.name, context.filename, 0);
          }
          return undefined;
        }
        s = s.upper;
      }
      return undefined;
    },
    key(name, at) {
      let s: Scope.Scope | null = sc.getScope(at as ESTree.Node);
      while (s) {
        const v = s.set.get(name);
        if (v) {
          const def = v.defs[0];
          if (def?.type === "ImportBinding") return `import:${String((def.parent as ESTree.ImportDeclaration).source.value)}:${def.node.type === "ImportSpecifier" && def.node.imported.type === "Identifier" ? def.node.imported.name : name}`;
          return `${name}#${def?.name.range?.[0] ?? 0}`;
        }
        s = s.upper;
      }
      return name;
    },
  };
}

const EXTS = [".ts", ".tsx", ".js", ".jsx", ".mts", ".mjs", "/index.ts", "/index.tsx", "/index.js"];

function resolveModule(spec: string, from: string): string | undefined {
  if (!spec.startsWith(".")) return undefined;
  const base = resolve(dirname(from), spec);
  const candidates = [base, base.replace(/\.js$/, ".ts"), base.replace(/\.js$/, ".tsx"), ...EXTS.map((e) => base + e)];
  return candidates.find((c) => existsSync(c) && statSync(c).isFile());
}

/** Find an exported top-level `const` in a relative import, parsed with the file's own parser. */
function importTarget(context: Rule.RuleContext, spec: string, name: string, from: string, depth: number): Target | undefined {
  if (depth > 3) return undefined;
  const file = resolveModule(spec, from);
  if (!file) return undefined;
  const ctx = moduleContext(context, file, depth);
  return ctx?.lookup(name, { type: "Program" } as AnyNode);
}

/** Parsed modules, keyed by path and mtime, so one lint run parses each imported file once. */
const modules = new Map<string, { mtime: number; ctx: SymbolContext | undefined }>();

function moduleContext(context: Rule.RuleContext, file: string, depth: number): SymbolContext | undefined {
  const mtime = statSync(file).mtimeMs;
  const cached = modules.get(file);
  if (cached && cached.mtime === mtime) return cached.ctx;
  const parser = (context.languageOptions as { parser?: any }).parser;
  let ast: AnyNode | undefined;
  const text = readFileSync(file, "utf8");
  try {
    const opts = { ...(context.languageOptions.parserOptions ?? {}), ecmaVersion: "latest", sourceType: "module", range: true, loc: true, filePath: file, ecmaFeatures: { jsx: /x$/.test(file) } };
    ast = parser?.parseForESLint ? parser.parseForESLint(text, opts).ast : parser?.parse ? parser.parse(text, opts) : undefined;
  } catch {
    ast = undefined;
  }
  let ctx: SymbolContext | undefined;
  if (ast) {
    const consts = new Map<string, AnyNode>();
    const imports = new Map<string, { spec: string; name: string }>();
    for (const st of ast.body as AnyNode[]) {
      const decl = st.type === "ExportNamedDeclaration" ? st.declaration : st;
      if (decl?.type === "VariableDeclaration" && decl.kind === "const") {
        for (const d of decl.declarations) if (d.id.type === "Identifier" && d.init) consts.set(d.id.name, d.init);
      }
      if (st.type === "ImportDeclaration") {
        for (const s of st.specifiers) if (s.type === "ImportSpecifier" && s.imported.type === "Identifier") imports.set(s.local.name, { spec: String(st.source.value), name: s.imported.name });
      }
    }
    const self: SymbolContext = {
      text: (node) => text.slice(node.range![0], node.range![1]),
      lookup(n) {
        const c = consts.get(n);
        if (c) return { node: c, ctx: self };
        const imp = imports.get(n);
        return imp ? importTarget(context, imp.spec, imp.name, file, depth + 1) : undefined;
      },
      key: (n) => `${file}#${n}`,
    };
    ctx = self;
  }
  if (modules.size > 500) modules.clear();
  modules.set(file, { mtime, ctx });
  return ctx;
}
