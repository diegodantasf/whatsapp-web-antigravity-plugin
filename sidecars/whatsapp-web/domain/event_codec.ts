import { normalizeJid, toCanonicalIndividualJid } from "../../../shared/jid.ts";
import { isPlainObject, ownProp } from "../../../shared/json.ts";
import {
  computeExpiresAtIso,
  getEffectiveEventTimeMs,
  isTimestampExpired,
} from "../../../shared/ttl.ts";
import type { CapturedEvent, MessageDirection } from "../../../shared/types.ts";

function readStr(
  obj: Record<string, unknown>,
  key: string,
  fallback = "",
): string {
  const val = ownProp(obj, key);
  return typeof val === "string" ? val : fallback;
}

function parseDirection(raw: unknown): MessageDirection {
  return raw === "outgoing" ? "outgoing" : "incoming";
}

function parseCapturedEvent(
  raw: unknown,
  nowMs: number,
  eventTtlMs: number,
): CapturedEvent | null {
  if (!isPlainObject(raw)) {
    return null;
  }
  const id = ownProp(raw, "id");
  const contactJid = toCanonicalIndividualJid(ownProp(raw, "contactJid"));
  if (typeof id !== "string" || !contactJid) {
    return null;
  }
  const effectiveMs = getEffectiveEventTimeMs(raw);
  if (isTimestampExpired(effectiveMs, nowMs, eventTtlMs)) {
    return null;
  }
  const timestamp = readStr(
    raw,
    "timestamp",
    new Date(effectiveMs).toISOString(),
  );
  const rawUnix = ownProp(raw, "unixTs");
  const unixNum =
    typeof rawUnix === "number" && Number.isFinite(rawUnix) && rawUnix > 0
      ? rawUnix
      : Math.floor(effectiveMs / 1000);
  const ingestedAt = readStr(raw, "ingestedAt", timestamp);
  const expiresAt = readStr(
    raw,
    "expiresAt",
    computeExpiresAtIso(effectiveMs, eventTtlMs),
  );
  return {
    id,
    timestamp,
    unixTs: unixNum,
    ingestedAt,
    expiresAt,
    contactJid,
    contactPhone: readStr(raw, "contactPhone"),
    contactLabel: readStr(raw, "contactLabel"),
    direction: parseDirection(ownProp(raw, "direction")),
    type: readStr(raw, "type", "text"),
    text: readStr(raw, "text"),
    pushName: readStr(raw, "pushName"),
    source: readStr(raw, "source", "live"),
  };
}

export function filterValidEvents(
  sourceItems: readonly unknown[],
  nowMs: number,
  eventTtlMs: number,
  pullAllowedPns: ReadonlySet<string> | null,
  excludeJid: string | null,
): CapturedEvent[] {
  const kept: CapturedEvent[] = [];
  const seen = new Set<string>();
  for (const raw of sourceItems) {
    const ev = parseCapturedEvent(raw, nowMs, eventTtlMs);
    if (!ev) {
      continue;
    }
    const normContact = normalizeJid(ev.contactJid);
    if (excludeJid && normContact === excludeJid) {
      continue;
    }
    if (pullAllowedPns && !pullAllowedPns.has(normContact)) {
      continue;
    }
    if (seen.has(ev.id)) {
      continue;
    }
    seen.add(ev.id);
    kept.push(ev);
  }
  return kept;
}

export function isFreshAuditEntry(
  entry: unknown,
  nowMs: number,
  eventTtlMs: number,
): boolean {
  if (!isPlainObject(entry)) {
    return false;
  }
  const rawTs = ownProp(entry, "ts");
  const tsMs = typeof rawTs === "string" ? Date.parse(rawTs) : Number.NaN;
  return !isTimestampExpired(tsMs, nowMs, eventTtlMs);
}
