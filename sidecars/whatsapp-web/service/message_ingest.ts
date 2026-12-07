import { randomBytes } from "node:crypto";
import {
  CONTACT_LIFECYCLE_FSM,
  deriveContactLifecycleState,
  type ContactLifecycleState,
} from "../../../shared/contact_lifecycle_fsm.ts";
import { stepFsm } from "../../../shared/fsm_core.ts";
import { sanitizeLabel } from "../../../shared/jid.ts";
import { matchIncomingContact } from "../../../shared/contact_match.ts";
import {
  computeExpiresAtIso,
  isTimestampExpired,
  toSafeTimestamp,
} from "../../../shared/ttl.ts";
import type {
  CanonicalIndividualJid,
  CanonicalLidJid,
  CapturedEvent,
  ContactEntry,
  LoadAllowlistResult,
} from "../../../shared/types.ts";
import type {
  AccountMeInfo,
  BaileysIncomingMessage,
  IngestMessageOptions,
  IngestMessageResult,
} from "../contracts/engine_types.ts";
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
  hasActiveEventsForContact: (jid: string) => boolean;
  appendEvent: (event: CapturedEvent) => void;
}

function storeValidatedIncomingMessage(
  deps: MessageIngestDeps,
  waMsg: BaileysIncomingMessage,
  contact: ContactEntry,
  currentState: ContactLifecycleState,
  source: string,
): IngestMessageResult {
  const extracted = extractMessageContent(waMsg.message);
  if (extracted.type === "protocol") {
    return { ingested: false, reason: "protocol_message_ignored" };
  }

  const nowMs = deps.nowFn();
  const msgId = String(
    waMsg.key?.id || `ev_${nowMs}_${randomBytes(4).toString("hex")}`,
  );
  if (deps.hasEventId(msgId)) {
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

  const fromMe = Boolean(waMsg.key?.fromMe);
  const pushName = fromMe
    ? deps.getAccountMe()?.name || "Me"
    : sanitizeLabel(typeof waMsg.pushName === "string" ? waMsg.pushName : "") ||
      contact.label;
  const event: CapturedEvent = {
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
  };
  deps.pruneMemoryEvents();
  deps.appendEvent(event);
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
  return storeValidatedIncomingMessage(
    deps,
    waMsg,
    contact,
    state,
    options.source ?? "live",
  );
}
