import { randomBytes } from "node:crypto";
import {
  appendFileSync,
  mkdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname } from "node:path";
import { getPaths } from "./paths.ts";
import type { PluginPaths } from "./types.ts";

const RENAME_MAX_ATTEMPTS = 4;
const RENAME_BACKOFF_BASE_MS = 15;

function isRetryableRenameError(err: unknown): boolean {
  if (err === null || typeof err !== "object" || !("code" in err)) {
    return false;
  }
  return err.code === "EPERM" || err.code === "EBUSY";
}

function spinBackoffMs(ms: number): void {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    // Brief synchronous backoff for transient Windows AV/lock contention
  }
}

function renameWithRetry(src: string, dst: string): void {
  let lastErr: unknown = new Error("Atomic rename failed.");
  for (let attempt = 0; attempt < RENAME_MAX_ATTEMPTS; attempt += 1) {
    try {
      renameSync(src, dst);
      return;
    } catch (err) {
      lastErr = err;
      if (!isRetryableRenameError(err)) {
        throw err;
      }
      spinBackoffMs(RENAME_BACKOFF_BASE_MS * (attempt + 1));
    }
  }
  throw lastErr;
}

export function ensureDirSync(dirPath: string): void {
  mkdirSync(dirPath, { recursive: true });
}

export function ensureDataDirs(overrideDataDir?: string): PluginPaths {
  const paths = getPaths(overrideDataDir);
  ensureDirSync(paths.dataDir);
  ensureDirSync(paths.authDir);
  return paths;
}

export function removeFileIfExists(filePath: string): boolean {
  try {
    rmSync(filePath, { force: true });
    return true;
  } catch {
    return false;
  }
}

export function atomicWriteText(filePath: string, content: string): void {
  ensureDirSync(dirname(filePath));
  const rand = randomBytes(6).toString("hex");
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${rand}.tmp`;
  try {
    writeFileSync(tmpPath, content, { encoding: "utf-8", mode: 0o600 });
    renameWithRetry(tmpPath, filePath);
  } catch (err) {
    removeFileIfExists(tmpPath);
    throw err;
  }
}

export function atomicWriteBinary(filePath: string, content: Uint8Array): void {
  ensureDirSync(dirname(filePath));
  const rand = randomBytes(6).toString("hex");
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${rand}.tmp`;
  try {
    writeFileSync(tmpPath, content, { mode: 0o600 });
    renameWithRetry(tmpPath, filePath);
  } catch (err) {
    removeFileIfExists(tmpPath);
    throw err;
  }
}

export function rewriteJsonLinesAtomic(
  filePath: string,
  items: readonly unknown[],
): void {
  const content =
    items.length > 0
      ? `${items.map((item) => JSON.stringify(item)).join("\n")}\n`
      : "";
  atomicWriteText(filePath, content);
}

export function appendLineStrict(filePath: string, line: string): void {
  ensureDirSync(dirname(filePath));
  appendFileSync(filePath, line, { encoding: "utf-8", mode: 0o600 });
}

export function resetDirectory(dirPath: string): boolean {
  try {
    rmSync(dirPath, { recursive: true, force: true });
    mkdirSync(dirPath, { recursive: true });
    return true;
  } catch {
    return false;
  }
}
