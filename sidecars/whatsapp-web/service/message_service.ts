import { randomBytes } from "node:crypto";
import { loadAllowlist } from "../../../shared/allowlist_read.ts";
import {
  CONTACT_LIFECYCLE_FSM,
  deriveContactLifecycleState,
} from "../../../shared/contact_lifecycle_fsm.ts";
import { stepFsm } from "../../../shared/fsm_core.ts";
import { isGroupOrSpecialJid, isIndividualJid } from "../../../shared/jid.ts";
import {
  evaluatePullEvents,
  evaluateSendMessage,
} from "../../../shared/policy_eval.ts";
import { computeExpiresAtIso } from "../../../shared/ttl.ts";
import {
  errorMessage,
  type AuditRecordInput,
  type CanonicalIndividualJid,
  type CapturedEvent,
  type ContactEntry,
  type PublicConnectionStatus,
  type ValidatedOutgoingText,
} from "../../../shared/types.ts";
import type {
  PullEventsResult,
  SendMessageResult,
  SqliteEventQuery,
} from "../contracts/storage_types.ts";

const DEFAULT_PULL_LIMIT = 50;
const MAX_PULL_LIMIT = 200;

export interface MessageServiceDeps {
  overrideDataDir?: string;
  eventTtlMs: number;
  eventTtlDays: number;
  nowFn: () => number;
  getAccountMe: () => { name?: string } | null;
  getPublicStatus: () => PublicConnectionStatus;
  canSendNow: () => boolean;
  sendText: (
    jid: CanonicalIndividualJid,
    text: ValidatedOutgoingText,
  ) => Promise<{ key?: { id?: string | null } } | undefined>;
  syncEventsForPull: () => void;
  pruneMemoryEvents: () => void;
  hasEventId: (id: string) => boolean;
  hasActiveEventsForContact: (jid: string) => boolean;
  appendEvent: (event: CapturedEvent) => void;
  queryEvents: (opts: SqliteEventQuery) => CapturedEvent[];
  recordAudit: (entry: AuditRecordInput) => boolean;
  onAnchorAvailable?: (contactJid: CanonicalIndividualJid) => void;
}

export interface MessageService {
  pullEvents(args?: Record<string, unknown>): PullEventsResult;
  sendMessage(args?: Record<string, unknown>): Promise<SendMessageResult>;
}

function queryEventsForPull(
  queryEvents: MessageServiceDeps["queryEvents"],
  allowedJids: ReadonlySet<string>,
  args: Record<string, unknown>,
): CapturedEvent[] {
  const sinceMs =
    typeof args.since === "string" && args.since
      ? Date.parse(args.since)
      : undefined;
  const beforeMs =
    typeof args.before === "string" && args.before
      ? Date.parse(args.before)
      : undefined;
  const direction =
    args.direction === "incoming" || args.direction === "outgoing"
      ? args.direction
      : undefined;
  const query =
    typeof args.query === "string" && args.query.trim()
      ? args.query.trim()
      : undefined;
  const type =
    typeof args.type === "string" && args.type.trim()
      ? args.type.trim()
      : undefined;
  const rawLimit = Number(args.limit);
  const limit =
    Number.isFinite(rawLimit) && rawLimit > 0
      ? Math.min(Math.floor(rawLimit), MAX_PULL_LIMIT)
      : DEFAULT_PULL_LIMIT;
  return queryEvents({
    allowedJids,
    sinceMs,
    beforeMs,
    direction,
    type,
    query,
    limit,
    order: "asc",
  });
}

function extractAuditTarget(
  args: Record<string, unknown>,
  keys: readonly string[],
): string | string[] | null {
  for (const key of keys) {
    if (!Object.hasOwn(args, key)) {
      continue;
    }
    const val = args[key];
    if (typeof val === "string" && val.length > 0) {
      return val;
    }
    if (Array.isArray(val) && val.every((item) => typeof item === "string")) {
      return val;
    }
  }
  return null;
}

function pullEventsImpl(
  deps: MessageServiceDeps,
  args: Record<string, unknown> = {},
): PullEventsResult {
  deps.syncEventsForPull();
  const loaded = loadAllowlist(deps.overrideDataDir);
  if (!loaded.ok) {
    deps.recordAudit({
      source: "sidecar",
      action: "pull_events",
      decision: "deny",
      reason: loaded.error,
    });
    return {
      ok: false,
      statusCode: 403,
      code: "POLICY_ERROR",
      error: loaded.error,
    };
  }
  const verdict = evaluatePullEvents(loaded.policy, args);
  if (!verdict.allowed) {
    deps.recordAudit({
      source: "sidecar",
      action: "pull_events",
      decision: "deny",
      code: verdict.code,
      target: extractAuditTarget(args, ["contact", "contacts"]),
      reason: verdict.reason,
    });
    return {
      ok: false,
      statusCode: 403,
      code: verdict.code,
      error: verdict.reason,
    };
  }
  for (const contact of verdict.contacts) {
    const state = deriveContactLifecycleState(
      contact,
      deps.hasActiveEventsForContact(contact.jid),
    );
    if (stepFsm(CONTACT_LIFECYCLE_FSM, state, "REQUEST_PULL").rejected) {
      return {
        ok: false,
        statusCode: 403,
        code: "PULL_NOT_PERMITTED",
        error: "Pull not permitted.",
      };
    }
  }

  const result = queryEventsForPull(
    deps.queryEvents,
    new Set(verdict.contacts.map((c) => c.jid)),
    args,
  );
  deps.recordAudit({
    source: "sidecar",
    action: "pull_events",
    decision: "allow",
    target: verdict.contacts.map((c) => `${c.label} (${c.phone})`),
    count: result.length,
  });
  return {
    ok: true,
    ttlDays: deps.eventTtlDays,
    count: result.length,
    events: result,
    contacts: verdict.contacts.map((c) => ({
      jid: c.jid,
      phone: c.phone,
      label: c.label,
    })),
  };
}

async function deliverAndRecordOutgoing(
  deps: MessageServiceDeps,
  contact: ContactEntry,
  message: ValidatedOutgoingText,
): Promise<SendMessageResult> {
  let sentResp: { key?: { id?: string | null } } | undefined;
  try {
    sentResp = await deps.sendText(contact.jid, message);
  } catch (err) {
    const msg = errorMessage(err);
    deps.recordAudit({
      source: "sidecar",
      action: "send_message",
      decision: "error",
      target: `${contact.label} (${contact.phone})`,
      reason: msg,
    });
    return {
      ok: false,
      statusCode: 502,
      code: "SEND_FAILED",
      error: `WhatsApp send failed: ${msg}`,
    };
  }

  const sentNowMs = deps.nowFn();
  const sentId =
    sentResp?.key?.id || `sent_${sentNowMs}_${randomBytes(4).toString("hex")}`;
  const sentTs = new Date(sentNowMs).toISOString();

  deps.recordAudit({
    source: "sidecar",
    action: "send_message",
    decision: "sent",
    target: `${contact.label} (${contact.phone})`,
    messageId: sentId,
    messageLength: message.length,
  });
  if (contact.allowPull && !deps.hasEventId(sentId)) {
    deps.pruneMemoryEvents();
    deps.appendEvent({
      id: sentId,
      timestamp: sentTs,
      unixTs: Math.floor(sentNowMs / 1000),
      ingestedAt: sentTs,
      expiresAt: computeExpiresAtIso(sentNowMs, deps.eventTtlMs),
      contactJid: contact.jid,
      contactPhone: contact.phone,
      contactLabel: contact.label,
      direction: "outgoing",
      type: "text",
      text: message,
      pushName: deps.getAccountMe()?.name || "Me",
      source: "sent",
      chatRemoteJid: contact.jid,
    });
    if (sentResp?.key?.id) {
      deps.onAnchorAvailable?.(contact.jid);
    }
  }
  return {
    ok: true,
    messageId: sentId,
    timestamp: sentTs,
    to: { jid: contact.jid, phone: contact.phone, label: contact.label },
  };
}

async function sendMessageImpl(
  deps: MessageServiceDeps,
  args: Record<string, unknown> = {},
): Promise<SendMessageResult> {
  const loaded = loadAllowlist(deps.overrideDataDir);
  if (!loaded.ok) {
    deps.recordAudit({
      source: "sidecar",
      action: "send_message",
      decision: "deny",
      reason: loaded.error,
    });
    return {
      ok: false,
      statusCode: 403,
      code: "POLICY_ERROR",
      error: loaded.error,
    };
  }
  const verdict = evaluateSendMessage(loaded.policy, args);
  if (!verdict.allowed) {
    deps.recordAudit({
      source: "sidecar",
      action: "send_message",
      decision: "deny",
      code: verdict.code,
      target: extractAuditTarget(args, ["contact", "to", "jid"]),
      reason: verdict.reason,
    });
    return {
      ok: false,
      statusCode: 403,
      code: verdict.code,
      error: verdict.reason,
    };
  }
  if (
    !isIndividualJid(verdict.contact.jid) ||
    isGroupOrSpecialJid(verdict.contact.jid)
  ) {
    const reason = `Refused send to non-individual JID "${verdict.contact.jid}".`;
    deps.recordAudit({
      source: "sidecar",
      action: "send_message",
      decision: "deny",
      reason,
    });
    return { ok: false, statusCode: 403, code: "GROUP_BLOCKED", error: reason };
  }
  const state = deriveContactLifecycleState(
    verdict.contact,
    deps.hasActiveEventsForContact(verdict.contact.jid),
  );
  const step = stepFsm(CONTACT_LIFECYCLE_FSM, state, "REQUEST_SEND");
  if (step.rejected || !step.actions.includes("REQUIRE_FORCE_ASK_APPROVAL")) {
    return {
      ok: false,
      statusCode: 403,
      code: "SEND_NOT_PERMITTED",
      error: "Send not permitted.",
    };
  }
  if (!deps.canSendNow()) {
    return {
      ok: false,
      statusCode: 503,
      code: "NOT_CONNECTED",
      error: `WhatsApp Web is not connected (current status: ${deps.getPublicStatus()}). Open the WhatsApp Web sidecar panel to pair via QR code.`,
    };
  }
  return await deliverAndRecordOutgoing(deps, verdict.contact, verdict.message);
}

export function createMessageService(deps: MessageServiceDeps): MessageService {
  return {
    pullEvents: (args) => pullEventsImpl(deps, args),
    sendMessage: (args) => sendMessageImpl(deps, args),
  };
}
