import { pathExists, readTextFile, statSigSafe } from "./fs_read.ts";
import { isPlainObject, ownProp, parseJsonUnknown } from "./json.ts";
import { getPaths } from "./paths.ts";
import { createEmptyPolicy, sanitizeContactEntry } from "./contact_match.ts";
import {
  POLICY_MODE,
  POLICY_VERSION,
  type CanonicalIndividualJid,
  type ContactEntry,
  type LoadAllowlistResult,
} from "./types.ts";

export function loadAllowlist(overrideDataDir?: string): LoadAllowlistResult {
  const { allowlistPath } = getPaths(overrideDataDir);
  if (!pathExists(allowlistPath)) {
    return {
      ok: true,
      exists: false,
      path: allowlistPath,
      policy: createEmptyPolicy(),
    };
  }

  const rawRead = readTextFile(allowlistPath);
  if (!rawRead.ok) {
    return {
      ok: false,
      exists: true,
      path: allowlistPath,
      error: `Failed to read allowlist (${rawRead.error}); failing closed.`,
    };
  }

  const parsed = parseJsonUnknown(rawRead.text);
  if (!parsed.ok) {
    return {
      ok: false,
      exists: true,
      path: allowlistPath,
      error: `Allowlist JSON is malformed (${parsed.error}); failing closed.`,
    };
  }

  if (!isPlainObject(parsed.value)) {
    return {
      ok: false,
      exists: true,
      path: allowlistPath,
      error:
        "Allowlist structure is invalid (expected object with contacts array); failing closed.",
    };
  }

  const rawContacts = ownProp(parsed.value, "contacts");
  if (!Array.isArray(rawContacts)) {
    return {
      ok: false,
      exists: true,
      path: allowlistPath,
      error:
        "Allowlist structure is invalid (expected object with contacts array); failing closed.",
    };
  }

  const byJid = new Map<CanonicalIndividualJid, ContactEntry>();
  for (const item of rawContacts) {
    const clean = sanitizeContactEntry(item);
    if (clean) {
      byJid.set(clean.jid, clean);
    }
  }

  const rawUpdatedAt = ownProp(parsed.value, "updatedAt");
  return {
    ok: true,
    exists: true,
    path: allowlistPath,
    policy: {
      version: POLICY_VERSION,
      mode: POLICY_MODE,
      updatedAt: typeof rawUpdatedAt === "string" ? rawUpdatedAt : null,
      contacts: Array.from(byJid.values()),
    },
  };
}

export function getAllowlistStatSig(overrideDataDir?: string): string {
  const { allowlistPath } = getPaths(overrideDataDir);
  return statSigSafe(allowlistPath);
}
