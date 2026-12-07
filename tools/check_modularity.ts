import { existsSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import ts from "typescript";
import { errDiag, warnDiag, type Diagnostic } from "./diagnostics.ts";
import { toRepoRelativePosix } from "./fs_paths.ts";
import type { ArchitectureManifest } from "./manifest_parse.ts";
import type { LoadedPrograms } from "./ast_program.ts";
import { getNodeLocation } from "./symbol_trace.ts";
import {
  checkContextCones,
  checkCyclesTarjan,
  checkDeadExports,
  checkOrphanFiles,
} from "./check_modularity_graph.ts";

const TEST_WRAPPER_CALLS = new Set([
  "describe",
  "it",
  "test",
  "suite",
  "before",
  "after",
  "beforeEach",
  "afterEach",
]);
const BARREL_NAMES = new Set([
  "index.ts",
  "index.mts",
  "index.js",
  "index.mjs",
]);

function countFileLines(text: string): number {
  if (text.length === 0) return 0;
  return text.replace(/\r\n/g, "\n").replace(/\n$/, "").split("\n").length;
}

function checkFileLineCaps(
  repoRoot: string,
  manifest: ArchitectureManifest,
  diagnostics: Diagnostic[],
): Map<string, number> {
  const lineCounts = new Map<string, number>();
  for (const mod of manifest.modules) {
    const abs = join(repoRoot, mod.path);
    if (!existsSync(abs)) continue;
    let text: string;
    try {
      text = readFileSync(abs, "utf-8");
    } catch {
      continue;
    }
    const lines = countFileLines(text);
    lineCounts.set(mod.path, lines);
    if (lines > manifest.budgets.maxFileLinesHard) {
      diagnostics.push(
        errDiag(
          "MOD-001",
          mod.path,
          lines,
          1,
          mod.path,
          `MOD-001: Source files <= ${manifest.budgets.maxFileLinesHard} LOC`,
          `Has ${lines} lines.`,
          `<= ${manifest.budgets.maxFileLinesHard} lines.`,
          "Split into sibling modules and update manifest.",
        ),
      );
    } else if (lines > manifest.budgets.maxFileLinesWarn) {
      diagnostics.push(
        warnDiag(
          "MOD-001",
          mod.path,
          lines,
          1,
          mod.path,
          `MOD-001: Source files should stay <= ${manifest.budgets.maxFileLinesWarn} LOC`,
          `Has ${lines} lines.`,
          `<= ${manifest.budgets.maxFileLinesWarn} lines.`,
          "Extract cohesive helpers into a sibling module.",
        ),
      );
    }
  }
  return lineCounts;
}

function isFunctionLikeNode(
  node: ts.Node,
): node is ts.FunctionLikeDeclarationBase {
  return (
    ts.isFunctionDeclaration(node) ||
    ts.isFunctionExpression(node) ||
    ts.isArrowFunction(node) ||
    ts.isMethodDeclaration(node) ||
    ts.isGetAccessorDeclaration(node) ||
    ts.isSetAccessorDeclaration(node) ||
    ts.isConstructorDeclaration(node)
  );
}

function getFunctionLabel(node: ts.FunctionLikeDeclarationBase): string {
  if (node.name && ts.isIdentifier(node.name)) return node.name.text;
  if (
    node.parent &&
    (ts.isVariableDeclaration(node.parent) ||
      ts.isPropertyAssignment(node.parent)) &&
    ts.isIdentifier(node.parent.name)
  ) {
    return node.parent.name.text;
  }
  return "<anonymous>";
}

function isTestSuiteWrapper(
  node: ts.FunctionLikeDeclarationBase,
  isTestFile: boolean,
): boolean {
  if (!isTestFile || !node.parent || !ts.isCallExpression(node.parent)) {
    return false;
  }
  const callee = node.parent.expression;
  if (ts.isIdentifier(callee)) return TEST_WRAPPER_CALLS.has(callee.text);
  return (
    ts.isPropertyAccessExpression(callee) &&
    ts.isIdentifier(callee.expression) &&
    TEST_WRAPPER_CALLS.has(callee.expression.text)
  );
}

function isBranchNode(node: ts.Node): boolean {
  if (
    ts.isIfStatement(node) ||
    ts.isConditionalExpression(node) ||
    ts.isForStatement(node) ||
    ts.isForInStatement(node) ||
    ts.isForOfStatement(node) ||
    ts.isWhileStatement(node) ||
    ts.isDoStatement(node) ||
    ts.isCatchClause(node) ||
    (ts.isCaseClause(node) && node.statements.length > 0)
  ) {
    return true;
  }
  if (!ts.isBinaryExpression(node)) return false;
  const op = node.operatorToken.kind;
  return (
    op === ts.SyntaxKind.AmpersandAmpersandToken ||
    op === ts.SyntaxKind.BarBarToken ||
    op === ts.SyntaxKind.QuestionQuestionToken
  );
}

function computeCyclomatic(root: ts.Node): number {
  let complexity = 1;
  const visit = (node: ts.Node): void => {
    if (node !== root && isFunctionLikeNode(node)) return;
    if (isBranchNode(node)) complexity += 1;
    ts.forEachChild(node, visit);
  };
  visit(root);
  return complexity;
}

function checkFunctionMetrics(
  sf: ts.SourceFile,
  relPath: string,
  isTestFile: boolean,
  manifest: ArchitectureManifest,
  diagnostics: Diagnostic[],
): void {
  const visit = (node: ts.Node): void => {
    if (isFunctionLikeNode(node) && node.body) {
      const loc = getNodeLocation(sf, node);
      const fnLines =
        sf.getLineAndCharacterOfPosition(node.getEnd()).line + 1 - loc.line + 1;
      const label = getFunctionLabel(node);
      if (
        !isTestSuiteWrapper(node, isTestFile) &&
        fnLines > manifest.budgets.maxFunctionLines
      ) {
        diagnostics.push(
          errDiag(
            "MOD-002",
            relPath,
            loc.line,
            loc.col,
            label,
            `MOD-002: Functions <= ${manifest.budgets.maxFunctionLines} LOC`,
            `"${label}" is ${fnLines} lines.`,
            `<= ${manifest.budgets.maxFunctionLines} lines.`,
            `Decompose "${label}" into smaller helpers.`,
          ),
        );
      }
      const cc = computeCyclomatic(node.body);
      if (cc > manifest.budgets.maxCyclomaticComplexity) {
        diagnostics.push(
          errDiag(
            "MOD-002",
            relPath,
            loc.line,
            loc.col,
            label,
            `MOD-002: Cyclomatic complexity <= ${manifest.budgets.maxCyclomaticComplexity}`,
            `"${label}" has CC ${cc}.`,
            `<= ${manifest.budgets.maxCyclomaticComplexity}.`,
            `Extract helpers or lookup tables in "${label}".`,
          ),
        );
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
}

function checkBarrelsAndDefaults(
  sf: ts.SourceFile,
  relPath: string,
  diagnostics: Diagnostic[],
): void {
  let reExports = 0;
  let otherStmts = 0;
  for (const stmt of sf.statements) {
    if (ts.isExportDeclaration(stmt) && stmt.moduleSpecifier) {
      reExports += 1;
      if (!stmt.exportClause || ts.isNamespaceExport(stmt.exportClause)) {
        const loc = getNodeLocation(sf, stmt);
        diagnostics.push(
          errDiag(
            "MOD-003",
            relPath,
            loc.line,
            loc.col,
            "export *",
            "MOD-003: Wildcard re-exports (export *) are banned",
            "Found wildcard re-export.",
            "Direct named imports.",
            "Import directly from defining module.",
          ),
        );
      }
    } else if (!ts.isImportDeclaration(stmt)) {
      otherStmts += 1;
    }
  }
  if (
    reExports > 0 &&
    (otherStmts === 0 || BARREL_NAMES.has(basename(relPath)))
  ) {
    diagnostics.push(
      errDiag(
        "MOD-003",
        relPath,
        1,
        1,
        relPath,
        "MOD-003: Pure re-export barrels are banned",
        `"${relPath}" is a re-export barrel.`,
        "Direct imports only.",
        `Delete barrel "${relPath}".`,
      ),
    );
  }
  const checkDefaults = (node: ts.Node): void => {
    if (sf.isDeclarationFile && ts.isModuleDeclaration(node)) return;
    const isDefMod =
      ts.canHaveModifiers(node) &&
      Boolean(
        ts
          .getModifiers(node)
          ?.some((m) => m.kind === ts.SyntaxKind.DefaultKeyword),
      );
    if (ts.isExportAssignment(node) || isDefMod) {
      const loc = getNodeLocation(sf, node);
      diagnostics.push(
        errDiag(
          "MOD-004",
          relPath,
          loc.line,
          loc.col,
          "export default",
          "MOD-004: Default exports are banned outside declare module",
          "Found export default.",
          "Named exports only.",
          "Replace with named export.",
        ),
      );
    }
    ts.forEachChild(node, checkDefaults);
  };
  checkDefaults(sf);
}

export function checkModularity(
  repoRoot: string,
  manifest: ArchitectureManifest,
  programs: LoadedPrograms,
  importGraph: ReadonlyMap<string, ReadonlySet<string>>,
  importedNamesByTarget: ReadonlyMap<string, ReadonlySet<string>>,
  namespaceTargets: ReadonlySet<string>,
): Diagnostic[] {
  const diagnostics: Diagnostic[] = [];
  const lineCounts = checkFileLineCaps(repoRoot, manifest, diagnostics);
  for (const sf of [...programs.backendFiles, ...programs.uiFiles]) {
    const rel = toRepoRelativePosix(repoRoot, sf.fileName);
    const isTest = manifest.moduleByPath.get(rel)?.layer === "test";
    checkFunctionMetrics(sf, rel, isTest, manifest, diagnostics);
    checkBarrelsAndDefaults(sf, rel, diagnostics);
  }
  checkContextCones(manifest, importGraph, lineCounts, diagnostics);
  checkCyclesTarjan(importGraph, diagnostics);
  checkOrphanFiles(repoRoot, manifest, importGraph, diagnostics);
  checkDeadExports(
    repoRoot,
    manifest,
    programs,
    importedNamesByTarget,
    namespaceTargets,
    diagnostics,
  );
  return diagnostics;
}
