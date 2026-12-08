import { loadAllowlist } from "../../../shared/allowlist_read.ts";
import { saveAllowlist } from "../../../shared/allowlist_write.ts";
import { resetDirectory } from "../../../shared/fs_write.ts";
import { stepFsm } from "../../../shared/fsm_core.ts";
import { assertNever, errorMessage } from "../../../shared/types.ts";
import type { WhatsAppSocketPort } from "../contracts/socket_types.ts";
import {
  CONNECTION_FSM,
  toPublicConnectionStatus,
  type ConnectionAction,
  type ConnectionEvent,
  type ConnectionGuard,
} from "../fsm/connection_fsm.ts";
import {
  bindSocketListeners,
  detachAndCloseSocket,
  detachCurrentSocket,
  syncOwnJidsFromSocket,
  type ActionContext,
  type SessionLifecycle,
  type SessionLifecycleDeps,
  type SessionState,
} from "./session_events.ts";

const RECONNECT_BASE_DELAY_MS = 2000;
const RECONNECT_MAX_DELAY_MS = 30000;
const LOGOUT_SOCKET_TIMEOUT_MS = 4000;
const LOGGED_OUT_MESSAGE =
  'Session logged out from phone. Click "Reset & Re-Pair" to scan a new QR code.';

function clearReconnectTimer(state: SessionState): void {
  if (!state.reconnectTimer) {
    return;
  }
  clearTimeout(state.reconnectTimer);
  state.reconnectTimer = null;
}

function wipeAuthAndSessionState(state: SessionState): void {
  resetDirectory(state.deps.authDir);
  state.deps.clearLidSessionState();
  state.deps.clearDiscovered();
  state.deps.clearEventsBestEffort();
  state.deps.onSessionReset?.();
  state.deps.rotateAtRestKeys?.();
  const loaded = loadAllowlist(state.deps.overrideDataDir);
  if (loaded.ok) {
    let lidCleared = false;
    for (const c of loaded.policy.contacts) {
      if (c.lid) {
        delete c.lid;
        lidCleared = true;
      }
    }
    if (lidCleared) {
      saveAllowlist(loaded.policy, state.deps.overrideDataDir);
    }
  }
  state.deps.refreshAllowlistCache(true);
  state.accountMe = null;
  state.lastError = null;
}

function scheduleReconnect(state: SessionState): void {
  state.reconnectAttempts += 1;
  const delayMs = Math.min(
    RECONNECT_MAX_DELAY_MS,
    RECONNECT_BASE_DELAY_MS * Math.pow(1.6, state.reconnectAttempts - 1),
  );
  const scheduledEpoch = state.connectEpoch;
  console.log(
    `[whatsapp-web] reconnecting in ${Math.round(delayMs)}ms (${state.lastError ?? "disconnected"})`,
  );
  state.reconnectTimer = setTimeout(() => {
    state.reconnectTimer = null;
    if (scheduledEpoch !== state.connectEpoch) {
      return;
    }
    void connectWithEvent(state, "RECONNECT_TIMER_FIRED").then(
      () => true,
      (err: unknown) => {
        applyConnectionStep(state, "CONNECT_ERROR", undefined, {
          errorText: errorMessage(err),
        });
        return false;
      },
    );
  }, delayMs);
}

function triggerPrefetchLids(
  state: SessionState,
  epoch: number | undefined,
): void {
  if (epoch !== undefined) {
    void state.deps
      .prefetchAllowlistLids(epoch)
      .then(() => {
        if (epoch === state.connectEpoch && state.fsmState === "connected") {
          state.deps.onConnectionReady?.(epoch);
        }
        return true;
      })
      .catch(() => false);
  }
}

function setQrPending(state: SessionState, qr: string | undefined): void {
  state.qrString = qr ?? null;
  state.qrUpdatedAt = new Date().toISOString();
  state.lastError = null;
}

function setLastErrorText(
  state: SessionState,
  errorText: string | undefined,
): void {
  state.lastError = errorText ?? "Disconnected";
}

function executeConnectionAction(
  state: SessionState,
  action: ConnectionAction,
  ctx: ActionContext,
): void {
  switch (action) {
    case "BUMP_EPOCH":
      state.connectEpoch += 1;
      return;
    case "CLEAR_TIMERS":
      clearReconnectTimer(state);
      return;
    case "DETACH_AND_CLOSE_SOCKET":
      state.deps.onSessionReset?.();
      detachCurrentSocket(state, false);
      return;
    case "CLEAR_QR":
      state.qrString = null;
      state.qrDataUrl = null;
      return;
    case "SET_QR":
      setQrPending(state, ctx.qr);
      return;
    case "RESET_RECONNECT_ATTEMPTS":
      state.reconnectAttempts = 0;
      state.lastError = null;
      return;
    case "SYNC_OWN_JIDS":
      syncOwnJidsFromSocket(state, ctx.socket);
      return;
    case "PREFETCH_LIDS":
      triggerPrefetchLids(state, ctx.epoch);
      return;
    case "SET_LOGGED_OUT_ERROR":
      state.accountMe = null;
      state.lastError = LOGGED_OUT_MESSAGE;
      return;
    case "SCHEDULE_RECONNECT":
      scheduleReconnect(state);
      return;
    case "SET_LAST_ERROR":
      setLastErrorText(state, ctx.errorText);
      return;
    case "DETACH_BEFORE_LOGOUT":
      detachCurrentSocket(state, true);
      return;
    case "WIPE_AUTH_AND_SESSION_STATE":
      wipeAuthAndSessionState(state);
      return;
    default:
      return assertNever(action, "Unhandled ConnectionAction");
  }
}

function applyConnectionStep(
  state: SessionState,
  event: ConnectionEvent,
  guard: ConnectionGuard | undefined,
  ctx: ActionContext = {},
): boolean {
  const step = stepFsm(CONNECTION_FSM, state.fsmState, event, guard);
  if (!step.matched) {
    return false;
  }
  state.fsmState = step.to;
  for (const action of step.actions) {
    executeConnectionAction(state, action, ctx);
  }
  return true;
}

async function connectWithEvent(
  state: SessionState,
  event: "CONNECT_REQUEST" | "RECONNECT_TIMER_FIRED",
): Promise<void> {
  if (state.fsmState === "connecting" || state.fsmState === "qr") {
    applyConnectionStep(state, "DISCONNECT_REQUEST", undefined);
  }
  state.manualDisconnect = false;
  if (!applyConnectionStep(state, event, undefined)) {
    return;
  }
  state.lastError = null;
  const epoch = state.connectEpoch;
  state.deps.refreshAllowlistCache(true);

  let socket: WhatsAppSocketPort;
  try {
    socket = await state.deps.createSocket({
      authDir: state.deps.authDir,
      shouldIgnoreJid: state.deps.shouldIgnoreJid,
      shouldSyncHistoryMessage: state.deps.isAllowedHistorySync,
    });
  } catch (err) {
    if (epoch === state.connectEpoch) {
      applyConnectionStep(state, "CONNECT_ERROR", undefined, {
        errorText: errorMessage(err),
      });
    }
    throw err;
  }
  if (epoch !== state.connectEpoch) {
    detachAndCloseSocket(socket);
    return;
  }
  state.deps.syncOwnAccountJids(socket.getCredsMe());
  state.sock = socket;
  bindSocketListeners(state, socket, epoch, (ev, guard, ctx) =>
    applyConnectionStep(state, ev, guard, ctx),
  );
}

async function logoutSocketBounded(socket: WhatsAppSocketPort): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    await Promise.race([
      socket.logout(),
      new Promise<void>((resolveTimeout) => {
        timer = setTimeout(resolveTimeout, LOGOUT_SOCKET_TIMEOUT_MS);
        if (typeof timer.unref === "function") timer.unref();
      }),
    ]);
  } catch {
    socket.end();
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function logoutImpl(state: SessionState): Promise<{ ok: true }> {
  state.manualDisconnect = true;
  applyConnectionStep(state, "LOGOUT_REQUEST", undefined);
  const oldSock = state.pendingLogoutSocket;
  state.pendingLogoutSocket = null;
  if (oldSock) {
    await logoutSocketBounded(oldSock);
    try {
      oldSock.end();
    } catch {
      state.sock = null;
    }
  }
  applyConnectionStep(state, "LOGOUT_COMPLETE", undefined);
  return { ok: true };
}

export function createSessionLifecycle(
  deps: SessionLifecycleDeps,
): SessionLifecycle {
  const state: SessionState = {
    deps,
    fsmState: CONNECTION_FSM.initial,
    lastError: null,
    qrString: null,
    qrDataUrl: null,
    qrUpdatedAt: null,
    accountMe: null,
    sock: null,
    pendingLogoutSocket: null,
    connectEpoch: 0,
    reconnectTimer: null,
    reconnectAttempts: 0,
    manualDisconnect: false,
  };
  return {
    connect: () => connectWithEvent(state, "CONNECT_REQUEST"),
    disconnect: () => {
      state.manualDisconnect = true;
      applyConnectionStep(state, "DISCONNECT_REQUEST", undefined);
      return { ok: true, status: toPublicConnectionStatus(state.fsmState) };
    },
    logout: () => logoutImpl(state),
    shouldSyncHistoryMessage: deps.isAllowedHistorySync,
    getPublicStatus: () => toPublicConnectionStatus(state.fsmState),
    isConnected: () => state.fsmState === "connected" && state.sock !== null,
    getAccountMe: () => state.accountMe,
    getLastError: () => state.lastError,
    getQrDataUrl: () => state.qrDataUrl,
    getQrUpdatedAt: () => state.qrUpdatedAt,
    getConnectEpoch: () => state.connectEpoch,
    sendText: async (jid, text) => {
      if (!state.sock) {
        throw new Error("WhatsApp socket is not initialized.");
      }
      return await deps.sendSocketText(state.sock, jid, text);
    },
    queryOnWhatsApp: (...nums) =>
      state.sock && state.fsmState === "connected"
        ? state.sock.queryOnWhatsApp(...nums)
        : null,
    lookupLidForPn: async (pnJid) =>
      state.sock ? await state.sock.lookupLidForPn(pnJid) : null,
    lookupPnForLid: async (lidJid) =>
      state.sock ? await state.sock.lookupPnForLid(lidJid) : null,
    fetchMessageHistory: async (count, oldestMsgKey, oldestMsgTimestampSec) => {
      if (!state.sock) {
        throw new Error("WhatsApp socket is not initialized.");
      }
      return await state.sock.fetchMessageHistory(
        count,
        oldestMsgKey,
        oldestMsgTimestampSec,
      );
    },
  };
}
