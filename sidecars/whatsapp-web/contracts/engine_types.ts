import type {
  AllowlistPolicy,
  CanonicalIndividualJid,
  CapturedEvent,
  ContactEntry,
  DiscoveredContact,
  MessageDirection,
  POLICY_MODE,
  PluginPaths,
  PublicConnectionStatus,
  ValidatedOutgoingText,
} from "../../../shared/types.ts";

export interface SocketUserInfo {
  id?: string | null;
  name?: string | null;
  lid?: string | null;
}

export interface AccountMeInfo {
  jid: string;
  phone: string;
  name: string;
}

export interface SendMessageSocketResponse {
  key?: { id?: string | null };
}

export interface OnWhatsAppResultItem {
  exists?: boolean;
  jid?: string;
}

export interface BaileysMessageKey {
  id?: string | null;
  remoteJid?: string | null;
  remoteJidAlt?: string | null;
  participant?: string | null;
  participantAlt?: string | null;
  fromMe?: boolean | null;
}

export interface BaileysIncomingMessage {
  key?: BaileysMessageKey | null;
  message?: Record<string, unknown> | null;
  messageStubType?: number | null;
  messageTimestamp?: number | string | { toNumber(): unknown } | null;
  pushName?: string | null;
}

export interface ConnectionUpdateEvent {
  connection?: "open" | "close" | "connecting";
  lastDisconnect?: { error?: unknown };
  qr?: string;
}

export interface LidMappingUpdateEvent {
  pn?: string;
  lid?: string;
}

export interface BaileysContactEvent {
  id?: string;
  phoneNumber?: string;
  lid?: string;
  name?: string;
  verifiedName?: string;
  notify?: string;
}

export interface MessagingHistorySetEvent {
  lidPnMappings?: readonly LidMappingUpdateEvent[];
  contacts?: readonly BaileysContactEvent[];
}

export interface MessagesUpsertEvent {
  messages?: readonly BaileysIncomingMessage[];
  type?: string;
}

export interface CreateBaileysSocketOptions {
  authDir: string;
  shouldIgnoreJid: (jid: string) => boolean;
  shouldSyncHistoryMessage: (historyMsg: unknown) => boolean;
}

export interface WhatsAppSocketPort {
  getUser(): SocketUserInfo | null;
  getCredsMe(): SocketUserInfo | null;
  saveCreds(): Promise<void>;
  sendText(
    jid: CanonicalIndividualJid,
    text: ValidatedOutgoingText,
  ): Promise<SendMessageSocketResponse | undefined>;
  queryOnWhatsApp(
    ...nums: string[]
  ): Promise<readonly OnWhatsAppResultItem[] | undefined>;
  lookupLidForPn(pnJid: string): Promise<string | null | undefined>;
  lookupPnForLid(lidJid: string): Promise<string | null | undefined>;
  logout(): Promise<void>;
  end(): void;
  removeAllListeners(): void;
  onCredsUpdate(handler: () => void | Promise<void>): void;
  onConnectionUpdate(
    handler: (update: ConnectionUpdateEvent) => void | Promise<void>,
  ): void;
  onLidMappingUpdate(handler: (mapping: LidMappingUpdateEvent) => void): void;
  onContactsUpsert(
    handler: (contacts: readonly BaileysContactEvent[]) => void,
  ): void;
  onContactsUpdate(
    handler: (contacts: readonly BaileysContactEvent[]) => void,
  ): void;
  onMessagingHistorySet(
    handler: (payload: MessagingHistorySetEvent) => void,
  ): void;
  onMessagesUpsert(
    handler: (payload: MessagesUpsertEvent) => void | Promise<void>,
  ): void;
}

export interface DpapiProtector {
  readonly scheme: string;
  protect(plain: Buffer): Buffer;
  unprotect(cipher: Buffer): Buffer;
}

export interface SqliteEventQuery {
  readonly allowedJids?: ReadonlySet<string> | null;
  readonly sinceMs?: number;
  readonly direction?: MessageDirection;
  readonly query?: string;
  readonly limit?: number;
  readonly order?: "asc" | "desc";
}

export interface PruneSqliteEventsOptions {
  readonly nowMs: number;
  readonly eventTtlMs: number;
  readonly allowedJids?: ReadonlySet<string> | null;
  readonly maxEvents?: number;
}

export interface EncryptedSqliteStore {
  upsertEvent(event: CapturedEvent): void;
  upsertEventsBatch(events: readonly CapturedEvent[]): void;
  hasEventId(id: string): boolean;
  hasEventsForContact(jid: string): boolean;
  getEventCount(): number;
  queryEvents(opts?: SqliteEventQuery): CapturedEvent[];
  pruneEvents(opts: PruneSqliteEventsOptions): number;
  purgeContactEvents(jid: string): number;
  clearEvents(): void;
  replaceDiscovered(contacts: readonly DiscoveredContact[]): void;
  listDiscovered(): DiscoveredContact[];
  pruneDiscovered(nowMs: number, eventTtlMs: number): number;
  clearDiscovered(): void;
  persist(): boolean;
  resetEncryptedDb(): boolean;
  close(): void;
}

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
  disableAutoReconnect?: boolean;
  eventTtlMs?: number;
  nowFn?: () => number;
  ownJids?: readonly string[];
  dpapiProtector?: DpapiProtector;
}

export interface DisconnectResult {
  ok: true;
  status: PublicConnectionStatus;
}

export interface IngestMessageOptions {
  source?: string;
}

export type IngestMessageResult =
  | { ingested: true; event: CapturedEvent }
  | { ingested: false; reason: string };

export interface AllowedContactSummary {
  jid: CanonicalIndividualJid;
  phone: string;
  label: string;
}

export interface PublicContactSummary extends AllowedContactSummary {
  allowPull: boolean;
  allowSend: boolean;
}

export type PullEventsResult =
  | {
      ok: true;
      ttlDays: number;
      contacts: AllowedContactSummary[];
      count: number;
      events: CapturedEvent[];
    }
  | { ok: false; statusCode: number; code: string; error: string };

export type SearchEventsResult =
  | {
      ok: true;
      query: string;
      count: number;
      events: CapturedEvent[];
    }
  | { ok: false; error: string };

export type SendMessageResult =
  | {
      ok: true;
      messageId: string;
      timestamp: string;
      to: AllowedContactSummary;
    }
  | { ok: false; statusCode: number; code: string; error: string };

export interface PruneExpiredEventsOptions {
  rewriteDisk?: boolean;
  pruneAudit?: boolean;
  checkDisk?: boolean;
}

export interface RecordLidMappingOptions {
  persistAllowlist?: boolean;
  authoritative?: boolean;
}

export type ListAllowedContactsResult =
  | {
      ok: true;
      mode: typeof POLICY_MODE;
      updatedAt: string | null;
      contacts: PublicContactSummary[];
    }
  | { ok: false; error: string };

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
}

export interface UiState {
  summary: StatusSummary;
  qrDataUrl: string | null;
  allowlist: ContactEntry[];
  discoveredContacts: DiscoveredContact[];
  recentEvents: CapturedEvent[];
  recentAudit: unknown[];
}

export interface UpsertContactInput {
  phone?: unknown;
  jid?: unknown;
  lid?: unknown;
  label?: unknown;
  allowPull?: boolean;
  allowSend?: boolean;
  resolveCanonical?: boolean;
}

export type UpsertContactResult =
  | {
      ok: true;
      contact: ContactEntry;
      policy: AllowlistPolicy;
      resolvedFrom: string | null;
      verifiedOnWhatsApp: boolean | null;
    }
  | { ok: false; error: string };

export interface RemoveContactInput {
  jid?: unknown;
  phone?: unknown;
}

export type RemoveContactResult =
  { ok: true; policy: AllowlistPolicy } | { ok: false; error: string };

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
  pullEvents(args?: Record<string, unknown>): PullEventsResult;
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
