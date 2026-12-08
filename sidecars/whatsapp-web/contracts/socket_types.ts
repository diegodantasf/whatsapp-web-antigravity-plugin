import type {
  CanonicalIndividualJid,
  PublicConnectionStatus,
  ValidatedOutgoingText,
} from "../../../shared/types.ts";

export interface AccountMeInfo {
  jid: string;
  phone: string;
  name: string;
}

export interface SendMessageSocketResponse {
  key?: { id?: string | null };
}

export interface HistoryAnchorKey {
  readonly id: string;
  readonly remoteJid: string;
  readonly fromMe: boolean;
}

export interface SocketUserInfo {
  id?: string | null;
  name?: string | null;
  lid?: string | null;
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
  downloadMedia?: () => Promise<Uint8Array | null>;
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
  messages?: readonly BaileysIncomingMessage[];
  syncType?: number | null;
  progress?: number | null;
  isLatest?: boolean;
  peerDataRequestSessionId?: string | null;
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
  fetchMessageHistory(
    count: number,
    oldestMsgKey: HistoryAnchorKey,
    oldestMsgTimestampSec: number,
  ): Promise<string>;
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
    handler: (payload: MessagingHistorySetEvent) => void | Promise<void>,
  ): void;
  onMessagesUpsert(
    handler: (payload: MessagesUpsertEvent) => void | Promise<void>,
  ): void;
}

export interface DisconnectResult {
  ok: true;
  status: PublicConnectionStatus;
}

export interface IngestMessageOptions {
  source?: string;
}

export interface RecordLidMappingOptions {
  persistAllowlist?: boolean;
  authoritative?: boolean;
}
