import {
  checkBlockedTarget,
  isGroupOrSpecialJid,
  isIndividualJid,
  isLidJid,
  normalizeJid,
  normalizePhoneToJid,
  sanitizeLabel,
  toCanonicalLidJid,
} from "./jid.ts";
import { isPlainObject, ownProp } from "./json.ts";
import {
  POLICY_MODE,
  POLICY_VERSION,
  type AllowlistPolicy,
  type ContactEntry,
  type ResolveContactResult,
} from "./types.ts";

function failResolve(code: string, error: string): ResolveContactResult {
  return { ok: false, code, error };
}

export function createEmptyPolicy(): AllowlistPolicy {
  return {
    version: POLICY_VERSION,
    mode: POLICY_MODE,
    updatedAt: null,
    contacts: [],
  };
}

export function sanitizeContactEntry(entry: unknown): ContactEntry | null {
  if (!isPlainObject(entry)) return null;
  const parsed = normalizePhoneToJid(
    String(ownProp(entry, "jid") || ownProp(entry, "phone") || ""),
  );
  if (!parsed.ok) return null;
  const lid = toCanonicalLidJid(ownProp(entry, "lid")) ?? undefined;
  const rawLabel = ownProp(entry, "label");
  const label = sanitizeLabel(typeof rawLabel === "string" ? rawLabel : "");
  const rawAdded = ownProp(entry, "addedAt");
  const rawUpdated = ownProp(entry, "updatedAt");
  const nowIso = new Date().toISOString();
  const sanitized: ContactEntry = {
    jid: parsed.jid,
    phone: parsed.phone,
    label: label || parsed.phone,
    allowPull: ownProp(entry, "allowPull") === true,
    allowSend: ownProp(entry, "allowSend") === true,
    addedAt: typeof rawAdded === "string" ? rawAdded : nowIso,
    updatedAt: typeof rawUpdated === "string" ? rawUpdated : nowIso,
  };
  if (lid) sanitized.lid = lid;
  return sanitized;
}

function resolveByLabel(
  contacts: readonly ContactEntry[],
  trimmed: string,
): ResolveContactResult {
  const normalizedQueryLabel = sanitizeLabel(trimmed).toLowerCase();
  if (!normalizedQueryLabel) {
    return failResolve(
      "INVALID_TARGET",
      `Contact "${trimmed}" is not a valid contact identifier.`,
    );
  }
  const labelMatches = contacts.filter(
    (c) => sanitizeLabel(c.label).toLowerCase() === normalizedQueryLabel,
  );
  if (labelMatches.length === 1) {
    return { ok: true, contact: labelMatches[0], matchedBy: "label" };
  }
  if (labelMatches.length > 1) {
    const phones = labelMatches.map((c) => c.phone).join(", ");
    return failResolve(
      "AMBIGUOUS_CONTACT",
      `Contact label "${trimmed}" matches multiple selected contacts (${phones}). Specify the exact phone number or JID.`,
    );
  }
  return failResolve(
    "NOT_SELECTED",
    `Contact "${trimmed}" is NOT in the selected WhatsApp contacts allowlist.`,
  );
}

export function resolveAllowedContact(
  policy: AllowlistPolicy | null | undefined,
  query: unknown,
): ResolveContactResult {
  const blocked = checkBlockedTarget(query);
  if (blocked.blocked) return failResolve(blocked.code, blocked.reason);
  if (typeof query !== "string") {
    return failResolve(
      "INVALID_TARGET",
      "Contact target must be a non-empty string.",
    );
  }

  const contacts = Array.isArray(policy?.contacts) ? policy.contacts : [];
  const trimmed = query.trim();

  const phoneParse = normalizePhoneToJid(trimmed);
  if (phoneParse.ok) {
    const hit = contacts.find((c) => normalizeJid(c.jid) === phoneParse.jid);
    return hit
      ? { ok: true, contact: hit, matchedBy: "jid_or_phone" }
      : failResolve(
          "NOT_SELECTED",
          `Contact "${trimmed}" (${phoneParse.phone}) is NOT in the selected WhatsApp contacts allowlist.`,
        );
  }

  const canonicalLid = toCanonicalLidJid(trimmed);
  if (canonicalLid) {
    const hit = contacts.find(
      (c) => Boolean(c.lid) && normalizeJid(c.lid) === canonicalLid,
    );
    return hit
      ? { ok: true, contact: hit, matchedBy: "lid" }
      : failResolve(
          "NOT_SELECTED",
          `Contact LID "${trimmed}" is NOT mapped to any selected WhatsApp contact.`,
        );
  }

  return resolveByLabel(contacts, trimmed);
}

function findContactByNormalizedJid(
  contacts: readonly ContactEntry[],
  norm: string,
): ContactEntry | null {
  if (isIndividualJid(norm)) {
    return contacts.find((c) => normalizeJid(c.jid) === norm) ?? null;
  }
  return (
    contacts.find((c) => Boolean(c.lid) && normalizeJid(c.lid) === norm) ?? null
  );
}

export function matchIncomingContact(
  policy: AllowlistPolicy | null | undefined,
  candidateJids: string | readonly string[],
): ContactEntry | null {
  const contacts = Array.isArray(policy?.contacts) ? policy.contacts : [];
  const list = Array.isArray(candidateJids) ? candidateJids : [candidateJids];
  if (list.length === 0) return null;

  for (const raw of list) {
    if (typeof raw !== "string" || !raw || isGroupOrSpecialJid(raw)) {
      return null;
    }
    if (!isIndividualJid(raw) && !isLidJid(raw)) return null;
  }

  let matched: ContactEntry | null = null;
  for (const raw of list) {
    const hit = findContactByNormalizedJid(contacts, normalizeJid(raw));
    if (hit) {
      if (matched && matched.jid !== hit.jid) return null;
      matched = hit;
    }
  }
  return matched;
}
