import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { errDiag, type Diagnostic } from "./diagnostics.ts";
import {
  existsCaseExact,
  toPosixPath,
  toRepoRelativePosix,
} from "./fs_paths.ts";
import type { ArchitectureManifest } from "./manifest_parse.ts";
import { getNodeLocation } from "./symbol_trace.ts";

const PLUGIN_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

export interface LoadedPrograms {
  readonly backendProgram: ts.Program | null;
  readonly backendChecker: ts.TypeChecker | null;
  readonly uiProgram: ts.Program | null;
  readonly uiChecker: ts.TypeChecker | null;
  readonly backendFiles: readonly ts.SourceFile[];
  readonly uiFiles: readonly ts.SourceFile[];
}

export interface EsmGraphResult {
  readonly importGraph: Map<string, Set<string>>;
  readonly importedNamesByTarget: Map<string, Set<string>>;
  readonly namespaceTargets: Set<string>;
  readonly diagnostics: Diagnostic[];
}

function isProjectSourceFile(repoRoot: string, sf: ts.SourceFile): boolean {
  if (sf.isDeclarationFile && sf.fileName.includes("node_modules")) {
    return false;
  }
  const rel = toRepoRelativePosix(repoRoot, sf.fileName);
  return !rel.startsWith("..") && !rel.includes("node_modules/");
}

function formatTsDiagnostics(
  repoRoot: string,
  tsDiags: readonly ts.Diagnostic[],
  configLabel: string,
): Diagnostic[] {
  return tsDiags.map((diag) => {
    const msg = ts.flattenDiagnosticMessageText(diag.messageText, " ");
    let file = configLabel;
    let line = 1;
    let col = 1;
    if (diag.file && diag.start !== undefined) {
      file = toRepoRelativePosix(repoRoot, diag.file.fileName);
      const pos = diag.file.getLineAndCharacterOfPosition(diag.start);
      line = pos.line + 1;
      col = pos.character + 1;
    }
    return errDiag(
      "TS-001",
      file,
      line,
      col,
      `TS${diag.code}`,
      `TS-001: Zero TypeScript compiler errors (${configLabel})`,
      msg,
      "Clean tsc --noEmit compilation.",
      `Fix TS${diag.code} at ${file}:${line}:${col}.`,
    );
  });
}

function buildProgramFromConfig(
  repoRoot: string,
  configFileName: string,
  injectNodeTypeRoots: boolean,
): { program: ts.Program | null; diagnostics: Diagnostic[] } {
  const configPath = join(repoRoot, configFileName);
  if (!existsSync(configPath)) return { program: null, diagnostics: [] };
  const readRes = ts.readConfigFile(configPath, ts.sys.readFile);
  if (readRes.error) {
    return {
      program: null,
      diagnostics: formatTsDiagnostics(
        repoRoot,
        [readRes.error],
        configFileName,
      ),
    };
  }
  const parsed = ts.parseJsonConfigFileContent(
    readRes.config,
    ts.sys,
    repoRoot,
  );
  const options: ts.CompilerOptions = { ...parsed.options, noEmit: true };
  if (
    injectNodeTypeRoots &&
    !existsSync(join(repoRoot, "node_modules", "@types"))
  ) {
    const pluginTypes = join(PLUGIN_ROOT, "node_modules", "@types");
    if (existsSync(pluginTypes)) options.typeRoots = [pluginTypes];
  }
  const program = ts.createProgram({ rootNames: parsed.fileNames, options });
  const preEmit = [...parsed.errors, ...ts.getPreEmitDiagnostics(program)];
  return {
    program,
    diagnostics: formatTsDiagnostics(repoRoot, preEmit, configFileName),
  };
}

function buildFallbackUiProgram(
  repoRoot: string,
  manifest: ArchitectureManifest,
): ts.Program | null {
  const uiJsFiles = manifest.modules
    .filter(
      (m) =>
        m.layer === "ui" &&
        (m.path.endsWith(".js") || m.path.endsWith(".d.ts")),
    )
    .map((m) => join(repoRoot, m.path))
    .filter((abs) => existsSync(abs));
  if (uiJsFiles.length === 0) return null;
  return ts.createProgram({
    rootNames: uiJsFiles,
    options: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.ESNext,
      allowJs: true,
      checkJs: false,
      noEmit: true,
      skipLibCheck: true,
    },
  });
}

export function loadTsPrograms(
  repoRoot: string,
  manifest: ArchitectureManifest,
): { programs: LoadedPrograms; diagnostics: Diagnostic[] } {
  const backendRes = buildProgramFromConfig(repoRoot, "tsconfig.json", true);
  const uiRes = buildProgramFromConfig(repoRoot, "tsconfig.ui.json", false);
  const uiProgram = uiRes.program ?? buildFallbackUiProgram(repoRoot, manifest);
  const backendFiles = backendRes.program
    ? backendRes.program
        .getSourceFiles()
        .filter((sf) => isProjectSourceFile(repoRoot, sf))
    : [];
  const uiFiles = uiProgram
    ? uiProgram
        .getSourceFiles()
        .filter((sf) => isProjectSourceFile(repoRoot, sf))
    : [];
  return {
    programs: {
      backendProgram: backendRes.program,
      backendChecker: backendRes.program
        ? backendRes.program.getTypeChecker()
        : null,
      uiProgram,
      uiChecker: uiProgram ? uiProgram.getTypeChecker() : null,
      backendFiles,
      uiFiles,
    },
    diagnostics: [...backendRes.diagnostics, ...uiRes.diagnostics],
  };
}

function recordImportedSymbols(
  stmt: ts.ImportDeclaration | ts.ExportDeclaration,
  targetRel: string,
  importedNamesByTarget: Map<string, Set<string>>,
  namespaceTargets: Set<string>,
): void {
  const names = importedNamesByTarget.get(targetRel) ?? new Set<string>();
  importedNamesByTarget.set(targetRel, names);
  if (ts.isImportDeclaration(stmt)) {
    const clause = stmt.importClause;
    if (!clause) return;
    if (clause.name) names.add("default");
    const bindings = clause.namedBindings;
    if (!bindings) return;
    if (ts.isNamespaceImport(bindings)) {
      namespaceTargets.add(targetRel);
    } else {
      for (const spec of bindings.elements) {
        names.add(spec.propertyName ? spec.propertyName.text : spec.name.text);
      }
    }
    return;
  }
  if (stmt.exportClause && ts.isNamedExports(stmt.exportClause)) {
    for (const spec of stmt.exportClause.elements) {
      names.add(spec.propertyName ? spec.propertyName.text : spec.name.text);
    }
  } else {
    namespaceTargets.add(targetRel);
  }
}

function checkRelativeSpecifier(
  repoRoot: string,
  sf: ts.SourceFile,
  fromRel: string,
  isUiFile: boolean,
  stmt: ts.ImportDeclaration | ts.ExportDeclaration,
  specNode: ts.StringLiteral,
  result: EsmGraphResult,
): void {
  const spec = specNode.text;
  if (!spec.startsWith("./") && !spec.startsWith("../")) return;
  const expectedExt = isUiFile ? ".js" : ".ts";
  const loc = getNodeLocation(sf, specNode);
  if (!spec.endsWith(expectedExt)) {
    result.diagnostics.push(
      errDiag(
        "ESM-001",
        fromRel,
        loc.line,
        loc.col,
        spec,
        `ESM-001: Relative imports must carry explicit "${expectedExt}" extension`,
        `Specifier "${spec}" does not end with "${expectedExt}".`,
        `Explicit "${expectedExt}" extension.`,
        `Update "${spec}" to end with "${expectedExt}".`,
      ),
    );
    return;
  }
  const targetRel = toRepoRelativePosix(
    repoRoot,
    resolve(dirname(sf.fileName), spec),
  );
  if (!existsCaseExact(repoRoot, targetRel)) {
    result.diagnostics.push(
      errDiag(
        "ESM-001",
        fromRel,
        loc.line,
        loc.col,
        spec,
        "ESM-001: Relative imports must exist with exact case on disk",
        `Path "${targetRel}" not found with exact case.`,
        `Existing file "${targetRel}".`,
        `Fix path or casing in "${spec}".`,
      ),
    );
    return;
  }
  const posixTarget = toPosixPath(targetRel);
  const edges = result.importGraph.get(fromRel) ?? new Set<string>();
  edges.add(posixTarget);
  result.importGraph.set(fromRel, edges);
  recordImportedSymbols(
    stmt,
    posixTarget,
    result.importedNamesByTarget,
    result.namespaceTargets,
  );
}

export function collectLocalImportsAndCheckEsm(
  repoRoot: string,
  programs: LoadedPrograms,
): EsmGraphResult {
  const result: EsmGraphResult = {
    importGraph: new Map<string, Set<string>>(),
    importedNamesByTarget: new Map<string, Set<string>>(),
    namespaceTargets: new Set<string>(),
    diagnostics: [],
  };
  const scanFiles = (files: readonly ts.SourceFile[], isUi: boolean): void => {
    for (const sf of files) {
      const fromRel = toRepoRelativePosix(repoRoot, sf.fileName);
      if (!result.importGraph.has(fromRel)) {
        result.importGraph.set(fromRel, new Set<string>());
      }
      for (const stmt of sf.statements) {
        if (
          (ts.isImportDeclaration(stmt) || ts.isExportDeclaration(stmt)) &&
          stmt.moduleSpecifier &&
          ts.isStringLiteral(stmt.moduleSpecifier)
        ) {
          checkRelativeSpecifier(
            repoRoot,
            sf,
            fromRel,
            isUi,
            stmt,
            stmt.moduleSpecifier,
            result,
          );
        }
      }
    }
  };
  scanFiles(programs.backendFiles, false);
  scanFiles(programs.uiFiles, true);
  return result;
}
