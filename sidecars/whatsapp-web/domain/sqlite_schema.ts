import {
  jidToPhone,
  sanitizeLabel,
  toCanonicalIndividualJid,
  toCanonicalLidJid,
} from "../../../shared/jid.ts";
import { isPlainObject, ownProp } from "../../../shared/json.ts";
import type {
  CapturedEvent,
  DiscoveredContact,
  MessageDirection,
} from "../../../shared/types.ts";
import { buildFtsMatchQuery } from "./search_query.ts";

export interface SqliteEventQuery {
  readonly allowedJids?: ReadonlySet<string> | null;
  readonly sinceMs?: number;
  readonly direction?: MessageDirection;
  readonly query?: string;
  readonly limit?: number;
  readonly order?: "asc" | "desc";
}

export type SqlParamValue = string | number | null;

export interface BuiltEventQuery {
  readonly sql: string;
  readonly params: SqlParamValue[];
}

export const SQLITE_SCHEMA_SQL = `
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
  source TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_events_contact_ts
  ON events(contact_jid, unix_ts DESC);
CREATE INDEX IF NOT EXISTS idx_events_ts
  ON events(unix_ts DESC);
CREATE INDEX IF NOT EXISTS idx_events_expires
  ON events(expires_at);

CREATE VIRTUAL TABLE IF NOT EXISTS events_fts USING fts5(
  text,
  contact_label,
  push_name,
  content='events',
  content_rowid='rowid',
  tokenize='unicode61 remove_diacritics 2'
);

CREATE TRIGGER IF NOT EXISTS events_ai AFTER INSERT ON events BEGIN
  INSERT INTO events_fts(rowid, text, contact_label, push_name)
  VALUES (new.rowid, new.text, new.contact_label, new.push_name);
END;

CREATE TRIGGER IF NOT EXISTS events_ad AFTER DELETE ON events BEGIN
  INSERT INTO events_fts(events_fts, rowid, text, contact_label, push_name)
  VALUES ('delete', old.rowid, old.text, old.contact_label, old.push_name);
END;

CREATE TRIGGER IF NOT EXISTS events_au AFTER UPDATE ON events BEGIN
  INSERT INTO events_fts(events_fts, rowid, text, contact_label, push_name)
  VALUES ('delete', old.rowid, old.text, old.contact_label, old.push_name);
  INSERT INTO events_fts(rowid, text, contact_label, push_name)
  VALUES (new.rowid, new.text, new.contact_label, new.push_name);
END;

CREATE TABLE IF NOT EXISTS discovered_contacts (
  jid TEXT PRIMARY KEY NOT NULL,
  phone TEXT NOT NULL,
  lid TEXT,
  name TEXT NOT NULL,
  push_name TEXT NOT NULL,
  last_seen_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_discovered_last_seen
  ON discovered_contacts(last_seen_at DESC);
`;

export const UPSERT_EVENT_SQL = `
INSERT INTO events (
  id, timestamp, unix_ts, ingested_at, expires_at,
  contact_jid, contact_phone, contact_label,
  direction, type, text, push_name, source
) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
ON CONFLICT(id) DO UPDATE SET
  timestamp = excluded.timestamp,
  unix_ts = excluded.unix_ts,
  ingested_at = excluded.ingested_at,
  expires_at = excluded.expires_at,
  contact_jid = excluded.contact_jid,
  contact_phone = excluded.contact_phone,
  contact_label = excluded.contact_label,
  direction = excluded.direction,
  type = excluded.type,
  text = excluded.text,
  push_name = excluded.push_name,
  source = excluded.source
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

export function rowToCapturedEvent(row: unknown): CapturedEvent | null {
  if (!isPlainObject(row)) return null;
  const id = strCol(row, "id");
  const contactJid = toCanonicalIndividualJid(ownProp(row, "contact_jid"));
  if (!id || !contactJid) return null;
  const rawDir = strCol(row, "direction");
  const direction: MessageDirection =
    rawDir === "outgoing" ? "outgoing" : "incoming";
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

function appendFtsFilter(
  rawQuery: string | undefined,
  where: string[],
  params: SqlParamValue[],
): { ok: boolean; joinClause: string } {
  if (!rawQuery || rawQuery.trim().length === 0) {
    return { ok: true, joinClause: "" };
  }
  const matchExpr = buildFtsMatchQuery(rawQuery);
  if (!matchExpr) {
    return { ok: false, joinClause: "" };
  }
  where.push("events_fts MATCH ?");
  params.push(matchExpr);
  return {
    ok: true,
    joinClause: "JOIN events_fts ON events_fts.rowid = e.rowid",
  };
}

export function buildEventQuerySql(
  opts: SqliteEventQuery,
): BuiltEventQuery | null {
  const where: string[] = [];
  const params: SqlParamValue[] = [];
  if (!appendAllowedJidFilter(opts.allowedJids, where, params)) return null;
  const fts = appendFtsFilter(opts.query, where, params);
  if (!fts.ok) return null;

  if (typeof opts.sinceMs === "number" && Number.isFinite(opts.sinceMs)) {
    where.push("e.unix_ts >= ?");
    params.push(Math.floor(opts.sinceMs / 1000));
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

  const sql = `SELECT e.* FROM events e ${fts.joinClause} ${whereSql} ORDER BY e.unix_ts DESC, e.rowid DESC ${limitSql}`;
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
  ];
}
