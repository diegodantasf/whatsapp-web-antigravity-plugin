import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import prettier from "prettier";
import { parseJsonObject } from "../shared/json.ts";
import { errDiag, type Diagnostic } from "./diagnostics.ts";
import type { ArchitectureManifest } from "./manifest_parse.ts";

const FORMATTABLE_EXTS = [".ts", ".mts", ".js", ".mjs", ".css"] as const;
const CUSTOM_PRETTIER_CONFIG_RE =
  /^(?:\.prettierrc(?:\..+)?|prettier\.config\..+)$/i;

function isFormattablePath(relPath: string): boolean {
  return FORMATTABLE_EXTS.some((ext) => relPath.endsWith(ext));
}

function checkNoCustomPrettierConfig(
  repoRoot: string,
  diagnostics: Diagnostic[],
): void {
  let rootEntries: string[] = [];
  try {
    rootEntries = readdirSync(repoRoot);
  } catch {
    rootEntries = [];
  }
  for (const name of rootEntries) {
    if (CUSTOM_PRETTIER_CONFIG_RE.test(name)) {
      diagnostics.push(
        errDiag(
          "FMT-001",
          name,
          1,
          1,
          name,
          "FMT-001: Custom Prettier config files are banned (pure built-in defaults only)",
          `Found custom Prettier config file "${name}".`,
          "Zero .prettierrc* or prettier.config.* files.",
          `Delete "${name}" so Prettier uses pure 80-char defaults.`,
        ),
      );
    }
  }
  const pkgPath = join(repoRoot, "package.json");
  if (!existsSync(pkgPath)) return;
  let rawPkg: string;
  try {
    rawPkg = readFileSync(pkgPath, "utf-8");
  } catch {
    return;
  }
  const parsed = parseJsonObject(rawPkg);
  if (parsed.ok && Object.hasOwn(parsed.value, "prettier")) {
    diagnostics.push(
      errDiag(
        "FMT-001",
        "package.json",
        1,
        1,
        "prettier",
        'FMT-001: package.json must not define a custom "prettier" config key',
        'Found custom "prettier" configuration key in package.json.',
        "Pure built-in Prettier defaults with zero custom config.",
        'Remove the "prettier" key from package.json.',
      ),
    );
  }
}

export async function checkFormatting(
  repoRoot: string,
  manifest: ArchitectureManifest,
): Promise<Diagnostic[]> {
  const diagnostics: Diagnostic[] = [];
  checkNoCustomPrettierConfig(repoRoot, diagnostics);
  for (const mod of manifest.modules) {
    if (!isFormattablePath(mod.path)) continue;
    const absPath = join(repoRoot, mod.path);
    if (!existsSync(absPath)) continue;
    let source: string;
    try {
      source = readFileSync(absPath, "utf-8");
    } catch (err) {
      diagnostics.push(
        errDiag(
          "FMT-001",
          mod.path,
          1,
          1,
          mod.path,
          "FMT-001: All .ts/.js/.css files must match pure default Prettier formatting",
          `Unable to read file for format check: ${String(err)}`,
          "Readable file matching pure default Prettier formatting.",
          "Ensure file is readable and run `npm run format`.",
        ),
      );
      continue;
    }
    try {
      const formatted = await prettier.check(source, { filepath: absPath });
      if (!formatted) {
        diagnostics.push(
          errDiag(
            "FMT-001",
            mod.path,
            1,
            1,
            mod.path,
            "FMT-001: All .ts/.js/.css files must match pure default Prettier formatting (zero custom config)",
            `File "${mod.path}" does not match default Prettier formatting.`,
            "100% pure default Prettier formatting (80-char width, zero custom .prettierrc).",
            `Run \`npm run format\` (or \`npx prettier --write ${mod.path}\`) before re-verifying.`,
          ),
        );
      }
    } catch (err) {
      diagnostics.push(
        errDiag(
          "FMT-001",
          mod.path,
          1,
          1,
          mod.path,
          "FMT-001: All .ts/.js/.css files must be parseable and formatted with pure default Prettier",
          `Prettier check failed on "${mod.path}": ${String(err)}`,
          "Valid syntax formatted with default Prettier.",
          `Fix syntax errors in "${mod.path}" and run \`npm run format\`.`,
        ),
      );
    }
  }
  return diagnostics;
}
