import { ownProp } from "./json.ts";
import { MAX_SEARCH_QUERY_LENGTH } from "./types.ts";

const MAX_SEARCH_TOKENS = 12;

// Forbidden BiDi overrides/isolates, ASCII C0/DEL (except space/tab), C1 controls, Unicode Tags
const FORBIDDEN_SEARCH_CHARS_RE =
  /[\u202A-\u202E\u2066-\u2069\x00-\x08\x0A-\x1F\x7F-\x9F\u{E0000}-\u{E007F}]/u;
const SEARCH_TOKEN_RE = /[\p{L}\p{N}]+/gu;

export type ValidateSearchQueryResult =
  { ok: true; query: string } | { ok: false; error: string };

export function validateSearchQuery(raw: unknown): ValidateSearchQueryResult {
  if (typeof raw !== "string") {
    return { ok: false, error: '"query" must be a string.' };
  }
  if (raw.length > MAX_SEARCH_QUERY_LENGTH) {
    return {
      ok: false,
      error: `"query" exceeds maximum length of ${MAX_SEARCH_QUERY_LENGTH} characters.`,
    };
  }
  if (FORBIDDEN_SEARCH_CHARS_RE.test(raw)) {
    return {
      ok: false,
      error: '"query" contains forbidden control or BiDi characters.',
    };
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: false, error: '"query" cannot be empty.' };
  }
  return { ok: true, query: trimmed };
}

/**
 * Convert arbitrary user/agent text into a safe SQLite FTS5 MATCH expression.
 * Strips all FTS5 operator syntax (OR/NOT/NEAR/quotes/column prefixes) and
 * emits quoted prefix-match tokens joined with implicit AND.
 */
export function buildFtsMatchQuery(raw: string): string | null {
  const matches = raw.match(SEARCH_TOKEN_RE);
  if (!matches || matches.length === 0) {
    return null;
  }
  const uniqueTokens: string[] = [];
  const seen = new Set<string>();
  for (const token of matches) {
    const lower = token.toLowerCase();
    if (seen.has(lower)) {
      continue;
    }
    seen.add(lower);
    uniqueTokens.push(`"${token.replace(/"/g, '""')}"*`);
    if (uniqueTokens.length >= MAX_SEARCH_TOKENS) {
      break;
    }
  }
  return uniqueTokens.length > 0 ? uniqueTokens.join(" ") : null;
}

function validateSinceAndDirection(
  obj: Record<string, unknown>,
): string | null {
  for (const field of ["since", "before"] as const) {
    const val = ownProp(obj, field);
    if (
      val !== undefined &&
      val !== null &&
      (typeof val !== "string" || !val.trim() || Number.isNaN(Date.parse(val)))
    ) {
      return `"${field}" must be a valid ISO-8601 timestamp string.`;
    }
  }
  const dir = ownProp(obj, "direction");
  if (
    dir !== undefined &&
    dir !== null &&
    dir !== "incoming" &&
    dir !== "outgoing"
  ) {
    return '"direction" must be "incoming" or "outgoing".';
  }
  return null;
}

function validateLimitAndQuery(obj: Record<string, unknown>): string | null {
  const limit = ownProp(obj, "limit");
  if (limit !== undefined && limit !== null) {
    const num = typeof limit === "boolean" ? Number.NaN : Number(limit);
    if (!Number.isInteger(num) || num < 1 || num > 200) {
      return '"limit" must be an integer between 1 and 200.';
    }
  }
  const query = ownProp(obj, "query");
  if (query !== undefined && query !== null) {
    const checked = validateSearchQuery(query);
    if (!checked.ok) return checked.error;
  }
  return null;
}

const MEDIA_EVENT_TYPES: readonly string[] = [
  "image",
  "video",
  "gif",
  "video_note",
  "audio",
  "voice_note",
  "document",
  "sticker",
];

const TYPE_FILTER_GROUPS: Readonly<Record<string, readonly string[]>> = {
  media: MEDIA_EVENT_TYPES,
  audio: ["audio", "voice_note"],
  video: ["video", "gif", "video_note"],
};

export function resolveEventTypeFilterGroup(
  type: string,
): readonly string[] | null {
  return Object.hasOwn(TYPE_FILTER_GROUPS, type)
    ? TYPE_FILTER_GROUPS[type]
    : null;
}

const ALLOWED_EVENT_TYPE_FILTERS = new Set<string>([
  "text",
  "media",
  ...MEDIA_EVENT_TYPES,
  "location",
  "live_location",
  "contact",
  "contacts",
  "poll",
  "poll_update",
  "event",
  "album",
  "reaction",
  "interactive",
  "product",
  "order",
  "other",
]);

function validateTypeFilter(obj: Record<string, unknown>): string | null {
  const rawType = ownProp(obj, "type");
  if (rawType === undefined || rawType === null) return null;
  if (typeof rawType !== "string" || !ALLOWED_EVENT_TYPE_FILTERS.has(rawType)) {
    return `"type" must be one of: ${Array.from(ALLOWED_EVENT_TYPE_FILTERS).join(", ")}.`;
  }
  return null;
}

export function validateEventIdValue(
  raw: unknown,
): { ok: true; eventId: string } | { ok: false; error: string } {
  if (typeof raw !== "string") {
    return { ok: false, error: 'Missing required string "eventId" argument.' };
  }
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_SEARCH_QUERY_LENGTH) {
    return {
      ok: false,
      error: `"eventId" must be a non-empty string (<= ${MAX_SEARCH_QUERY_LENGTH} chars).`,
    };
  }
  if (FORBIDDEN_SEARCH_CHARS_RE.test(raw)) {
    return {
      ok: false,
      error: '"eventId" contains forbidden control or BiDi characters.',
    };
  }
  return { ok: true, eventId: trimmed };
}

export function validatePullFilterValues(
  obj: Record<string, unknown>,
): { ok: true } | { ok: false; error: string } {
  const err =
    validateSinceAndDirection(obj) ??
    validateLimitAndQuery(obj) ??
    validateTypeFilter(obj);
  return err ? { ok: false, error: err } : { ok: true };
}
