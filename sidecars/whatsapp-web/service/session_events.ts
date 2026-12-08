import {
  isIndividualJid,
  isLidJid,
  jidToPhone,
  normalizeJid,
} from "../../../shared/jid.ts";
import {
  errorMessage,
  type CanonicalIndividualJid,
  type PublicConnectionStatus,
  type ValidatedOutgoingText,
} from "../../../shared/types.ts";
import type {
  AccountMeInfo,
  BaileysContactEvent,
  BaileysIncomingMessage,
  ConnectionUpdateEvent,
  CreateBaileysSocketOptions,
  DisconnectResult,
  HistoryAnchorKey,
  IngestMessageOptions,
  MessagingHistorySetEvent,
  OnWhatsAppResultItem,
  RecordLidMappingOptions,
  SendMessageSocketResponse,
  SocketUserInfo,
  WhatsAppSocketPort,
} from "../contracts/socket_types.ts";
import type {
  ConnectionEvent,
  ConnectionGuard,
  ConnectionState,
} from "../fsm/connection_fsm.ts";
import { renderQrDataUrl } from "../infra/qr_renderer.ts";

export interface SessionLifecycleDeps {
  authDir: string;
  overrideDataDir?: string;
  disableAutoReconnect: boolean;
  createSocket: (
    opts: CreateBaileysSocketOptions,
  ) => Promise<WhatsAppSocketPort>;
  isAllowedHistorySync: (historyMsg: unknown) => boolean;
  isLoggedOutDisconnect: (lastDisconnect: unknown) => boolean;
  extractDisconnectStatusCode: (lastDisconnect: unknown) => number | undefined;
  sendSocketText: (
    sock: WhatsAppSocketPort,
    jid: CanonicalIndividualJid,
    text: ValidatedOutgoingText,
  ) => Promise<SendMessageSocketResponse | undefined>;
  shouldIgnoreJid: (rawJid: unknown) => boolean;
  syncOwnAccountJids: (meObj: SocketUserInfo | null | undefined) => void;
  refreshAllowlistCache: (force: boolean) => void;
  prefetchAllowlistLids: (expectedEpoch: number) => Promise<void>;
  recordLidMapping: (
    pnRaw: string,
    lidRaw: string,
    opts?: RecordLidMappingOptions,
  ) => boolean;
  recordDiscoveredContact: (input: {
    jid?: string | null;
    lid?: string | null;
    name?: string | null;
    pushName?: string | null;
    persist?: boolean;
  }) => void;
  schedulePersistDiscovered: () => void;
  clearLidSessionState: () => void;
  clearDiscovered: () => void;
  clearEventsBestEffort: () => boolean;
  rotateAtRestKeys?: () => void;
  ingestMessage: (
    waMsg: BaileysIncomingMessage,
    opts?: IngestMessageOptions,
  ) => Promise<unknown>;
  onHistorySyncPayload?: (
    payload: MessagingHistorySetEvent,
  ) => Promise<unknown>;
  onConnectionReady?: (epoch: number) => void;
  onSessionReset?: () => void;
}

export interface SessionLifecycle {
  connect(): Promise<void>;
  disconnect(): DisconnectResult;
  logout(): Promise<{ ok: true }>;
  shouldSyncHistoryMessage(historyMsg: unknown): boolean;
  getPublicStatus(): PublicConnectionStatus;
  isConnected(): boolean;
  getAccountMe(): AccountMeInfo | null;
  getLastError(): string | null;
  getQrDataUrl(): string | null;
  getQrUpdatedAt(): string | null;
  getConnectEpoch(): number;
  sendText(
    jid: CanonicalIndividualJid,
    text: ValidatedOutgoingText,
  ): Promise<SendMessageSocketResponse | undefined>;
  queryOnWhatsApp(
    ...nums: string[]
  ): Promise<readonly OnWhatsAppResultItem[] | undefined> | null;
  lookupLidForPn(pnJid: string): Promise<string | null | undefined>;
  lookupPnForLid(lidJid: string): Promise<string | null | undefined>;
  fetchMessageHistory(
    count: number,
    oldestMsgKey: HistoryAnchorKey,
    oldestMsgTimestampSec: number,
  ): Promise<string>;
}

export interface ActionContext {
  qr?: string;
  errorText?: string;
  epoch?: number;
  socket?: WhatsAppSocketPort;
}

export interface SessionState {
  readonly deps: SessionLifecycleDeps;
  fsmState: ConnectionState;
  lastError: string | null;
  qrString: string | null;
  qrDataUrl: string | null;
  qrUpdatedAt: string | null;
  accountMe: AccountMeInfo | null;
  sock: WhatsAppSocketPort | null;
  pendingLogoutSocket: WhatsAppSocketPort | null;
  connectEpoch: number;
  reconnectTimer: ReturnType<typeof setTimeout> | null;
  reconnectAttempts: number;
  manualDisconnect: boolean;
}

export type ApplyStepFn = (
  event: ConnectionEvent,
  guard: ConnectionGuard | undefined,
  ctx?: ActionContext,
) => boolean;

export function detachAndCloseSocket(socket: WhatsAppSocketPort | null): void {
  if (!socket) {
    return;
  }
  try {
    socket.removeAllListeners();
    socket.end();
  } catch {
    return;
  }
}

export function detachCurrentSocket(
  state: SessionState,
  forLogout: boolean,
): void {
  const oldSock = state.sock;
  state.sock = null;
  if (!forLogout) {
    detachAndCloseSocket(oldSock);
    return;
  }
  state.pendingLogoutSocket = oldSock;
  if (!oldSock) {
    return;
  }
  try {
    oldSock.removeAllListeners();
  } catch {
    return;
  }
}

export function syncOwnJidsFromSocket(
  state: SessionState,
  socket: WhatsAppSocketPort | undefined,
): void {
  const user = socket?.getUser() ?? null;
  state.deps.syncOwnAccountJids(user);
  state.deps.syncOwnAccountJids(socket?.getCredsMe() ?? null);
  const meId = user?.id ? normalizeJid(user.id) : null;
  state.accountMe = meId
    ? { jid: meId, phone: jidToPhone(meId), name: user?.name ?? "" }
    : null;
}

function processDiscoveredContact(
  state: SessionState,
  c: BaileysContactEvent,
): boolean {
  const pn = c.phoneNumber || (isIndividualJid(c.id) ? c.id : null);
  const lid = c.lid || (isLidJid(c.id) ? c.id : null);
  if (pn && lid) {
    state.deps.recordLidMapping(pn, lid, {
      persistAllowlist: false,
      authoritative: false,
    });
  }
  if (!pn || !isIndividualJid(pn)) {
    return false;
  }
  state.deps.recordDiscoveredContact({
    jid: pn,
    lid,
    name: c.name || c.verifiedName || "",
    pushName: c.notify || "",
    persist: false,
  });
  return true;
}

function handleContactsBatch(
  state: SessionState,
  socket: WhatsAppSocketPort,
  list: readonly BaileysContactEvent[],
): void {
  if (state.sock !== socket || list.length === 0) {
    return;
  }
  let changed = false;
  for (const c of list) {
    if (processDiscoveredContact(state, c)) {
      changed = true;
    }
  }
  if (changed) {
    state.deps.schedulePersistDiscovered();
  }
}

function handleConnectionClose(
  state: SessionState,
  epoch: number,
  lastDisconnect: ConnectionUpdateEvent["lastDisconnect"],
  applyStep: ApplyStepFn,
): void {
  if (state.manualDisconnect || epoch !== state.connectEpoch) {
    applyStep("CONNECTION_CLOSE_MANUAL_OR_STALE", undefined);
    return;
  }
  if (state.deps.isLoggedOutDisconnect(lastDisconnect)) {
    applyStep("CONNECTION_CLOSE_LOGGED_OUT", undefined);
    return;
  }
  const code = state.deps.extractDisconnectStatusCode(lastDisconnect);
  const rawErr = lastDisconnect?.error;
  const errorText =
    rawErr instanceof Error && rawErr.message
      ? rawErr.message
      : `Disconnected (code ${String(code ?? "unknown")})`;
  const guard: ConnectionGuard = state.deps.disableAutoReconnect
    ? "auto_reconnect_disabled"
    : "auto_reconnect_enabled";
  applyStep("CONNECTION_CLOSE_TRANSIENT", guard, { errorText });
}

async function handleConnectionUpdate(
  state: SessionState,
  socket: WhatsAppSocketPort,
  epoch: number,
  update: ConnectionUpdateEvent,
  applyStep: ApplyStepFn,
): Promise<void> {
  if (state.sock !== socket) {
    return;
  }
  if (update.qr) {
    applyStep("QR_RECEIVED", undefined, { qr: update.qr });
    try {
      const rendered = await renderQrDataUrl(update.qr);
      if (
        state.sock === socket &&
        state.connectEpoch === epoch &&
        state.fsmState === "qr"
      ) {
        state.qrDataUrl = rendered;
      }
    } catch (err) {
      state.lastError = `QR render error: ${errorMessage(err)}`;
    }
  }
  if (update.connection === "open") {
    applyStep("CONNECTION_OPEN", undefined, { socket, epoch });
    console.log(
      `[whatsapp-web] connected as ${state.accountMe?.phone || "unknown"}`,
    );
  } else if (update.connection === "close") {
    handleConnectionClose(state, epoch, update.lastDisconnect, applyStep);
  }
}

export function bindSocketListeners(
  state: SessionState,
  socket: WhatsAppSocketPort,
  epoch: number,
  applyStep: ApplyStepFn,
): void {
  socket.onCredsUpdate(async () => {
    if (state.sock !== socket) {
      return;
    }
    try {
      state.deps.syncOwnAccountJids(socket.getCredsMe());
      await socket.saveCreds();
    } catch (err) {
      state.lastError = `Failed saving credentials: ${errorMessage(err)}`;
    }
  });
  socket.onConnectionUpdate((u) =>
    handleConnectionUpdate(state, socket, epoch, u, applyStep),
  );
  socket.onLidMappingUpdate((m) => {
    if (state.sock === socket && m.pn && m.lid) {
      state.deps.recordLidMapping(m.pn, m.lid, {
        persistAllowlist: true,
        authoritative: false,
      });
    }
  });
  socket.onContactsUpsert((list) => handleContactsBatch(state, socket, list));
  socket.onContactsUpdate((list) => handleContactsBatch(state, socket, list));
  socket.onMessagingHistorySet(async (payload) => {
    if (state.sock !== socket) {
      return;
    }
    for (const m of payload.lidPnMappings ?? []) {
      if (m.pn && m.lid) {
        state.deps.recordLidMapping(m.pn, m.lid, {
          persistAllowlist: true,
          authoritative: false,
        });
      }
    }
    if (payload.contacts) {
      handleContactsBatch(state, socket, payload.contacts);
    }
    if (state.deps.onHistorySyncPayload) {
      await state.deps.onHistorySyncPayload(payload);
    }
  });
  socket.onMessagesUpsert(async (payload) => {
    if (state.sock !== socket || !payload.messages) {
      return;
    }
    const source = payload.type === "notify" ? "live" : "append";
    for (const msg of payload.messages) {
      await state.deps.ingestMessage(msg, { source });
    }
  });
}
