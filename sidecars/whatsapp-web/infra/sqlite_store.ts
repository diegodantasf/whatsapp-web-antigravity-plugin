import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { readBinaryFileOrNull } from "../../../shared/fs_read.ts";
import { atomicWriteBinary } from "../../../shared/fs_write.ts";
import { normalizeJid } from "../../../shared/jid.ts";
import { isPlainObject, ownProp } from "../../../shared/json.ts";
import { isTimestampExpired } from "../../../shared/ttl.ts";
import type {
  CapturedEvent,
  DiscoveredContact,
} from "../../../shared/types.ts";
import {
  bindEventParams,
  buildEventQuerySql,
  rowToCapturedEvent,
  rowToDiscoveredContact,
  SQLITE_SCHEMA_SQL,
  UPSERT_DISCOVERED_SQL,
  UPSERT_EVENT_SQL,
  type SqliteEventQuery,
} from "../domain/sqlite_schema.ts";
import type { AtRestCipher } from "./dpapi_key_store.ts";

export interface EncryptedSqliteStoreOptions {
  readonly dbPath: string;
  readonly cipher?: AtRestCipher;
  readonly maxEvents?: number;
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

const DEFAULT_MAX_EVENTS = 1000;

interface SqliteStoreState {
  readonly dbPath: string;
  readonly cipher: AtRestCipher | undefined;
  readonly maxEvents: number;
  db: DatabaseSync;
  closed: boolean;
}

function openInitializedDb(initialBytes: Uint8Array | null): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  if (initialBytes && initialBytes.length > 0) {
    try {
      db.deserialize(initialBytes);
    } catch {
      db.close();
      const fresh = new DatabaseSync(":memory:");
      fresh.exec(SQLITE_SCHEMA_SQL);
      return fresh;
    }
  }
  db.exec(SQLITE_SCHEMA_SQL);
  return db;
}

function loadInitialDbBytes(
  dbPath: string,
  cipher: AtRestCipher | undefined,
): Uint8Array | null {
  const raw = readBinaryFileOrNull(dbPath);
  if (!raw || raw.length === 0) return null;
  return cipher ? cipher.decryptDbBytes(raw) : raw;
}

function safeRollback(db: DatabaseSync): boolean {
  try {
    db.exec("ROLLBACK");
    return true;
  } catch {
    return false;
  }
}

function runTransaction(db: DatabaseSync, fn: () => void): void {
  db.exec("BEGIN IMMEDIATE");
  try {
    fn();
    db.exec("COMMIT");
  } catch (err) {
    safeRollback(db);
    throw err;
  }
}

function persistDb(state: SqliteStoreState): boolean {
  if (state.closed) return false;
  try {
    const raw = state.db.serialize();
    const out = state.cipher ? state.cipher.encryptDbBytes(raw) : raw;
    atomicWriteBinary(state.dbPath, out);
    return true;
  } catch {
    return false;
  }
}

function trimEventsOverflow(db: DatabaseSync, maxEvents: number): number {
  const res = db
    .prepare(
      `DELETE FROM events WHERE rowid NOT IN (
         SELECT rowid FROM events ORDER BY unix_ts DESC, rowid DESC LIMIT ?
       )`,
    )
    .run(maxEvents);
  return Number(res.changes ?? 0);
}

function upsertEventsBatchImpl(
  state: SqliteStoreState,
  events: readonly CapturedEvent[],
): void {
  if (events.length === 0) return;
  runTransaction(state.db, () => {
    const stmt = state.db.prepare(UPSERT_EVENT_SQL);
    for (const ev of events) stmt.run(...bindEventParams(ev));
    trimEventsOverflow(state.db, state.maxEvents);
  });
  persistDb(state);
}

function queryEventsImpl(
  state: SqliteStoreState,
  opts: SqliteEventQuery = {},
): CapturedEvent[] {
  const built = buildEventQuerySql(opts);
  if (!built) return [];
  const rows = state.db.prepare(built.sql).all(...built.params);
  const events: CapturedEvent[] = [];
  for (const row of rows) {
    const ev = rowToCapturedEvent(row);
    if (!ev) continue;
    if (
      typeof opts.sinceMs === "number" &&
      Number.isFinite(opts.sinceMs) &&
      Date.parse(ev.timestamp) < opts.sinceMs
    ) {
      continue;
    }
    events.push(ev);
  }
  return opts.order === "desc" ? events : events.reverse();
}

function pruneEventsImpl(
  state: SqliteStoreState,
  opts: PruneSqliteEventsOptions,
): number {
  const rows = state.db
    .prepare("SELECT id, timestamp, contact_jid FROM events")
    .all();
  const idsToDelete: string[] = [];
  for (const row of rows) {
    if (!isPlainObject(row)) continue;
    const id = ownProp(row, "id");
    const ts = ownProp(row, "timestamp");
    const jid = ownProp(row, "contact_jid");
    if (typeof id !== "string") continue;
    const expired =
      typeof ts !== "string" ||
      isTimestampExpired(Date.parse(ts), opts.nowMs, opts.eventTtlMs);
    const disallowed =
      opts.allowedJids !== undefined &&
      opts.allowedJids !== null &&
      (typeof jid !== "string" || !opts.allowedJids.has(normalizeJid(jid)));
    if (expired || disallowed) idsToDelete.push(id);
  }
  let removed = 0;
  runTransaction(state.db, () => {
    const delStmt = state.db.prepare("DELETE FROM events WHERE id = ?");
    for (const id of idsToDelete) {
      removed += Number(delStmt.run(id).changes ?? 0);
    }
    removed += trimEventsOverflow(state.db, opts.maxEvents ?? state.maxEvents);
  });
  if (removed > 0) persistDb(state);
  return removed;
}

function purgeContactEventsImpl(state: SqliteStoreState, jid: string): number {
  const norm = normalizeJid(jid);
  if (!norm) return 0;
  const res = state.db
    .prepare("DELETE FROM events WHERE contact_jid = ?")
    .run(norm);
  const removed = Number(res.changes ?? 0);
  if (removed > 0) persistDb(state);
  return removed;
}

function replaceDiscoveredImpl(
  state: SqliteStoreState,
  contacts: readonly DiscoveredContact[],
): void {
  runTransaction(state.db, () => {
    state.db.exec("DELETE FROM discovered_contacts");
    const stmt = state.db.prepare(UPSERT_DISCOVERED_SQL);
    for (const c of contacts) {
      stmt.run(c.jid, c.phone, c.lid ?? null, c.name, c.pushName, c.lastSeenAt);
    }
  });
  persistDb(state);
}

function listDiscoveredImpl(state: SqliteStoreState): DiscoveredContact[] {
  const rows = state.db
    .prepare("SELECT * FROM discovered_contacts ORDER BY last_seen_at DESC")
    .all();
  const out: DiscoveredContact[] = [];
  for (const row of rows) {
    const contact = rowToDiscoveredContact(row);
    if (contact) out.push(contact);
  }
  return out;
}

function pruneDiscoveredImpl(
  state: SqliteStoreState,
  nowMs: number,
  eventTtlMs: number,
): number {
  const rows = state.db
    .prepare("SELECT jid, last_seen_at FROM discovered_contacts")
    .all();
  const expiredJids: string[] = [];
  for (const row of rows) {
    if (!isPlainObject(row)) continue;
    const jid = ownProp(row, "jid");
    const lastSeen = ownProp(row, "last_seen_at");
    if (typeof jid !== "string") continue;
    if (
      typeof lastSeen !== "string" ||
      isTimestampExpired(Date.parse(lastSeen), nowMs, eventTtlMs)
    ) {
      expiredJids.push(jid);
    }
  }
  if (expiredJids.length === 0) return 0;
  let removed = 0;
  runTransaction(state.db, () => {
    const stmt = state.db.prepare(
      "DELETE FROM discovered_contacts WHERE jid = ?",
    );
    for (const jid of expiredJids) {
      removed += Number(stmt.run(jid).changes ?? 0);
    }
  });
  if (removed > 0) persistDb(state);
  return removed;
}

function readCount(
  db: DatabaseSync,
  sql: string,
  ...p: SQLInputValue[]
): number {
  const row = db.prepare(sql).get(...p);
  if (!isPlainObject(row)) return 0;
  const count = ownProp(row, "c");
  return typeof count === "number" ? count : 0;
}

export function createEncryptedSqliteStore(
  options: EncryptedSqliteStoreOptions,
): EncryptedSqliteStore {
  const initialBytes = loadInitialDbBytes(options.dbPath, options.cipher);
  const state: SqliteStoreState = {
    dbPath: options.dbPath,
    cipher: options.cipher,
    maxEvents: options.maxEvents ?? DEFAULT_MAX_EVENTS,
    db: openInitializedDb(initialBytes),
    closed: false,
  };

  return {
    upsertEvent: (event) => upsertEventsBatchImpl(state, [event]),
    upsertEventsBatch: (events) => upsertEventsBatchImpl(state, events),
    hasEventId: (id) =>
      readCount(
        state.db,
        "SELECT 1 AS c FROM events WHERE id = ? LIMIT 1",
        id,
      ) > 0,
    hasEventsForContact: (jid) =>
      readCount(
        state.db,
        "SELECT 1 AS c FROM events WHERE contact_jid = ? LIMIT 1",
        normalizeJid(jid),
      ) > 0,
    getEventCount: () =>
      readCount(state.db, "SELECT COUNT(*) AS c FROM events"),
    queryEvents: (opts) => queryEventsImpl(state, opts),
    pruneEvents: (opts) => pruneEventsImpl(state, opts),
    purgeContactEvents: (jid) => purgeContactEventsImpl(state, jid),
    clearEvents: () => {
      state.db.exec("DELETE FROM events");
      persistDb(state);
    },
    replaceDiscovered: (contacts) => replaceDiscoveredImpl(state, contacts),
    listDiscovered: () => listDiscoveredImpl(state),
    pruneDiscovered: (nowMs, eventTtlMs) =>
      pruneDiscoveredImpl(state, nowMs, eventTtlMs),
    clearDiscovered: () => {
      state.db.exec("DELETE FROM discovered_contacts");
      persistDb(state);
    },
    persist: () => persistDb(state),
    resetEncryptedDb: () => {
      if (state.closed) return false;
      state.db.close();
      state.db = openInitializedDb(null);
      return persistDb(state);
    },
    close: () => {
      if (state.closed) return;
      state.closed = true;
      state.db.close();
    },
  };
}
