export const POLICY_VERSION = 1 as const;
export const POLICY_MODE = "individual_only" as const;
export const MAX_MESSAGE_LENGTH = 4096;
export const MAX_SEARCH_QUERY_LENGTH = 200;
export const MAX_MEDIA_BYTES = 10 * 1024 * 1024;
export const MAX_TOTAL_MEDIA_BYTES = 50 * 1024 * 1024;
export const DEFAULT_EVENT_TTL_DAYS = 14;
export const DEFAULT_EVENT_TTL_MS =
  DEFAULT_EVENT_TTL_DAYS * 24 * 60 * 60 * 1000;
export const MAX_FUTURE_CLOCK_SKEW_MS = 5 * 60 * 1000;

export type CanonicalIndividualJid = string & {
  readonly __brand: "CanonicalIndividualJid";
};
export type CanonicalLidJid = string & { readonly __brand: "CanonicalLidJid" };
export type SanitizedLabel = string & { readonly __brand: "SanitizedLabel" };
export type ValidatedOutgoingText = string & {
  readonly __brand: "ValidatedOutgoingText";
};

export type MessageDirection = "incoming" | "outgoing";
export type GuardDecisionKind = "allow" | "deny" | "force_ask";
export type PublicConnectionStatus =
  "disconnected" | "connecting" | "qr" | "connected" | "logged_out" | "error";

export interface ContactEntry {
  jid: CanonicalIndividualJid;
  phone: string;
  label: string;
  allowPull: boolean;
  allowSend: boolean;
  addedAt: string;
  updatedAt: string;
  lid?: CanonicalLidJid;
}

export interface AllowlistPolicy {
  version: typeof POLICY_VERSION;
  mode: typeof POLICY_MODE;
  updatedAt: string | null;
  contacts: ContactEntry[];
}

export interface AllowlistPolicyInput {
  contacts?: readonly Record<string, unknown>[];
  updatedAt?: string | null;
}

export type LoadAllowlistResult =
  | { ok: true; exists: boolean; path: string; policy: AllowlistPolicy }
  | { ok: false; exists: true; path: string; error: string };

export interface EventMediaMetadata {
  mimeType: string;
  fileName?: string;
  fileSizeBytes?: number;
  width?: number;
  height?: number;
  durationSeconds?: number;
  pageCount?: number;
  caption?: string;
  isVoiceNote?: boolean;
  isGif?: boolean;
  isAnimated?: boolean;
  isViewOnce?: boolean;
  hasBinary: boolean;
  sha256?: string;
}

export interface StoredMediaPayload {
  eventId: string;
  contactJid: CanonicalIndividualJid;
  mimeType: string;
  fileName?: string;
  sizeBytes: number;
  sha256: string;
  data: Uint8Array;
}

export interface CapturedEvent {
  id: string;
  timestamp: string;
  unixTs: number;
  ingestedAt: string;
  expiresAt: string;
  contactJid: CanonicalIndividualJid;
  contactPhone: string;
  contactLabel: string;
  direction: MessageDirection;
  type: string;
  text: string;
  pushName: string;
  source: string;
  media?: EventMediaMetadata;
  chatRemoteJid?: string;
}

export interface DiscoveredContact {
  jid: CanonicalIndividualJid;
  phone: string;
  lid?: CanonicalLidJid;
  name: string;
  pushName: string;
  lastSeenAt: string;
}

export interface AuditRecordInput {
  source: "pre_tool_guard" | "mcp" | "sidecar" | "ui";
  action: string;
  decision: string;
  code?: string;
  target?: string | string[] | null;
  reason?: string;
  count?: number;
  messageId?: string;
  messageLength?: number;
  allowPull?: boolean;
  allowSend?: boolean;
  resolvedFrom?: string;
}

export interface AuditRecord extends AuditRecordInput {
  ts: string;
}

export interface BridgeFileInfo {
  pid: number;
  host: "127.0.0.1";
  port: number;
  token: string;
  startedAt: string;
}

export interface PluginPaths {
  pluginRoot: string;
  protectedPluginRoots: string[];
  dataDir: string;
  sidecarDataRoot: string;
  protectedSidecarRoots: string[];
  allowlistPath: string;
  bridgePath: string;
  dbPath: string;
  eventsPath: string;
  auditPath: string;
  authDir: string;
  discoveredContactsPath: string;
  storeKeyPath: string;
  auditPubKeyPath: string;
}

export interface GuardDecision {
  decision: GuardDecisionKind;
  reason?: string;
}

export type PhoneParseResult =
  | { ok: true; digits: string; phone: string; jid: CanonicalIndividualJid }
  | { ok: false; error: string };

export type BlockedTargetResult =
  { blocked: false } | { blocked: true; code: string; reason: string };

export type ResolveContactResult =
  | {
      ok: true;
      contact: ContactEntry;
      matchedBy: "jid_or_phone" | "lid" | "label";
    }
  | { ok: false; code: string; error: string };

export type PullEventsVerdict =
  | { allowed: true; contacts: ContactEntry[] }
  | { allowed: false; code: string; reason: string };

export type GetMediaVerdict =
  | { allowed: true; eventId: string; contacts: ContactEntry[] }
  | { allowed: false; code: string; reason: string };

export type SendMessageVerdict =
  | {
      allowed: true;
      requiresExplicitApproval: true;
      contact: ContactEntry;
      matchedBy: "jid_or_phone" | "lid" | "label";
      message: ValidatedOutgoingText;
    }
  | { allowed: false; code: string; reason: string };

export function assertNever(
  value: never,
  context = "Unexpected unreachable value",
): never {
  throw new Error(`${context}: ${String(value)}`);
}

export function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
