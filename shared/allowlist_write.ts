import { atomicWriteText } from "./fs_write.ts";
import { getPaths } from "./paths.ts";
import { sanitizeContactEntry } from "./contact_match.ts";
import {
  POLICY_MODE,
  POLICY_VERSION,
  type AllowlistPolicy,
  type AllowlistPolicyInput,
  type CanonicalIndividualJid,
  type ContactEntry,
} from "./types.ts";

export function saveAllowlist(
  policy: AllowlistPolicyInput | AllowlistPolicy,
  overrideDataDir?: string,
): AllowlistPolicy {
  const { allowlistPath } = getPaths(overrideDataDir);
  const rawContacts: readonly unknown[] = policy.contacts ?? [];

  const byJid = new Map<CanonicalIndividualJid, ContactEntry>();
  for (const item of rawContacts) {
    const clean = sanitizeContactEntry(item);
    if (clean) {
      byJid.set(clean.jid, clean);
    }
  }

  const normalizedPolicy: AllowlistPolicy = {
    version: POLICY_VERSION,
    mode: POLICY_MODE,
    updatedAt: new Date().toISOString(),
    contacts: Array.from(byJid.values()).sort((a, b) =>
      a.label.localeCompare(b.label, undefined, { sensitivity: "base" }),
    ),
  };

  atomicWriteText(
    allowlistPath,
    `${JSON.stringify(normalizedPolicy, null, 2)}\n`,
  );
  return normalizedPolicy;
}
