import type {
  CanonicalIndividualJid,
  CapturedEvent,
  DiscoveredContact,
  MessageDirection,
  StoredMediaPayload,
} from "../../../shared/types.ts";

export interface AccountMeInfo {
  jid: string;
  phone: string;
  name: string;
}

export interface SendMessageSocketResponse {
  key?: { id?: string | null };
}

export interface AllowedContactSummary {
  jid: CanonicalIndividualJid;
  phone: string;
  label: string;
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

export type SendMessageResult =
  | {
      ok: true;
      messageId: string;
      timestamp: string;
      to: AllowedContactSummary;
    }
  | { ok: false; statusCode: number; code: string; error: string };

export interface DpapiProtector {
  readonly scheme: string;
  protect(plain: Buffer): Buffer;
  unprotect(cipher: Buffer): Buffer;
}

export interface SqliteEventQuery {
  readonly allowedJids?: ReadonlySet<string> | null;
  readonly sinceMs?: number;
  readonly direction?: MessageDirection;
  readonly type?: string;
  readonly query?: string;
  readonly limit?: number;
  readonly order?: "asc" | "desc";
}

export interface SaveMediaBlobInput {
  readonly mimeType: string;
  readonly fileName?: string;
  readonly sha256: string;
  readonly data: Uint8Array;
}

export interface PruneSqliteEventsOptions {
  readonly nowMs: number;
  readonly eventTtlMs: number;
  readonly allowedJids?: ReadonlySet<string> | null;
  readonly maxEvents?: number;
}

export interface EncryptedSqliteStore {
  upsertEvent(event: CapturedEvent, mediaBlob?: SaveMediaBlobInput): void;
  upsertEventsBatch(events: readonly CapturedEvent[]): void;
  hasEventId(id: string): boolean;
  hasEventsForContact(jid: string): boolean;
  getEventCount(): number;
  queryEvents(opts?: SqliteEventQuery): CapturedEvent[];
  getEventMedia(eventId: string): StoredMediaPayload | null;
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

export type SearchEventsResult =
  | {
      ok: true;
      query: string;
      count: number;
      events: CapturedEvent[];
    }
  | { ok: false; error: string };

export type GetMediaResult =
  | {
      ok: true;
      eventId: string;
      contactJid: CanonicalIndividualJid;
      contactPhone: string;
      contactLabel: string;
      mimeType: string;
      fileName?: string;
      sizeBytes: number;
      sha256: string;
      base64Data: string;
    }
  | { ok: false; statusCode: number; code: string; error: string };
