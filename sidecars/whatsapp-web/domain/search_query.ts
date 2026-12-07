export const MAX_SEARCH_QUERY_LENGTH = 200;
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
