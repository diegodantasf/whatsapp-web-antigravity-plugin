import { loadAllowlist } from "../../../shared/allowlist_read.ts";
import { isIndividualJid } from "../../../shared/jid.ts";
import { evaluateGetMedia } from "../../../shared/policy_eval.ts";
import { validateSearchQuery } from "../../../shared/search_query.ts";
import type {
  AuditRecordInput,
  CapturedEvent,
  StoredMediaPayload,
} from "../../../shared/types.ts";
import type {
  GetMediaResult,
  SearchEventsResult,
  SqliteEventQuery,
} from "../contracts/storage_types.ts";

const DEFAULT_SEARCH_LIMIT = 50;
const MAX_SEARCH_LIMIT = 200;

function parseBoundedLimit(raw: unknown): number {
  const num = Number(raw);
  return Number.isFinite(num) && num > 0
    ? Math.min(Math.floor(num), MAX_SEARCH_LIMIT)
    : DEFAULT_SEARCH_LIMIT;
}

function searchAllowedEvents(
  overrideDataDir: string | undefined,
  syncEventsForPull: () => void,
  queryEvents: (opts: SqliteEventQuery) => CapturedEvent[],
  rawQuery?: unknown,
  rawLimit?: unknown,
): SearchEventsResult {
  syncEventsForPull();
  const loaded = loadAllowlist(overrideDataDir);
  if (!loaded.ok) return { ok: false, error: loaded.error };
  const pullAllowedJids = new Set(
    loaded.policy.contacts
      .filter((c) => isIndividualJid(c.jid) && c.allowPull === true)
      .map((c) => c.jid),
  );
  const limit = parseBoundedLimit(rawLimit);
  if (
    rawQuery === undefined ||
    rawQuery === null ||
    (typeof rawQuery === "string" && !rawQuery.trim())
  ) {
    const events = queryEvents({
      allowedJids: pullAllowedJids,
      limit,
      order: "desc",
    });
    return { ok: true, query: "", count: events.length, events };
  }
  const checked = validateSearchQuery(rawQuery);
  if (!checked.ok) return { ok: false, error: checked.error };
  const events = queryEvents({
    allowedJids: pullAllowedJids,
    query: checked.query,
    limit,
    order: "desc",
  });
  return { ok: true, query: checked.query, count: events.length, events };
}

export function createEventQueryHelpers(deps: {
  overrideDataDir: string | undefined;
  syncEventsForPull: () => void;
  queryEvents: (opts: SqliteEventQuery) => CapturedEvent[];
  getEventMedia: (eventId: string) => StoredMediaPayload | null;
  recordAudit: (entry: AuditRecordInput) => boolean;
}): {
  searchEvents: (rawQuery?: unknown, rawLimit?: unknown) => SearchEventsResult;
  getEventMedia: (args?: Record<string, unknown>) => GetMediaResult;
} {
  return {
    searchEvents: (rawQuery, rawLimit) =>
      searchAllowedEvents(
        deps.overrideDataDir,
        deps.syncEventsForPull,
        deps.queryEvents,
        rawQuery,
        rawLimit,
      ),
    getEventMedia: createGetMediaFn(deps),
  };
}

function createGetMediaFn(deps: {
  overrideDataDir: string | undefined;
  syncEventsForPull: () => void;
  getEventMedia: (eventId: string) => StoredMediaPayload | null;
  recordAudit: (entry: AuditRecordInput) => boolean;
}): (args?: Record<string, unknown>) => GetMediaResult {
  return (args = {}) => {
    deps.syncEventsForPull();
    const loaded = loadAllowlist(deps.overrideDataDir);
    if (!loaded.ok) {
      return {
        ok: false,
        statusCode: 403,
        code: "POLICY_ERROR",
        error: loaded.error,
      };
    }
    const verdict = evaluateGetMedia(loaded.policy, args);
    if (!verdict.allowed) {
      deps.recordAudit({
        source: "sidecar",
        action: "get_media",
        decision: "deny",
        code: verdict.code,
        reason: verdict.reason,
      });
      return {
        ok: false,
        statusCode: 403,
        code: verdict.code,
        error: verdict.reason,
      };
    }
    const media = deps.getEventMedia(verdict.eventId);
    if (!media) {
      return {
        ok: false,
        statusCode: 404,
        code: "MEDIA_NOT_FOUND",
        error: `No binary media stored for event "${verdict.eventId}".`,
      };
    }
    const owner = verdict.contacts.find((c) => c.jid === media.contactJid);
    if (!owner) {
      return {
        ok: false,
        statusCode: 403,
        code: "PULL_NOT_PERMITTED",
        error: "Media contact is not permitted for pulling.",
      };
    }
    deps.recordAudit({
      source: "sidecar",
      action: "get_media",
      decision: "allow",
      target: `${owner.label} (${owner.phone})`,
      messageId: media.eventId,
    });
    return {
      ok: true,
      eventId: media.eventId,
      contactJid: owner.jid,
      contactPhone: owner.phone,
      contactLabel: owner.label,
      mimeType: media.mimeType,
      ...(media.fileName ? { fileName: media.fileName } : {}),
      sizeBytes: media.sizeBytes,
      sha256: media.sha256,
      base64Data: Buffer.from(media.data).toString("base64"),
    };
  };
}
