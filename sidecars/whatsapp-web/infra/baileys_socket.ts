import makeWASocket, {
  Browsers,
  DisconnectReason,
  downloadMediaMessage,
  fetchLatestBaileysVersion,
  proto,
  useMultiFileAuthState,
  type BaileysEventMap,
  type Contact,
  type WAMessage,
  type WASocket,
  type WAVersion,
} from "baileys";
import pino from "pino";
import { isPlainObject, ownProp } from "../../../shared/json.ts";
import {
  MAX_MEDIA_BYTES,
  type CanonicalIndividualJid,
  type ValidatedOutgoingText,
} from "../../../shared/types.ts";
import type {
  BaileysContactEvent,
  BaileysIncomingMessage,
  CreateBaileysSocketOptions,
  SendMessageSocketResponse,
  SocketUserInfo,
  WhatsAppSocketPort,
} from "../contracts/socket_types.ts";

const FALLBACK_WA_VERSION: WAVersion = [2, 3000, 1025190524];
const SUBSCRIBED_EVENTS: readonly (keyof BaileysEventMap)[] = [
  "creds.update",
  "connection.update",
  "lid-mapping.update",
  "contacts.upsert",
  "contacts.update",
  "messaging-history.set",
  "messages.upsert",
];

async function resolveWaVersion(): Promise<WAVersion> {
  try {
    const fetched = await fetchLatestBaileysVersion();
    if (Array.isArray(fetched.version) && fetched.version.length === 3)
      return fetched.version;
  } catch {
    return FALLBACK_WA_VERSION;
  }
  return FALLBACK_WA_VERSION;
}

function mapContactEvent(c: Partial<Contact>): BaileysContactEvent {
  return {
    id: c.id,
    phoneNumber: c.phoneNumber,
    lid: c.lid,
    name: c.name,
    verifiedName: c.verifiedName,
    notify: c.notify,
  };
}

const SILENT_LOGGER = pino({ level: "silent" });

function mapIncomingMessage(
  msg: WAMessage,
  socket: WASocket,
): BaileysIncomingMessage {
  return {
    key: {
      id: msg.key.id,
      remoteJid: msg.key.remoteJid,
      remoteJidAlt: msg.key.remoteJidAlt,
      participant: msg.key.participant,
      participantAlt: msg.key.participantAlt,
      fromMe: msg.key.fromMe,
    },
    message: isPlainObject(msg.message) ? msg.message : null,
    messageStubType:
      typeof msg.messageStubType === "number" ? msg.messageStubType : null,
    messageTimestamp: msg.messageTimestamp ?? null,
    pushName: msg.pushName ?? null,
    downloadMedia: async () => {
      try {
        const buf = await downloadMediaMessage(
          msg,
          "buffer",
          {},
          {
            reuploadRequest: socket.updateMediaMessage,
            logger: SILENT_LOGGER,
          },
        );
        return buf.byteLength <= MAX_MEDIA_BYTES ? buf : null;
      } catch {
        return null;
      }
    },
  };
}

function mapSocketUser(
  user: Partial<Contact> | undefined,
): SocketUserInfo | null {
  return user
    ? { id: user.id ?? null, name: user.name ?? null, lid: user.lid ?? null }
    : null;
}

function endSocketBestEffort(socket: WASocket): void {
  try {
    void Promise.resolve(socket.end(undefined)).then(
      () => true,
      () => false,
    );
  } catch {
    return;
  }
}

function buildSocketEventBindings(
  socket: WASocket,
): Pick<
  WhatsAppSocketPort,
  | "onCredsUpdate"
  | "onConnectionUpdate"
  | "onLidMappingUpdate"
  | "onContactsUpsert"
  | "onContactsUpdate"
  | "onMessagingHistorySet"
  | "onMessagesUpsert"
> {
  return {
    onCredsUpdate: (handler) => {
      socket.ev.on("creds.update", () => {
        void handler();
      });
    },
    onConnectionUpdate: (handler) => {
      socket.ev.on("connection.update", (u) => {
        void handler({
          connection: u.connection,
          lastDisconnect: u.lastDisconnect
            ? { error: u.lastDisconnect.error }
            : undefined,
          qr: u.qr,
        });
      });
    },
    onLidMappingUpdate: (handler) => {
      socket.ev.on("lid-mapping.update", (m) =>
        handler({ pn: m.pn, lid: m.lid }),
      );
    },
    onContactsUpsert: (handler) => {
      socket.ev.on("contacts.upsert", (list) =>
        handler(list.map(mapContactEvent)),
      );
    },
    onContactsUpdate: (handler) => {
      socket.ev.on("contacts.update", (list) =>
        handler(list.map(mapContactEvent)),
      );
    },
    onMessagingHistorySet: (handler) => {
      socket.ev.on("messaging-history.set", (payload) => {
        void handler({
          lidPnMappings: payload.lidPnMappings?.map((m) => ({
            pn: m.pn,
            lid: m.lid,
          })),
          contacts: payload.contacts.map(mapContactEvent),
          messages: payload.messages
            .filter((m) => Boolean(m && m.key))
            .map((m) => mapIncomingMessage(m, socket)),
          syncType:
            typeof payload.syncType === "number" ? payload.syncType : null,
          progress:
            typeof payload.progress === "number" ? payload.progress : null,
          isLatest: payload.isLatest,
          peerDataRequestSessionId: payload.peerDataRequestSessionId ?? null,
        });
      });
    },
    onMessagesUpsert: (handler) => {
      socket.ev.on("messages.upsert", (p) => {
        void handler({
          messages: p.messages.map((m) => mapIncomingMessage(m, socket)),
          type: p.type,
        });
      });
    },
  };
}

function wrapSocketPort(
  socket: WASocket,
  getCredsMe: () => SocketUserInfo | null,
  saveCreds: () => Promise<void>,
): WhatsAppSocketPort {
  return {
    getUser: () => mapSocketUser(socket.user),
    getCredsMe,
    saveCreds,
    sendText: async (jid, text) => {
      const resp = await socket.sendMessage(jid, { text });
      return resp ? { key: { id: resp.key.id } } : undefined;
    },
    queryOnWhatsApp: async (...nums) => await socket.onWhatsApp(...nums),
    lookupLidForPn: async (pnJid) =>
      await socket.signalRepository.lidMapping.getLIDForPN(pnJid),
    lookupPnForLid: async (lidJid) =>
      await socket.signalRepository.lidMapping.getPNForLID(lidJid),
    fetchMessageHistory: async (count, oldestMsgKey, oldestMsgTimestampSec) =>
      await socket.fetchMessageHistory(
        count,
        {
          id: oldestMsgKey.id,
          remoteJid: oldestMsgKey.remoteJid,
          fromMe: oldestMsgKey.fromMe,
        },
        oldestMsgTimestampSec,
      ),
    logout: async () => {
      await socket.logout();
    },
    end: () => endSocketBestEffort(socket),
    removeAllListeners: () => {
      for (const ev of SUBSCRIBED_EVENTS) socket.ev.removeAllListeners(ev);
    },
    ...buildSocketEventBindings(socket),
  };
}

export async function createBaileysSocket(
  opts: CreateBaileysSocketOptions,
): Promise<WhatsAppSocketPort> {
  const version = await resolveWaVersion();
  const { state, saveCreds } = await useMultiFileAuthState(opts.authDir);
  const socket = makeWASocket({
    version,
    auth: state,
    logger: SILENT_LOGGER,
    browser: Browsers.windows("Antigravity WhatsApp"),
    markOnlineOnConnect: false,
    syncFullHistory: false,
    generateHighQualityLinkPreview: false,
    shouldIgnoreJid: opts.shouldIgnoreJid,
    shouldSyncHistoryMessage: (msg) => opts.shouldSyncHistoryMessage(msg),
  });
  return wrapSocketPort(socket, () => mapSocketUser(state.creds.me), saveCreds);
}

const ALLOWED_HISTORY_SYNC_TYPES = new Set<number>([
  proto.HistorySync.HistorySyncType.INITIAL_BOOTSTRAP,
  proto.HistorySync.HistorySyncType.RECENT,
  proto.HistorySync.HistorySyncType.PUSH_NAME,
  proto.HistorySync.HistorySyncType.ON_DEMAND,
]);

export function isAllowedHistorySync(historyMsg: unknown): boolean {
  if (
    typeof historyMsg !== "object" ||
    historyMsg === null ||
    !("syncType" in historyMsg)
  ) {
    return false;
  }
  const syncType = historyMsg.syncType;
  return (
    typeof syncType === "number" &&
    Number.isInteger(syncType) &&
    ALLOWED_HISTORY_SYNC_TYPES.has(syncType)
  );
}

export function extractDisconnectStatusCode(
  lastDisconnect: unknown,
): number | undefined {
  if (!isPlainObject(lastDisconnect)) return undefined;
  const err = ownProp(lastDisconnect, "error");
  if (!isPlainObject(err)) return undefined;
  const output = ownProp(err, "output");
  if (!isPlainObject(output)) return undefined;
  const code = ownProp(output, "statusCode");
  return typeof code === "number" ? code : undefined;
}

export function isLoggedOutDisconnect(lastDisconnect: unknown): boolean {
  return (
    extractDisconnectStatusCode(lastDisconnect) === DisconnectReason.loggedOut
  );
}

export async function sendSocketTextMessage(
  sock: WhatsAppSocketPort,
  jid: CanonicalIndividualJid,
  text: ValidatedOutgoingText,
): Promise<SendMessageSocketResponse | undefined> {
  return await sock.sendText(jid, text);
}
