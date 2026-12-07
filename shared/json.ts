import { errorMessage } from "./types.ts";

export function isPlainObject(
  value: unknown,
): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function ownProp(obj: Record<string, unknown>, key: string): unknown {
  return Object.hasOwn(obj, key) ? obj[key] : undefined;
}

export function parseJsonUnknown(
  raw: string,
): { ok: true; value: unknown } | { ok: false; error: string } {
  try {
    return { ok: true, value: JSON.parse(raw) };
  } catch (err) {
    return { ok: false, error: errorMessage(err) };
  }
}

export function parseJsonObject(
  raw: string,
): { ok: true; value: Record<string, unknown> } | { ok: false; error: string } {
  const parsed = parseJsonUnknown(raw);
  if (!parsed.ok) {
    return parsed;
  }
  if (!isPlainObject(parsed.value)) {
    return { ok: false, error: "Expected a JSON object." };
  }
  return { ok: true, value: parsed.value };
}
