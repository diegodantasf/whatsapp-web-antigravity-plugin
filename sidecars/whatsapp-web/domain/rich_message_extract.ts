import { isPlainObject, ownProp } from "../../../shared/json.ts";
import type { ExtractedMessageContent } from "./media_extract.ts";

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

function readInt(obj: Record<string, unknown>, key: string): number {
  const raw = ownProp(obj, key);
  return typeof raw === "number" && Number.isFinite(raw) && raw > 0
    ? Math.floor(raw)
    : 0;
}

function extractLocationOrContacts(
  inner: Record<string, unknown>,
): ExtractedMessageContent | null {
  const loc = readObj(inner, "locationMessage");
  if (loc) {
    const coords = `${String(ownProp(loc, "degreesLatitude"))}, ${String(ownProp(loc, "degreesLongitude"))}`;
    const details = [
      readStr(loc, "name"),
      readStr(loc, "address"),
      readStr(loc, "comment"),
    ]
      .filter(Boolean)
      .join(" - ");
    return {
      type: "location",
      text: details
        ? `[location: ${details} (${coords})]`
        : `[location: ${coords}]`,
    };
  }
  const live = readObj(inner, "liveLocationMessage");
  if (live) {
    const coords = `${String(ownProp(live, "degreesLatitude"))}, ${String(ownProp(live, "degreesLongitude"))}`;
    const caption = readStr(live, "caption");
    return {
      type: "live_location",
      text: caption
        ? `[live location: ${coords}] ${caption}`
        : `[live location: ${coords}]`,
    };
  }
  const contact = readObj(inner, "contactMessage");
  if (contact) {
    return {
      type: "contact",
      text: `[contact: ${readStr(contact, "displayName") || "vcard"}]`,
    };
  }
  const contactsArr = readObj(inner, "contactsArrayMessage");
  if (contactsArr) {
    const rawList = ownProp(contactsArr, "contacts");
    const names = Array.isArray(rawList)
      ? rawList
          .filter(isPlainObject)
          .map((c) => readStr(c, "displayName"))
          .filter(Boolean)
      : [];
    const summary =
      names.join(", ") || readStr(contactsArr, "displayName") || "vcards";
    return { type: "contacts", text: `[contacts: ${summary}]` };
  }
  return null;
}

function extractPollEventOrAlbum(
  inner: Record<string, unknown>,
): ExtractedMessageContent | null {
  const poll =
    readObj(inner, "pollCreationMessage") ??
    readObj(inner, "pollCreationMessageV2") ??
    readObj(inner, "pollCreationMessageV3") ??
    readObj(inner, "pollCreationMessageV4");
  if (poll) {
    const rawOpts = ownProp(poll, "options");
    const opts = Array.isArray(rawOpts)
      ? rawOpts
          .filter(isPlainObject)
          .map((o) => readStr(o, "optionName"))
          .filter(Boolean)
      : [];
    const optsSuffix = opts.length > 0 ? ` (${opts.join(" | ")})` : "";
    return {
      type: "poll",
      text: `[poll: ${readStr(poll, "name")}${optsSuffix}]`,
    };
  }
  if (readObj(inner, "pollUpdateMessage")) {
    return { type: "poll_update", text: "[poll vote update]" };
  }
  const eventMsg = readObj(inner, "eventMessage");
  if (eventMsg) {
    const parts = [readStr(eventMsg, "name"), readStr(eventMsg, "description")]
      .filter(Boolean)
      .join(" - ");
    return { type: "event", text: `[event: ${parts || "scheduled event"}]` };
  }
  const album = readObj(inner, "albumMessage");
  if (album) {
    const imgs = readInt(album, "expectedImageCount");
    const vids = readInt(album, "expectedVideoCount");
    return { type: "album", text: `[album: ${imgs} images, ${vids} videos]` };
  }
  return null;
}

function extractButtonsOrList(
  inner: Record<string, unknown>,
): ExtractedMessageContent | null {
  const buttons = readObj(inner, "buttonsMessage");
  if (buttons) {
    const text =
      readStr(buttons, "contentText") || readStr(buttons, "text") || "buttons";
    return { type: "interactive", text: `[buttons] ${text}` };
  }
  const btnResp = readObj(inner, "buttonsResponseMessage");
  if (btnResp) {
    return {
      type: "interactive",
      text: readStr(btnResp, "selectedDisplayText") || "[button reply]",
    };
  }
  const list = readObj(inner, "listMessage");
  if (list) {
    const summary = [readStr(list, "title"), readStr(list, "description")]
      .filter(Boolean)
      .join(" - ");
    return { type: "interactive", text: `[list] ${summary || "menu"}` };
  }
  const listResp = readObj(inner, "listResponseMessage");
  if (listResp) {
    return {
      type: "interactive",
      text: readStr(listResp, "title") || "[list reply]",
    };
  }
  return null;
}

function extractInteractiveOrCommerce(
  inner: Record<string, unknown>,
): ExtractedMessageContent | null {
  const interactive = readObj(inner, "interactiveMessage");
  if (interactive) {
    const header = readObj(interactive, "header");
    const body = readObj(interactive, "body");
    const summary = [
      header ? readStr(header, "title") : "",
      body ? readStr(body, "text") : "",
    ]
      .filter(Boolean)
      .join(" - ");
    return {
      type: "interactive",
      text: `[interactive] ${summary || "message"}`,
    };
  }
  const product = readObj(inner, "productMessage");
  if (product) {
    const innerProd = readObj(product, "product");
    const title = innerProd ? readStr(innerProd, "title") : "";
    return { type: "product", text: `[product: ${title || "item"}]` };
  }
  const order = readObj(inner, "orderMessage");
  if (order) {
    const title = readStr(order, "orderTitle") || readStr(order, "message");
    return { type: "order", text: `[order: ${title || "order"}]` };
  }
  return null;
}

export function extractRichChatContent(
  inner: Record<string, unknown>,
): ExtractedMessageContent | null {
  return (
    extractLocationOrContacts(inner) ??
    extractPollEventOrAlbum(inner) ??
    extractButtonsOrList(inner) ??
    extractInteractiveOrCommerce(inner)
  );
}
