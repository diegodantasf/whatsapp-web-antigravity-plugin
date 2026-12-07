import { loadAllowlist } from "../../../shared/allowlist_read.ts";
import { appendAudit } from "../../../shared/audit_store.ts";
import {
  pathExists,
  readAllJsonLines,
  readJsonLinesTail,
} from "../../../shared/fs_read.ts";
import {
  appendLineStrict,
  atomicWriteText,
  rewriteJsonLinesAtomic,
} from "../../../shared/fs_write.ts";
import { isIndividualJid, normalizeJid } from "../../../shared/jid.ts";
import {
  DEFAULT_EVENT_TTL_MS,
  type AuditRecordInput,
  type CapturedEvent,
  type PluginPaths,
} from "../../../shared/types.ts";
import type { PruneExpiredEventsOptions } from "../contracts/engine_types.ts";
import { filterValidEvents, isFreshAuditEntry } from "../domain/event_codec.ts";
import type { AtRestCipher, UnwrapOutcome } from "./dpapi_key_store.ts";

const MAX_IN_MEMORY_EVENTS = 1000;
const MAX_AUDIT_RETURN = 100;
const DAY_MS = 24 * 60 * 60 * 1000;

export interface EventStoreDeps {
  paths: PluginPaths;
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
  appendEvent(event: CapturedEvent): void;
  clearAllWithAudit(): { ok: true };
  clearAllBestEffort(): boolean;
  getAllEvents(): readonly CapturedEvent[];
  getCount(): number;
  readRecentAudit(maxLines?: number): unknown[];
  recordAudit(entry: AuditRecordInput): boolean;
}

interface EventStoreState {
  readonly paths: PluginPaths;
  readonly overrideDataDir: string | undefined;
  readonly eventTtlMs: number;
  readonly eventTtlDays: number;
  readonly nowFn: () => number;
  readonly cipher: AtRestCipher | undefined;
  readonly onPruneDiscovered: ((nowMs: number) => void) | undefined;
  events: CapturedEvent[];
  readonly eventIds: Set<string>;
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

function encodeEventsForDisk(
  cipher: AtRestCipher | undefined,
  events: readonly CapturedEvent[],
): readonly unknown[] {
  return cipher ? events.map((ev) => cipher.encryptEvent(ev)) : events;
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

function replaceMemoryEvents(
  state: EventStoreState,
  nextEvents: CapturedEvent[],
): void {
  state.events = nextEvents;
  state.eventIds.clear();
  for (const ev of nextEvents) state.eventIds.add(ev.id);
}

function readDiskEventsDecoded(state: EventStoreState): {
  totalLines: number;
  items: unknown[];
  migratedPlaintext: boolean;
} {
  const disk = readAllJsonLines(state.paths.eventsPath);
  const { cipher } = state;
  const decoded = decodeWith(
    disk.items,
    cipher ? (raw) => cipher.decryptEventOrLegacy(raw) : null,
  );
  return {
    totalLines: disk.totalLines,
    items: decoded.items,
    migratedPlaintext: decoded.migratedPlaintext,
  };
}

function syncDiskAndMemoryImpl(
  state: EventStoreState,
  opts: SyncEventsOptions = {},
): number {
  const nowMs = state.nowFn();
  const pullAllowedPns = opts.enforceAllowlist
    ? getCurrentPullAllowedPnSet(state.overrideDataDir)
    : null;

  let sourceItems: readonly unknown[] = state.events;
  let totalDiskLines = state.events.length;
  let migratedPlaintext = false;
  if (opts.checkDisk && pathExists(state.paths.eventsPath)) {
    const disk = readDiskEventsDecoded(state);
    totalDiskLines = disk.totalLines;
    sourceItems = disk.items;
    migratedPlaintext = disk.migratedPlaintext;
  }

  const kept = filterValidEvents(
    sourceItems,
    nowMs,
    state.eventTtlMs,
    pullAllowedPns,
    null,
  );
  const trimmed =
    kept.length > MAX_IN_MEMORY_EVENTS
      ? kept.slice(-MAX_IN_MEMORY_EVENTS)
      : kept;
  const removed = totalDiskLines - trimmed.length;
  const mustRewriteDisk =
    removed > 0 ||
    migratedPlaintext ||
    trimmed.length !== state.events.length ||
    kept.length > MAX_IN_MEMORY_EVENTS;

  replaceMemoryEvents(state, trimmed);
  if (
    mustRewriteDisk &&
    (pathExists(state.paths.eventsPath) || state.events.length > 0)
  ) {
    rewriteJsonLinesBestEffort(
      state.paths.eventsPath,
      encodeEventsForDisk(state.cipher, state.events),
    );
  }
  if (state.onPruneDiscovered) state.onPruneDiscovered(nowMs);
  if (opts.pruneAudit) pruneExpiredAudit(state, nowMs);
  return Math.max(0, removed);
}

function purgeContactImpl(state: EventStoreState, jid: string): number {
  const normJid = normalizeJid(jid);
  if (!normJid) return 0;
  const before = state.events.length;
  const hasDisk = pathExists(state.paths.eventsPath);
  const disk = hasDisk
    ? readDiskEventsDecoded(state)
    : {
        totalLines: state.events.length,
        items: state.events as readonly unknown[],
        migratedPlaintext: false,
      };
  const kept = filterValidEvents(
    disk.items,
    state.nowFn(),
    state.eventTtlMs,
    null,
    normJid,
  );
  const trimmed = kept.slice(-MAX_IN_MEMORY_EVENTS);
  replaceMemoryEvents(state, trimmed);
  if (
    hasDisk &&
    (trimmed.length !== disk.totalLines || disk.migratedPlaintext)
  ) {
    rewriteJsonLinesBestEffort(
      state.paths.eventsPath,
      encodeEventsForDisk(state.cipher, state.events),
    );
  }
  return Math.max(0, before - state.events.length);
}

function appendEventImpl(state: EventStoreState, event: CapturedEvent): void {
  state.eventIds.add(event.id);
  state.events.push(event);
  if (state.events.length > MAX_IN_MEMORY_EVENTS) {
    const dropped = state.events.shift();
    if (dropped) state.eventIds.delete(dropped.id);
    rewriteJsonLinesAtomic(
      state.paths.eventsPath,
      encodeEventsForDisk(state.cipher, state.events),
    );
    return;
  }
  const diskRecord = state.cipher ? state.cipher.encryptEvent(event) : event;
  appendLineStrict(state.paths.eventsPath, `${JSON.stringify(diskRecord)}\n`);
}

function clearAllBestEffortImpl(state: EventStoreState): boolean {
  state.events = [];
  state.eventIds.clear();
  try {
    atomicWriteText(state.paths.eventsPath, "");
    return true;
  } catch {
    return false;
  }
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
    overrideDataDir: deps.overrideDataDir,
    eventTtlMs,
    eventTtlDays,
    nowFn: deps.nowFn,
    cipher: deps.cipher,
    onPruneDiscovered: deps.onPruneDiscovered,
    events: [],
    eventIds: new Set<string>(),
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
    purgeContact: (jid) => purgeContactImpl(state, jid),
    hasId: (id) => state.eventIds.has(id),
    hasActiveEventsForContact: (jid) => {
      const norm = normalizeJid(jid);
      return state.events.some((ev) => normalizeJid(ev.contactJid) === norm);
    },
    appendEvent: (event) => appendEventImpl(state, event),
    clearAllWithAudit: () => {
      state.events = [];
      state.eventIds.clear();
      atomicWriteText(state.paths.eventsPath, "");
      appendAudit(
        { source: "ui", action: "events_cleared", decision: "cleared" },
        state.overrideDataDir,
      );
      return { ok: true };
    },
    clearAllBestEffort: () => clearAllBestEffortImpl(state),
    getAllEvents: () => state.events,
    getCount: () => state.events.length,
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
