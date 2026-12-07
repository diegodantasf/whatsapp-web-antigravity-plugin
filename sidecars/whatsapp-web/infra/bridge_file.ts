import { readTextFileOrNull } from "../../../shared/fs_read.ts";
import {
  atomicWriteText,
  removeFileIfExists,
} from "../../../shared/fs_write.ts";
import { ownProp, parseJsonObject } from "../../../shared/json.ts";
import type { BridgeFileInfo } from "../../../shared/types.ts";

export function writeBridgeFile(
  bridgePath: string,
  port: number,
  token: string,
): BridgeFileInfo {
  const payload: BridgeFileInfo = {
    pid: process.pid,
    host: "127.0.0.1",
    port,
    token,
    startedAt: new Date().toISOString(),
  };
  atomicWriteText(bridgePath, `${JSON.stringify(payload, null, 2)}\n`);
  return payload;
}

export function removeBridgeFileIfOwned(bridgePath: string): boolean {
  const raw = readTextFileOrNull(bridgePath);
  if (raw === null) {
    return false;
  }
  const parsed = parseJsonObject(raw);
  if (!parsed.ok) {
    return false;
  }
  if (ownProp(parsed.value, "pid") !== process.pid) {
    return false;
  }
  return removeFileIfExists(bridgePath);
}
