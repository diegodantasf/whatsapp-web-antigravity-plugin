import ts from "typescript";
import { errDiag, type Diagnostic } from "./diagnostics.ts";
import { toRepoRelativePosix } from "./fs_paths.ts";
import type { ArchitectureManifest } from "./manifest_parse.ts";
import type { LoadedPrograms } from "./ast_program.ts";
import { getNodeLocation } from "./symbol_trace.ts";
import { checkSinksAndDynamic } from "./check_sinks.ts";
import {
  checkAllowlistWriteIsolation,
  checkCapabilityRatchet,
} from "./check_ratchet.ts";

const BARE_NODE_BUILTINS = new Set([
  "assert",
  "assert/strict",
  "buffer",
  "child_process",
  "cluster",
  "console",
  "crypto",
  "dgram",
  "dns",
  "events",
  "fs",
  "fs/promises",
  "http",
  "http2",
  "https",
  "module",
  "net",
  "os",
  "path",
  "perf_hooks",
  "process",
  "querystring",
  "readline",
  "sqlite",
  "stream",
  "test",
  "timers",
  "tls",
  "tty",
  "url",
  "util",
  "vm",
  "worker_threads",
  "zlib",
]);

const FS_READ_SYMBOLS = new Set([
  "existsSync",
  "readFileSync",
  "realpathSync",
  "statSync",
  "lstatSync",
  "readdirSync",
  "accessSync",
  "readFile",
  "realpath",
  "stat",
  "lstat",
  "readdir",
  "access",
  "Dirent",
  "Stats",
  "PathLike",
]);

const TEST_EXEMPT_IMPORT_CAPS = new Set([
  "node:fs_read",
  "node:fs_write",
  "node:http",
  "node:net",
  "node:child_process",
  "node:os",
  "node:sqlite",
]);

const EXACT_SPEC_CAP_MAP: Readonly<Record<string, string>> = {
  "node:http": "node:http",
  "node:https": "node:http",
  "node:net": "node:net",
  "node:child_process": "node:child_process",
  "node:os": "node:os",
  "node:sqlite": "node:sqlite",
};

const PREFIX_PKG_CAPS = [
  "baileys",
  "pino",
  "qrcode",
  "typescript",
  "prettier",
] as const;

function addObservedCap(
  map: Map<string, Set<string>>,
  relPath: string,
  cap: string,
): void {
  const set = map.get(relPath) ?? new Set<string>();
  set.add(cap);
  map.set(relPath, set);
}

function checkLayerDag(
  manifest: ArchitectureManifest,
  importGraph: ReadonlyMap<string, ReadonlySet<string>>,
  diagnostics: Diagnostic[],
): void {
  for (const [fromRel, targets] of importGraph.entries()) {
    const fromMod = manifest.moduleByPath.get(fromRel);
    if (!fromMod) continue;
    const allowed = manifest.layers[fromMod.layer]?.canImport ?? [];
    for (const toRel of targets) {
      const toMod = manifest.moduleByPath.get(toRel);
      if (!toMod || allowed.includes(toMod.layer)) continue;
      diagnostics.push(
        errDiag(
          "ARCH-001",
          fromRel,
          1,
          1,
          `${fromMod.layer} -> ${toMod.layer}`,
          "ARCH-001: Forward-only layer DAG",
          `"${fromRel}" (${fromMod.layer}) imports "${toRel}" (${toMod.layer}).`,
          `Allowed layers: [${allowed.join(", ")}].`,
          "Invert dependency via a contract in shared/types.ts.",
        ),
      );
    }
  }
}

function classifyFsImportCaps(
  stmt: ts.ImportDeclaration | ts.ExportDeclaration,
): string[] {
  if (!ts.isImportDeclaration(stmt)) return ["node:fs_read", "node:fs_write"];
  const clause = stmt.importClause;
  if (!clause) return ["node:fs_read"];
  if (
    clause.name ||
    (clause.namedBindings && ts.isNamespaceImport(clause.namedBindings))
  ) {
    return ["node:fs_read", "node:fs_write"];
  }
  if (clause.namedBindings && ts.isNamedImports(clause.namedBindings)) {
    const caps = new Set<string>();
    for (const spec of clause.namedBindings.elements) {
      const sym = spec.propertyName ? spec.propertyName.text : spec.name.text;
      caps.add(FS_READ_SYMBOLS.has(sym) ? "node:fs_read" : "node:fs_write");
    }
    return [...caps];
  }
  return ["node:fs_read", "node:fs_write"];
}

function mapImportToCaps(
  spec: string,
  stmt: ts.ImportDeclaration | ts.ExportDeclaration,
): string[] {
  if (spec === "node:fs" || spec === "node:fs/promises") {
    return classifyFsImportCaps(stmt);
  }
  if (spec in EXACT_SPEC_CAP_MAP) return [EXACT_SPEC_CAP_MAP[spec]];
  for (const pkg of PREFIX_PKG_CAPS) {
    if (spec === pkg || spec.startsWith(`${pkg}/`)) return [pkg];
  }
  return [];
}

function checkImportStmt(
  sf: ts.SourceFile,
  relPath: string,
  isTestFile: boolean,
  stmt: ts.ImportDeclaration | ts.ExportDeclaration,
  specNode: ts.StringLiteral,
  manifest: ArchitectureManifest,
  observedCaps: Map<string, Set<string>>,
  diagnostics: Diagnostic[],
): void {
  const spec = specNode.text;
  const loc = getNodeLocation(sf, specNode);
  if (BARE_NODE_BUILTINS.has(spec)) {
    diagnostics.push(
      errDiag(
        "CAP-001",
        relPath,
        loc.line,
        loc.col,
        spec,
        "CAP-001: Bare Node built-in specifiers are banned",
        `Imported bare "${spec}".`,
        `Explicit "node:${spec}".`,
        `Change "${spec}" to "node:${spec}".`,
      ),
    );
    return;
  }
  if (spec === "node:module") {
    diagnostics.push(
      errDiag(
        "CAP-003",
        relPath,
        loc.line,
        loc.col,
        "node:module",
        "CAP-003: Importing node:module (createRequire / dynamic loaders) is banned",
        'Imported "node:module".',
        "Static ESM imports only.",
        'Remove import from "node:module".',
      ),
    );
    return;
  }
  for (const cap of mapImportToCaps(spec, stmt)) {
    addObservedCap(observedCaps, relPath, cap);
    if (isTestFile && TEST_EXEMPT_IMPORT_CAPS.has(cap)) continue;
    const allow = manifest.capabilities[cap] ?? [];
    if (!allow.includes(relPath)) {
      diagnostics.push(
        errDiag(
          "CAP-001",
          relPath,
          loc.line,
          loc.col,
          cap,
          `CAP-001: Capability "${cap}" is restricted`,
          `"${relPath}" imports "${spec}" (${cap}).`,
          `Allowed only in [${allow.join(", ") || "none"}].`,
          `Delegate to an allowlisted wrapper for "${cap}".`,
        ),
      );
    }
  }
}

function checkImportCapabilities(
  sf: ts.SourceFile,
  relPath: string,
  isTestFile: boolean,
  manifest: ArchitectureManifest,
  observedCaps: Map<string, Set<string>>,
  diagnostics: Diagnostic[],
): void {
  for (const stmt of sf.statements) {
    if (
      (ts.isImportDeclaration(stmt) || ts.isExportDeclaration(stmt)) &&
      stmt.moduleSpecifier &&
      ts.isStringLiteral(stmt.moduleSpecifier)
    ) {
      checkImportStmt(
        sf,
        relPath,
        isTestFile,
        stmt,
        stmt.moduleSpecifier,
        manifest,
        observedCaps,
        diagnostics,
      );
    }
  }
}

export function checkBoundaries(
  repoRoot: string,
  manifest: ArchitectureManifest,
  programs: LoadedPrograms,
  importGraph: ReadonlyMap<string, ReadonlySet<string>>,
  extraObservedCaps: ReadonlyMap<string, ReadonlySet<string>>,
): Diagnostic[] {
  const diagnostics: Diagnostic[] = [];
  const observedCaps = new Map<string, Set<string>>();
  for (const [file, caps] of extraObservedCaps.entries()) {
    observedCaps.set(file, new Set(caps));
  }
  checkLayerDag(manifest, importGraph, diagnostics);
  checkAllowlistWriteIsolation(manifest, importGraph, diagnostics);
  for (const sf of programs.backendFiles) {
    const rel = toRepoRelativePosix(repoRoot, sf.fileName);
    const isTest = manifest.moduleByPath.get(rel)?.layer === "test";
    checkImportCapabilities(
      sf,
      rel,
      isTest,
      manifest,
      observedCaps,
      diagnostics,
    );
    checkSinksAndDynamic(
      repoRoot,
      sf,
      rel,
      isTest,
      programs.backendChecker,
      manifest,
      observedCaps,
      diagnostics,
    );
  }
  for (const sf of programs.uiFiles) {
    const rel = toRepoRelativePosix(repoRoot, sf.fileName);
    checkImportCapabilities(
      sf,
      rel,
      false,
      manifest,
      observedCaps,
      diagnostics,
    );
    checkSinksAndDynamic(
      repoRoot,
      sf,
      rel,
      false,
      null,
      manifest,
      observedCaps,
      diagnostics,
    );
  }
  checkCapabilityRatchet(manifest, observedCaps, diagnostics);
  return diagnostics;
}
