import { AUDIT_AAD, sealWithPublicKey } from "./crypto_envelope.ts";
import { pathExists, readTextFileOrNull } from "./fs_read.ts";
import { appendLineStrict } from "./fs_write.ts";
import { ownProp, parseJsonObject } from "./json.ts";
import { getPaths } from "./paths.ts";
import type { AuditRecord, AuditRecordInput } from "./types.ts";

function readAuditPublicKey(
  auditPubKeyPath: string,
): { mode: "none" } | { mode: "ok"; pub: string } | { mode: "corrupt" } {
  if (!pathExists(auditPubKeyPath)) {
    return { mode: "none" };
  }
  const raw = readTextFileOrNull(auditPubKeyPath);
  if (raw === null) {
    return { mode: "corrupt" };
  }
  const parsed = parseJsonObject(raw);
  if (!parsed.ok) {
    return { mode: "corrupt" };
  }
  const v = ownProp(parsed.value, "v");
  const alg = ownProp(parsed.value, "alg");
  const pub = ownProp(parsed.value, "pub");
  if (v !== 1 || alg !== "x25519" || typeof pub !== "string" || !pub) {
    return { mode: "corrupt" };
  }
  return { mode: "ok", pub };
}

export function appendAudit(
  entry: AuditRecordInput,
  overrideDataDir?: string,
): boolean {
  try {
    const { auditPath, auditPubKeyPath } = getPaths(overrideDataDir);
    const record: AuditRecord = {
      ts: new Date().toISOString(),
      ...entry,
    };
    const keyState = readAuditPublicKey(auditPubKeyPath);
    if (keyState.mode === "corrupt") {
      return false;
    }
    const payload =
      keyState.mode === "ok"
        ? sealWithPublicKey(record, keyState.pub, AUDIT_AAD)
        : record;
    appendLineStrict(auditPath, `${JSON.stringify(payload)}\n`);
    return true;
  } catch {
    return false;
  }
}
