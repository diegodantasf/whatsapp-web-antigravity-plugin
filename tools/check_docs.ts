import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";
import { errDiag, type Diagnostic } from "./diagnostics.ts";
import { existsCaseExact, toRepoRelativePosix } from "./fs_paths.ts";
import type { ArchitectureManifest } from "./manifest_parse.ts";
import type { LoadedPrograms } from "./ast_program.ts";

const TRACKED_PREFIX_RE =
  /^(?:shared|hooks|mcp|sidecars|tools|tests|rules|skills|assets)\/[A-Za-z0-9._/-]+$/;
const ROOT_FILES = new Set([
  "package.json",
  "tsconfig.json",
  "tsconfig.ui.json",
  "architecture.manifest.json",
  "hooks.json",
  "mcp_config.json",
  "plugin.json",
  "README.md",
  "AGENTS.md",
  ".git/hooks/pre-commit",
]);

function collectFileExports(
  sf: ts.SourceFile,
  allSymbols: Set<string>,
): Set<string> {
  const fileSet = new Set<string>();
  for (const stmt of sf.statements) {
    const isExp =
      ts.canHaveModifiers(stmt) &&
      Boolean(
        ts
          .getModifiers(stmt)
          ?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword),
      );
    if (!isExp) continue;
    if (
      (ts.isFunctionDeclaration(stmt) ||
        ts.isClassDeclaration(stmt) ||
        ts.isInterfaceDeclaration(stmt) ||
        ts.isTypeAliasDeclaration(stmt)) &&
      stmt.name
    ) {
      allSymbols.add(stmt.name.text);
      fileSet.add(stmt.name.text);
    } else if (ts.isVariableStatement(stmt)) {
      for (const decl of stmt.declarationList.declarations) {
        if (ts.isIdentifier(decl.name)) {
          allSymbols.add(decl.name.text);
          fileSet.add(decl.name.text);
        }
      }
    }
  }
  return fileSet;
}

function collectExportedSymbols(
  repoRoot: string,
  programs: LoadedPrograms,
): { allSymbols: Set<string>; byFile: Map<string, Set<string>> } {
  const allSymbols = new Set<string>();
  const byFile = new Map<string, Set<string>>();
  for (const sf of [...programs.backendFiles, ...programs.uiFiles]) {
    const rel = toRepoRelativePosix(repoRoot, sf.fileName);
    byFile.set(rel, collectFileExports(sf, allSymbols));
  }
  return { allSymbols, byFile };
}

function checkAgentsSymbolRef(
  token: string,
  lineNum: number,
  allSymbols: ReadonlySet<string>,
  diagnostics: Diagnostic[],
): void {
  const fnMatch = /^([A-Za-z_][A-Za-z0-9_]*)\(\)$/.exec(token);
  if (fnMatch && !allSymbols.has(fnMatch[1])) {
    diagnostics.push(
      errDiag(
        "DRIFT-002",
        "AGENTS.md",
        lineNum,
        1,
        token,
        "DRIFT-002: Backticked symbols in AGENTS.md must exist in TS AST",
        `Symbol "${fnMatch[1]}()" not found in exported AST.`,
        `Exported symbol "${fnMatch[1]}".`,
        `Fix or remove "${token}" in AGENTS.md.`,
      ),
    );
    return;
  }
  if (/^[A-Z0-9_]+_FSM$/.test(token) && !allSymbols.has(token)) {
    diagnostics.push(
      errDiag(
        "DRIFT-002",
        "AGENTS.md",
        lineNum,
        1,
        token,
        "DRIFT-002: FSM constants in AGENTS.md must exist in TS AST",
        `FSM "${token}" not found in exported AST.`,
        `Exported constant "${token}".`,
        `Fix or remove "${token}" in AGENTS.md.`,
      ),
    );
  }
}

function checkAgentsToken(
  repoRoot: string,
  token: string,
  lineNum: number,
  symbols: { allSymbols: Set<string>; byFile: Map<string, Set<string>> },
  diagnostics: Diagnostic[],
): void {
  const hashMatch =
    /^([A-Za-z0-9._/-]+\.(?:ts|js))#([A-Za-z_][A-Za-z0-9_]*)$/.exec(token);
  if (hashMatch) {
    const [, fileRef, symRef] = hashMatch;
    if (
      !existsCaseExact(repoRoot, fileRef) ||
      !symbols.byFile.get(fileRef)?.has(symRef)
    ) {
      diagnostics.push(
        errDiag(
          "DRIFT-002",
          "AGENTS.md",
          lineNum,
          1,
          token,
          "DRIFT-002: path#symbol in AGENTS.md must exist on disk & AST",
          `Invalid reference "${token}".`,
          `Existing "${fileRef}" exporting "${symRef}".`,
          `Fix or remove "${token}" in AGENTS.md.`,
        ),
      );
    }
    return;
  }
  if (
    !token.includes("*") &&
    (TRACKED_PREFIX_RE.test(token) || ROOT_FILES.has(token))
  ) {
    const clean = token.replace(/\/+$/, "");
    if (!existsCaseExact(repoRoot, clean)) {
      diagnostics.push(
        errDiag(
          "DRIFT-002",
          "AGENTS.md",
          lineNum,
          1,
          token,
          "DRIFT-002: Relative paths in AGENTS.md must exist case-exact",
          `Path "${token}" not found on disk.`,
          `Existing path "${clean}".`,
          `Fix or remove "${token}" in AGENTS.md.`,
        ),
      );
    }
    return;
  }
  checkAgentsSymbolRef(token, lineNum, symbols.allSymbols, diagnostics);
}

export function checkDocsDrift(
  repoRoot: string,
  manifest: ArchitectureManifest,
  programs: LoadedPrograms,
  diagnostics: Diagnostic[],
): void {
  const rulesPath = join(repoRoot, "rules", "AGENTS.md");
  if (existsSync(rulesPath)) {
    try {
      const count = readFileSync(rulesPath, "utf-8")
        .replace(/\r\n/g, "\n")
        .replace(/\n$/, "")
        .split("\n").length;
      if (count > manifest.budgets.maxRulesAgentsMdLines) {
        diagnostics.push(
          errDiag(
            "DRIFT-002",
            "rules/AGENTS.md",
            count,
            1,
            "rules/AGENTS.md",
            `DRIFT-002: rules/AGENTS.md <= ${manifest.budgets.maxRulesAgentsMdLines} lines`,
            `Has ${count} lines.`,
            `<= ${manifest.budgets.maxRulesAgentsMdLines} lines.`,
            "Keep rules/AGENTS.md concise.",
          ),
        );
      }
    } catch {
      return;
    }
  }
  const rootPath = join(repoRoot, "AGENTS.md");
  if (!existsSync(rootPath)) return;
  let text: string;
  try {
    text = readFileSync(rootPath, "utf-8");
  } catch {
    return;
  }
  const lines = text.replace(/\r\n/g, "\n").replace(/\n$/, "").split("\n");
  if (lines.length > manifest.budgets.maxRootAgentsMdLines) {
    diagnostics.push(
      errDiag(
        "DRIFT-002",
        "AGENTS.md",
        lines.length,
        1,
        "AGENTS.md",
        `DRIFT-002: AGENTS.md <= ${manifest.budgets.maxRootAgentsMdLines} lines`,
        `Has ${lines.length} lines.`,
        `<= ${manifest.budgets.maxRootAgentsMdLines} lines.`,
        "Trim AGENTS.md to a concise map.",
      ),
    );
  }
  const symbols = collectExportedSymbols(repoRoot, programs);
  let inFence = false;
  for (let i = 0; i < lines.length; i += 1) {
    if (lines[i].trimStart().startsWith("```")) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const spanRe = /`([^`]+)`/g;
    for (let m = spanRe.exec(lines[i]); m; m = spanRe.exec(lines[i])) {
      checkAgentsToken(repoRoot, m[1].trim(), i + 1, symbols, diagnostics);
    }
  }
}
