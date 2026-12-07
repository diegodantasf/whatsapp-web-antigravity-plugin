import { loadAllowlist } from "../../../shared/allowlist_read.ts";
import { appendAudit } from "../../../shared/audit_store.ts";
import {
  pathExists,
  readAllJsonLines,
  readJsonLinesTail,
} from "../../../shared/fs_read.ts";
import {
  removeFileIfExists,
  rewriteJsonLinesAtomic,
} from "../../../shared/fs_write.ts";
import { isIndividualJid, normalizeJid } from "../../../shared/jid.ts";
import {
  DEFAULT_EVENT_TTL_MS,
  type AuditRecordInput,
  type CapturedEvent,
  type PluginPaths,
  type StoredMediaPayload,
} from "../../../shared/types.ts";
import type { PruneExpiredEventsOptions } from "../contracts/engine_types.ts";
import type {
  EncryptedSqliteStore,
  SaveMediaBlobInput,
  SqliteEventQuery,
} from "../contracts/storage_types.ts";
import { filterValidEvents, isFreshAuditEntry } from "../domain/event_codec.ts";
import type { AtRestCipher, UnwrapOutcome } from "./dpapi_key_store.ts";

const MAX_STORED_EVENTS = 1000;
const MAX_AUDIT_RETURN = 100;
const DAY_MS = 24 * 60 * 60 * 1000;

export interface EventStoreDeps {
  paths: PluginPaths;
  sqliteStore: EncryptedSqliteStore;
  overrideDataDir?: string;
  eventTtlMs?: number;
  nowFn: () => number;
  cipher?: AtRestCipher;
  onPruneDiscovered?: (nowMs: number) => void;
}

export interface SyncEventsOptions {
  checkDisk?: boolean;
  pruneAudit?: boolean;
  enforceAllowlist?: boolean;
}

export interface EventStore {
  readonly eventTtlMs: number;
  readonly eventTtlDays: number;
  syncDiskAndMemory(opts?: SyncEventsOptions): number;
  pruneExpired(opts?: PruneExpiredEventsOptions): number;
  purgeContact(jid: string): number;
  hasId(id: string): boolean;
  hasActiveEventsForContact(jid: string): boolean;
  appendEvent(event: CapturedEvent, mediaBlob?: SaveMediaBlobInput): void;
  clearAllWithAudit(): { ok: true };
  clearAllBestEffort(): boolean;
  getAllEvents(): readonly CapturedEvent[];
  queryEvents(opts?: SqliteEventQuery): CapturedEvent[];
  getEventMedia(eventId: string): StoredMediaPayload | null;
  getCount(): number;
  readRecentAudit(maxLines?: number): unknown[];
  recordAudit(entry: AuditRecordInput): boolean;
}

interface EventStoreState {
  readonly paths: PluginPaths;
  readonly sqliteStore: EncryptedSqliteStore;
  readonly overrideDataDir: string | undefined;
  readonly eventTtlMs: number;
  readonly eventTtlDays: number;
  readonly nowFn: () => number;
  readonly cipher: AtRestCipher | undefined;
  readonly onPruneDiscovered: ((nowMs: number) => void) | undefined;
}

function getCurrentPullAllowedPnSet(
  overrideDataDir: string | undefined,
): Set<string> {
  const loaded = loadAllowlist(overrideDataDir);
  const allowed = new Set<string>();
  if (!loaded.ok) return allowed;
  for (const contact of loaded.policy.contacts) {
    if (isIndividualJid(contact.jid) && contact.allowPull === true) {
      allowed.add(normalizeJid(contact.jid));
    }
  }
  return allowed;
}

function rewriteJsonLinesBestEffort(
  filePath: string,
  items: readonly unknown[],
): boolean {
  try {
    rewriteJsonLinesAtomic(filePath, items);
    return true;
  } catch {
    return false;
  }
}

function decodeWith(
  rawItems: readonly unknown[],
  unwrap: ((raw: unknown) => UnwrapOutcome | null) | null,
): { items: unknown[]; migratedPlaintext: boolean } {
  if (!unwrap) return { items: [...rawItems], migratedPlaintext: false };
  const items: unknown[] = [];
  let migratedPlaintext = false;
  for (const raw of rawItems) {
    const dec = unwrap(raw);
    if (!dec) continue;
    if (dec.wasPlaintext) migratedPlaintext = true;
    items.push(dec.value);
  }
  return { items, migratedPlaintext };
}

function pruneExpiredAudit(state: EventStoreState, nowMs: number): number {
  if (!pathExists(state.paths.auditPath)) return 0;
  const { totalLines, items } = readAllJsonLines(state.paths.auditPath);
  const { cipher } = state;
  const decoded = decodeWith(
    items,
    cipher ? (raw) => cipher.decryptAuditOrLegacy(raw) : null,
  );
  const kept = decoded.items.filter((entry) =>
    isFreshAuditEntry(entry, nowMs, state.eventTtlMs),
  );
  const removed = totalLines - kept.length;
  if (removed > 0 || decoded.migratedPlaintext) {
    const diskRows = cipher
      ? kept.map((entry) => cipher.sealAudit(entry))
      : kept;
    rewriteJsonLinesBestEffort(state.paths.auditPath, diskRows);
  }
  return Math.max(0, removed);
}

function migrateLegacyEventsJsonl(
  state: EventStoreState,
  nowMs: number,
  pullAllowedPns: ReadonlySet<string> | null,
): number {
  if (!pathExists(state.paths.eventsPath)) return 0;
  const disk = readAllJsonLines(state.paths.eventsPath);
  const { cipher } = state;
  const decoded = decodeWith(
    disk.items,
    cipher ? (raw) => cipher.decryptEventOrLegacy(raw) : null,
  );
  const kept = filterValidEvents(
    decoded.items,
    nowMs,
    state.eventTtlMs,
    pullAllowedPns,
    null,
  );
  const trimmed =
    kept.length > MAX_STORED_EVENTS ? kept.slice(-MAX_STORED_EVENTS) : kept;
  if (trimmed.length > 0) {
    state.sqliteStore.upsertEventsBatch(trimmed);
  } else if (!pathExists(state.paths.dbPath)) {
    state.sqliteStore.persist();
  }
  removeFileIfExists(state.paths.eventsPath);
  return Math.max(0, disk.totalLines - trimmed.length);
}

function syncDiskAndMemoryImpl(
  state: EventStoreState,
  opts: SyncEventsOptions = {},
): number {
  const nowMs = state.nowFn();
  const pullAllowedPns = opts.enforceAllowlist
    ? getCurrentPullAllowedPnSet(state.overrideDataDir)
    : null;

  let removed = 0;
  if (opts.checkDisk) {
    removed += migrateLegacyEventsJsonl(state, nowMs, pullAllowedPns);
  }
  removed += state.sqliteStore.pruneEvents({
    nowMs,
    eventTtlMs: state.eventTtlMs,
    allowedJids: pullAllowedPns,
    maxEvents: MAX_STORED_EVENTS,
  });
  if (!pathExists(state.paths.dbPath)) {
    state.sqliteStore.persist();
  }
  if (state.onPruneDiscovered) state.onPruneDiscovered(nowMs);
  if (opts.pruneAudit) pruneExpiredAudit(state, nowMs);
  return removed;
}

export function createEventStore(deps: EventStoreDeps): EventStore {
  const eventTtlMs =
    typeof deps.eventTtlMs === "number" &&
    Number.isFinite(deps.eventTtlMs) &&
    deps.eventTtlMs > 0
      ? deps.eventTtlMs
      : DEFAULT_EVENT_TTL_MS;
  const eventTtlDays = Math.max(1, Math.round(eventTtlMs / DAY_MS));

  const state: EventStoreState = {
    paths: deps.paths,
    sqliteStore: deps.sqliteStore,
    overrideDataDir: deps.overrideDataDir,
    eventTtlMs,
    eventTtlDays,
    nowFn: deps.nowFn,
    cipher: deps.cipher,
    onPruneDiscovered: deps.onPruneDiscovered,
  };

  return {
    eventTtlMs,
    eventTtlDays,
    syncDiskAndMemory: (opts) => syncDiskAndMemoryImpl(state, opts),
    pruneExpired: (opts = {}) =>
      syncDiskAndMemoryImpl(state, {
        checkDisk: (opts.rewriteDisk ?? true) && (opts.checkDisk ?? true),
        pruneAudit: opts.pruneAudit ?? false,
        enforceAllowlist: false,
      }),
    purgeContact: (jid) => state.sqliteStore.purgeContactEvents(jid),
    hasId: (id) => state.sqliteStore.hasEventId(id),
    hasActiveEventsForContact: (jid) =>
      state.sqliteStore.hasEventsForContact(jid),
    appendEvent: (event, mediaBlob) =>
      state.sqliteStore.upsertEvent(event, mediaBlob),
    clearAllWithAudit: () => {
      state.sqliteStore.clearEvents();
      removeFileIfExists(state.paths.eventsPath);
      appendAudit(
        { source: "ui", action: "events_cleared", decision: "cleared" },
        state.overrideDataDir,
      );
      return { ok: true };
    },
    clearAllBestEffort: () => {
      state.sqliteStore.clearEvents();
      removeFileIfExists(state.paths.eventsPath);
      return true;
    },
    getAllEvents: () => state.sqliteStore.queryEvents({ order: "asc" }),
    queryEvents: (opts) => state.sqliteStore.queryEvents(opts),
    getEventMedia: (eventId) => state.sqliteStore.getEventMedia(eventId),
    getCount: () => state.sqliteStore.getEventCount(),
    readRecentAudit: (maxLines = MAX_AUDIT_RETURN) => {
      const rawTail = readJsonLinesTail(state.paths.auditPath, maxLines);
      const { cipher } = state;
      return decodeWith(
        rawTail,
        cipher ? (raw) => cipher.decryptAuditOrLegacy(raw) : null,
      ).items;
    },
    recordAudit: (entry) => appendAudit(entry, state.overrideDataDir),
  };
}
