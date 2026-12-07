import { isPlainObject, ownProp } from "../../../shared/json.ts";
import type { EventMediaMetadata } from "../../../shared/types.ts";

export interface ExtractedMessageContent {
  type: string;
  text: string;
  media?: EventMediaMetadata;
  downloadable?: boolean;
}

export interface UnwrapFlags {
  readonly isViewOnce: boolean;
  readonly isLottie: boolean;
}

function readObj(
  obj: Record<string, unknown>,
  key: string,
): Record<string, unknown> | null {
  const val = ownProp(obj, key);
  return isPlainObject(val) ? val : null;
}

function readStr(obj: Record<string, unknown>, key: string): string {
  const val = ownProp(obj, key);
  return typeof val === "string" ? val.trim() : "";
}

function hasToNumber(val: unknown): val is { toNumber(): unknown } {
  return isPlainObject(val) && typeof ownProp(val, "toNumber") === "function";
}

function readPosInt(
  obj: Record<string, unknown>,
  key: string,
): number | undefined {
  const raw = ownProp(obj, key);
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) {
    return Math.floor(raw);
  }
  if (typeof raw === "string" && /^\d+$/.test(raw)) {
    const parsed = Number(raw);
    return Number.isFinite(parsed) && parsed > 0
      ? Math.floor(parsed)
      : undefined;
  }
  if (hasToNumber(raw)) {
    const n = Number(raw.toNumber());
    return Number.isFinite(n) && n > 0 ? Math.floor(n) : undefined;
  }
  return undefined;
}

function buildMediaMeta(
  obj: Record<string, unknown>,
  defaultMime: string,
  extra: Partial<EventMediaMetadata>,
): EventMediaMetadata {
  const mimeType = readStr(obj, "mimetype") || defaultMime;
  const fileSizeBytes = readPosInt(obj, "fileLength");
  const width = readPosInt(obj, "width");
  const height = readPosInt(obj, "height");
  const durationSeconds = readPosInt(obj, "seconds");
  const pageCount = readPosInt(obj, "pageCount");
  const caption = readStr(obj, "caption") || undefined;
  const fileName = readStr(obj, "fileName") || undefined;
  return {
    mimeType,
    ...(fileName ? { fileName } : {}),
    ...(fileSizeBytes !== undefined ? { fileSizeBytes } : {}),
    ...(width !== undefined ? { width } : {}),
    ...(height !== undefined ? { height } : {}),
    ...(durationSeconds !== undefined ? { durationSeconds } : {}),
    ...(pageCount !== undefined ? { pageCount } : {}),
    ...(caption ? { caption } : {}),
    hasBinary: false,
    ...extra,
  };
}

function formatDuration(sec: number | undefined): string {
  return sec !== undefined ? ` (${sec}s)` : "";
}

function extractVisualMedia(
  inner: Record<string, unknown>,
  flags: UnwrapFlags,
): ExtractedMessageContent | null {
  const viewOnce = flags.isViewOnce ? { isViewOnce: true } : {};
  const image = readObj(inner, "imageMessage");
  if (image) {
    const caption = readStr(image, "caption");
    const prefix = flags.isViewOnce ? "[view-once image]" : "[image]";
    return {
      type: "image",
      text: caption ? `${prefix} ${caption}` : prefix,
      media: buildMediaMeta(image, "image/jpeg", viewOnce),
      downloadable: true,
    };
  }
  const video = readObj(inner, "videoMessage");
  if (video) {
    const isGif = Boolean(ownProp(video, "gifPlayback"));
    const caption = readStr(video, "caption");
    const media = buildMediaMeta(video, "video/mp4", {
      ...viewOnce,
      ...(isGif ? { isGif: true } : {}),
    });
    const tag = isGif
      ? "[gif]"
      : `[video${formatDuration(media.durationSeconds)}]`;
    return {
      type: isGif ? "gif" : "video",
      text: caption ? `${tag} ${caption}` : tag,
      media,
      downloadable: true,
    };
  }
  const ptv = readObj(inner, "ptvMessage");
  if (ptv) {
    const caption = readStr(ptv, "caption");
    const media = buildMediaMeta(ptv, "video/mp4", viewOnce);
    const tag = `[video note${formatDuration(media.durationSeconds)}]`;
    return {
      type: "video_note",
      text: caption ? `${tag} ${caption}` : tag,
      media,
      downloadable: true,
    };
  }
  return null;
}

function extractAudioDocSticker(
  inner: Record<string, unknown>,
  flags: UnwrapFlags,
): ExtractedMessageContent | null {
  const viewOnce = flags.isViewOnce ? { isViewOnce: true } : {};
  const audio = readObj(inner, "audioMessage");
  if (audio) {
    const isVoiceNote = Boolean(ownProp(audio, "ptt"));
    const media = buildMediaMeta(audio, "audio/ogg; codecs=opus", {
      ...viewOnce,
      ...(isVoiceNote ? { isVoiceNote: true } : {}),
    });
    const label = isVoiceNote ? "voice note" : "audio";
    return {
      type: isVoiceNote ? "voice_note" : "audio",
      text: `[${label}${formatDuration(media.durationSeconds)}]`,
      media,
      downloadable: true,
    };
  }
  const doc = readObj(inner, "documentMessage");
  if (doc) {
    const fileName =
      readStr(doc, "fileName") || readStr(doc, "title") || "document";
    const caption = readStr(doc, "caption");
    const media = buildMediaMeta(doc, "application/octet-stream", {
      ...viewOnce,
      fileName,
    });
    return {
      type: "document",
      text: caption
        ? `[document: ${fileName}] - ${caption}`
        : `[document: ${fileName}]`,
      media,
      downloadable: true,
    };
  }
  const sticker = readObj(inner, "stickerMessage");
  if (sticker) {
    const isAnimated =
      Boolean(ownProp(sticker, "isAnimated")) || flags.isLottie;
    const media = buildMediaMeta(
      sticker,
      flags.isLottie ? "application/was" : "image/webp",
      { ...(isAnimated ? { isAnimated: true } : {}) },
    );
    return {
      type: "sticker",
      text: isAnimated ? "[animated sticker]" : "[sticker]",
      media,
      downloadable: true,
    };
  }
  return null;
}

export function extractBinaryMediaContent(
  inner: Record<string, unknown>,
  flags: UnwrapFlags,
): ExtractedMessageContent | null {
  return (
    extractVisualMedia(inner, flags) ?? extractAudioDocSticker(inner, flags)
  );
}
