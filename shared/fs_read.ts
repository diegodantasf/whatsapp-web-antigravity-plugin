import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { parseJsonUnknown } from "./json.ts";
import { errorMessage } from "./types.ts";

const DEFAULT_TAIL_LINES = 100;

export function pathExists(filePath: string): boolean {
  return existsSync(filePath);
}

export function realpathSafe(filePath: string): string {
  try {
    if (typeof realpathSync.native === "function") {
      return realpathSync.native(filePath);
    }
    return realpathSync(filePath);
  } catch {
    try {
      return realpathSync(filePath);
    } catch {
      return filePath;
    }
  }
}

export function statSigSafe(filePath: string): string {
  try {
    if (!existsSync(filePath)) {
      return "missing";
    }
    const st = statSync(filePath);
    return `${st.mtimeMs}:${st.ctimeMs}:${st.size}:${st.ino}`;
  } catch {
    return "error";
  }
}

export function readTextFile(
  filePath: string,
): { ok: true; text: string } | { ok: false; error: string } {
  try {
    return { ok: true, text: readFileSync(filePath, "utf-8") };
  } catch (err) {
    return { ok: false, error: errorMessage(err) };
  }
}

export function readTextFileOrNull(filePath: string): string | null {
  if (!existsSync(filePath)) {
    return null;
  }
  try {
    return readFileSync(filePath, "utf-8");
  } catch {
    return null;
  }
}

export function readBinaryFileOrNull(filePath: string): Buffer | null {
  if (!existsSync(filePath)) {
    return null;
  }
  try {
    return readFileSync(filePath);
  } catch {
    return null;
  }
}

export function readAllJsonLines(filePath: string): {
  totalLines: number;
  items: unknown[];
} {
  const raw = readTextFileOrNull(filePath);
  if (raw === null) {
    return { totalLines: 0, items: [] };
  }
  const lines = raw.split(/\r?\n/).filter((line) => line.trim().length > 0);
  const items: unknown[] = [];
  for (const line of lines) {
    const parsed = parseJsonUnknown(line);
    if (parsed.ok) {
      items.push(parsed.value);
    }
  }
  return { totalLines: lines.length, items };
}

export function readJsonLinesTail(
  filePath: string,
  maxLines = DEFAULT_TAIL_LINES,
): unknown[] {
  const { items } = readAllJsonLines(filePath);
  return items.slice(-maxLines);
}
