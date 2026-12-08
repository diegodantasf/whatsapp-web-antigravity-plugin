import {
  isGroupOrSpecialJid,
  isIndividualJid,
  isLidJid,
  normalizeJid,
  toCanonicalIndividualJid,
  toCanonicalLidJid,
} from "../../../shared/jid.ts";
import { toSafeTimestamp } from "../../../shared/ttl.ts";
import type {
  CanonicalIndividualJid,
  CanonicalLidJid,
  CapturedEvent,
  ContactEntry,
} from "../../../shared/types.ts";
import type { BaileysIncomingMessage } from "../contracts/socket_types.ts";

export const HISTORY_SYNC_TYPE_INITIAL_BOOTSTRAP = 0;
export const HISTORY_SYNC_TYPE_RECENT = 3;
export const HISTORY_SYNC_TYPE_ON_DEMAND = 6;
export const ON_DEMAND_PAGE_SIZE = 50;

export interface HistoryCursor {
  readonly id: string;
  readonly remoteJid: string;
  readonly fromMe: boolean;
  readonly timestampSec: number;
}

export interface ContactBatchProgress {
  rawCount: number;
  ingestedCount: number;
  skippedExpiredCount: number;
  reachedTtlBoundary: boolean;
  oldestCursor: HistoryCursor | null;
}

export interface InitialAnchorPlan {
  readonly cursor: HistoryCursor;
  readonly alternateRemoteJid: string | null;
}

export function buildPullAllowlistLookup(
  contacts: readonly ContactEntry[],
  getMappedLid: (pn: CanonicalIndividualJid) => CanonicalLidJid | undefined,
): Map<string, ContactEntry> {
  const lookup = new Map<string, ContactEntry>();
  for (const contact of contacts) {
    if (!contact.allowPull || !isIndividualJid(contact.jid)) {
      continue;
    }
    lookup.set(normalizeJid(contact.jid), contact);
    if (contact.lid && isLidJid(contact.lid)) {
      lookup.set(normalizeJid(contact.lid), contact);
    }
    const mappedLid = getMappedLid(contact.jid);
    if (mappedLid) {
      lookup.set(normalizeJid(mappedLid), contact);
    }
  }
  return lookup;
}

export function matchHistoryMessageToPullContact(
  msg: BaileysIncomingMessage,
  lookup: ReadonlyMap<string, ContactEntry>,
  getMappedPn: (lid: CanonicalLidJid) => CanonicalIndividualJid | undefined,
): ContactEntry | null {
  const key = msg.key;
  if (!key || key.participant || key.participantAlt) {
    return null;
  }
  const rawList = [key.remoteJid, key.remoteJidAlt].filter(
    (v): v is string => typeof v === "string" && v.trim().length > 0,
  );
  if (rawList.length === 0) {
    return null;
  }
  for (const raw of rawList) {
    if (isGroupOrSpecialJid(raw)) {
      return null;
    }
  }
  for (const raw of rawList) {
    const pn = toCanonicalIndividualJid(raw);
    if (pn) {
      const hit = lookup.get(pn);
      if (hit) return hit;
    }
    const lid = toCanonicalLidJid(raw);
    if (lid) {
      const directHit = lookup.get(lid);
      if (directHit) return directHit;
      const mappedPn = getMappedPn(lid);
      if (mappedPn) {
        const pnHit = lookup.get(mappedPn);
        if (pnHit) return pnHit;
      }
    }
  }
  return null;
}

export function extractHistoryMessageCursor(
  msg: BaileysIncomingMessage,
  nowMs: number,
  fallbackRemoteJid: string,
): { cursor: HistoryCursor; tsMs: number } | null {
  const rawId = msg.key?.id;
  if (typeof rawId !== "string" || !rawId.trim()) {
    return null;
  }
  const ts = toSafeTimestamp(msg.messageTimestamp, nowMs, {
    requireValid: true,
  });
  if (!ts) {
    return null;
  }
  const rawRemote = msg.key?.remoteJid;
  const normRemote =
    typeof rawRemote === "string" ? normalizeJid(rawRemote) : "";
  const safeRemote =
    isIndividualJid(normRemote) || isLidJid(normRemote)
      ? normRemote
      : fallbackRemoteJid;
  return {
    tsMs: ts.ms,
    cursor: {
      id: rawId,
      remoteJid: safeRemote,
      fromMe: Boolean(msg.key?.fromMe),
      timestampSec: ts.unixTs,
    },
  };
}

export function pickOlderCursor(
  current: HistoryCursor | null,
  candidate: HistoryCursor,
): HistoryCursor {
  if (!current) return candidate;
  if (candidate.timestampSec < current.timestampSec) return candidate;
  if (
    candidate.timestampSec === current.timestampSec &&
    candidate.id < current.id
  ) {
    return candidate;
  }
  return current;
}

export function didCursorAdvanceOlder(
  prev: HistoryCursor,
  next: HistoryCursor | null,
): next is HistoryCursor {
  if (!next) return false;
  if (next.timestampSec < prev.timestampSec) return true;
  return next.timestampSec === prev.timestampSec && next.id !== prev.id;
}

export function buildInitialAnchorPlan(
  ev: CapturedEvent,
  contact: ContactEntry,
  mappedLid: CanonicalLidJid | undefined,
): InitialAnchorPlan {
  const knownLid = contact.lid ?? mappedLid ?? null;
  const preferredRemote = ev.chatRemoteJid ?? contact.jid;
  let alternateRemoteJid: string | null = null;
  if (isLidJid(preferredRemote)) {
    alternateRemoteJid = contact.jid;
  } else if (knownLid && knownLid !== preferredRemote) {
    alternateRemoteJid = knownLid;
  }
  return {
    cursor: {
      id: ev.id,
      remoteJid: preferredRemote,
      fromMe: ev.direction === "outgoing",
      timestampSec: ev.unixTs,
    },
    alternateRemoteJid,
  };
}

export function selectPullBackfillTargets(
  contacts: readonly ContactEntry[],
  targetJid: string | undefined,
): { ok: true; targets: ContactEntry[] } | { ok: false; error: string } {
  const pullAllowed = contacts.filter((c) => c.allowPull === true);
  if (!targetJid) return { ok: true, targets: pullAllowed };
  const canonical = toCanonicalIndividualJid(targetJid);
  if (!canonical) {
    return {
      ok: false,
      error: "History backfill target must be a canonical 1:1 contact JID.",
    };
  }
  const hit = pullAllowed.find((c) => c.jid === canonical);
  return hit
    ? { ok: true, targets: [hit] }
    : { ok: false, error: "Contact is not enabled for pulling events." };
}

const MEDIA_STUB_TYPES = new Set([
  "image",
  "video",
  "gif",
  "video_note",
  "audio",
  "voice_note",
  "document",
  "sticker",
]);

function isSyntheticEventId(id: string): boolean {
  return id.startsWith("ev_") || id.startsWith("sent_");
}

function isUndownloadedMediaStub(ev: CapturedEvent): boolean {
  return MEDIA_STUB_TYPES.has(ev.type) && ev.media?.hasBinary !== true;
}

export function findOldestAnchorEvent(
  events: readonly CapturedEvent[],
  jid: string,
): CapturedEvent | null {
  const norm = normalizeJid(jid);
  if (!norm) return null;
  let oldest: CapturedEvent | null = null;
  let newest: CapturedEvent | null = null;
  let newestStub: CapturedEvent | null = null;
  for (const ev of events) {
    if (normalizeJid(ev.contactJid) !== norm) continue;
    if (isUndownloadedMediaStub(ev)) newestStub = ev;
    if (isSyntheticEventId(ev.id)) continue;
    if (!oldest) oldest = ev;
    newest = ev;
  }
  if (newestStub && newest && newest.id !== newestStub.id) {
    return newest;
  }
  return oldest;
}
