import { createHash, randomBytes } from "node:crypto";
import {
  CONTACT_LIFECYCLE_FSM,
  deriveContactLifecycleState,
  type ContactLifecycleState,
} from "../../../shared/contact_lifecycle_fsm.ts";
import { stepFsm } from "../../../shared/fsm_core.ts";
import {
  isIndividualJid,
  isLidJid,
  normalizeJid,
  sanitizeLabel,
} from "../../../shared/jid.ts";
import { matchIncomingContact } from "../../../shared/contact_match.ts";
import {
  computeExpiresAtIso,
  isTimestampExpired,
  toSafeTimestamp,
} from "../../../shared/ttl.ts";
import {
  MAX_MEDIA_BYTES,
  type CanonicalIndividualJid,
  type CanonicalLidJid,
  type CapturedEvent,
  type ContactEntry,
  type EventMediaMetadata,
  type LoadAllowlistResult,
} from "../../../shared/types.ts";
import type { IngestMessageResult } from "../contracts/engine_types.ts";
import type {
  AccountMeInfo,
  BaileysIncomingMessage,
  IngestMessageOptions,
} from "../contracts/socket_types.ts";
import type { SaveMediaBlobInput } from "../contracts/storage_types.ts";
import { extractMessageContent } from "../domain/message_extract.ts";

export interface ResolvedMessageCandidates {
  blocked: boolean;
  reason: string | null;
  pnJid: CanonicalIndividualJid | null;
  lidJid: CanonicalLidJid | null;
  candidates: string[];
}

export interface MessageIngestDeps {
  eventTtlMs: number;
  nowFn: () => number;
  loadAllowlist: () => LoadAllowlistResult;
  getAccountMe: () => AccountMeInfo | null;
  resolveCandidatesForMessage: (
    waMsg: BaileysIncomingMessage,
  ) => Promise<ResolvedMessageCandidates>;
  recordDiscoveredContact: (input: {
    jid: CanonicalIndividualJid;
    lid?: CanonicalLidJid;
    pushName?: string;
  }) => void;
  pruneMemoryEvents: () => void;
  hasEventId: (id: string) => boolean;
  hasEventMedia?: (id: string) => boolean;
  hasActiveEventsForContact: (jid: string) => boolean;
  appendEvent: (event: CapturedEvent, mediaBlob?: SaveMediaBlobInput) => void;
  downloadMedia?: (waMsg: BaileysIncomingMessage) => Promise<Uint8Array | null>;
  onAnchorAvailable?: (contactJid: CanonicalIndividualJid) => void;
}

function resolveChatRemoteJid(
  waMsg: BaileysIncomingMessage,
): string | undefined {
  const raw = waMsg.key?.remoteJid;
  if (typeof raw !== "string" || !raw.trim()) return undefined;
  const norm = normalizeJid(raw);
  return isIndividualJid(norm) || isLidJid(norm) ? norm : undefined;
}

function buildCapturedEvent(
  deps: MessageIngestDeps,
  waMsg: BaileysIncomingMessage,
  contact: ContactEntry,
  msgId: string,
  ts: { ms: number; unixTs: number; iso: string },
  nowMs: number,
  extracted: { type: string; text: string },
  source: string,
  media: EventMediaMetadata | undefined,
): CapturedEvent {
  const fromMe = Boolean(waMsg.key?.fromMe);
  const rawPush = typeof waMsg.pushName === "string" ? waMsg.pushName : "";
  const pushName = fromMe
    ? deps.getAccountMe()?.name || "Me"
    : sanitizeLabel(rawPush) || contact.label;
  const chatRemoteJid = resolveChatRemoteJid(waMsg);
  return {
    id: msgId,
    timestamp: ts.iso,
    unixTs: ts.unixTs,
    ingestedAt: new Date(nowMs).toISOString(),
    expiresAt: computeExpiresAtIso(Math.min(ts.ms, nowMs), deps.eventTtlMs),
    contactJid: contact.jid,
    contactPhone: contact.phone,
    contactLabel: contact.label,
    direction: fromMe ? "outgoing" : "incoming",
    type: extracted.type,
    text: extracted.text,
    pushName,
    source,
    ...(media ? { media } : {}),
    ...(chatRemoteJid ? { chatRemoteJid } : {}),
  };
}

async function resolveOptionalMediaBlob(
  deps: MessageIngestDeps,
  waMsg: BaileysIncomingMessage,
  media: EventMediaMetadata | undefined,
  downloadable: boolean | undefined,
): Promise<{
  media: EventMediaMetadata | undefined;
  blob: SaveMediaBlobInput | undefined;
}> {
  if (!media || !downloadable) return { media, blob: undefined };
  if (
    media.fileSizeBytes !== undefined &&
    media.fileSizeBytes > MAX_MEDIA_BYTES
  ) {
    return { media, blob: undefined };
  }
  const dl = deps.downloadMedia ?? waMsg.downloadMedia;
  if (!dl) return { media, blob: undefined };
  let rawBytes: Uint8Array | null = null;
  try {
    rawBytes = await dl(waMsg);
  } catch {
    return { media, blob: undefined };
  }
  if (
    !rawBytes ||
    rawBytes.byteLength === 0 ||
    rawBytes.byteLength > MAX_MEDIA_BYTES
  ) {
    return { media, blob: undefined };
  }
  const sha256 = createHash("sha256").update(rawBytes).digest("hex");
  return {
    media: {
      ...media,
      fileSizeBytes: rawBytes.byteLength,
      hasBinary: true,
      sha256,
    },
    blob: {
      mimeType: media.mimeType,
      fileName: media.fileName,
      sha256,
      data: rawBytes,
    },
  };
}

function checkDuplicateOrMediaUpgrade(
  deps: MessageIngestDeps,
  msgId: string,
  downloadable: boolean | undefined,
): "new" | "upgrade" | "duplicate" {
  if (!deps.hasEventId(msgId)) return "new";
  if (
    downloadable &&
    deps.hasEventMedia !== undefined &&
    !deps.hasEventMedia(msgId)
  ) {
    return "upgrade";
  }
  return "duplicate";
}

async function storeValidatedIncomingMessage(
  deps: MessageIngestDeps,
  waMsg: BaileysIncomingMessage,
  contact: ContactEntry,
  currentState: ContactLifecycleState,
  source: string,
): Promise<IngestMessageResult> {
  const extracted = extractMessageContent(waMsg.message);
  if (extracted.type === "protocol") {
    return { ingested: false, reason: "protocol_message_ignored" };
  }

  const nowMs = deps.nowFn();
  const rawKeyId =
    typeof waMsg.key?.id === "string" && waMsg.key.id.trim()
      ? waMsg.key.id
      : null;
  const msgId = rawKeyId || `ev_${nowMs}_${randomBytes(4).toString("hex")}`;
  const dedup = checkDuplicateOrMediaUpgrade(
    deps,
    msgId,
    extracted.downloadable,
  );
  if (dedup === "duplicate") {
    return { ingested: false, reason: "duplicate" };
  }

  const ts = toSafeTimestamp(waMsg.messageTimestamp, nowMs, {
    requireValid: source === "history",
  });
  if (!ts || isTimestampExpired(ts.ms, nowMs, deps.eventTtlMs)) {
    stepFsm(
      CONTACT_LIFECYCLE_FSM,
      currentState,
      "INGEST_EXPIRED_OR_UNDECRYPTED",
    );
    return { ingested: false, reason: "expired_ttl" };
  }

  const step = stepFsm(
    CONTACT_LIFECYCLE_FSM,
    currentState,
    "INGEST_VALID_FRESH_MESSAGE",
  );
  if (step.rejected || !step.actions.includes("STORE_EVENT_WITH_14D_TTL")) {
    return { ingested: false, reason: "contact_not_allowed_for_pull" };
  }

  const { media, blob } = await resolveOptionalMediaBlob(
    deps,
    waMsg,
    extracted.media,
    extracted.downloadable,
  );
  if (dedup === "upgrade" && !blob) {
    return { ingested: false, reason: "duplicate" };
  }
  const event = buildCapturedEvent(
    deps,
    waMsg,
    contact,
    msgId,
    ts,
    nowMs,
    extracted,
    source,
    media,
  );
  deps.pruneMemoryEvents();
  deps.appendEvent(event, blob);
  if (source !== "history" && rawKeyId) {
    deps.onAnchorAvailable?.(contact.jid);
  }
  return { ingested: true, event };
}

function rejectDisallowedIncoming(
  deps: MessageIngestDeps,
  waMsg: BaileysIncomingMessage,
  resolved: ResolvedMessageCandidates,
  state: ContactLifecycleState,
): IngestMessageResult {
  if (resolved.pnJid && !waMsg.key?.fromMe) {
    deps.recordDiscoveredContact({
      jid: resolved.pnJid,
      lid: resolved.lidJid ?? undefined,
      pushName: waMsg.pushName ?? "",
    });
  }
  stepFsm(CONTACT_LIFECYCLE_FSM, state, "INGEST_VALID_FRESH_MESSAGE");
  return { ingested: false, reason: "contact_not_allowed_for_pull" };
}

export async function ingestIncomingMessage(
  deps: MessageIngestDeps,
  waMsg: BaileysIncomingMessage | null | undefined,
  options: IngestMessageOptions = {},
): Promise<IngestMessageResult> {
  if (!waMsg?.key) {
    return { ingested: false, reason: "missing_key" };
  }
  // Skip undecrypted CIPHERTEXT stubs BEFORE eventIds lookup so retried deliveries ingest cleanly.
  if (!waMsg.message || waMsg.messageStubType) {
    return { ingested: false, reason: "ciphertext_or_stub_ignored" };
  }
  const resolved = await deps.resolveCandidatesForMessage(waMsg);
  if (resolved.blocked) {
    stepFsm(CONTACT_LIFECYCLE_FSM, "UNLISTED", "TARGET_GROUP_OR_INVALID");
    return {
      ingested: false,
      reason: resolved.reason || "group_or_special_blocked",
    };
  }
  if (resolved.candidates.length === 0) {
    return { ingested: false, reason: "no_individual_jid" };
  }

  const loaded = deps.loadAllowlist();
  if (!loaded.ok) {
    return { ingested: false, reason: "allowlist_unreadable" };
  }

  const contact = matchIncomingContact(loaded.policy, resolved.candidates);
  const state = deriveContactLifecycleState(
    contact,
    contact ? deps.hasActiveEventsForContact(contact.jid) : false,
  );
  if (!contact || contact.allowPull !== true) {
    return rejectDisallowedIncoming(deps, waMsg, resolved, state);
  }
  return await storeValidatedIncomingMessage(
    deps,
    waMsg,
    contact,
    state,
    options.source ?? "live",
  );
}
