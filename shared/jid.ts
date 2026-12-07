import type {
  BlockedTargetResult,
  CanonicalIndividualJid,
  CanonicalLidJid,
  PhoneParseResult,
  SanitizedLabel,
} from "./types.ts";

const BLOCKED_DOMAINS = [
  "@g.us",
  "@broadcast",
  "@newsletter",
  "@call",
] as const;
const WILDCARD_TOKENS = new Set([
  "*",
  "all",
  "any",
  "everyone",
  "groups",
  "group",
  "broadcast",
]);
const INDIVIDUAL_JID_RE = /^\d{7,15}@s\.whatsapp\.net$/;
const LID_JID_RE = /^\d{5,25}@lid$/;
const DEVICE_SUFFIX_RE = /^(\d+):(\d{1,3})$/;
const PHONE_CHARS_RE = /^[+\d\s().-]+$/;

// Characters stripped from contact labels (prevents prompt line-injection & spoofing)
const STRIP_LABEL_CHARS_RE =
  /[\r\n\t\x00-\x1F\x7F-\x9F\u200B-\u200F\u2028-\u202E\u2066-\u2069\u061C\uFEFF\u{E0000}-\u{E007F}]/gu;

export function sanitizeLabel(raw: unknown): SanitizedLabel {
  if (typeof raw !== "string") {
    return "" as SanitizedLabel;
  }
  const clean = raw
    .normalize("NFC")
    .replace(STRIP_LABEL_CHARS_RE, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 80);
  return clean as SanitizedLabel;
}

export function normalizeJid(raw: unknown): string {
  if (typeof raw !== "string") {
    return "";
  }
  const trimmed = raw.trim().toLowerCase();
  const atIdx = trimmed.indexOf("@");
  if (atIdx === -1) {
    return trimmed;
  }
  let user = trimmed.slice(0, atIdx);
  const domain = trimmed.slice(atIdx + 1);
  // Only strip a valid numeric WhatsApp multi-device suffix (e.g. "5511999998888:12@s.whatsapp.net").
  const deviceMatch = DEVICE_SUFFIX_RE.exec(user);
  if (deviceMatch && deviceMatch[1]) {
    user = deviceMatch[1];
  }
  return `${user}@${domain}`;
}

export function isGroupOrSpecialJid(raw: unknown): boolean {
  if (typeof raw !== "string") {
    return false;
  }
  const lower = raw.trim().toLowerCase();
  if (!lower) {
    return false;
  }
  if (lower === "status@broadcast") {
    return true;
  }
  return BLOCKED_DOMAINS.some((suffix) => lower.endsWith(suffix));
}

export function isIndividualJid(raw: unknown): raw is CanonicalIndividualJid {
  const jid = normalizeJid(raw);
  return INDIVIDUAL_JID_RE.test(jid);
}

export function isLidJid(raw: unknown): raw is CanonicalLidJid {
  const jid = normalizeJid(raw);
  return LID_JID_RE.test(jid);
}

export function toCanonicalIndividualJid(
  raw: unknown,
): CanonicalIndividualJid | null {
  const jid = normalizeJid(raw);
  if (!INDIVIDUAL_JID_RE.test(jid)) {
    return null;
  }
  return jid as CanonicalIndividualJid;
}

export function toCanonicalLidJid(raw: unknown): CanonicalLidJid | null {
  const jid = normalizeJid(raw);
  if (!LID_JID_RE.test(jid)) {
    return null;
  }
  return jid as CanonicalLidJid;
}

export function jidToPhone(jid: string): string {
  const canonical = toCanonicalIndividualJid(jid);
  if (!canonical) {
    return "";
  }
  return `+${canonical.split("@")[0]}`;
}

function parseAtTarget(trimmed: string): PhoneParseResult {
  const canonical = toCanonicalIndividualJid(trimmed);
  if (!canonical) {
    return {
      ok: false,
      error: `JID "${trimmed}" is not a valid individual 1:1 WhatsApp JID (<digits>@s.whatsapp.net).`,
    };
  }
  const digits = canonical.split("@")[0];
  return { ok: true, digits, phone: `+${digits}`, jid: canonical };
}

export function normalizePhoneToJid(input: unknown): PhoneParseResult {
  if (typeof input !== "string") {
    return { ok: false, error: "Phone/JID must be a string." };
  }
  const trimmed = input.trim();
  if (!trimmed) {
    return { ok: false, error: "Phone/JID cannot be empty." };
  }
  if (isGroupOrSpecialJid(trimmed)) {
    return {
      ok: false,
      error: `Target "${trimmed}" is a group/broadcast/channel JID, which is strictly blocked (individual 1:1 contacts only).`,
    };
  }
  if (trimmed.includes("@")) {
    return parseAtTarget(trimmed);
  }
  if (!PHONE_CHARS_RE.test(trimmed)) {
    return { ok: false, error: `Invalid phone number format: "${trimmed}".` };
  }
  let digits = trimmed.replace(/\D/g, "");
  if (trimmed.startsWith("00") && digits.length > 9) {
    digits = digits.slice(2);
  }
  if (digits.length < 7 || digits.length > 15) {
    return {
      ok: false,
      error: `Phone number "${trimmed}" must have 7–15 digits in international E.164 format (e.g. +5511999998888).`,
    };
  }
  return {
    ok: true,
    digits,
    phone: `+${digits}`,
    jid: `${digits}@s.whatsapp.net` as CanonicalIndividualJid,
  };
}

export function checkBlockedTarget(raw: unknown): BlockedTargetResult {
  if (typeof raw !== "string") {
    return {
      blocked: true,
      code: "INVALID_TARGET",
      reason: "Contact target must be a non-empty string.",
    };
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return {
      blocked: true,
      code: "EMPTY_TARGET",
      reason: "Contact target cannot be empty.",
    };
  }
  if (WILDCARD_TOKENS.has(trimmed.toLowerCase()) || /[*?[\]]/.test(trimmed)) {
    return {
      blocked: true,
      code: "WILDCARD_BLOCKED",
      reason: `Wildcard or bulk target "${trimmed}" is blocked. Only explicitly selected 1:1 contacts are allowed.`,
    };
  }
  if (/[,;\n\r]/.test(trimmed)) {
    return {
      blocked: true,
      code: "MULTI_TARGET_BLOCKED",
      reason: `Multi-target string "${trimmed}" is blocked. Specify individual contacts cleanly.`,
    };
  }
  if (isGroupOrSpecialJid(trimmed)) {
    return {
      blocked: true,
      code: "GROUP_BLOCKED",
      reason: `Groups, broadcasts, and channels ("${trimmed}") are strictly blocked by policy (1:1 individual contacts only).`,
    };
  }
  if (
    trimmed.includes("@") &&
    !isIndividualJid(trimmed) &&
    !isLidJid(trimmed)
  ) {
    return {
      blocked: true,
      code: "UNSUPPORTED_JID",
      reason: `JID "${trimmed}" is not a valid 1:1 WhatsApp contact JID.`,
    };
  }
  return { blocked: false };
}
