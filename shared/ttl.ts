import { isPlainObject, ownProp } from "./json.ts";
import { DEFAULT_EVENT_TTL_MS, MAX_FUTURE_CLOCK_SKEW_MS } from "./types.ts";

export interface SafeTimestamp {
  ms: number;
  unixTs: number;
  iso: string;
}

interface LongLike {
  toNumber(): unknown;
}

function isLongLike(value: unknown): value is LongLike {
  return (
    typeof value === "object" &&
    value !== null &&
    "toNumber" in value &&
    typeof value.toNumber === "function"
  );
}

function extractRawTimestampSeconds(rawTs: unknown): number {
  if (typeof rawTs === "boolean" || rawTs === null || rawTs === undefined) {
    return Number.NaN;
  }
  if (isLongLike(rawTs)) {
    return Number(rawTs.toNumber());
  }
  return Number(rawTs);
}

export function toSafeTimestamp(
  rawTs: unknown,
  nowMs: number,
  opts: { requireValid?: boolean } = {},
): SafeTimestamp | null {
  const secs = extractRawTimestampSeconds(rawTs);
  if (!Number.isFinite(secs) || secs <= 0) {
    if (opts.requireValid) {
      return null;
    }
    return {
      ms: nowMs,
      unixTs: Math.floor(nowMs / 1000),
      iso: new Date(nowMs).toISOString(),
    };
  }
  let ms = secs > 1e12 ? secs : secs * 1000;
  if (ms > nowMs + MAX_FUTURE_CLOCK_SKEW_MS) {
    ms = nowMs;
  }
  return {
    ms,
    unixTs: Math.floor(ms / 1000),
    iso: new Date(ms).toISOString(),
  };
}

export function getEffectiveEventTimeMs(ev: unknown): number {
  if (!isPlainObject(ev)) {
    return Number.NaN;
  }
  const candidates: number[] = [];
  const rawTimestamp = ownProp(ev, "timestamp");
  if (typeof rawTimestamp === "string") {
    const parsed = Date.parse(rawTimestamp);
    if (Number.isFinite(parsed)) {
      candidates.push(parsed);
    }
  }
  const rawUnixTs = ownProp(ev, "unixTs");
  const unixNum =
    typeof rawUnixTs === "boolean" ? Number.NaN : Number(rawUnixTs);
  if (Number.isFinite(unixNum) && unixNum > 0) {
    candidates.push(unixNum * 1000);
  }
  const rawIngestedAt = ownProp(ev, "ingestedAt");
  if (typeof rawIngestedAt === "string") {
    const ing = Date.parse(rawIngestedAt);
    if (Number.isFinite(ing)) {
      candidates.push(ing);
    }
  }
  if (candidates.length === 0) {
    return Number.NaN;
  }
  return Math.min(...candidates);
}

export function isTimestampExpired(
  tsMs: number,
  nowMs: number,
  eventTtlMs = DEFAULT_EVENT_TTL_MS,
): boolean {
  if (!Number.isFinite(tsMs) || !Number.isFinite(nowMs)) {
    return true;
  }
  // Reject both entries older than TTL AND forged far-future entries (>5m ahead of clock)
  return nowMs - tsMs > eventTtlMs || tsMs > nowMs + MAX_FUTURE_CLOCK_SKEW_MS;
}

export function computeExpiresAtIso(
  effectiveMs: number,
  eventTtlMs: number,
): string {
  return new Date(effectiveMs + eventTtlMs).toISOString();
}
