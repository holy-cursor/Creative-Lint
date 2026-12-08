import ts from "typescript";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

export function findEntry(projectDir: string): string {
  for (const name of ["src/index.ts", "src/index.tsx", "src/index.js", "src/index.jsx", "remotion/index.ts", "remotion/index.tsx"]) {
    const file = join(projectDir, name);
    if (existsSync(file)) return file;
  }
  throw new Error(`No Remotion entry point in ${projectDir}. Pass --entry.`);
}

export function compilerOptions(projectDir: string): ts.CompilerOptions {
  const config = ts.findConfigFile(projectDir, ts.sys.fileExists);
  if (!config) return { allowJs: true, jsx: ts.JsxEmit.Preserve, moduleResolution: ts.ModuleResolutionKind.Bundler };
  const read = ts.readConfigFile(config, ts.sys.readFile);
  if (read.error) throw new Error(ts.flattenDiagnosticMessageText(read.error.messageText, "\n"));
  return ts.parseJsonConfigFileContent(read.config, ts.sys, dirname(config)).options;
}

export function resolveImport(specifier: string, from: string, options: ts.CompilerOptions): string | undefined {
  const file = ts.resolveModuleName(specifier, from, options, ts.sys).resolvedModule?.resolvedFileName;
  if (file && !file.includes("node_modules") && !file.endsWith(".d.ts")) return resolve(file);
  // TypeScript does not resolve CSS/assets, but these still affect a composition.
  if (specifier.startsWith(".")) {
    const path = resolve(dirname(from), specifier);
    if (existsSync(path)) return path;
  }
  return undefined;
}

export interface SceneIndex {
  entry: string;
  dependencies: Map<string, Set<string>>;
  /** Files transitively imported by each composition, including registration metadata. */
  scenes: Map<string, Set<string>>;
  uncertain: Set<string>;
}

/** Rebuilt on saves. Never infer a safe skip from an unresolved dynamic graph. */
export function buildSceneIndex(projectDir: string, entryPoint?: string): SceneIndex {
  const entry = entryPoint ? resolve(projectDir, entryPoint) : findEntry(projectDir);
  const options = compilerOptions(projectDir);
  const dependencies = new Map<string, Set<string>>();
  const sources = new Map<string, ts.SourceFile>();
  const uncertain = new Set<string>();
  const visitFile = (file: string) => {
    if (dependencies.has(file)) return;
    const deps = new Set<string>();
    dependencies.set(file, deps);
    if (!/\.[cm]?[jt]sx?$/.test(file) || !existsSync(file)) return;
    const source = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true);
    sources.set(file, source);
    const add = (specifier: string) => {
      const target = resolveImport(specifier, file, options);
      if (target) { deps.add(target); visitFile(target); }
      else if (specifier.startsWith(".") || specifier.startsWith("@/")) uncertain.add(file);
    };
    const walk = (node: ts.Node) => {
      if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) add(node.moduleSpecifier.text);
      if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(node.expression) && node.expression.text === "require"))) {
        const arg = node.arguments[0];
        if (arg && ts.isStringLiteral(arg)) add(arg.text);
        else uncertain.add(file);
      }
      ts.forEachChild(node, walk);
    };
    walk(source);
  };
  visitFile(entry);
  const closure = (file: string, out = new Set<string>()): Set<string> => {
    if (out.has(file)) return out;
    out.add(file);
    for (const dep of dependencies.get(file) ?? []) closure(dep, out);
    return out;
  };
  const scenes = new Map<string, Set<string>>();
  for (const [file, source] of sources) {
    const imported = new Map<string, string>();
    const localValues = new Map<string, ts.Node>();
    const collectValues = (node: ts.Node) => {
      if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) localValues.set(node.name.text, node.initializer);
      ts.forEachChild(node, collectValues);
    };
    collectValues(source);
    const compositionNames = new Set<string>();
    const namespaces = new Set<string>();
    for (const node of source.statements) {
      if (!ts.isImportDeclaration(node) || !ts.isStringLiteral(node.moduleSpecifier)) continue;
      const module = node.moduleSpecifier.text;
      const target = resolveImport(module, file, options);
      const clause = node.importClause;
      if (clause?.name && target) imported.set(clause.name.text, target);
      const bindings = clause?.namedBindings;
      if (bindings && ts.isNamespaceImport(bindings)) {
        if (target) imported.set(bindings.name.text, target);
        if (module === "remotion") namespaces.add(bindings.name.text);
      } else if (bindings) for (const element of bindings.elements) {
        if (target) imported.set(element.name.text, target);
        if (module === "remotion" && (element.propertyName?.text ?? element.name.text) === "Composition") compositionNames.add(element.name.text);
      }
    }
    const walk = (node: ts.Node) => {
      if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
        const tag = node.tagName;
        const isComposition = ts.isIdentifier(tag) ? compositionNames.has(tag.text) : ts.isPropertyAccessExpression(tag) && ts.isIdentifier(tag.expression) && namespaces.has(tag.expression.text) && tag.name.text === "Composition";
        if (isComposition) {
          const attrs = node.attributes.properties.filter(ts.isJsxAttribute);
          const id = attrs.find((a) => a.name.getText(source) === "id")?.initializer;
          const literal = id && ts.isJsxExpression(id) ? id.expression : id;
          if (literal && ts.isStringLiteral(literal)) {
            const deps = new Set<string>([entry, file]);
            // Bootstrap dependencies, such as a font initializer, affect all registrations below them.
            for (const ancestor of dependencies.keys()) if (ancestor !== file && closure(ancestor).has(file)) {
              deps.add(ancestor);
              for (const dependency of dependencies.get(ancestor) ?? []) if (!closure(dependency).has(file)) for (const child of closure(dependency)) deps.add(child);
            }
            for (const attr of attrs) {
              const init = attr.initializer;
              if (!init || !ts.isJsxExpression(init) || !init.expression) continue;
              const names = new Set<string>();
              const identifiers = (n: ts.Node) => {
                if (ts.isIdentifier(n) && !names.has(n.text)) {
                  names.add(n.text);
                  const value = localValues.get(n.text);
                  if (value) identifiers(value);
                }
                ts.forEachChild(n, identifiers);
              };
              identifiers(init.expression);
              let resolvedComponent = false;
              for (const name of names) {
                const target = imported.get(name);
                if (target) { for (const dep of closure(target)) deps.add(dep); resolvedComponent = true; }
              }
              if (attr.name.getText(source) === "component" && !resolvedComponent) for (const dep of closure(file)) deps.add(dep);
              if (attr.name.getText(source) === "lazyComponent") for (const dep of closure(file)) deps.add(dep);
            }
            // Side-effect imports can influence every registration in this module.
            for (const statement of source.statements) if (ts.isImportDeclaration(statement) && !statement.importClause && ts.isStringLiteral(statement.moduleSpecifier)) {
              const target = resolveImport(statement.moduleSpecifier.text, file, options);
              if (target) for (const dep of closure(target)) deps.add(dep);
            }
            const existing = scenes.get(literal.text);
            if (existing) for (const dep of deps) existing.add(dep); else scenes.set(literal.text, deps);
          }
        }
      }
      ts.forEachChild(node, walk);
    };
    walk(source);
  }
  return { entry, dependencies, scenes, uncertain };
}

export function affectedCompositions(ids: readonly string[], changed: readonly string[], current: SceneIndex, previous?: SceneIndex): string[] {
  if (changed.length === 0) return [...ids];
  // A dynamic import or unknown registration prevents a proof that any composition is unaffected.
  if (current.uncertain.size || previous?.uncertain.size) return [...ids];
  const pathKey = (file: string) => process.platform === "win32" ? resolve(file).toLowerCase() : resolve(file);
  const changedKeys = new Set(changed.map(pathKey));
  return ids.filter((id) => {
    const now = current.scenes.get(id), before = previous?.scenes.get(id);
    if (!now) return true;
    return [...now, ...(before ?? [])].some((file) => changedKeys.has(pathKey(file)));
  });
}
