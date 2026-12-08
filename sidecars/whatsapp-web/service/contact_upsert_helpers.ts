import {
  normalizeJid,
  sanitizeLabel,
  toCanonicalLidJid,
} from "../../../shared/jid.ts";
import type {
  AllowlistPolicy,
  CanonicalIndividualJid,
  CanonicalLidJid,
  ContactEntry,
} from "../../../shared/types.ts";
import type { OnWhatsAppResultItem } from "../contracts/socket_types.ts";
import type { UpsertContactInput } from "../contracts/storage_types.ts";
import {
  buildPhoneLookupCandidates,
  selectCanonicalWhatsAppHit,
  type CanonicalWhatsAppResolution,
  type ParsedPhoneTarget,
} from "../domain/phone_candidates.ts";

const ON_WHATSAPP_TIMEOUT_MS = 6000;

export async function resolveCanonicalWhatsAppJid(
  queryOnWhatsApp: (
    ...nums: string[]
  ) => Promise<readonly OnWhatsAppResultItem[] | undefined> | null,
  parsed: ParsedPhoneTarget,
): Promise<CanonicalWhatsAppResolution> {
  const candidates = buildPhoneLookupCandidates(parsed.digits);
  const queryPromise = queryOnWhatsApp(...candidates);
  const fallback: CanonicalWhatsAppResolution = {
    jid: parsed.jid,
    phone: parsed.phone,
    resolvedFrom: null,
    verifiedOnWhatsApp: null,
  };
  if (!queryPromise) {
    return fallback;
  }
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    const results = await Promise.race([
      queryPromise,
      new Promise<never>((_res, rej) => {
        timer = setTimeout(
          () => rej(new Error("onWhatsApp timeout")),
          ON_WHATSAPP_TIMEOUT_MS,
        );
        if (typeof timer.unref === "function") {
          timer.unref();
        }
      }),
    ]);
    return Array.isArray(results)
      ? selectCanonicalWhatsAppHit(parsed, candidates, results)
      : fallback;
  } catch {
    return fallback;
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
  }
}

export function pickSafeContactLid(
  policy: AllowlistPolicy,
  targetJid: CanonicalIndividualJid,
  inputLid: unknown,
  existingLid: CanonicalLidJid | undefined,
  networkLid: CanonicalLidJid | undefined,
  mappedLid: CanonicalLidJid | undefined,
): CanonicalLidJid | undefined {
  const candidate =
    toCanonicalLidJid(inputLid) ?? existingLid ?? networkLid ?? mappedLid;
  if (!candidate) {
    return undefined;
  }
  const conflict = policy.contacts.find(
    (c) =>
      Boolean(c.lid) &&
      normalizeJid(c.lid) === candidate &&
      normalizeJid(c.jid) !== targetJid,
  );
  return conflict ? undefined : candidate;
}

export function buildUpsertEntry(
  nowMs: number,
  resolved: CanonicalWhatsAppResolution,
  existing: ContactEntry | undefined,
  input: UpsertContactInput,
  safeLid: CanonicalLidJid | undefined,
  discoveredLabel: string,
): ContactEntry {
  const nowIso = new Date(nowMs).toISOString();
  const cleanLabel = sanitizeLabel(
    typeof input.label === "string" ? input.label : "",
  );
  const entry: ContactEntry = {
    jid: resolved.jid,
    phone: resolved.phone,
    label: cleanLabel || existing?.label || discoveredLabel || resolved.phone,
    allowPull: input.allowPull === true,
    allowSend: input.allowSend === true,
    addedAt: existing ? existing.addedAt : nowIso,
    updatedAt: nowIso,
  };
  if (safeLid) {
    entry.lid = safeLid;
  }
  return entry;
}
