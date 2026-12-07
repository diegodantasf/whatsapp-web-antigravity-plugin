import ts from "typescript";
import { errDiag, type Diagnostic } from "./diagnostics.ts";
import type { ArchitectureManifest } from "./manifest_parse.ts";
import {
  getNodeLocation,
  isNodeProcessExpr,
  resolveCallTarget,
  unwrapExpr,
} from "./symbol_trace.ts";

const FSM_UNION_TYPE_NAMES = new Set([
  "ConnectionState",
  "ConnectionEvent",
  "GuardState",
  "GuardEvent",
  "ContactLifecycleState",
  "ContactLifecycleEvent",
  "FsmDefaultPolicy",
]);

const BRAND_CAP_MAP: Readonly<Record<string, string>> = {
  CanonicalIndividualJid: "brand_jid",
  CanonicalLidJid: "brand_jid",
  SanitizedLabel: "brand_label",
  ValidatedOutgoingText: "brand_message",
};

function addObservedCap(
  map: Map<string, Set<string>>,
  relPath: string,
  cap: string,
): void {
  const set = map.get(relPath) ?? new Set<string>();
  set.add(cap);
  map.set(relPath, set);
}

function isJsonParseCall(
  checker: ts.TypeChecker | null,
  call: ts.CallExpression,
): boolean {
  const expr = unwrapExpr(call.expression);
  if (
    ts.isPropertyAccessExpression(expr) &&
    ts.isIdentifier(expr.expression) &&
    expr.expression.text === "JSON" &&
    expr.name.text === "parse"
  ) {
    return true;
  }
  if (!checker) return false;
  const target = resolveCallTarget(checker, call.expression);
  if (target.propertyName !== "parse" || !target.symbol) return false;
  return (target.symbol.getDeclarations() ?? []).some(
    (d) => ts.isInterfaceDeclaration(d.parent) && d.parent.name.text === "JSON",
  );
}

function isDestructuredProcessEnv(
  checker: ts.TypeChecker | null,
  node: ts.VariableDeclaration,
): boolean {
  if (!ts.isObjectBindingPattern(node.name) || !node.initializer) return false;
  if (!isNodeProcessExpr(checker, node.initializer)) return false;
  return node.name.elements.some((el) => {
    const prop = el.propertyName
      ? ts.isIdentifier(el.propertyName)
        ? el.propertyName.text
        : ""
      : ts.isIdentifier(el.name)
        ? el.name.text
        : "";
    return prop === "env";
  });
}

function isProcessEnvAccess(
  checker: ts.TypeChecker | null,
  node: ts.Node,
): boolean {
  if (
    ts.isPropertyAccessExpression(node) &&
    node.name.text === "env" &&
    isNodeProcessExpr(checker, node.expression)
  ) {
    return true;
  }
  if (
    ts.isElementAccessExpression(node) &&
    (ts.isStringLiteral(node.argumentExpression) ||
      ts.isNoSubstitutionTemplateLiteral(node.argumentExpression)) &&
    node.argumentExpression.text === "env" &&
    isNodeProcessExpr(checker, node.expression)
  ) {
    return true;
  }
  return (
    ts.isVariableDeclaration(node) && isDestructuredProcessEnv(checker, node)
  );
}

function checkAssertNeverDef(
  sf: ts.SourceFile,
  relPath: string,
  fn: ts.FunctionDeclaration,
  diagnostics: Diagnostic[],
): void {
  if (!fn.body) return;
  let hasReturn = false;
  const walk = (n: ts.Node): void => {
    if (n !== fn.body && ts.isFunctionLike(n)) return;
    if (ts.isReturnStatement(n)) hasReturn = true;
    ts.forEachChild(n, walk);
  };
  walk(fn.body);
  const stmts = fn.body.statements;
  if (
    hasReturn ||
    stmts.length === 0 ||
    !ts.isThrowStatement(stmts[stmts.length - 1])
  ) {
    const loc = getNodeLocation(sf, fn);
    diagnostics.push(
      errDiag(
        "SEC-004",
        relPath,
        loc.line,
        loc.col,
        "assertNever",
        "SEC-004: assertNever must unconditionally throw and never return",
        "assertNever body does not unconditionally terminate in throw.",
        "Unconditional throw statement with zero return statements.",
        "Ensure assertNever unconditionally throws an Error.",
      ),
    );
  }
}

function defaultCallsAssertNever(clause: ts.DefaultClause): boolean {
  let found = false;
  const walk = (n: ts.Node): void => {
    if (
      ts.isCallExpression(n) &&
      ts.isIdentifier(n.expression) &&
      n.expression.text === "assertNever"
    ) {
      found = true;
    }
    ts.forEachChild(n, walk);
  };
  walk(clause);
  return found;
}

function checkExhaustiveSwitch(
  sf: ts.SourceFile,
  relPath: string,
  checker: ts.TypeChecker,
  stmt: ts.SwitchStatement,
  diagnostics: Diagnostic[],
): void {
  const aliasName =
    checker.getTypeAtLocation(stmt.expression).aliasSymbol?.getName() ?? "";
  if (!FSM_UNION_TYPE_NAMES.has(aliasName)) return;
  const def = stmt.caseBlock.clauses.find(ts.isDefaultClause);
  if (!def || !defaultCallsAssertNever(def)) {
    const loc = getNodeLocation(sf, stmt);
    diagnostics.push(
      errDiag(
        "SEC-004",
        relPath,
        loc.line,
        loc.col,
        aliasName,
        "SEC-004: Switches over FSM unions must include default calling assertNever(...)",
        `Switch over "${aliasName}" lacks exhaustive default assertNever(...).`,
        "default: return assertNever(value, ...);",
        `Add default: return assertNever(...) for "${aliasName}".`,
      ),
    );
  }
}

export function checkBrandCast(
  sf: ts.SourceFile,
  relPath: string,
  node: ts.AsExpression | ts.TypeAssertion,
  manifest: ArchitectureManifest,
  observedCaps: Map<string, Set<string>>,
  diagnostics: Diagnostic[],
): void {
  const walk = (n: ts.Node): void => {
    if (
      ts.isTypeReferenceNode(n) &&
      ts.isIdentifier(n.typeName) &&
      n.typeName.text in BRAND_CAP_MAP
    ) {
      const brand = n.typeName.text;
      const cap = BRAND_CAP_MAP[brand];
      addObservedCap(observedCaps, relPath, cap);
      const allow = manifest.capabilities[cap] ?? [];
      if (!allow.includes(relPath)) {
        const loc = getNodeLocation(sf, node);
        diagnostics.push(
          errDiag(
            "TYPE-001",
            relPath,
            loc.line,
            loc.col,
            brand,
            `TYPE-001: Branded cast "as ${brand}" is confined to its canonical parser module`,
            `Found "as ${brand}" in "${relPath}".`,
            `Allowed only in [${allow.join(", ") || "none"}].`,
            `Call the canonical parser in [${allow.join(", ")}] instead of casting.`,
          ),
        );
      }
    }
    ts.forEachChild(n, walk);
  };
  walk(node.type);
}

function isInsideDeclareModule(node: ts.Node): boolean {
  let cur = node.parent;
  while (cur) {
    if (ts.isModuleDeclaration(cur)) return true;
    cur = cur.parent;
  }
  return false;
}

export function checkAmbientStub(
  sf: ts.SourceFile,
  relPath: string,
  node: ts.Node,
  diagnostics: Diagnostic[],
): void {
  const isValueDecl =
    ts.isVariableStatement(node) ||
    ts.isFunctionDeclaration(node) ||
    ts.isClassDeclaration(node) ||
    ts.isEnumDeclaration(node);
  if (!isValueDecl || !ts.canHaveModifiers(node)) return;
  const hasDeclare = Boolean(
    ts.getModifiers(node)?.some((m) => m.kind === ts.SyntaxKind.DeclareKeyword),
  );
  if (!hasDeclare || (sf.isDeclarationFile && isInsideDeclareModule(node))) {
    return;
  }
  const loc = getNodeLocation(sf, node);
  diagnostics.push(
    errDiag(
      "ESM-002",
      relPath,
      loc.line,
      loc.col,
      "declare",
      "ESM-002: Ambient value stubs are banned under Node 26 type-stripping",
      `Found ambient value declaration "${node.getText(sf).slice(0, 60)}".`,
      "Runtime declarations or ambient declarations strictly inside declare module blocks.",
      "Replace ambient declare stub with a real export or pure type declaration.",
    ),
  );
}

export function checkBoundaryHygiene(
  sf: ts.SourceFile,
  relPath: string,
  isTestFile: boolean,
  checker: ts.TypeChecker | null,
  node: ts.Node,
  manifest: ArchitectureManifest,
  observedCaps: Map<string, Set<string>>,
  diagnostics: Diagnostic[],
): void {
  if (ts.isCallExpression(node) && isJsonParseCall(checker, node)) {
    addObservedCap(observedCaps, relPath, "json_parse");
    const allow = manifest.capabilities["json_parse"] ?? [];
    if (!isTestFile && !allow.includes(relPath)) {
      const loc = getNodeLocation(sf, node);
      diagnostics.push(
        errDiag(
          "SEC-003",
          relPath,
          loc.line,
          loc.col,
          "JSON.parse",
          "SEC-003: Raw JSON.parse is restricted to shared/json.ts",
          `JSON.parse call in "${relPath}".`,
          `Allowed only in [${allow.join(", ")}].`,
          "Import parseJsonUnknown/parseJsonObject from shared/json.ts.",
        ),
      );
    }
  } else if (isProcessEnvAccess(checker, node)) {
    addObservedCap(observedCaps, relPath, "process_env");
    const allow = manifest.capabilities["process_env"] ?? [];
    if (!isTestFile && !allow.includes(relPath)) {
      const loc = getNodeLocation(sf, node);
      diagnostics.push(
        errDiag(
          "SEC-005",
          relPath,
          loc.line,
          loc.col,
          "process.env",
          "SEC-005: process.env is confined to config modules",
          `process.env access in "${relPath}".`,
          `Allowed only in [${allow.join(", ")}].`,
          "Read env through shared/paths.ts or sidecar_config.ts.",
        ),
      );
    }
  } else if (
    ts.isFunctionDeclaration(node) &&
    node.name?.text === "assertNever"
  ) {
    checkAssertNeverDef(sf, relPath, node, diagnostics);
  } else if (checker && ts.isSwitchStatement(node)) {
    checkExhaustiveSwitch(sf, relPath, checker, node, diagnostics);
  }
}
