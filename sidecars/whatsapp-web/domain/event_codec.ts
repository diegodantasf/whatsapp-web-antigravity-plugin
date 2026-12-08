import {
  isIndividualJid,
  isLidJid,
  normalizeJid,
  toCanonicalIndividualJid,
} from "../../../shared/jid.ts";
import { isPlainObject, ownProp } from "../../../shared/json.ts";
import {
  computeExpiresAtIso,
  getEffectiveEventTimeMs,
  isTimestampExpired,
} from "../../../shared/ttl.ts";
import type {
  CapturedEvent,
  EventMediaMetadata,
  MessageDirection,
} from "../../../shared/types.ts";

function readOptPosInt(
  obj: Record<string, unknown>,
  key: string,
): number | undefined {
  const val = ownProp(obj, key);
  return typeof val === "number" && Number.isFinite(val) && val > 0
    ? Math.floor(val)
    : undefined;
}

function parseMediaNumericFields(
  raw: Record<string, unknown>,
): Partial<EventMediaMetadata> {
  const fileSizeBytes = readOptPosInt(raw, "fileSizeBytes");
  const width = readOptPosInt(raw, "width");
  const height = readOptPosInt(raw, "height");
  const durationSeconds = readOptPosInt(raw, "durationSeconds");
  const pageCount = readOptPosInt(raw, "pageCount");
  return {
    ...(fileSizeBytes !== undefined ? { fileSizeBytes } : {}),
    ...(width !== undefined ? { width } : {}),
    ...(height !== undefined ? { height } : {}),
    ...(durationSeconds !== undefined ? { durationSeconds } : {}),
    ...(pageCount !== undefined ? { pageCount } : {}),
  };
}

function parseMediaFlags(
  raw: Record<string, unknown>,
): Partial<EventMediaMetadata> {
  return {
    ...(ownProp(raw, "isVoiceNote") === true ? { isVoiceNote: true } : {}),
    ...(ownProp(raw, "isGif") === true ? { isGif: true } : {}),
    ...(ownProp(raw, "isAnimated") === true ? { isAnimated: true } : {}),
    ...(ownProp(raw, "isViewOnce") === true ? { isViewOnce: true } : {}),
  };
}

export function parseEventMediaMetadata(
  raw: unknown,
): EventMediaMetadata | undefined {
  if (!isPlainObject(raw)) return undefined;
  const mimeType = readStr(raw, "mimeType");
  if (!mimeType) return undefined;
  const fileName = readStr(raw, "fileName") || undefined;
  const caption = readStr(raw, "caption") || undefined;
  const sha256 = readStr(raw, "sha256") || undefined;
  return {
    mimeType,
    ...(fileName ? { fileName } : {}),
    ...(caption ? { caption } : {}),
    ...parseMediaNumericFields(raw),
    ...parseMediaFlags(raw),
    hasBinary: ownProp(raw, "hasBinary") === true,
    ...(sha256 ? { sha256 } : {}),
  };
}

function readStr(
  obj: Record<string, unknown>,
  key: string,
  fallback = "",
): string {
  const val = ownProp(obj, key);
  return typeof val === "string" ? val : fallback;
}

function parseOptionalChatRemoteJid(raw: unknown): string | undefined {
  if (typeof raw !== "string" || !raw.trim()) return undefined;
  const norm = normalizeJid(raw);
  return isIndividualJid(norm) || isLidJid(norm) ? norm : undefined;
}

function compareCapturedEvents(a: CapturedEvent, b: CapturedEvent): number {
  if (a.unixTs !== b.unixTs) return a.unixTs - b.unixTs;
  const aMs = Date.parse(a.timestamp);
  const bMs = Date.parse(b.timestamp);
  if (Number.isFinite(aMs) && Number.isFinite(bMs) && aMs !== bMs) {
    return aMs - bMs;
  }
  return a.id.localeCompare(b.id);
}

function isSyntheticEventId(id: string): boolean {
  return id.startsWith("ev_") || id.startsWith("sent_");
}

export function findOldestAnchorEvent(
  events: readonly CapturedEvent[],
  jid: string,
): CapturedEvent | null {
  const norm = normalizeJid(jid);
  if (!norm) return null;
  for (const ev of events) {
    if (normalizeJid(ev.contactJid) === norm && !isSyntheticEventId(ev.id)) {
      return ev;
    }
  }
  return null;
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
  const media = parseEventMediaMetadata(ownProp(raw, "media"));
  const chatRemoteJid = parseOptionalChatRemoteJid(
    ownProp(raw, "chatRemoteJid"),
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
    ...(media ? { media } : {}),
    ...(chatRemoteJid ? { chatRemoteJid } : {}),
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
  kept.sort(compareCapturedEvents);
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
