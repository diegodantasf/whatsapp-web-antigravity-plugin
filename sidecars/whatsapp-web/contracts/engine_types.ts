import type {
  CanonicalIndividualJid,
  CapturedEvent,
  ContactEntry,
  DiscoveredContact,
  POLICY_MODE,
  PluginPaths,
  PublicConnectionStatus,
  ValidatedOutgoingText,
} from "../../../shared/types.ts";
import type {
  BackfillRunResult,
  BackfillSummary,
  HistorySyncBatchStats,
} from "./history_types.ts";
import type {
  AccountMeInfo,
  BaileysIncomingMessage,
  DisconnectResult,
  HistoryAnchorKey,
  IngestMessageOptions,
  MessagingHistorySetEvent,
  OnWhatsAppResultItem,
  RecordLidMappingOptions,
  SendMessageSocketResponse,
} from "./socket_types.ts";
import type {
  DpapiProtector,
  GetMediaResult,
  ListAllowedContactsResult,
  PruneExpiredEventsOptions,
  PullEventsResult,
  RemoveContactInput,
  RemoveContactResult,
  SearchEventsResult,
  SendMessageResult,
  UpsertContactInput,
  UpsertContactResult,
} from "./storage_types.ts";

export interface SidecarEngineOptions {
  dataDir?: string;
  sendFn?: (
    jid: CanonicalIndividualJid,
    text: ValidatedOutgoingText,
  ) => Promise<SendMessageSocketResponse | undefined>;
  onWhatsAppFn?: (
    ...nums: string[]
  ) => Promise<readonly OnWhatsAppResultItem[] | undefined>;
  getLidForPnFn?: (pnJid: string) => Promise<string | null | undefined>;
  fetchHistoryFn?: (
    count: number,
    oldestMsgKey: HistoryAnchorKey,
    oldestMsgTimestampSec: number,
  ) => Promise<string>;
  disableAutoReconnect?: boolean;
  disableAutoBackfill?: boolean;
  eventTtlMs?: number;
  maxEvents?: number;
  backfillPageDelayMs?: number;
  backfillPageTimeoutMs?: number;
  nowFn?: () => number;
  ownJids?: readonly string[];
  dpapiProtector?: DpapiProtector;
  downloadMediaFn?: (
    waMsg: BaileysIncomingMessage,
  ) => Promise<Uint8Array | null>;
}

export type IngestMessageResult =
  | { ingested: true; event: CapturedEvent }
  | { ingested: false; reason: string };

export interface StatusSummary {
  status: PublicConnectionStatus;
  connected: boolean;
  account: AccountMeInfo | null;
  lastError: string | null;
  policyMode: typeof POLICY_MODE;
  groupsBlocked: true;
  preDecryptionDrop: true;
  eventTtlDays: number;
  selectedContactsCount: number;
  pullEnabledCount: number;
  sendEnabledCount: number;
  bufferedEventsCount: number;
  hasQr: boolean;
  qrUpdatedAt: string | null;
  backfill?: BackfillSummary;
}

export interface UiState {
  summary: StatusSummary;
  qrDataUrl: string | null;
  allowlist: ContactEntry[];
  discoveredContacts: DiscoveredContact[];
  recentEvents: CapturedEvent[];
  recentAudit: unknown[];
}

export interface StartedBridgeInfo {
  port: number;
  token: string;
}

export interface EngineBridgeInfo {
  port: number | null;
  token: string;
}

export interface SidecarEngine {
  paths: PluginPaths;
  connect(): Promise<void>;
  disconnect(): DisconnectResult;
  logout(): Promise<{ ok: true }>;
  ingestMessage(
    waMsg: BaileysIncomingMessage | null | undefined,
    options?: IngestMessageOptions,
  ): Promise<IngestMessageResult>;
  ingestHistorySync(
    payload: MessagingHistorySetEvent,
  ): Promise<HistorySyncBatchStats>;
  backfillHistory(targetJid?: string): Promise<BackfillRunResult>;
  pullEvents(args?: Record<string, unknown>): PullEventsResult;
  getEventMedia(args?: Record<string, unknown>): GetMediaResult;
  searchEvents(query?: unknown, limit?: unknown): SearchEventsResult;
  sendMessage(args?: Record<string, unknown>): Promise<SendMessageResult>;
  pruneExpiredEvents(options?: PruneExpiredEventsOptions): number;
  purgeContactEvents(jid: string): number;
  recordLidMapping(
    pnRaw: string,
    lidRaw: string,
    options?: RecordLidMappingOptions,
  ): boolean;
  shouldIgnoreJid(rawJid: unknown): boolean;
  shouldSyncHistoryMessage(historyMsg: unknown): boolean;
  listAllowedContacts(): ListAllowedContactsResult;
  getStatusSummary(): StatusSummary;
  getUiState(): UiState;
  upsertContact(input: UpsertContactInput): Promise<UpsertContactResult>;
  removeContact(input: RemoveContactInput): RemoveContactResult;
  clearEvents(): { ok: true };
  startBridgeServer(listenPort?: number): Promise<StartedBridgeInfo>;
  close(): Promise<void>;
  getBridgeInfo(): EngineBridgeInfo;
}
