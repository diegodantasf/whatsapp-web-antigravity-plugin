import { isPlainObject, ownProp } from "../../../shared/json.ts";
import {
  extractBinaryMediaContent,
  type ExtractedMessageContent,
  type UnwrapFlags,
} from "./media_extract.ts";
import { extractRichChatContent } from "./rich_message_extract.ts";

const MAX_UNWRAP_DEPTH = 8;
const VIEW_ONCE_WRAPPERS = new Set<string>([
  "viewOnceMessage",
  "viewOnceMessageV2",
  "viewOnceMessageV2Extension",
]);
const DIRECT_WRAPPER_KEYS = [
  "ephemeralMessage",
  "viewOnceMessage",
  "viewOnceMessageV2",
  "viewOnceMessageV2Extension",
  "documentWithCaptionMessage",
  "deviceSentMessage",
  "associatedChildMessage",
  "botInvokeMessage",
  "lottieStickerMessage",
  "groupStatusMessage",
  "groupStatusMessageV2",
] as const;

function readObjectProp(
  obj: Record<string, unknown>,
  key: string,
): Record<string, unknown> | null {
  const val = ownProp(obj, key);
  return isPlainObject(val) ? val : null;
}

function readStringProp(obj: Record<string, unknown>, key: string): string {
  const val = ownProp(obj, key);
  return typeof val === "string" ? val : "";
}

function unwrapOneLayer(inner: Record<string, unknown>): {
  next: Record<string, unknown>;
  viewOnce: boolean;
  lottie: boolean;
} | null {
  for (const key of DIRECT_WRAPPER_KEYS) {
    const wrapper = readObjectProp(inner, key);
    const nested = wrapper ? readObjectProp(wrapper, "message") : null;
    if (nested) {
      return {
        next: nested,
        viewOnce: VIEW_ONCE_WRAPPERS.has(key),
        lottie: key === "lottieStickerMessage",
      };
    }
  }
  const template = readObjectProp(inner, "templateMessage");
  const hydrated = template
    ? (readObjectProp(template, "hydratedTemplate") ??
      readObjectProp(template, "hydratedFourRowTemplate"))
    : null;
  if (hydrated) {
    return { next: hydrated, viewOnce: false, lottie: false };
  }
  const edited = readObjectProp(inner, "editedMessage");
  const editedMsg = edited ? readObjectProp(edited, "message") : null;
  if (!editedMsg) return null;
  const protoMsg = readObjectProp(editedMsg, "protocolMessage");
  const protoEdited = protoMsg
    ? readObjectProp(protoMsg, "editedMessage")
    : null;
  return { next: protoEdited ?? editedMsg, viewOnce: false, lottie: false };
}

function unwrapMessageLayers(
  msg: unknown,
): { inner: Record<string, unknown>; flags: UnwrapFlags } | null {
  if (!isPlainObject(msg)) return null;
  let inner: Record<string, unknown> = msg;
  let isViewOnce = false;
  let isLottie = false;
  for (let depth = 0; depth < MAX_UNWRAP_DEPTH; depth += 1) {
    const stepped = unwrapOneLayer(inner);
    if (!stepped || stepped.next === inner) break;
    if (stepped.viewOnce) isViewOnce = true;
    if (stepped.lottie) isLottie = true;
    inner = stepped.next;
  }
  return { inner, flags: { isViewOnce, isLottie } };
}

function extractTextOrReaction(
  inner: Record<string, unknown>,
): ExtractedMessageContent | null {
  const conversation = ownProp(inner, "conversation");
  if (typeof conversation === "string") {
    return { type: "text", text: conversation };
  }
  const extText = readObjectProp(inner, "extendedTextMessage");
  const extBody = extText ? ownProp(extText, "text") : undefined;
  if (extBody) {
    return { type: "text", text: String(extBody) };
  }
  const hydratedText = readStringProp(inner, "hydratedContentText");
  if (hydratedText) {
    return { type: "text", text: hydratedText };
  }
  const reaction = readObjectProp(inner, "reactionMessage");
  if (reaction) {
    return {
      type: "reaction",
      text: readStringProp(reaction, "text") || "[reaction removed]",
    };
  }
  return null;
}

function extractProtocol(
  inner: Record<string, unknown>,
): ExtractedMessageContent | null {
  if (
    readObjectProp(inner, "protocolMessage") ||
    readObjectProp(inner, "senderKeyDistributionMessage")
  ) {
    return { type: "protocol", text: "" };
  }
  return null;
}

export function extractMessageContent(msg: unknown): ExtractedMessageContent {
  const unwrapped = unwrapMessageLayers(msg);
  if (!unwrapped) {
    return { type: "unknown", text: "" };
  }
  const { inner, flags } = unwrapped;
  return (
    extractTextOrReaction(inner) ??
    extractBinaryMediaContent(inner, flags) ??
    extractRichChatContent(inner) ??
    extractProtocol(inner) ?? {
      type: "other",
      text: "[unsupported message type]",
    }
  );
}
