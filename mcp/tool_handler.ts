import { loadAllowlist } from "../shared/allowlist_read.ts";
import { appendAudit } from "../shared/audit_store.ts";
import { isPlainObject, ownProp } from "../shared/json.ts";
import {
  evaluateGetMedia,
  evaluatePullEvents,
  evaluateSendMessage,
} from "../shared/policy_eval.ts";
import { callBridge } from "./bridge_client.ts";

function extractAuditTarget(
  args: Record<string, unknown>,
  keys: readonly string[],
): string | string[] | null {
  for (const key of keys) {
    const val = ownProp(args, key);
    if (typeof val === "string" && val.length > 0) return val;
    if (Array.isArray(val) && val.length > 0)
      return val.map((item) => String(item));
  }
  return null;
}

async function handleStatus(
  args: Record<string, unknown>,
  overrideDataDir?: string,
): Promise<Record<string, unknown>> {
  if (Object.keys(args).length > 0) {
    return {
      ok: false,
      code: "INVALID_ARGS",
      error: "whatsapp_status accepts no arguments.",
    };
  }
  const bridgeResp = await callBridge(
    "GET",
    "/bridge/status",
    null,
    overrideDataDir,
  );
  if (bridgeResp.ok !== true) {
    const loaded = loadAllowlist(overrideDataDir);
    return {
      ok: false,
      sidecarRunning: false,
      error: bridgeResp.error,
      selectedContactsCount: loaded.ok ? loaded.policy.contacts.length : 0,
    };
  }
  return { sidecarRunning: true, ...bridgeResp };
}

function handleListContacts(
  args: Record<string, unknown>,
  overrideDataDir?: string,
): Record<string, unknown> {
  if (Object.keys(args).length > 0) {
    return {
      ok: false,
      code: "INVALID_ARGS",
      error: "whatsapp_list_contacts accepts no arguments.",
    };
  }
  const loaded = loadAllowlist(overrideDataDir);
  if (!loaded.ok) {
    return { ok: false, code: "POLICY_ERROR", error: loaded.error };
  }
  return {
    ok: true,
    mode: loaded.policy.mode,
    groupsBlocked: true,
    updatedAt: loaded.policy.updatedAt,
    contacts: loaded.policy.contacts.map((contact) => ({
      jid: contact.jid,
      phone: contact.phone,
      label: contact.label,
      allowPull: contact.allowPull,
      allowSend: contact.allowSend,
    })),
  };
}

async function handlePullEvents(
  args: Record<string, unknown>,
  overrideDataDir?: string,
): Promise<Record<string, unknown>> {
  const loaded = loadAllowlist(overrideDataDir);
  if (!loaded.ok) {
    appendAudit(
      {
        source: "mcp",
        action: "whatsapp_pull_events",
        decision: "deny",
        reason: loaded.error,
      },
      overrideDataDir,
    );
    return { ok: false, code: "POLICY_ERROR", error: loaded.error };
  }
  const verdict = evaluatePullEvents(loaded.policy, args);
  if (!verdict.allowed) {
    appendAudit(
      {
        source: "mcp",
        action: "whatsapp_pull_events",
        decision: "deny",
        code: verdict.code,
        target: extractAuditTarget(args, ["contact", "contacts"]),
        reason: verdict.reason,
      },
      overrideDataDir,
    );
    return { ok: false, code: verdict.code, error: verdict.reason };
  }
  const since = ownProp(args, "since");
  const before = ownProp(args, "before");
  const direction = ownProp(args, "direction");
  const type = ownProp(args, "type");
  const query = ownProp(args, "query");
  const limit = ownProp(args, "limit");
  return callBridge(
    "POST",
    "/bridge/events",
    {
      contacts: verdict.contacts.map((contact) => contact.jid),
      ...(since !== undefined ? { since } : {}),
      ...(before !== undefined ? { before } : {}),
      ...(direction !== undefined ? { direction } : {}),
      ...(type !== undefined ? { type } : {}),
      ...(query !== undefined ? { query } : {}),
      ...(limit !== undefined ? { limit } : {}),
    },
    overrideDataDir,
  );
}

async function handleGetMedia(
  args: Record<string, unknown>,
  overrideDataDir?: string,
): Promise<Record<string, unknown>> {
  const loaded = loadAllowlist(overrideDataDir);
  if (!loaded.ok) {
    appendAudit(
      {
        source: "mcp",
        action: "whatsapp_get_media",
        decision: "deny",
        reason: loaded.error,
      },
      overrideDataDir,
    );
    return { ok: false, code: "POLICY_ERROR", error: loaded.error };
  }
  const verdict = evaluateGetMedia(loaded.policy, args);
  if (!verdict.allowed) {
    appendAudit(
      {
        source: "mcp",
        action: "whatsapp_get_media",
        decision: "deny",
        code: verdict.code,
        target: extractAuditTarget(args, ["eventId"]),
        reason: verdict.reason,
      },
      overrideDataDir,
    );
    return { ok: false, code: verdict.code, error: verdict.reason };
  }
  return callBridge(
    "POST",
    "/bridge/media",
    { eventId: verdict.eventId },
    overrideDataDir,
  );
}

async function handleSendMessage(
  args: Record<string, unknown>,
  overrideDataDir?: string,
): Promise<Record<string, unknown>> {
  const loaded = loadAllowlist(overrideDataDir);
  if (!loaded.ok) {
    appendAudit(
      {
        source: "mcp",
        action: "whatsapp_send_message",
        decision: "deny",
        reason: loaded.error,
      },
      overrideDataDir,
    );
    return { ok: false, code: "POLICY_ERROR", error: loaded.error };
  }
  const verdict = evaluateSendMessage(loaded.policy, args);
  if (!verdict.allowed) {
    appendAudit(
      {
        source: "mcp",
        action: "whatsapp_send_message",
        decision: "deny",
        code: verdict.code,
        target: extractAuditTarget(args, ["contact", "to", "jid"]),
        reason: verdict.reason,
      },
      overrideDataDir,
    );
    return { ok: false, code: verdict.code, error: verdict.reason };
  }
  return callBridge(
    "POST",
    "/bridge/send",
    {
      contact: verdict.contact.jid,
      message: verdict.message,
    },
    overrideDataDir,
  );
}

export async function handleToolCall(
  name: unknown,
  args: unknown = {},
  overrideDataDir?: string,
): Promise<Record<string, unknown>> {
  if (!isPlainObject(args)) {
    return {
      ok: false,
      code: "INVALID_ARGS",
      error: "Tool arguments must be a JSON object.",
    };
  }
  if (name === "whatsapp_status") {
    return handleStatus(args, overrideDataDir);
  }
  if (name === "whatsapp_list_contacts") {
    return handleListContacts(args, overrideDataDir);
  }
  if (name === "whatsapp_pull_events") {
    return handlePullEvents(args, overrideDataDir);
  }
  if (name === "whatsapp_get_media") {
    return handleGetMedia(args, overrideDataDir);
  }
  if (name === "whatsapp_send_message") {
    return handleSendMessage(args, overrideDataDir);
  }
  return {
    ok: false,
    code: "UNKNOWN_TOOL",
    error: `Unknown tool "${String(name)}".`,
  };
}
