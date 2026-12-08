import { isPlainObject, ownProp } from "../../../shared/json.ts";
import {
  MAX_MEDIA_BYTES,
  MAX_TOTAL_MEDIA_BYTES,
  type StoredMediaPayload,
} from "../../../shared/types.ts";
import type { SaveMediaBlobInput } from "../contracts/storage_types.ts";
import {
  rowToStoredMediaPayload,
  SQLITE_SCHEMA_SQL,
  UPSERT_MEDIA_SQL,
} from "../domain/sqlite_schema.ts";

const SQLITE_MIGRATE_V2_FTS_SQL = `
DROP TRIGGER IF EXISTS events_ai;
DROP TRIGGER IF EXISTS events_ad;
DROP TRIGGER IF EXISTS events_au;
DROP TABLE IF EXISTS events_fts;
`;

export interface SqliteStatementLike {
  all(...params: readonly (string | number | null | Uint8Array)[]): unknown[];
  get(...params: readonly (string | number | null | Uint8Array)[]): unknown;
  run(...params: readonly (string | number | null | Uint8Array)[]): {
    changes?: number | bigint;
  };
}

export interface SqliteDbLike {
  exec(sql: string): void;
  prepare(sql: string): SqliteStatementLike;
}

export function migrateSqliteSchemaV2(db: SqliteDbLike): void {
  const cols = db.prepare("PRAGMA table_info(events)").all();
  if (cols.length === 0) return;
  const colNames = new Set(
    cols
      .filter(isPlainObject)
      .map((r) => ownProp(r, "name"))
      .filter((n): n is string => typeof n === "string"),
  );
  if (!colNames.has("media_json")) {
    db.exec(
      `ALTER TABLE events ADD COLUMN media_json TEXT;
       ALTER TABLE events ADD COLUMN media_file_name TEXT NOT NULL DEFAULT '';
       ALTER TABLE events ADD COLUMN media_mime_type TEXT NOT NULL DEFAULT '';
       ${SQLITE_MIGRATE_V2_FTS_SQL}`,
    );
    db.exec(SQLITE_SCHEMA_SQL);
    db.exec("INSERT INTO events_fts(events_fts) VALUES('rebuild')");
  }
  if (!colNames.has("chat_remote_jid")) {
    db.exec("ALTER TABLE events ADD COLUMN chat_remote_jid TEXT;");
  }
}

function readTotalMediaBytes(db: SqliteDbLike): number {
  const row = db
    .prepare("SELECT COALESCE(SUM(size_bytes), 0) AS c FROM event_media")
    .get();
  if (!isPlainObject(row)) return 0;
  const c = ownProp(row, "c");
  return typeof c === "number" && Number.isFinite(c) ? c : 0;
}

function enforceTotalMediaBudget(db: SqliteDbLike): void {
  let total = readTotalMediaBytes(db);
  while (total > MAX_TOTAL_MEDIA_BYTES) {
    const oldest = db
      .prepare(
        `SELECT m.event_id, m.size_bytes FROM event_media m
         JOIN events e ON e.id = m.event_id
         ORDER BY e.unix_ts ASC, e.rowid ASC LIMIT 1`,
      )
      .get();
    if (!isPlainObject(oldest)) break;
    const evId = ownProp(oldest, "event_id");
    const sz = ownProp(oldest, "size_bytes");
    if (typeof evId !== "string") break;
    db.prepare("DELETE FROM event_media WHERE event_id = ?").run(evId);
    total -= typeof sz === "number" && sz > 0 ? sz : 1;
  }
}

export function saveEventMediaInTx(
  db: SqliteDbLike,
  eventId: string,
  mediaBlob: SaveMediaBlobInput,
): void {
  if (mediaBlob.data.byteLength > MAX_MEDIA_BYTES) return;
  db.prepare(UPSERT_MEDIA_SQL).run(
    eventId,
    mediaBlob.mimeType,
    mediaBlob.fileName ?? null,
    mediaBlob.data.byteLength,
    mediaBlob.sha256,
    mediaBlob.data,
  );
  enforceTotalMediaBudget(db);
}

export function readEventMediaFromDb(
  db: SqliteDbLike,
  eventId: string,
): StoredMediaPayload | null {
  const row = db
    .prepare(
      `SELECT m.event_id, e.contact_jid, m.mime_type, m.file_name, m.size_bytes, m.sha256, m.data
       FROM event_media m JOIN events e ON e.id = m.event_id
       WHERE m.event_id = ? LIMIT 1`,
    )
    .get(eventId);
  return rowToStoredMediaPayload(row);
}
