import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  buildVerifyReport,
  formatReportJson,
  formatReportText,
  type Diagnostic,
  type VerifyReport,
} from "./diagnostics.ts";
import { toPosixPath } from "./fs_paths.ts";
import { checkManifestDrift, loadManifest } from "./manifest.ts";
import {
  collectLocalImportsAndCheckEsm,
  loadTsPrograms,
} from "./ast_program.ts";
import { checkFormatting } from "./check_format.ts";
import { checkModularity } from "./check_modularity.ts";
import { checkBoundaries } from "./check_boundaries.ts";
import { checkHygiene } from "./check_hygiene.ts";
import { checkUiAndDocs } from "./check_ui_and_docs.ts";
import { verifyAllFsms } from "./verify_fsms.ts";

const PLUGIN_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const TOTAL_RULE_COUNT = 30;

function isSameRepoRoot(a: string, b: string): boolean {
  return (
    toPosixPath(resolve(a)).toLowerCase() ===
    toPosixPath(resolve(b)).toLowerCase()
  );
}

export async function runVerification(
  repoRoot: string = PLUGIN_ROOT,
): Promise<VerifyReport> {
  const startMs = performance.now();
  const absRoot = resolve(repoRoot);
  const manifestRes = loadManifest(absRoot);
  if (!manifestRes.ok) {
    return buildVerifyReport(
      manifestRes.diagnostics,
      0,
      TOTAL_RULE_COUNT,
      performance.now() - startMs,
    );
  }
  const { manifest } = manifestRes;
  const diagnostics: Diagnostic[] = [];

  const drift = checkManifestDrift(absRoot, manifest);
  diagnostics.push(...drift.diagnostics);

  const fmtDiags = await checkFormatting(absRoot, manifest);
  diagnostics.push(...fmtDiags);

  const loaded = loadTsPrograms(absRoot, manifest);
  diagnostics.push(...loaded.diagnostics);

  const esm = collectLocalImportsAndCheckEsm(absRoot, loaded.programs);
  diagnostics.push(...esm.diagnostics);

  diagnostics.push(
    ...checkModularity(
      absRoot,
      manifest,
      loaded.programs,
      esm.importGraph,
      esm.importedNamesByTarget,
      esm.namespaceTargets,
    ),
  );

  const hygiene = checkHygiene(absRoot, manifest, loaded.programs);
  diagnostics.push(...hygiene.diagnostics);

  diagnostics.push(
    ...checkBoundaries(
      absRoot,
      manifest,
      loaded.programs,
      esm.importGraph,
      hygiene.observedCaps,
    ),
  );

  diagnostics.push(...checkUiAndDocs(absRoot, manifest, loaded.programs));

  if (isSameRepoRoot(absRoot, PLUGIN_ROOT)) {
    diagnostics.push(...verifyAllFsms());
  }

  return buildVerifyReport(
    diagnostics,
    drift.trackedFiles.length,
    TOTAL_RULE_COUNT,
    performance.now() - startMs,
  );
}

function isDirectCliRun(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  return isSameRepoRoot(entry, fileURLToPath(import.meta.url));
}

if (isDirectCliRun()) {
  const jsonMode = process.argv.includes("--json");
  const report = await runVerification(PLUGIN_ROOT);
  process.stdout.write(
    `${jsonMode ? formatReportJson(report) : formatReportText(report)}\n`,
  );
  process.exitCode = report.ok ? 0 : 1;
}
