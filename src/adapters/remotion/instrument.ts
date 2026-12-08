import ts from "typescript";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { SourceLocation } from "../../core/ir.js";
import { compilerOptions, resolveImport } from "../../project.js";

interface ModuleInfo { source: ts.SourceFile; declarations: Map<string, ts.Node[]>; imports: Map<string, { file: string; name: string }> }

/** Adds metadata only to the probe bundle. Original files and production builds are untouched. */
export function instrumentSource(text: string, file: string, projectDir: string): string {
  const options = compilerOptions(projectDir);
  const modules = new Map<string, ModuleInfo>();
  const moduleFor = (path: string): ModuleInfo => {
    path = resolve(path);
    const cached = modules.get(path);
    if (cached) return cached;
    const source = ts.createSourceFile(path, path === file ? text : readFileSync(path, "utf8"), ts.ScriptTarget.Latest, true);
    const info: ModuleInfo = { source, declarations: new Map(), imports: new Map() };
    modules.set(path, info);
    const add = (name: string, node: ts.Node) => info.declarations.set(name, [...(info.declarations.get(name) ?? []), node]);
    const walk = (node: ts.Node) => {
      if (ts.isVariableDeclaration(node) || ts.isParameter(node)) {
        const names = (n: ts.Node) => { if (ts.isIdentifier(n)) add(n.text, node); else ts.forEachChild(n, names); };
        names(node.name);
      } else if (ts.isFunctionDeclaration(node) && node.name) add(node.name.text, node);
      if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
        const target = resolveImport(node.moduleSpecifier.text, path, options);
        if (target && /\.[cm]?[jt]sx?$/.test(target) && existsSync(target)) {
          const clause = node.importClause;
          if (clause?.name) info.imports.set(clause.name.text, { file: target, name: "default" });
          const bindings = clause?.namedBindings;
          if (bindings && ts.isNamedImports(bindings)) for (const item of bindings.elements) info.imports.set(item.name.text, { file: target, name: item.propertyName?.text ?? item.name.text });
        }
      }
      ts.forEachChild(node, walk);
    };
    walk(source);
    return info;
  };
  const location = (node: ts.Node): SourceLocation => {
    const source = node.getSourceFile();
    const pos = source.getLineAndCharacterOfPosition(node.getStart(source));
    return { file: resolve(source.fileName), line: pos.line + 1, column: pos.character + 1 };
  };
  const scope = (node: ts.Node): ts.Node => {
    let parent = node.parent;
    while (parent && !ts.isSourceFile(parent) && !ts.isBlock(parent) && !ts.isFunctionLike(parent)) parent = parent.parent;
    return parent ?? node;
  };
  const ancestor = (outer: ts.Node, inner: ts.Node): boolean => {
    let node: ts.Node | undefined = inner;
    while (node) { if (node === outer) return true; node = node.parent; }
    return false;
  };
  const related = (node: ts.Node): SourceLocation[] => {
    const found = new Map<string, SourceLocation>();
    const seen = new Set<ts.Node>();
    const visit = (n: ts.Node, depth: number) => {
      if (seen.has(n) || depth > 25) return;
      seen.add(n);
      if (ts.isCallExpression(n)) {
        const callee = n.expression;
        const name = ts.isIdentifier(callee) ? callee.text : ts.isPropertyAccessExpression(callee) ? callee.name.text : "";
        if (name === "interpolate" || name === "spring" || name === "interpolateColors") {
          const loc = location(n); found.set(`${loc.file}:${loc.line}:${loc.column}`, loc);
        }
      }
      if (ts.isIdentifier(n) && !(ts.isPropertyAccessExpression(n.parent) && n.parent.name === n) && !(ts.isPropertyAssignment(n.parent) && n.parent.name === n)) {
        const info = moduleFor(n.getSourceFile().fileName);
        const candidates = (info.declarations.get(n.text) ?? []).filter((decl) => ancestor(scope(decl), n));
        candidates.sort((a, b) => scope(b).pos - scope(a).pos);
        const declaration = candidates[0];
        if (declaration) {
          if (ts.isVariableDeclaration(declaration) && declaration.initializer) visit(declaration.initializer, depth + 1);
          else if (ts.isFunctionDeclaration(declaration) && declaration.body) visit(declaration.body, depth + 1);
        } else {
          const imported = info.imports.get(n.text);
          if (imported) {
            const target = moduleFor(imported.file);
            for (const decl of target.declarations.get(imported.name) ?? []) {
              if (ts.isVariableDeclaration(decl) && decl.initializer) visit(decl.initializer, depth + 1);
              else if (ts.isFunctionDeclaration(decl) && decl.body) visit(decl.body, depth + 1);
            }
          }
        }
      }
      ts.forEachChild(n, (child) => visit(child, depth));
    };
    visit(node, 0);
    return [...found.values()];
  };
  const { source } = moduleFor(file);
  const inserts: { at: number; text: string }[] = [];
  const walk = (node: ts.Node) => {
    if ((ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) && ts.isIdentifier(node.tagName) && /^[a-z]/.test(node.tagName.text)) {
      const style = node.attributes.properties.find((a) => ts.isJsxAttribute(a) && a.name.getText(source) === "style");
      const metadata = { source: location(node), animationSources: style ? related(style) : [] };
      // A JS string expression avoids escaping JSX attribute entities or altering source newlines.
      inserts.push({ at: node.attributes.end, text: ` data-creative-lint-source={${JSON.stringify(JSON.stringify(metadata))}}` });
    }
    ts.forEachChild(node, walk);
  };
  walk(source);
  let output = text;
  for (const insertion of inserts.sort((a, b) => b.at - a.at)) output = output.slice(0, insertion.at) + insertion.text + output.slice(insertion.at);
  return output;
}
