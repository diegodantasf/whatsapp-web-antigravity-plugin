import { resolveAllowedContact } from "./contact_match.ts";
import { isIndividualJid } from "./jid.ts";
import { isPlainObject, ownProp } from "./json.ts";
import {
  MAX_MESSAGE_LENGTH,
  type AllowlistPolicy,
  type ContactEntry,
  type PullEventsVerdict,
  type SendMessageVerdict,
  type ValidatedOutgoingText,
} from "./types.ts";

const ALLOWED_PULL_KEYS = new Set([
  "contact",
  "contacts",
  "since",
  "direction",
  "limit",
]);
const ALLOWED_SEND_RECIPIENT_KEYS = [
  "contact",
  "to",
  "jid",
  "recipient",
] as const;
const ALLOWED_SEND_MESSAGE_KEYS = ["message", "text"] as const;
const ALLOWED_SEND_KEYS = new Set<string>([
  ...ALLOWED_SEND_RECIPIENT_KEYS,
  ...ALLOWED_SEND_MESSAGE_KEYS,
]);

// Forbidden BiDi overrides/isolates, ASCII C0/DEL (except \t/\n/\r), C1 controls, Unicode Tags U+E0000-U+E007F
const FORBIDDEN_MESSAGE_CHARS_RE =
  /[\u202A-\u202E\u2066-\u2069\x00-\x08\x0B\x0C\x0E-\x1F\x7F-\x9F\u{E0000}-\u{E007F}]/u;

type DenyVerdict = { allowed: false; code: string; reason: string };

function denyVerdict(code: string, reason: string): DenyVerdict {
  return { allowed: false, code, reason };
}

function validatePullKeysAndFlags(
  obj: Record<string, unknown>,
): PullEventsVerdict | null {
  if (
    ownProp(obj, "includeGroups") === true ||
    ownProp(obj, "include_groups") === true
  ) {
    return denyVerdict(
      "GROUP_BLOCKED",
      "Groups are strictly blocked by policy (1:1 individual contacts only).",
    );
  }
  if (
    ownProp(obj, "unfiltered") === true ||
    ownProp(obj, "allContacts") === true ||
    ownProp(obj, "all_contacts") === true
  ) {
    return denyVerdict(
      "UNFILTERED_BLOCKED",
      "Unfiltered pulls across unselected contacts are blocked by policy.",
    );
  }
  for (const key of Object.keys(obj)) {
    if (!ALLOWED_PULL_KEYS.has(key)) {
      return denyVerdict(
        "INVALID_ARGS",
        `Unsupported argument "${key}" for whatsapp_pull_events. Allowed keys: contact, contacts, since, direction, limit.`,
      );
    }
  }
  return null;
}

function validatePullSinceAndDirection(
  obj: Record<string, unknown>,
): PullEventsVerdict | null {
  const since = ownProp(obj, "since");
  if (since !== undefined && since !== null) {
    if (
      typeof since !== "string" ||
      !since.trim() ||
      Number.isNaN(Date.parse(since))
    ) {
      return denyVerdict(
        "INVALID_ARGS",
        '"since" must be a valid ISO-8601 timestamp string.',
      );
    }
  }
  const direction = ownProp(obj, "direction");
  if (
    direction !== undefined &&
    direction !== null &&
    direction !== "incoming" &&
    direction !== "outgoing"
  ) {
    return denyVerdict(
      "INVALID_ARGS",
      '"direction" must be "incoming" or "outgoing".',
    );
  }
  return null;
}

function validatePullLimit(
  obj: Record<string, unknown>,
): PullEventsVerdict | null {
  const limit = ownProp(obj, "limit");
  if (limit === undefined || limit === null) return null;
  const num = typeof limit === "boolean" ? Number.NaN : Number(limit);
  if (!Number.isInteger(num) || num < 1 || num > 200) {
    return denyVerdict(
      "INVALID_ARGS",
      '"limit" must be an integer between 1 and 200.',
    );
  }
  return null;
}

function collectPullTargets(
  obj: Record<string, unknown>,
): { ok: true; targets: unknown[] } | { ok: false; verdict: DenyVerdict } {
  const targets: unknown[] = [];
  const contact = ownProp(obj, "contact");
  if (contact !== undefined && contact !== null) {
    if (typeof contact !== "string") {
      return {
        ok: false,
        verdict: denyVerdict("INVALID_ARGS", '"contact" must be a string.'),
      };
    }
    targets.push(contact);
  }
  const contacts = ownProp(obj, "contacts");
  if (contacts !== undefined && contacts !== null) {
    if (!Array.isArray(contacts)) {
      return {
        ok: false,
        verdict: denyVerdict(
          "INVALID_ARGS",
          '"contacts" must be an array of strings.',
        ),
      };
    }
    if (contacts.length === 0) {
      return {
        ok: false,
        verdict: denyVerdict(
          "EMPTY_CONTACTS",
          '"contacts" array cannot be empty.',
        ),
      };
    }
    targets.push(...contacts);
  }
  return { ok: true, targets };
}

function resolvePullTargets(
  policy: AllowlistPolicy | null | undefined,
  targets: readonly unknown[],
): PullEventsVerdict {
  const resolved: ContactEntry[] = [];
  const seen = new Set<string>();
  for (const item of targets) {
    const res = resolveAllowedContact(policy, item);
    if (!res.ok) return denyVerdict(res.code, res.error);
    if (!isIndividualJid(res.contact.jid)) {
      return denyVerdict(
        "GROUP_BLOCKED",
        `Resolved target "${res.contact.jid}" is not a 1:1 individual contact.`,
      );
    }
    if (res.contact.allowPull !== true) {
      return denyVerdict(
        "PULL_NOT_PERMITTED",
        `Contact "${res.contact.label}" (${res.contact.phone}) is NOT enabled for pulling events. Enable "Pull" for this contact in the WhatsApp Web sidecar UI.`,
      );
    }
    if (!seen.has(res.contact.jid)) {
      seen.add(res.contact.jid);
      resolved.push(res.contact);
    }
  }
  return { allowed: true, contacts: resolved };
}

export function evaluatePullEvents(
  policy: AllowlistPolicy | null | undefined,
  args: unknown = {},
): PullEventsVerdict {
  if (!isPlainObject(args)) {
    return denyVerdict(
      "INVALID_ARGS",
      "pull_events arguments must be a JSON object.",
    );
  }
  const err =
    validatePullKeysAndFlags(args) ??
    validatePullSinceAndDirection(args) ??
    validatePullLimit(args);
  if (err) return err;

  const collected = collectPullTargets(args);
  if (!collected.ok) return collected.verdict;
  if (collected.targets.length > 0) {
    return resolvePullTargets(policy, collected.targets);
  }

  const pullAllowed = (policy?.contacts ?? []).filter(
    (c) => isIndividualJid(c.jid) && c.allowPull === true,
  );
  if (pullAllowed.length === 0) {
    return denyVerdict(
      "NO_PULL_CONTACTS",
      "No 1:1 contacts are currently enabled for pulling WhatsApp events. Open the WhatsApp Web sidecar panel to select contacts with Pull enabled.",
    );
  }
  return { allowed: true, contacts: pullAllowed };
}

function extractUniqueSendField(
  obj: Record<string, unknown>,
  keys: readonly string[],
  missing: DenyVerdict,
  canonicalName: string,
): { ok: true; value: unknown } | { ok: false; verdict: DenyVerdict } {
  const matched = keys.filter((k) => {
    const val = ownProp(obj, k);
    return val !== undefined && val !== null;
  });
  if (matched.length === 0) return { ok: false, verdict: missing };
  if (matched.length > 1) {
    const kind = canonicalName === "contact" ? "recipient" : "message";
    return {
      ok: false,
      verdict: denyVerdict(
        "AMBIGUOUS_ARGS",
        `Ambiguous ${kind} fields (${matched.join(", ")}). Pass only "${canonicalName}".`,
      ),
    };
  }
  return { ok: true, value: ownProp(obj, matched[0]) };
}

function validateOutgoingMessage(
  rawMessage: unknown,
):
  | { ok: true; message: ValidatedOutgoingText }
  | { ok: false; verdict: DenyVerdict } {
  if (typeof rawMessage !== "string") {
    return {
      ok: false,
      verdict: denyVerdict(
        "INVALID_MESSAGE",
        'Missing required string "message" argument.',
      ),
    };
  }
  if (rawMessage.length > MAX_MESSAGE_LENGTH) {
    return {
      ok: false,
      verdict: denyVerdict(
        "MESSAGE_TOO_LONG",
        `Message exceeds maximum length of ${MAX_MESSAGE_LENGTH} characters.`,
      ),
    };
  }
  if (FORBIDDEN_MESSAGE_CHARS_RE.test(rawMessage)) {
    return {
      ok: false,
      verdict: denyVerdict(
        "INVALID_MESSAGE",
        "Message contains forbidden control, BiDi override, or Unicode Tag characters (blocked to guarantee exact approval-to-delivery fidelity).",
      ),
    };
  }
  const trimmedMsg = rawMessage.trim();
  if (!trimmedMsg) {
    return {
      ok: false,
      verdict: denyVerdict("EMPTY_MESSAGE", "Message text cannot be empty."),
    };
  }
  return { ok: true, message: trimmedMsg as ValidatedOutgoingText };
}

export function evaluateSendMessage(
  policy: AllowlistPolicy | null | undefined,
  args: unknown = {},
): SendMessageVerdict {
  if (!isPlainObject(args)) {
    return denyVerdict(
      "INVALID_ARGS",
      "send_message arguments must be a JSON object.",
    );
  }
  for (const key of Object.keys(args)) {
    if (!ALLOWED_SEND_KEYS.has(key)) {
      return denyVerdict(
        "INVALID_ARGS",
        `Unsupported argument "${key}" for whatsapp_send_message. Allowed keys: contact, message.`,
      );
    }
  }
  const recipientField = extractUniqueSendField(
    args,
    ALLOWED_SEND_RECIPIENT_KEYS,
    denyVerdict("MISSING_CONTACT", 'Missing required "contact" argument.'),
    "contact",
  );
  if (!recipientField.ok) return recipientField.verdict;

  const messageField = extractUniqueSendField(
    args,
    ALLOWED_SEND_MESSAGE_KEYS,
    denyVerdict(
      "INVALID_MESSAGE",
      'Missing required string "message" argument.',
    ),
    "message",
  );
  if (!messageField.ok) return messageField.verdict;

  const res = resolveAllowedContact(policy, recipientField.value);
  if (!res.ok) return denyVerdict(res.code, res.error);
  if (!isIndividualJid(res.contact.jid)) {
    return denyVerdict(
      "GROUP_BLOCKED",
      `Recipient "${res.contact.jid}" is not a valid 1:1 individual contact.`,
    );
  }
  if (res.contact.allowSend !== true) {
    return denyVerdict(
      "SEND_NOT_PERMITTED",
      `Contact "${res.contact.label}" (${res.contact.phone}) is NOT enabled for sending messages. Enable "Send" for this contact in the WhatsApp Web sidecar UI.`,
    );
  }
  const validatedMsg = validateOutgoingMessage(messageField.value);
  if (!validatedMsg.ok) return validatedMsg.verdict;

  return {
    allowed: true,
    requiresExplicitApproval: true,
    contact: res.contact,
    matchedBy: res.matchedBy,
    message: validatedMsg.message,
  };
}
