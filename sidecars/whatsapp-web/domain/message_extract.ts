import { isPlainObject, ownProp } from "../../../shared/json.ts";

export interface ExtractedMessageContent {
  type: string;
  text: string;
}

const MAX_UNWRAP_DEPTH = 6;
const DIRECT_WRAPPER_KEYS = [
  "ephemeralMessage",
  "viewOnceMessage",
  "viewOnceMessageV2",
  "viewOnceMessageV2Extension",
  "documentWithCaptionMessage",
  "deviceSentMessage",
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

function unwrapOneLayer(
  inner: Record<string, unknown>,
): Record<string, unknown> | null {
  for (const key of DIRECT_WRAPPER_KEYS) {
    const wrapper = readObjectProp(inner, key);
    const nested = wrapper ? readObjectProp(wrapper, "message") : null;
    if (nested) {
      return nested;
    }
  }
  const edited = readObjectProp(inner, "editedMessage");
  const editedMsg = edited ? readObjectProp(edited, "message") : null;
  if (!editedMsg) {
    return null;
  }
  const protoMsg = readObjectProp(editedMsg, "protocolMessage");
  const protoEdited = protoMsg
    ? readObjectProp(protoMsg, "editedMessage")
    : null;
  return protoEdited ?? editedMsg;
}

function unwrapMessageLayers(msg: unknown): Record<string, unknown> | null {
  if (!isPlainObject(msg)) {
    return null;
  }
  let inner: Record<string, unknown> = msg;
  for (let depth = 0; depth < MAX_UNWRAP_DEPTH; depth += 1) {
    const next = unwrapOneLayer(inner);
    if (!next || next === inner) {
      break;
    }
    inner = next;
  }
  return inner;
}

function extractTextOrMedia(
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
  const image = readObjectProp(inner, "imageMessage");
  if (image) {
    return {
      type: "image",
      text: readStringProp(image, "caption") || "[image]",
    };
  }
  const video = readObjectProp(inner, "videoMessage");
  if (video) {
    return {
      type: "video",
      text: readStringProp(video, "caption") || "[video]",
    };
  }
  const audio = readObjectProp(inner, "audioMessage");
  if (audio) {
    const isPtt = Boolean(ownProp(audio, "ptt"));
    return { type: "audio", text: isPtt ? "[voice note]" : "[audio]" };
  }
  return null;
}

function extractDocumentOrSticker(
  inner: Record<string, unknown>,
): ExtractedMessageContent | null {
  const doc = readObjectProp(inner, "documentMessage");
  if (doc) {
    const fileName = readStringProp(doc, "fileName") || "document";
    const rawCaption = readStringProp(doc, "caption");
    const caption = rawCaption ? ` - ${rawCaption}` : "";
    return { type: "document", text: `[document: ${fileName}]${caption}` };
  }
  if (readObjectProp(inner, "stickerMessage")) {
    return { type: "sticker", text: "[sticker]" };
  }
  const loc = readObjectProp(inner, "locationMessage");
  if (loc) {
    const lat = ownProp(loc, "degreesLatitude");
    const lng = ownProp(loc, "degreesLongitude");
    return {
      type: "location",
      text: `[location: ${String(lat)}, ${String(lng)}]`,
    };
  }
  return null;
}

function extractInteractiveOrProtocol(
  inner: Record<string, unknown>,
): ExtractedMessageContent | null {
  const reaction = readObjectProp(inner, "reactionMessage");
  if (reaction) {
    return {
      type: "reaction",
      text: readStringProp(reaction, "text") || "[reaction removed]",
    };
  }
  const contact = readObjectProp(inner, "contactMessage");
  if (contact) {
    const displayName = readStringProp(contact, "displayName") || "vcard";
    return { type: "contact", text: `[contact: ${displayName}]` };
  }
  const poll =
    readObjectProp(inner, "pollCreationMessage") ??
    readObjectProp(inner, "pollCreationMessageV3");
  if (poll) {
    return { type: "poll", text: `[poll: ${readStringProp(poll, "name")}]` };
  }
  if (
    readObjectProp(inner, "protocolMessage") ||
    readObjectProp(inner, "senderKeyDistributionMessage")
  ) {
    return { type: "protocol", text: "" };
  }
  return null;
}

export function extractMessageContent(msg: unknown): ExtractedMessageContent {
  const inner = unwrapMessageLayers(msg);
  if (!inner) {
    return { type: "unknown", text: "" };
  }
  return (
    extractTextOrMedia(inner) ??
    extractDocumentOrSticker(inner) ??
    extractInteractiveOrProtocol(inner) ?? {
      type: "other",
      text: "[unsupported message type]",
    }
  );
}
