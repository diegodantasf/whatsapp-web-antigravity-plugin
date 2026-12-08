import {
  isIndividualJid,
  isLidJid,
  jidToPhone,
  normalizeJid,
  sanitizeLabel,
  toCanonicalIndividualJid,
  toCanonicalLidJid,
} from "../../../shared/jid.ts";
import {
  isPlainObject,
  ownProp,
  parseJsonUnknown,
} from "../../../shared/json.ts";
import {
  buildFtsMatchQuery,
  resolveEventTypeFilterGroup,
} from "../../../shared/search_query.ts";
import type {
  CapturedEvent,
  DiscoveredContact,
  MessageDirection,
  StoredMediaPayload,
} from "../../../shared/types.ts";
import type { SqliteEventQuery } from "../contracts/storage_types.ts";
import { parseEventMediaMetadata } from "./event_codec.ts";

export type SqlParamValue = string | number | null;

export interface BuiltEventQuery {
  readonly sql: string;
  readonly params: SqlParamValue[];
}

export const SQLITE_SCHEMA_SQL = `
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS events (
  id TEXT PRIMARY KEY NOT NULL,
  timestamp TEXT NOT NULL,
  unix_ts INTEGER NOT NULL,
  ingested_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  contact_jid TEXT NOT NULL,
  contact_phone TEXT NOT NULL,
  contact_label TEXT NOT NULL,
  direction TEXT NOT NULL,
  type TEXT NOT NULL,
  text TEXT NOT NULL,
  push_name TEXT NOT NULL,
  source TEXT NOT NULL,
  media_json TEXT,
  media_file_name TEXT NOT NULL DEFAULT '',
  media_mime_type TEXT NOT NULL DEFAULT '',
  chat_remote_jid TEXT
);

CREATE INDEX IF NOT EXISTS idx_events_contact_ts ON events(contact_jid, unix_ts DESC);
CREATE INDEX IF NOT EXISTS idx_events_ts ON events(unix_ts DESC);
CREATE INDEX IF NOT EXISTS idx_events_expires ON events(expires_at);
CREATE INDEX IF NOT EXISTS idx_events_type ON events(type, unix_ts DESC);

CREATE TABLE IF NOT EXISTS event_media (
  event_id TEXT PRIMARY KEY NOT NULL REFERENCES events(id) ON DELETE CASCADE,
  mime_type TEXT NOT NULL,
  file_name TEXT,
  size_bytes INTEGER NOT NULL,
  sha256 TEXT NOT NULL,
  data BLOB NOT NULL
);

CREATE VIRTUAL TABLE IF NOT EXISTS events_fts USING fts5(
  text, contact_label, push_name, type, media_file_name, media_mime_type,
  content='events', content_rowid='rowid',
  tokenize='unicode61 remove_diacritics 2'
);

CREATE TRIGGER IF NOT EXISTS events_ai AFTER INSERT ON events BEGIN
  INSERT INTO events_fts(rowid, text, contact_label, push_name, type, media_file_name, media_mime_type)
  VALUES (new.rowid, new.text, new.contact_label, new.push_name, new.type, new.media_file_name, new.media_mime_type);
END;

CREATE TRIGGER IF NOT EXISTS events_ad AFTER DELETE ON events BEGIN
  INSERT INTO events_fts(events_fts, rowid, text, contact_label, push_name, type, media_file_name, media_mime_type)
  VALUES ('delete', old.rowid, old.text, old.contact_label, old.push_name, old.type, old.media_file_name, old.media_mime_type);
END;

CREATE TRIGGER IF NOT EXISTS events_au AFTER UPDATE ON events BEGIN
  INSERT INTO events_fts(events_fts, rowid, text, contact_label, push_name, type, media_file_name, media_mime_type)
  VALUES ('delete', old.rowid, old.text, old.contact_label, old.push_name, old.type, old.media_file_name, old.media_mime_type);
  INSERT INTO events_fts(rowid, text, contact_label, push_name, type, media_file_name, media_mime_type)
  VALUES (new.rowid, new.text, new.contact_label, new.push_name, new.type, new.media_file_name, new.media_mime_type);
END;

CREATE TABLE IF NOT EXISTS discovered_contacts (
  jid TEXT PRIMARY KEY NOT NULL, phone TEXT NOT NULL, lid TEXT,
  name TEXT NOT NULL, push_name TEXT NOT NULL, last_seen_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_discovered_last_seen ON discovered_contacts(last_seen_at DESC);
`;

export const UPSERT_EVENT_SQL = `
INSERT INTO events (
  id, timestamp, unix_ts, ingested_at, expires_at,
  contact_jid, contact_phone, contact_label,
  direction, type, text, push_name, source,
  media_json, media_file_name, media_mime_type, chat_remote_jid
) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
ON CONFLICT(id) DO UPDATE SET
  timestamp = excluded.timestamp, unix_ts = excluded.unix_ts,
  ingested_at = excluded.ingested_at, expires_at = excluded.expires_at,
  contact_jid = excluded.contact_jid, contact_phone = excluded.contact_phone,
  contact_label = excluded.contact_label, direction = excluded.direction,
  type = excluded.type, text = excluded.text, push_name = excluded.push_name,
  source = excluded.source, media_json = excluded.media_json,
  media_file_name = excluded.media_file_name,
  media_mime_type = excluded.media_mime_type,
  chat_remote_jid = COALESCE(excluded.chat_remote_jid, events.chat_remote_jid)
`;

export const UPSERT_MEDIA_SQL = `
INSERT INTO event_media (event_id, mime_type, file_name, size_bytes, sha256, data)
VALUES (?, ?, ?, ?, ?, ?)
ON CONFLICT(event_id) DO UPDATE SET
  mime_type = excluded.mime_type,
  file_name = excluded.file_name,
  size_bytes = excluded.size_bytes,
  sha256 = excluded.sha256,
  data = excluded.data
`;

export const UPSERT_DISCOVERED_SQL = `
INSERT INTO discovered_contacts (
  jid, phone, lid, name, push_name, last_seen_at
) VALUES (?, ?, ?, ?, ?, ?)
ON CONFLICT(jid) DO UPDATE SET
  phone = excluded.phone,
  lid = excluded.lid,
  name = excluded.name,
  push_name = excluded.push_name,
  last_seen_at = excluded.last_seen_at
`;

function strCol(row: Record<string, unknown>, key: string): string {
  const val = ownProp(row, key);
  return typeof val === "string" ? val : "";
}

function numCol(row: Record<string, unknown>, key: string): number {
  const val = ownProp(row, key);
  return typeof val === "number" && Number.isFinite(val) ? val : 0;
}

function parseRowChatRemote(row: Record<string, unknown>): string | undefined {
  const raw = strCol(row, "chat_remote_jid");
  if (!raw) return undefined;
  const norm = normalizeJid(raw);
  return isIndividualJid(norm) || isLidJid(norm) ? norm : undefined;
}

function parseRowMedia(row: Record<string, unknown>) {
  const raw = strCol(row, "media_json");
  if (!raw) return undefined;
  const parsed = parseJsonUnknown(raw);
  return parsed.ok ? parseEventMediaMetadata(parsed.value) : undefined;
}

export function rowToCapturedEvent(row: unknown): CapturedEvent | null {
  if (!isPlainObject(row)) return null;
  const id = strCol(row, "id");
  const contactJid = toCanonicalIndividualJid(ownProp(row, "contact_jid"));
  if (!id || !contactJid) return null;
  const direction: MessageDirection =
    strCol(row, "direction") === "outgoing" ? "outgoing" : "incoming";
  const media = parseRowMedia(row);
  const chatRemoteJid = parseRowChatRemote(row);
  return {
    id,
    timestamp: strCol(row, "timestamp"),
    unixTs: numCol(row, "unix_ts"),
    ingestedAt: strCol(row, "ingested_at"),
    expiresAt: strCol(row, "expires_at"),
    contactJid,
    contactPhone: strCol(row, "contact_phone") || jidToPhone(contactJid),
    contactLabel: sanitizeLabel(strCol(row, "contact_label")),
    direction,
    type: strCol(row, "type") || "text",
    text: strCol(row, "text"),
    pushName: sanitizeLabel(strCol(row, "push_name")),
    source: strCol(row, "source") || "live",
    ...(media ? { media } : {}),
    ...(chatRemoteJid ? { chatRemoteJid } : {}),
  };
}

export function rowToStoredMediaPayload(
  row: unknown,
): StoredMediaPayload | null {
  if (!isPlainObject(row)) return null;
  const eventId = strCol(row, "event_id");
  const contactJid = toCanonicalIndividualJid(ownProp(row, "contact_jid"));
  const mimeType = strCol(row, "mime_type");
  const rawData = ownProp(row, "data");
  if (
    !eventId ||
    !contactJid ||
    !mimeType ||
    !(rawData instanceof Uint8Array)
  ) {
    return null;
  }
  const fileName = strCol(row, "file_name") || undefined;
  return {
    eventId,
    contactJid,
    mimeType,
    ...(fileName ? { fileName } : {}),
    sizeBytes: numCol(row, "size_bytes") || rawData.byteLength,
    sha256: strCol(row, "sha256"),
    data: rawData,
  };
}

export function rowToDiscoveredContact(row: unknown): DiscoveredContact | null {
  if (!isPlainObject(row)) return null;
  const jid = toCanonicalIndividualJid(ownProp(row, "jid"));
  const lastSeenAt = strCol(row, "last_seen_at");
  if (!jid || !lastSeenAt) return null;
  const lid = toCanonicalLidJid(ownProp(row, "lid")) ?? undefined;
  return {
    jid,
    phone: strCol(row, "phone") || jidToPhone(jid),
    lid,
    name: sanitizeLabel(strCol(row, "name")),
    pushName: sanitizeLabel(strCol(row, "push_name")),
    lastSeenAt,
  };
}

function appendAllowedJidFilter(
  allowedJids: ReadonlySet<string> | null | undefined,
  where: string[],
  params: SqlParamValue[],
): boolean {
  if (allowedJids === undefined || allowedJids === null) return true;
  const jids = Array.from(allowedJids);
  if (jids.length === 0) return false;
  where.push(`e.contact_jid IN (${jids.map(() => "?").join(", ")})`);
  params.push(...jids);
  return true;
}

function appendFtsAndTypeFilters(
  opts: SqliteEventQuery,
  where: string[],
  params: SqlParamValue[],
): { ok: boolean; joinClause: string } {
  let joinClause = "";
  if (opts.query && opts.query.trim().length > 0) {
    const matchExpr = buildFtsMatchQuery(opts.query);
    if (!matchExpr) return { ok: false, joinClause: "" };
    where.push("events_fts MATCH ?");
    params.push(matchExpr);
    joinClause = "JOIN events_fts ON events_fts.rowid = e.rowid";
  }
  if (typeof opts.type === "string" && opts.type.length > 0) {
    const group = resolveEventTypeFilterGroup(opts.type);
    if (group) {
      where.push(`e.type IN (${group.map(() => "?").join(", ")})`);
      params.push(...group);
    } else {
      where.push("e.type = ?");
      params.push(opts.type);
    }
  }
  return { ok: true, joinClause };
}

export function buildEventQuerySql(
  opts: SqliteEventQuery,
): BuiltEventQuery | null {
  const where: string[] = [];
  const params: SqlParamValue[] = [];
  if (!appendAllowedJidFilter(opts.allowedJids, where, params)) return null;
  const fts = appendFtsAndTypeFilters(opts, where, params);
  if (!fts.ok) return null;

  if (typeof opts.sinceMs === "number" && Number.isFinite(opts.sinceMs)) {
    where.push("e.unix_ts >= ? AND e.timestamp >= ?");
    params.push(
      Math.floor(opts.sinceMs / 1000),
      new Date(opts.sinceMs).toISOString(),
    );
  }
  if (typeof opts.beforeMs === "number" && Number.isFinite(opts.beforeMs)) {
    where.push("e.unix_ts <= ? AND e.timestamp < ?");
    params.push(
      Math.ceil(opts.beforeMs / 1000),
      new Date(opts.beforeMs).toISOString(),
    );
  }
  if (opts.direction === "incoming" || opts.direction === "outgoing") {
    where.push("e.direction = ?");
    params.push(opts.direction);
  }
  const whereSql = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";
  const limitVal =
    typeof opts.limit === "number" &&
    Number.isFinite(opts.limit) &&
    opts.limit > 0
      ? Math.floor(opts.limit)
      : null;
  const limitSql = limitVal !== null ? "LIMIT ?" : "";
  if (limitVal !== null) params.push(limitVal);

  const sql = `SELECT e.* FROM events e ${fts.joinClause} ${whereSql} ORDER BY e.unix_ts DESC, e.timestamp DESC, e.id DESC ${limitSql}`;
  return { sql, params };
}

export function bindEventParams(ev: CapturedEvent): SqlParamValue[] {
  return [
    ev.id,
    ev.timestamp,
    ev.unixTs,
    ev.ingestedAt,
    ev.expiresAt,
    ev.contactJid,
    ev.contactPhone,
    ev.contactLabel,
    ev.direction,
    ev.type,
    ev.text,
    ev.pushName,
    ev.source,
    ev.media ? JSON.stringify(ev.media) : null,
    ev.media?.fileName ?? "",
    ev.media?.mimeType ?? "",
    ev.chatRemoteJid ?? null,
  ];
}
