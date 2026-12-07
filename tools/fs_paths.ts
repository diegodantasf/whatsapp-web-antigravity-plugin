import { existsSync, readdirSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";

const TRACKED_ROOTS = [
  "shared",
  "hooks",
  "mcp",
  "sidecars",
  "tools",
  "tests",
] as const;
const TRACKED_EXTS = [".ts", ".mts", ".js", ".mjs", ".css", ".html"] as const;
const SKIP_DIRS = new Set(["node_modules", ".git"]);

export function toPosixPath(rawPath: string): string {
  return rawPath.replace(/\\/g, "/").replace(/^\.\//, "");
}

export function toRepoRelativePosix(repoRoot: string, absPath: string): string {
  return toPosixPath(relative(resolve(repoRoot), resolve(absPath)));
}

export function existsCaseExact(repoRoot: string, relPosix: string): boolean {
  const normalized = toPosixPath(relPosix).replace(/\/+$/, "");
  if (!normalized || normalized.startsWith("/") || normalized.includes(":")) {
    return false;
  }
  let current = resolve(repoRoot);
  for (const segment of normalized.split("/")) {
    if (!segment || segment === "." || segment === "..") return false;
    try {
      if (!readdirSync(current).includes(segment)) return false;
      current = join(current, segment);
    } catch {
      return false;
    }
  }
  return existsSync(current);
}

function walkTrackedDir(repoRoot: string, absDir: string, out: string[]): void {
  let entries: string[];
  try {
    entries = readdirSync(absDir);
  } catch {
    return;
  }
  for (const entry of entries) {
    if (SKIP_DIRS.has(entry)) continue;
    const full = join(absDir, entry);
    let isDir = false;
    try {
      isDir = statSync(full).isDirectory();
    } catch {
      continue;
    }
    if (isDir) {
      walkTrackedDir(repoRoot, full, out);
    } else if (TRACKED_EXTS.some((ext) => entry.endsWith(ext))) {
      out.push(toRepoRelativePosix(repoRoot, full));
    }
  }
}

export function discoverTrackedFiles(repoRoot: string): string[] {
  const out: string[] = [];
  for (const dirName of TRACKED_ROOTS) {
    const abs = join(repoRoot, dirName);
    if (existsSync(abs)) walkTrackedDir(repoRoot, abs, out);
  }
  return out.sort();
}
