import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";
import { errDiag, type Diagnostic } from "./diagnostics.ts";
import { toRepoRelativePosix } from "./fs_paths.ts";
import type { ArchitectureManifest } from "./manifest_parse.ts";
import type { LoadedPrograms } from "./ast_program.ts";
import { getNodeLocation } from "./symbol_trace.ts";

function computeTransitiveClosure(
  start: string,
  graph: ReadonlyMap<string, ReadonlySet<string>>,
): Set<string> {
  const visited = new Set<string>();
  const queue: string[] = [...(graph.get(start) ?? [])];
  for (let i = 0; i < queue.length; i += 1) {
    const cur = queue[i];
    if (cur === start || visited.has(cur)) continue;
    visited.add(cur);
    for (const next of graph.get(cur) ?? []) {
      if (next !== start && !visited.has(next)) queue.push(next);
    }
  }
  return visited;
}

export function checkContextCones(
  manifest: ArchitectureManifest,
  importGraph: ReadonlyMap<string, ReadonlySet<string>>,
  lineCounts: ReadonlyMap<string, number>,
  diagnostics: Diagnostic[],
): void {
  const entrypoints = new Set(manifest.entrypoints);
  for (const mod of manifest.modules) {
    if (
      mod.contextConeExempt ||
      mod.layer === "entrypoint" ||
      mod.layer === "test" ||
      entrypoints.has(mod.path)
    ) {
      continue;
    }
    const direct = importGraph.get(mod.path)?.size ?? 0;
    if (direct > manifest.budgets.maxDirectLocalImports) {
      diagnostics.push(
        errDiag(
          "MOD-005",
          mod.path,
          1,
          1,
          mod.path,
          `MOD-005: Direct local fan-out <= ${manifest.budgets.maxDirectLocalImports}`,
          `Imports ${direct} local files.`,
          `<= ${manifest.budgets.maxDirectLocalImports}.`,
          "Narrow responsibilities or depend on a contract.",
        ),
      );
    }
    const closure = computeTransitiveClosure(mod.path, importGraph);
    let totalLines = 0;
    for (const dep of closure) totalLines += lineCounts.get(dep) ?? 0;
    if (
      closure.size > manifest.budgets.maxTransitiveConeFiles ||
      totalLines > manifest.budgets.maxTransitiveConeLines
    ) {
      diagnostics.push(
        errDiag(
          "MOD-005",
          mod.path,
          1,
          1,
          mod.path,
          `MOD-005: Closure <= ${manifest.budgets.maxTransitiveConeFiles} files / <= ${manifest.budgets.maxTransitiveConeLines} LOC`,
          `Closure is ${closure.size} files / ${totalLines} LOC.`,
          `<= ${manifest.budgets.maxTransitiveConeFiles} files / <= ${manifest.budgets.maxTransitiveConeLines} LOC.`,
          "Depend on narrower contracts to shrink closure.",
        ),
      );
    }
  }
}

export function checkCyclesTarjan(
  importGraph: ReadonlyMap<string, ReadonlySet<string>>,
  diagnostics: Diagnostic[],
): void {
  let index = 0;
  const indices = new Map<string, number>();
  const lowlink = new Map<string, number>();
  const onStack = new Set<string>();
  const stack: string[] = [];
  const strongConnect = (v: string): void => {
    indices.set(v, index);
    lowlink.set(v, index);
    index += 1;
    stack.push(v);
    onStack.add(v);
    for (const w of importGraph.get(v) ?? []) {
      if (!indices.has(w)) {
        strongConnect(w);
        lowlink.set(v, Math.min(lowlink.get(v) ?? 0, lowlink.get(w) ?? 0));
      } else if (onStack.has(w)) {
        lowlink.set(v, Math.min(lowlink.get(v) ?? 0, indices.get(w) ?? 0));
      }
    }
    if (lowlink.get(v) !== indices.get(v)) return;
    const scc: string[] = [];
    for (let w = stack.pop(); w !== undefined; w = stack.pop()) {
      onStack.delete(w);
      scc.push(w);
      if (w === v) break;
    }
    if (scc.length > 1 || (scc.length === 1 && importGraph.get(v)?.has(v))) {
      const sorted = scc.sort();
      diagnostics.push(
        errDiag(
          "MOD-006",
          sorted[0],
          1,
          1,
          sorted.join(" -> "),
          "MOD-006: Zero circular local imports",
          `Cycle SCC: ${sorted.join(" <-> ")}.`,
          "0 cycles.",
          "Extract shared contracts into a lower layer.",
        ),
      );
    }
  };
  for (const node of [...importGraph.keys()].sort()) {
    if (!indices.has(node)) strongConnect(node);
  }
}

function collectHtmlLinkedAssets(repoRoot: string): string[] {
  const htmlRel = "sidecars/whatsapp-web/ui/index.html";
  const htmlAbs = join(repoRoot, htmlRel);
  if (!existsSync(htmlAbs)) return [];
  let html: string;
  try {
    html = readFileSync(htmlAbs, "utf-8");
  } catch {
    return [];
  }
  const assets = [htmlRel];
  const refRe = /\b(?:href|src)\s*=\s*["'](\/[^"']+)["']/gi;
  for (let m = refRe.exec(html); m; m = refRe.exec(html)) {
    if (m[1] !== "/preload.js") {
      assets.push(`sidecars/whatsapp-web/ui/${m[1].replace(/^\/+/, "")}`);
    }
  }
  const preloadAbs = join(repoRoot, "sidecars/whatsapp-web/infra/ui_assets.ts");
  if (existsSync(preloadAbs)) {
    try {
      const preloadSrc = readFileSync(preloadAbs, "utf-8");
      const diskRe = /diskRelPath\s*:\s*["']([^"']+\.css)["']/g;
      for (let m = diskRe.exec(preloadSrc); m; m = diskRe.exec(preloadSrc)) {
        assets.push(`sidecars/whatsapp-web/ui/${m[1].replace(/^\/+/, "")}`);
      }
    } catch {
      return assets;
    }
  }
  return assets;
}

function hasExportModifier(stmt: ts.Statement): boolean {
  if (!ts.canHaveModifiers(stmt)) return false;
  return Boolean(
    ts.getModifiers(stmt)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword),
  );
}

function collectStatementExports(
  stmt: ts.Statement,
  out: { name: string; node: ts.Node }[],
): void {
  if (hasExportModifier(stmt)) {
    if (
      (ts.isFunctionDeclaration(stmt) || ts.isClassDeclaration(stmt)) &&
      stmt.name
    ) {
      out.push({ name: stmt.name.text, node: stmt.name });
      return;
    }
    if (ts.isVariableStatement(stmt)) {
      for (const d of stmt.declarationList.declarations) {
        if (ts.isIdentifier(d.name))
          out.push({ name: d.name.text, node: d.name });
      }
      return;
    }
  }
  if (
    ts.isExportDeclaration(stmt) &&
    !stmt.moduleSpecifier &&
    stmt.exportClause &&
    ts.isNamedExports(stmt.exportClause)
  ) {
    for (const s of stmt.exportClause.elements) {
      if (!s.isTypeOnly) out.push({ name: s.name.text, node: s.name });
    }
  }
}

export function checkOrphanFiles(
  repoRoot: string,
  manifest: ArchitectureManifest,
  importGraph: ReadonlyMap<string, ReadonlySet<string>>,
  diagnostics: Diagnostic[],
): void {
  const visited = new Set<string>();
  const queue: string[] = [
    ...manifest.entrypoints,
    ...collectHtmlLinkedAssets(repoRoot),
  ];
  for (const mod of manifest.modules) {
    if (mod.layer === "test") queue.push(mod.path);
  }
  for (let i = 0; i < queue.length; i += 1) {
    const cur = queue[i];
    if (visited.has(cur)) continue;
    visited.add(cur);
    for (const next of importGraph.get(cur) ?? []) {
      if (!visited.has(next)) queue.push(next);
    }
  }
  for (const mod of manifest.modules) {
    if (mod.path.endsWith(".d.ts") || visited.has(mod.path)) continue;
    diagnostics.push(
      errDiag(
        "MOD-007",
        mod.path,
        1,
        1,
        mod.path,
        "MOD-007: Zero orphan files",
        `Orphan file "${mod.path}" has 0 inbound references.`,
        "Reachable from entrypoints or tests.",
        `Wire "${mod.path}" into a consumer or delete it.`,
      ),
    );
  }
}

export function checkDeadExports(
  repoRoot: string,
  manifest: ArchitectureManifest,
  programs: LoadedPrograms,
  importedNamesByTarget: ReadonlyMap<string, ReadonlySet<string>>,
  namespaceTargets: ReadonlySet<string>,
  diagnostics: Diagnostic[],
): void {
  const entrypoints = new Set(manifest.entrypoints);
  for (const sf of [...programs.backendFiles, ...programs.uiFiles]) {
    if (sf.isDeclarationFile) continue;
    const rel = toRepoRelativePosix(repoRoot, sf.fileName);
    const mod = manifest.moduleByPath.get(rel);
    if (
      !mod ||
      entrypoints.has(rel) ||
      mod.layer === "test" ||
      namespaceTargets.has(rel)
    ) {
      continue;
    }
    const used = importedNamesByTarget.get(rel);
    const exported: { name: string; node: ts.Node }[] = [];
    for (const stmt of sf.statements) collectStatementExports(stmt, exported);
    for (const exp of exported) {
      if (!used?.has(exp.name)) {
        const loc = getNodeLocation(sf, exp.node);
        diagnostics.push(
          errDiag(
            "MOD-007",
            rel,
            loc.line,
            loc.col,
            exp.name,
            "MOD-007: Zero dead exported symbols",
            `Export "${exp.name}" has 0 external consumers.`,
            ">= 1 external consumer or test.",
            `Unexport or delete "${exp.name}".`,
          ),
        );
      }
    }
  }
}
