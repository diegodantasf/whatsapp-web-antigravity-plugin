import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseJsonObject } from "../shared/json.ts";
import type { Diagnostic } from "./diagnostics.ts";
import { discoverTrackedFiles, existsCaseExact } from "./fs_paths.ts";
import {
  buildManifest,
  driftErr,
  type ArchitectureManifest,
} from "./manifest_parse.ts";

export function loadManifest(
  repoRoot: string,
):
  | { ok: true; manifest: ArchitectureManifest }
  | { ok: false; diagnostics: Diagnostic[] } {
  const manifestPath = join(repoRoot, "architecture.manifest.json");
  if (!existsSync(manifestPath)) {
    return {
      ok: false,
      diagnostics: [
        driftErr(
          "architecture.manifest.json",
          "manifest",
          "architecture.manifest.json does not exist.",
          "Valid manifest at repo root.",
          "Create architecture.manifest.json.",
        ),
      ],
    };
  }
  let rawText: string;
  try {
    rawText = readFileSync(manifestPath, "utf-8");
  } catch (err) {
    return {
      ok: false,
      diagnostics: [
        driftErr(
          "architecture.manifest.json",
          "manifest",
          `Read error: ${String(err)}`,
          "Readable UTF-8 JSON file.",
          "Ensure manifest is readable.",
        ),
      ],
    };
  }
  const parsed = parseJsonObject(rawText);
  if (!parsed.ok) {
    return {
      ok: false,
      diagnostics: [
        driftErr(
          "architecture.manifest.json",
          "manifest",
          `Invalid JSON: ${parsed.error}`,
          "Valid JSON object.",
          "Fix JSON syntax.",
        ),
      ],
    };
  }
  return buildManifest(parsed.value);
}

function checkManifestRefs(
  manifest: ArchitectureManifest,
  diagnostics: Diagnostic[],
): void {
  const check = (section: string, refPath: string): void => {
    if (!manifest.moduleByPath.has(refPath)) {
      diagnostics.push(
        driftErr(
          "architecture.manifest.json",
          refPath,
          `${section} references unlisted "${refPath}".`,
          "Referenced paths must exist in manifest.modules.",
          `Register "${refPath}" or remove from ${section}.`,
        ),
      );
    }
  };
  for (const ep of manifest.entrypoints) check("entrypoints", ep);
  for (const fsm of manifest.fsms) check("fsms", fsm);
  for (const [cap, paths] of Object.entries(manifest.capabilities)) {
    for (const p of paths) check(`capabilities.${cap}`, p);
  }
  for (const [sink, paths] of Object.entries(manifest.sinks)) {
    for (const p of paths) check(`sinks.${sink}`, p);
  }
}

export function checkManifestDrift(
  repoRoot: string,
  manifest: ArchitectureManifest,
): { trackedFiles: string[]; diagnostics: Diagnostic[] } {
  const trackedFiles = discoverTrackedFiles(repoRoot);
  const trackedSet = new Set(trackedFiles);
  const diagnostics: Diagnostic[] = [];
  for (const file of trackedFiles) {
    if (!manifest.moduleByPath.has(file)) {
      diagnostics.push(
        driftErr(
          file,
          file,
          `Tracked file "${file}" is unregistered.`,
          "1:1 file coverage in manifest.modules.",
          `Register "${file}" or delete legacy file.`,
        ),
      );
    }
  }
  for (const mod of manifest.modules) {
    if (!trackedSet.has(mod.path) || !existsCaseExact(repoRoot, mod.path)) {
      diagnostics.push(
        driftErr(
          "architecture.manifest.json",
          mod.path,
          `Manifest module "${mod.path}" missing on disk.`,
          "Every manifest module exists case-exact.",
          `Create "${mod.path}" or remove stale entry.`,
        ),
      );
    }
  }
  checkManifestRefs(manifest, diagnostics);
  return { trackedFiles, diagnostics };
}
