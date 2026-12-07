import { errDiag, type Diagnostic } from "./diagnostics.ts";
import type { ArchitectureManifest } from "./manifest_parse.ts";

const ALLOWLIST_WRITER_PATH = "shared/allowlist_write.ts";

function canReachTarget(
  start: string,
  target: string,
  graph: ReadonlyMap<string, ReadonlySet<string>>,
): boolean {
  const visited = new Set<string>([start]);
  const queue: string[] = [start];
  for (let i = 0; i < queue.length; i += 1) {
    for (const next of graph.get(queue[i]) ?? []) {
      if (next === target) return true;
      if (!visited.has(next)) {
        visited.add(next);
        queue.push(next);
      }
    }
  }
  return false;
}

export function checkAllowlistWriteIsolation(
  manifest: ArchitectureManifest,
  importGraph: ReadonlyMap<string, ReadonlySet<string>>,
  diagnostics: Diagnostic[],
): void {
  const allow = manifest.sinks["sink_save_allowlist"] ?? [];
  for (const [fromRel, targets] of importGraph.entries()) {
    const fromMod = manifest.moduleByPath.get(fromRel);
    if (!fromMod) continue;
    if (
      targets.has(ALLOWLIST_WRITER_PATH) &&
      fromMod.layer !== "test" &&
      !allow.includes(fromRel)
    ) {
      diagnostics.push(
        errDiag(
          "CAP-002",
          fromRel,
          1,
          1,
          ALLOWLIST_WRITER_PATH,
          "CAP-002: Importing shared/allowlist_write.ts is restricted to sink_save_allowlist callers",
          `Module "${fromRel}" imports "${ALLOWLIST_WRITER_PATH}" outside allowlist.`,
          `Allowed only in [${allow.join(", ") || "none"}].`,
          "Use shared/allowlist_read.ts for read-only allowlist access.",
        ),
      );
    }
    if (
      (fromRel.startsWith("hooks/") || fromRel.startsWith("mcp/")) &&
      canReachTarget(fromRel, ALLOWLIST_WRITER_PATH, importGraph)
    ) {
      diagnostics.push(
        errDiag(
          "ARCH-001",
          fromRel,
          1,
          1,
          ALLOWLIST_WRITER_PATH,
          "ARCH-001: hooks/ and mcp/ must have zero transitive import path to shared/allowlist_write.ts",
          `Module "${fromRel}" transitively reaches "${ALLOWLIST_WRITER_PATH}".`,
          "Zero transitive write path from hooks/ or mcp/.",
          "Depend only on shared/allowlist_read.ts and shared/audit_store.ts.",
        ),
      );
    }
  }
}

export function checkCapabilityRatchet(
  manifest: ArchitectureManifest,
  observedCaps: ReadonlyMap<string, ReadonlySet<string>>,
  diagnostics: Diagnostic[],
): void {
  for (const mod of manifest.modules) {
    if (
      mod.layer === "test" ||
      mod.path.endsWith(".css") ||
      mod.path.endsWith(".html") ||
      mod.path.endsWith(".d.ts")
    ) {
      continue;
    }
    const declared = new Set(mod.capabilities);
    const observed = observedCaps.get(mod.path) ?? new Set<string>();
    for (const cap of observed) {
      if (!declared.has(cap)) {
        diagnostics.push(
          errDiag(
            "DRIFT-003",
            mod.path,
            1,
            1,
            cap,
            "DRIFT-003: Least-privilege capability ratchet",
            `Undeclared capability "${cap}" used in "${mod.path}".`,
            "Exact match with manifest.modules[].capabilities.",
            `Remove "${cap}" or declare it in manifest.`,
          ),
        );
      }
    }
    for (const cap of declared) {
      if (!observed.has(cap)) {
        diagnostics.push(
          errDiag(
            "DRIFT-003",
            "architecture.manifest.json",
            1,
            1,
            `${mod.path}:${cap}`,
            "DRIFT-003: Zero stale capabilities",
            `Unused capability "${cap}" declared on "${mod.path}".`,
            "Exact match with AST usage.",
            `Remove stale "${cap}" from "${mod.path}".`,
          ),
        );
      }
    }
  }
}
