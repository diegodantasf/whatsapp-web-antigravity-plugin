import { isPlainObject, ownProp } from "../shared/json.ts";
import { errDiag, type Diagnostic } from "./diagnostics.ts";
import { toPosixPath } from "./fs_paths.ts";

export type LayerName =
  | "contracts"
  | "domain"
  | "fsm"
  | "infra"
  | "service"
  | "entrypoint"
  | "ui"
  | "tooling"
  | "test";

export interface ManifestBudgets {
  readonly maxFileLinesHard: number;
  readonly maxFileLinesWarn: number;
  readonly maxFunctionLines: number;
  readonly maxCyclomaticComplexity: number;
  readonly maxDirectLocalImports: number;
  readonly maxTransitiveConeFiles: number;
  readonly maxTransitiveConeLines: number;
  readonly maxRootAgentsMdLines: number;
  readonly maxRulesAgentsMdLines: number;
}

export interface ManifestModuleEntry {
  readonly path: string;
  readonly layer: LayerName;
  readonly responsibility: string;
  readonly capabilities: readonly string[];
  readonly contextConeExempt: boolean;
}

export interface ArchitectureManifest {
  readonly schemaVersion: number;
  readonly pluginName: string;
  readonly budgets: ManifestBudgets;
  readonly layers: Readonly<
    Record<string, { readonly canImport: readonly string[] }>
  >;
  readonly entrypoints: readonly string[];
  readonly fsms: readonly string[];
  readonly capabilities: Readonly<Record<string, readonly string[]>>;
  readonly sinks: Readonly<Record<string, readonly string[]>>;
  readonly invariants: Readonly<Record<string, string>>;
  readonly modules: readonly ManifestModuleEntry[];
  readonly moduleByPath: ReadonlyMap<string, ManifestModuleEntry>;
}

const VALID_LAYERS = new Set<string>([
  "contracts",
  "domain",
  "fsm",
  "infra",
  "service",
  "entrypoint",
  "ui",
  "tooling",
  "test",
]);
const INV_DRIFT_1 =
  "DRIFT-001: 1:1 coverage between source files and architecture.manifest.json";

export function driftErr(
  file: string,
  sym: string,
  obs: string,
  exp: string,
  fix: string,
): Diagnostic {
  return errDiag("DRIFT-001", file, 1, 1, sym, INV_DRIFT_1, obs, exp, fix);
}

function readStringArray(
  value: unknown,
  fallback: readonly string[] = [],
): string[] | null {
  if (value === undefined) return [...fallback];
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
    return null;
  }
  return value.map((item) => toPosixPath(String(item)));
}

function readRecordOfArrays(
  raw: unknown,
): Record<string, readonly string[]> | null {
  if (!isPlainObject(raw)) return null;
  const out: Record<string, readonly string[]> = {};
  for (const key of Object.keys(raw)) {
    const arr = readStringArray(ownProp(raw, key));
    if (!arr) return null;
    out[key] = arr;
  }
  return out;
}

function readNum(
  obj: Record<string, unknown>,
  key: string,
  def: number,
): number | null {
  const val = ownProp(obj, key);
  if (val === undefined) return def;
  return typeof val === "number" && Number.isFinite(val) && val > 0
    ? val
    : null;
}

function parseBudgets(raw: unknown): ManifestBudgets | null {
  if (!isPlainObject(raw)) return null;
  const maxFileLinesHard = readNum(raw, "maxFileLinesHard", 500);
  const maxFileLinesWarn = readNum(raw, "maxFileLinesWarn", 350);
  const maxFunctionLines = readNum(raw, "maxFunctionLines", 80);
  const maxCyclomaticComplexity = readNum(raw, "maxCyclomaticComplexity", 15);
  const maxDirectLocalImports = readNum(raw, "maxDirectLocalImports", 10);
  const maxTransitiveConeFiles = readNum(raw, "maxTransitiveConeFiles", 16);
  const maxTransitiveConeLines = readNum(raw, "maxTransitiveConeLines", 2500);
  const maxRootAgentsMdLines = readNum(raw, "maxRootAgentsMdLines", 120);
  const maxRulesAgentsMdLines = readNum(raw, "maxRulesAgentsMdLines", 20);
  if (
    maxFileLinesHard === null ||
    maxFileLinesWarn === null ||
    maxFunctionLines === null ||
    maxCyclomaticComplexity === null ||
    maxDirectLocalImports === null ||
    maxTransitiveConeFiles === null ||
    maxTransitiveConeLines === null ||
    maxRootAgentsMdLines === null ||
    maxRulesAgentsMdLines === null
  ) {
    return null;
  }
  return {
    maxFileLinesHard,
    maxFileLinesWarn,
    maxFunctionLines,
    maxCyclomaticComplexity,
    maxDirectLocalImports,
    maxTransitiveConeFiles,
    maxTransitiveConeLines,
    maxRootAgentsMdLines,
    maxRulesAgentsMdLines,
  };
}

function parseLayers(
  raw: unknown,
): Record<string, { readonly canImport: readonly string[] }> | null {
  if (!isPlainObject(raw)) return null;
  const out: Record<string, { readonly canImport: readonly string[] }> = {};
  for (const key of Object.keys(raw)) {
    const val = ownProp(raw, key);
    if (!isPlainObject(val)) return null;
    const canImport = readStringArray(ownProp(val, "canImport"));
    if (!canImport) return null;
    out[key] = { canImport };
  }
  return out;
}

function isLayerName(value: string): value is LayerName {
  return VALID_LAYERS.has(value);
}

function parseModules(
  raw: unknown,
  layers: Readonly<Record<string, { readonly canImport: readonly string[] }>>,
  diagnostics: Diagnostic[],
): {
  modules: ManifestModuleEntry[];
  moduleByPath: Map<string, ManifestModuleEntry>;
} | null {
  if (!Array.isArray(raw)) return null;
  const modules: ManifestModuleEntry[] = [];
  const moduleByPath = new Map<string, ManifestModuleEntry>();
  for (const item of raw) {
    if (!isPlainObject(item)) return null;
    const rawPath = ownProp(item, "path");
    const rawLayer = ownProp(item, "layer");
    const rawResp = ownProp(item, "responsibility");
    const caps = readStringArray(ownProp(item, "capabilities"), []);
    if (
      typeof rawPath !== "string" ||
      typeof rawLayer !== "string" ||
      typeof rawResp !== "string" ||
      !caps
    ) {
      return null;
    }
    const modPath = toPosixPath(rawPath);
    if (!isLayerName(rawLayer) || !(rawLayer in layers)) {
      diagnostics.push(
        driftErr(
          "architecture.manifest.json",
          modPath,
          `Unknown layer "${rawLayer}".`,
          "Valid layer in manifest.layers.",
          "Assign a declared layer.",
        ),
      );
      continue;
    }
    if (moduleByPath.has(modPath)) {
      diagnostics.push(
        driftErr(
          "architecture.manifest.json",
          modPath,
          `Duplicate module "${modPath}".`,
          "Unique module paths.",
          "Remove duplicate entry.",
        ),
      );
      continue;
    }
    const entry: ManifestModuleEntry = {
      path: modPath,
      layer: rawLayer,
      responsibility: rawResp,
      capabilities: caps,
      contextConeExempt: ownProp(item, "contextConeExempt") === true,
    };
    modules.push(entry);
    moduleByPath.set(modPath, entry);
  }
  return { modules, moduleByPath };
}

function parseInvariants(raw: unknown): Record<string, string> {
  if (!isPlainObject(raw)) return {};
  const out: Record<string, string> = {};
  for (const key of Object.keys(raw)) {
    const val = ownProp(raw, key);
    if (typeof val === "string") out[key] = val;
  }
  return out;
}

export function buildManifest(
  obj: Record<string, unknown>,
):
  | { ok: true; manifest: ArchitectureManifest }
  | { ok: false; diagnostics: Diagnostic[] } {
  const diagnostics: Diagnostic[] = [];
  const schemaVersion = ownProp(obj, "schemaVersion");
  const pluginName = ownProp(obj, "pluginName");
  const budgets = parseBudgets(ownProp(obj, "budgets"));
  const layers = parseLayers(ownProp(obj, "layers"));
  const entrypoints = readStringArray(ownProp(obj, "entrypoints"), []);
  const fsms = readStringArray(ownProp(obj, "fsms"), []);
  const capabilities = readRecordOfArrays(ownProp(obj, "capabilities"));
  const sinks = readRecordOfArrays(ownProp(obj, "sinks"));
  if (
    schemaVersion !== 1 ||
    typeof pluginName !== "string" ||
    !budgets ||
    !layers ||
    !entrypoints ||
    !fsms ||
    !capabilities ||
    !sinks
  ) {
    return {
      ok: false,
      diagnostics: [
        driftErr(
          "architecture.manifest.json",
          "manifest",
          "Invalid top-level manifest schema.",
          "schemaVersion=1 and required sections.",
          "Restore missing top-level manifest keys.",
        ),
      ],
    };
  }
  const mods = parseModules(ownProp(obj, "modules"), layers, diagnostics);
  if (!mods) {
    return {
      ok: false,
      diagnostics: [
        driftErr(
          "architecture.manifest.json",
          "modules",
          "Invalid manifest.modules array.",
          "Array of valid module entries.",
          "Fix manifest.modules entries.",
        ),
      ],
    };
  }
  if (diagnostics.length > 0) return { ok: false, diagnostics };
  return {
    ok: true,
    manifest: {
      schemaVersion,
      pluginName,
      budgets,
      layers,
      entrypoints,
      fsms,
      capabilities,
      sinks,
      invariants: parseInvariants(ownProp(obj, "invariants")),
      modules: mods.modules,
      moduleByPath: mods.moduleByPath,
    },
  };
}
