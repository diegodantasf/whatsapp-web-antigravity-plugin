import { loadAllowlist } from "../../../shared/allowlist_read.ts";
import { isIndividualJid } from "../../../shared/jid.ts";
import { validateSearchQuery } from "../../../shared/search_query.ts";
import type { CapturedEvent } from "../../../shared/types.ts";
import type {
  SearchEventsResult,
  SqliteEventQuery,
} from "../contracts/engine_types.ts";

const DEFAULT_SEARCH_LIMIT = 50;
const MAX_SEARCH_LIMIT = 200;

function parseBoundedLimit(raw: unknown): number {
  const num = Number(raw);
  return Number.isFinite(num) && num > 0
    ? Math.min(Math.floor(num), MAX_SEARCH_LIMIT)
    : DEFAULT_SEARCH_LIMIT;
}

export function createEventSearchFn(deps: {
  overrideDataDir: string | undefined;
  syncEventsForPull: () => void;
  queryEvents: (opts: SqliteEventQuery) => CapturedEvent[];
}): (rawQuery?: unknown, rawLimit?: unknown) => SearchEventsResult {
  return (rawQuery, rawLimit) =>
    searchAllowedEvents(
      deps.overrideDataDir,
      deps.syncEventsForPull,
      deps.queryEvents,
      rawQuery,
      rawLimit,
    );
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
