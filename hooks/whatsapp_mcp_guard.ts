import { loadAllowlist } from "../shared/allowlist_read.ts";
import { ownProp } from "../shared/json.ts";
import {
  evaluateGetMedia,
  evaluatePullEvents,
  evaluateSendMessage,
} from "../shared/policy_eval.ts";
import type { AuditRecordInput, SendMessageVerdict } from "../shared/types.ts";
import { sanitizeDisplayText, type WhatsAppMcpCall } from "./arg_extract.ts";

type AllowedSendVerdict = Extract<SendMessageVerdict, { allowed: true }>;
type AuditPayload = Omit<AuditRecordInput, "source" | "decision">;

type WhatsAppMcpOutcome =
  | {
      readonly stage: "parse_error";
      readonly event: "WA_MCP_PARSE_ERROR";
      readonly reason: string;
      readonly audit: AuditPayload;
    }
  | {
      readonly stage: "dispatch";
      readonly dispatchEvent: "WA_TOOL_READONLY_SAFE" | "WA_TOOL_UNKNOWN";
      readonly reason?: string;
      readonly audit: AuditPayload;
    }
  | {
      readonly stage: "policy";
      readonly dispatchEvent: "WA_TOOL_PULL" | "WA_TOOL_SEND";
      readonly policyEvent:
        "ALLOWLIST_ERROR" | "POLICY_DENIED" | "POLICY_PERMITTED";
      readonly reason?: string;
      readonly audit: AuditPayload;
      readonly sendVerdict?: AllowedSendVerdict;
    };

export function formatSendApprovalPrompt(verdict: AllowedSendVerdict): string {
  const safeLabel = sanitizeDisplayText(verdict.contact.label);
  const labelNote =
    verdict.matchedBy === "label"
      ? `\n• Note: Recipient matched via mutable label "${safeLabel}" — verify canonical phone/JID above.`
      : "";
  return (
    `EXPLICIT APPROVAL REQUIRED — Send WhatsApp 1:1 message:\n` +
    `• To: ${safeLabel} (${verdict.contact.phone} / ${verdict.contact.jid})${labelNote}\n` +
    `• Length: ${verdict.message.length} chars\n` +
    `• Exact Message:\n"${verdict.message}"\n` +
    `Approve ONLY if you want this exact message sent.`
  );
}

function extractAuditTarget(
  args: Record<string, unknown>,
  keys: readonly string[],
): string | string[] | null {
  for (const key of keys) {
    const val = ownProp(args, key);
    if (typeof val === "string" && val.length > 0) {
      return val;
    }
    if (Array.isArray(val) && val.length > 0) {
      return val.map((item) => String(item));
    }
  }
  return null;
}

function evaluatePullAction(
  action: string,
  toolArgs: Record<string, unknown>,
  overrideDataDir?: string,
): WhatsAppMcpOutcome {
  const loaded = loadAllowlist(overrideDataDir);
  if (!loaded.ok) {
    return {
      stage: "policy",
      dispatchEvent: "WA_TOOL_PULL",
      policyEvent: "ALLOWLIST_ERROR",
      reason: loaded.error,
      audit: { action, reason: loaded.error },
    };
  }
  const verdict = evaluatePullEvents(loaded.policy, toolArgs);
  if (!verdict.allowed) {
    return {
      stage: "policy",
      dispatchEvent: "WA_TOOL_PULL",
      policyEvent: "POLICY_DENIED",
      reason: verdict.reason,
      audit: {
        action,
        code: verdict.code,
        target: extractAuditTarget(toolArgs, ["contact", "contacts"]),
        reason: verdict.reason,
      },
    };
  }
  return {
    stage: "policy",
    dispatchEvent: "WA_TOOL_PULL",
    policyEvent: "POLICY_PERMITTED",
    audit: {
      action,
      target: verdict.contacts.map((c) => `${c.label} (${c.phone})`),
    },
  };
}

function evaluateSendAction(
  action: string,
  toolArgs: Record<string, unknown>,
  overrideDataDir?: string,
): WhatsAppMcpOutcome {
  const loaded = loadAllowlist(overrideDataDir);
  if (!loaded.ok) {
    return {
      stage: "policy",
      dispatchEvent: "WA_TOOL_SEND",
      policyEvent: "ALLOWLIST_ERROR",
      reason: loaded.error,
      audit: { action, reason: loaded.error },
    };
  }
  const verdict = evaluateSendMessage(loaded.policy, toolArgs);
  if (!verdict.allowed) {
    return {
      stage: "policy",
      dispatchEvent: "WA_TOOL_SEND",
      policyEvent: "POLICY_DENIED",
      reason: verdict.reason,
      audit: {
        action,
        code: verdict.code,
        target: extractAuditTarget(toolArgs, ["contact", "to", "jid"]),
        reason: verdict.reason,
      },
    };
  }
  // Never persist message body text into audit.jsonl (metadata only).
  return {
    stage: "policy",
    dispatchEvent: "WA_TOOL_SEND",
    policyEvent: "POLICY_PERMITTED",
    sendVerdict: verdict,
    audit: {
      action,
      target: `${verdict.contact.label} (${verdict.contact.phone})`,
      messageLength: verdict.message.length,
    },
  };
}

function evaluateGetMediaAction(
  action: string,
  toolArgs: Record<string, unknown>,
  overrideDataDir?: string,
): WhatsAppMcpOutcome {
  const loaded = loadAllowlist(overrideDataDir);
  if (!loaded.ok) {
    return {
      stage: "policy",
      dispatchEvent: "WA_TOOL_PULL",
      policyEvent: "ALLOWLIST_ERROR",
      reason: loaded.error,
      audit: { action, reason: loaded.error },
    };
  }
  const verdict = evaluateGetMedia(loaded.policy, toolArgs);
  if (!verdict.allowed) {
    return {
      stage: "policy",
      dispatchEvent: "WA_TOOL_PULL",
      policyEvent: "POLICY_DENIED",
      reason: verdict.reason,
      audit: {
        action,
        code: verdict.code,
        target: extractAuditTarget(toolArgs, ["eventId"]),
        reason: verdict.reason,
      },
    };
  }
  return {
    stage: "policy",
    dispatchEvent: "WA_TOOL_PULL",
    policyEvent: "POLICY_PERMITTED",
    audit: { action, target: verdict.eventId },
  };
}

export function evaluateWhatsAppMcpAction(
  mcpCall: WhatsAppMcpCall,
  overrideDataDir?: string,
): WhatsAppMcpOutcome {
  if (mcpCall.parseError !== undefined) {
    return {
      stage: "parse_error",
      event: "WA_MCP_PARSE_ERROR",
      reason: mcpCall.parseError,
      audit: {
        action: mcpCall.mcpToolName || "unknown",
        reason: mcpCall.parseError,
      },
    };
  }
  const action = mcpCall.mcpToolName;
  if (action === "whatsapp_status" || action === "whatsapp_list_contacts") {
    return {
      stage: "dispatch",
      dispatchEvent: "WA_TOOL_READONLY_SAFE",
      audit: { action },
    };
  }
  if (action === "whatsapp_pull_events") {
    return evaluatePullAction(action, mcpCall.toolArgs, overrideDataDir);
  }
  if (action === "whatsapp_get_media") {
    return evaluateGetMediaAction(action, mcpCall.toolArgs, overrideDataDir);
  }
  if (action === "whatsapp_send_message") {
    return evaluateSendAction(action, mcpCall.toolArgs, overrideDataDir);
  }
  const reason = `BLOCKED: Unknown WhatsApp MCP tool "${action}" denied by fail-closed policy.`;
  return {
    stage: "dispatch",
    dispatchEvent: "WA_TOOL_UNKNOWN",
    reason,
    audit: { action, reason },
  };
}
