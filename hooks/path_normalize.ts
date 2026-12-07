import { homedir, hostname } from "node:os";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import {
  pathExists,
  readTextFileOrNull,
  realpathSafe,
} from "../shared/fs_read.ts";
import { ownProp, parseJsonObject } from "../shared/json.ts";
import { getPaths } from "../shared/paths.ts";

const LOCAL_HOSTNAME = String(hostname() || "").toLowerCase();

function buildLocalHostPattern(): string {
  const parts: string[] = [
    "localhost",
    "127\\.\\d{1,3}(?:\\.\\d{1,3}){0,2}",
    "0\\.0\\.0\\.0",
    "\\[::1\\]",
    "::1",
    "(?:0:){7}1",
    "0--1\\.ipv6-literal\\.net",
    "--1\\.ipv6-literal\\.net",
  ];
  if (LOCAL_HOSTNAME) {
    const escaped = LOCAL_HOSTNAME.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    parts.push(escaped, `${escaped}\\.local`);
  }
  return parts.join("|");
}

const LOCAL_UNC_ADMIN_SHARE_RE = new RegExp(
  `^\\\\\\\\(?:${buildLocalHostPattern()})\\\\([a-z])\\$(?:\\\\|$)`,
  "i",
);
const RAW_NT_DEVICE_PATH_RE =
  /^(?:\\\\[?.]\\(?:globalroot|volume\{|harddiskvolume|physicaldrive)|\\\?\?\\)/i;

export function isRawNtDevicePath(raw: unknown): boolean {
  return (
    typeof raw === "string" &&
    RAW_NT_DEVICE_PATH_RE.test(raw.trim().replace(/\//g, "\\"))
  );
}

export function decodeIfFileUri(
  raw: unknown,
):
  | { readonly ok: true; readonly value: string }
  | { readonly ok: false; readonly value: string } {
  const trimmed = String(raw ?? "").trim();
  if (!/^file:/i.test(trimmed)) return { ok: true, value: trimmed };
  try {
    return { ok: true, value: fileURLToPath(trimmed) };
  } catch {
    return { ok: false, value: trimmed };
  }
}

function stripWinPrefixesOnly(raw: unknown): string {
  let pathStr = String(raw ?? "").trim();
  if (!pathStr || process.platform !== "win32") return pathStr;
  pathStr = pathStr
    .replace(/\//g, "\\")
    .replace(/^\\\\[?.]\\unc\\/i, "\\\\")
    .replace(/^\\\\[?.]\\/, "");
  pathStr = pathStr.replace(LOCAL_UNC_ADMIN_SHARE_RE, "$1:\\");
  if (/^[a-z]:/i.test(pathStr))
    return pathStr.replace(/^([a-z]:[^:]*):.*$/i, "$1");
  if (pathStr.startsWith("\\\\"))
    return pathStr.replace(/^(\\\\[^:]*):.*$/, "$1");
  return pathStr;
}

function stripWinTrailingDotsAndSpaces(resolvedPath: string): string {
  if (process.platform !== "win32") return resolvedPath;
  return resolvedPath
    .split("\\")
    .map((seg, idx) =>
      (idx === 0 && /^[a-z]:$/i.test(seg)) || seg === "." || seg === ".."
        ? seg
        : seg.replace(/[. ]+$/, ""),
    )
    .join("\\");
}

function resolveWithAncestorRealpath(absPath: string): string {
  const tailSegments: string[] = [];
  const visited = new Set<string>();
  let cursor = absPath;
  while (cursor && !visited.has(cursor)) {
    visited.add(cursor);
    if (pathExists(cursor)) {
      const resolvedBase = stripWinPrefixesOnly(realpathSafe(cursor));
      const joined =
        tailSegments.length > 0
          ? join(resolvedBase, ...tailSegments.reverse())
          : resolvedBase;
      const finalResolved = stripWinTrailingDotsAndSpaces(
        stripWinPrefixesOnly(resolve(joined)),
      );
      return process.platform === "win32"
        ? finalResolved.toLowerCase()
        : finalResolved;
    }
    const parent = dirname(cursor);
    if (!parent || parent === cursor) break;
    tailSegments.push(basename(cursor));
    cursor = parent;
  }
  const fallback = stripWinTrailingDotsAndSpaces(stripWinPrefixesOnly(absPath));
  return process.platform === "win32" ? fallback.toLowerCase() : fallback;
}

function expandPathAgainstBase(expanded: string, baseDir: string): string {
  if (expanded === "~") return homedir();
  if (expanded.startsWith("~/") || expanded.startsWith("~\\"))
    return resolve(homedir(), expanded.slice(2));
  const driveRelMatch =
    process.platform === "win32" ? /^([a-z]):([^\\].*)$/i.exec(expanded) : null;
  if (
    driveRelMatch &&
    baseDir &&
    baseDir[0]?.toLowerCase() === driveRelMatch[1].toLowerCase()
  ) {
    return resolve(baseDir, driveRelMatch[2]);
  }
  if (!isAbsolute(expanded) && baseDir) return resolve(baseDir, expanded);
  return resolve(expanded);
}

export function normalizePathForCompare(
  rawPath: unknown,
  baseDir: string = process.cwd(),
): string {
  if (typeof rawPath !== "string" || !rawPath.trim()) return "";
  const expanded = stripWinPrefixesOnly(decodeIfFileUri(rawPath).value);
  if (!expanded) return "";
  // Strip trailing dots/spaces AFTER path.resolve() so '..' and '.' collapse properly first
  return resolveWithAncestorRealpath(
    stripWinTrailingDotsAndSpaces(expandPathAgainstBase(expanded, baseDir)),
  );
}

export function getNormalizedVariants(
  rawPath: string,
  baseDirs: readonly string[],
): string[] {
  const variants = new Set<string>();
  const bases = baseDirs.length > 0 ? baseDirs : [process.cwd()];
  for (const base of bases) {
    const norm = normalizePathForCompare(rawPath, base);
    if (norm) variants.add(norm);
  }
  return Array.from(variants);
}

export function isNormalizedPathInside(
  normTarget: string,
  normRoot: string,
): boolean {
  if (!normTarget || !normRoot) return false;
  if (normTarget === normRoot) return true;
  const prefix = normRoot.endsWith(sep) ? normRoot : `${normRoot}${sep}`;
  return normTarget.startsWith(prefix);
}

export function readActiveBridgePort(overrideDataDir?: string): number | null {
  const raw = readTextFileOrNull(getPaths(overrideDataDir).bridgePath);
  if (raw === null) return null;
  const parsed = parseJsonObject(raw);
  if (!parsed.ok) return null;
  const rawPort = ownProp(parsed.value, "port");
  const port =
    typeof rawPort === "number" || typeof rawPort === "string"
      ? Number(rawPort)
      : Number.NaN;
  return Number.isInteger(port) && port > 0 && port < 65536 ? port : null;
}
