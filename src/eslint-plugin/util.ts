import type { Rule, Scope } from "eslint";
import type * as ESTree from "estree";

/**
 * True if `callee` refers to `name` imported from one of `sources`
 * (handles `import { interpolate as i } from "remotion"` and namespace `R.interpolate`).
 * Falls back to the bare name when there is no import (globals, re-exports we cannot see).
 */
export function isRemotionCall(
  context: Rule.RuleContext,
  call: ESTree.CallExpression,
  names: readonly string[],
  sources: readonly string[] = ["remotion"],
): string | undefined {
  const callee = call.callee;
  const scope = context.sourceCode.getScope(call);
  const resolve = (id: string): Scope.Variable | undefined => {
    let s: Scope.Scope | null = scope;
    while (s) {
      const v = s.set.get(id);
      if (v) return v;
      s = s.upper;
    }
    return undefined;
  };
  if (callee.type === "Identifier") {
    const v = resolve(callee.name);
    const def = v?.defs[0];
    if (def?.type === "ImportBinding") {
      const decl = def.parent as ESTree.ImportDeclaration;
      if (!sources.includes(String(decl.source.value))) return undefined;
      const spec = def.node as ESTree.ImportSpecifier;
      const imported = spec.type === "ImportSpecifier" && spec.imported.type === "Identifier" ? spec.imported.name : undefined;
      return imported && names.includes(imported) ? imported : undefined;
    }
    if (v && v.defs.length > 0) return undefined; // locally defined function with the same name
    return names.includes(callee.name) ? callee.name : undefined;
  }
  if (
    callee.type === "MemberExpression" &&
    callee.object.type === "Identifier" &&
    callee.property.type === "Identifier" &&
    names.includes(callee.property.name)
  ) {
    const def = resolve(callee.object.name)?.defs[0];
    if (def?.type === "ImportBinding") {
      const decl = def.parent as ESTree.ImportDeclaration;
      return sources.includes(String(decl.source.value)) ? callee.property.name : undefined;
    }
  }
  return undefined;
}

export function getProp(obj: ESTree.ObjectExpression, key: string): ESTree.Property | undefined {
  for (const p of obj.properties) {
    if (p.type !== "Property" || p.computed) continue;
    const k = p.key.type === "Identifier" ? p.key.name : p.key.type === "Literal" ? String(p.key.value) : undefined;
    if (k === key) return p;
  }
  return undefined;
}
