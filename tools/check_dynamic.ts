import ts from "typescript";
import { errDiag, type Diagnostic } from "./diagnostics.ts";
import type { ArchitectureManifest } from "./manifest_parse.ts";
import {
  getNodeLocation,
  isNodeProcessExpr,
  unwrapAliasedSymbol,
} from "./symbol_trace.ts";

const GLOBAL_NAMES = new Set(["globalThis", "window", "global"]);
const BANNED_DIRECT_CALLS = new Set([
  "eval",
  "Function",
  "require",
  "createRequire",
]);
const BANNED_PROCESS_PROPS = new Set([
  "binding",
  "_linkedBinding",
  "dlopen",
  "getBuiltinModule",
]);

function addCap(map: Map<string, Set<string>>, rel: string, cap: string): void {
  const set = map.get(rel) ?? new Set<string>();
  set.add(cap);
  map.set(rel, set);
}

function cap3Err(
  sf: ts.SourceFile,
  rel: string,
  node: ts.Node,
  sym: string,
  obs: string,
  fix: string,
): Diagnostic {
  const loc = getNodeLocation(sf, node);
  return errDiag(
    "CAP-003",
    rel,
    loc.line,
    loc.col,
    sym,
    "CAP-003: Dynamic/metaprogramming constructs are banned",
    obs,
    "Static ESM/TS constructs only.",
    fix,
  );
}

function inspectShellOptionsObj(
  sf: ts.SourceFile,
  rel: string,
  obj: ts.ObjectLiteralExpression,
  diagnostics: Diagnostic[],
): void {
  for (const prop of obj.properties) {
    if (!ts.isPropertyAssignment(prop)) continue;
    const key =
      ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name)
        ? prop.name.text
        : "";
    if (
      key === "shell" &&
      prop.initializer.kind !== ts.SyntaxKind.FalseKeyword
    ) {
      const loc = getNodeLocation(sf, prop);
      diagnostics.push(
        errDiag(
          "CAP-003",
          rel,
          loc.line,
          loc.col,
          "shell: true",
          "CAP-003: shell: true in child_process is banned",
          `Found "${prop.getText(sf)}".`,
          "No shell option.",
          "Invoke executable directly with an args array.",
        ),
      );
    }
  }
}

export function checkShellOption(
  sf: ts.SourceFile,
  rel: string,
  checker: ts.TypeChecker,
  call: ts.CallExpression,
  diagnostics: Diagnostic[],
): void {
  for (const arg of call.arguments) {
    if (ts.isObjectLiteralExpression(arg)) {
      inspectShellOptionsObj(sf, rel, arg, diagnostics);
    } else if (ts.isIdentifier(arg)) {
      const decl = unwrapAliasedSymbol(
        checker,
        checker.getSymbolAtLocation(arg),
      )?.valueDeclaration;
      if (
        decl &&
        ts.isVariableDeclaration(decl) &&
        decl.initializer &&
        ts.isObjectLiteralExpression(decl.initializer)
      ) {
        inspectShellOptionsObj(sf, rel, decl.initializer, diagnostics);
      }
    }
  }
}

function checkDynamicPropAccess(
  sf: ts.SourceFile,
  rel: string,
  expr: ts.PropertyAccessExpression,
  checker: ts.TypeChecker | null,
  diagnostics: Diagnostic[],
): void {
  const prop = expr.name.text;
  if (prop === "createRequire") {
    diagnostics.push(
      cap3Err(
        sf,
        rel,
        expr,
        "createRequire",
        `Found banned "${expr.getText(sf)}".`,
        "Use static ESM imports.",
      ),
    );
    return;
  }
  if (
    BANNED_PROCESS_PROPS.has(prop) &&
    isNodeProcessExpr(checker, expr.expression)
  ) {
    diagnostics.push(
      cap3Err(
        sf,
        rel,
        expr,
        `process.${prop}`,
        `Found banned "process.${prop}".`,
        "Use allowlisted static ESM imports.",
      ),
    );
    return;
  }
  if (!ts.isIdentifier(expr.expression)) return;
  const obj = expr.expression.text;
  if (GLOBAL_NAMES.has(obj) && (prop === "eval" || prop === "Function")) {
    diagnostics.push(
      cap3Err(
        sf,
        rel,
        expr,
        `${obj}.${prop}`,
        `Found banned "${obj}.${prop}".`,
        "Remove dynamic evaluation.",
      ),
    );
  } else if (obj === "Reflect" && prop === "construct") {
    diagnostics.push(
      cap3Err(
        sf,
        rel,
        expr,
        "Reflect.construct",
        "Found banned Reflect.construct.",
        "Use direct construction.",
      ),
    );
  }
}

function checkDynamicCall(
  sf: ts.SourceFile,
  rel: string,
  call: ts.CallExpression,
  manifest: ArchitectureManifest,
  observedCaps: Map<string, Set<string>>,
  diagnostics: Diagnostic[],
): void {
  if (call.expression.kind === ts.SyntaxKind.ImportKeyword) {
    addCap(observedCaps, rel, "dynamic_import_sidecar_sdk");
    if (
      !(manifest.capabilities["dynamic_import_sidecar_sdk"] ?? []).includes(rel)
    ) {
      diagnostics.push(
        cap3Err(
          sf,
          rel,
          call,
          "import()",
          "Dynamic import() outside sidecar_sdk_loader.ts.",
          "Use static ESM imports.",
        ),
      );
    }
    return;
  }
  if (
    ts.isIdentifier(call.expression) &&
    BANNED_DIRECT_CALLS.has(call.expression.text)
  ) {
    diagnostics.push(
      cap3Err(
        sf,
        rel,
        call,
        call.expression.text,
        `Found banned dynamic call "${call.expression.text}(...)".`,
        `Remove "${call.expression.text}".`,
      ),
    );
  }
}

function checkDynamicElementAccess(
  sf: ts.SourceFile,
  rel: string,
  node: ts.ElementAccessExpression,
  checker: ts.TypeChecker | null,
  diagnostics: Diagnostic[],
): void {
  const arg = node.argumentExpression;
  const lit =
    ts.isStringLiteral(arg) || ts.isNoSubstitutionTemplateLiteral(arg)
      ? arg.text
      : "";
  if (lit === "createRequire") {
    diagnostics.push(
      cap3Err(
        sf,
        rel,
        node,
        "createRequire",
        `Found banned bracket access "${node.getText(sf)}".`,
        "Use static ESM imports.",
      ),
    );
    return;
  }
  if (
    BANNED_PROCESS_PROPS.has(lit) &&
    isNodeProcessExpr(checker, node.expression)
  ) {
    diagnostics.push(
      cap3Err(
        sf,
        rel,
        node,
        `process.${lit}`,
        `Found banned process["${lit}"].`,
        "Use allowlisted static ESM imports.",
      ),
    );
    return;
  }
  if (
    ts.isIdentifier(node.expression) &&
    GLOBAL_NAMES.has(node.expression.text)
  ) {
    diagnostics.push(
      cap3Err(
        sf,
        rel,
        node,
        `${node.expression.text}[...]`,
        `Found dynamic global indexing "${node.getText(sf)}".`,
        "Avoid computed global access.",
      ),
    );
  }
}

function checkDestructuredProcessLoaders(
  sf: ts.SourceFile,
  rel: string,
  node: ts.VariableDeclaration,
  checker: ts.TypeChecker | null,
  diagnostics: Diagnostic[],
): void {
  if (!ts.isObjectBindingPattern(node.name) || !node.initializer) return;
  if (!isNodeProcessExpr(checker, node.initializer)) return;
  for (const el of node.name.elements) {
    const prop = el.propertyName
      ? ts.isIdentifier(el.propertyName)
        ? el.propertyName.text
        : ""
      : ts.isIdentifier(el.name)
        ? el.name.text
        : "";
    if (BANNED_PROCESS_PROPS.has(prop)) {
      diagnostics.push(
        cap3Err(
          sf,
          rel,
          el,
          `process.${prop}`,
          `Destructured banned process.${prop}.`,
          "Use allowlisted static ESM imports.",
        ),
      );
    }
  }
}

export function checkDynamicNode(
  sf: ts.SourceFile,
  rel: string,
  node: ts.Node,
  checker: ts.TypeChecker | null,
  manifest: ArchitectureManifest,
  observedCaps: Map<string, Set<string>>,
  diagnostics: Diagnostic[],
): void {
  if (ts.isCallExpression(node)) {
    checkDynamicCall(sf, rel, node, manifest, observedCaps, diagnostics);
  } else if (ts.isPropertyAccessExpression(node)) {
    checkDynamicPropAccess(sf, rel, node, checker, diagnostics);
  } else if (
    ts.isNewExpression(node) &&
    ts.isIdentifier(node.expression) &&
    node.expression.text === "Function"
  ) {
    diagnostics.push(
      cap3Err(
        sf,
        rel,
        node,
        "new Function",
        'Found "new Function(...)".',
        "Use static functions.",
      ),
    );
  } else if (ts.isElementAccessExpression(node)) {
    checkDynamicElementAccess(sf, rel, node, checker, diagnostics);
  } else if (ts.isVariableDeclaration(node)) {
    checkDestructuredProcessLoaders(sf, rel, node, checker, diagnostics);
  }
}
