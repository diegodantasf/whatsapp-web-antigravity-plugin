import type { FsmSpec, FsmTransition } from "../../../shared/fsm_core.ts";
import {
  assertNever,
  type PublicConnectionStatus,
} from "../../../shared/types.ts";
import {
  CONNECTION_FSM_INVARIANTS,
  type ConnectionAction,
  type ConnectionEvent,
  type ConnectionGuard,
  type ConnectionState,
} from "./connection_fsm_invariants.ts";

export type {
  ConnectionAction,
  ConnectionEvent,
  ConnectionGuard,
  ConnectionState,
};

type ConnectionTransition = FsmTransition<
  ConnectionState,
  ConnectionEvent,
  ConnectionGuard,
  ConnectionAction
>;

const STATES: readonly ConnectionState[] = [
  "disconnected",
  "connecting",
  "qr",
  "connected",
  "reconnecting",
  "logged_out",
  "logging_out",
  "error",
];

const EVENTS: readonly ConnectionEvent[] = [
  "CONNECT_REQUEST",
  "QR_RECEIVED",
  "CONNECTION_OPEN",
  "CONNECTION_CLOSE_TRANSIENT",
  "CONNECTION_CLOSE_LOGGED_OUT",
  "CONNECTION_CLOSE_MANUAL_OR_STALE",
  "RECONNECT_TIMER_FIRED",
  "CONNECT_ERROR",
  "DISCONNECT_REQUEST",
  "LOGOUT_REQUEST",
  "LOGOUT_COMPLETE",
];

const GUARDS: readonly ConnectionGuard[] = [
  "auto_reconnect_enabled",
  "auto_reconnect_disabled",
];

const ACTIONS: readonly ConnectionAction[] = [
  "BUMP_EPOCH",
  "CLEAR_TIMERS",
  "DETACH_AND_CLOSE_SOCKET",
  "CLEAR_QR",
  "SET_QR",
  "RESET_RECONNECT_ATTEMPTS",
  "SYNC_OWN_JIDS",
  "PREFETCH_LIDS",
  "SET_LOGGED_OUT_ERROR",
  "SCHEDULE_RECONNECT",
  "SET_LAST_ERROR",
  "DETACH_BEFORE_LOGOUT",
  "WIPE_AUTH_AND_SESSION_STATE",
];

const CONNECT_ACTIONS: readonly ConnectionAction[] = [
  "BUMP_EPOCH",
  "CLEAR_TIMERS",
  "DETACH_AND_CLOSE_SOCKET",
  "CLEAR_QR",
];
const DISCONNECT_WITH_CLOSE: readonly ConnectionAction[] = [
  "BUMP_EPOCH",
  "CLEAR_TIMERS",
  "DETACH_AND_CLOSE_SOCKET",
  "CLEAR_QR",
];
const DISCONNECT_NO_SOCKET: readonly ConnectionAction[] = [
  "BUMP_EPOCH",
  "CLEAR_TIMERS",
  "CLEAR_QR",
];
const LOGOUT_START_ACTIONS: readonly ConnectionAction[] = [
  "BUMP_EPOCH",
  "CLEAR_TIMERS",
  "DETACH_BEFORE_LOGOUT",
];
const OPEN_ACTIONS: readonly ConnectionAction[] = [
  "CLEAR_QR",
  "RESET_RECONNECT_ATTEMPTS",
  "SYNC_OWN_JIDS",
  "PREFETCH_LIDS",
];
const LOGGED_OUT_ACTIONS: readonly ConnectionAction[] = [
  "CLEAR_QR",
  "SET_LOGGED_OUT_ERROR",
];
const TRANSIENT_RECONNECT_ACTIONS: readonly ConnectionAction[] = [
  "CLEAR_QR",
  "SET_LAST_ERROR",
  "SCHEDULE_RECONNECT",
];
const TRANSIENT_STOP_ACTIONS: readonly ConnectionAction[] = [
  "CLEAR_QR",
  "SET_LAST_ERROR",
];

function edge(
  from: ConnectionState,
  event: ConnectionEvent,
  to: ConnectionState,
  actions: readonly ConnectionAction[],
  guard?: ConnectionGuard,
): ConnectionTransition {
  return guard
    ? { from, event, guard, to, actions }
    : { from, event, to, actions };
}

function closeTransitionsFor(
  from: "connecting" | "qr" | "connected",
): ConnectionTransition[] {
  return [
    edge(from, "CONNECTION_CLOSE_LOGGED_OUT", "logged_out", LOGGED_OUT_ACTIONS),
    edge(
      from,
      "CONNECTION_CLOSE_TRANSIENT",
      "reconnecting",
      TRANSIENT_RECONNECT_ACTIONS,
      "auto_reconnect_enabled",
    ),
    edge(
      from,
      "CONNECTION_CLOSE_TRANSIENT",
      "disconnected",
      TRANSIENT_STOP_ACTIONS,
      "auto_reconnect_disabled",
    ),
    edge(from, "CONNECTION_CLOSE_MANUAL_OR_STALE", "disconnected", [
      "CLEAR_QR",
    ]),
    edge(from, "DISCONNECT_REQUEST", "disconnected", DISCONNECT_WITH_CLOSE),
    edge(from, "LOGOUT_REQUEST", "logging_out", LOGOUT_START_ACTIONS),
  ];
}

const TRANSITIONS: readonly ConnectionTransition[] = [
  // disconnected
  edge("disconnected", "CONNECT_REQUEST", "connecting", CONNECT_ACTIONS),
  edge(
    "disconnected",
    "DISCONNECT_REQUEST",
    "disconnected",
    DISCONNECT_NO_SOCKET,
  ),
  edge("disconnected", "LOGOUT_REQUEST", "logging_out", LOGOUT_START_ACTIONS),
  // connecting
  edge("connecting", "QR_RECEIVED", "qr", ["SET_QR"]),
  edge("connecting", "CONNECTION_OPEN", "connected", OPEN_ACTIONS),
  edge("connecting", "CONNECT_ERROR", "error", ["CLEAR_QR", "SET_LAST_ERROR"]),
  ...closeTransitionsFor("connecting"),
  // qr
  edge("qr", "QR_RECEIVED", "qr", ["SET_QR"]),
  edge("qr", "CONNECTION_OPEN", "connected", OPEN_ACTIONS),
  ...closeTransitionsFor("qr"),
  // connected
  edge("connected", "CONNECT_REQUEST", "connecting", CONNECT_ACTIONS),
  ...closeTransitionsFor("connected"),
  // reconnecting
  edge("reconnecting", "RECONNECT_TIMER_FIRED", "connecting", CONNECT_ACTIONS),
  edge("reconnecting", "CONNECT_REQUEST", "connecting", CONNECT_ACTIONS),
  edge("reconnecting", "CONNECT_ERROR", "error", [
    "CLEAR_QR",
    "SET_LAST_ERROR",
  ]),
  edge(
    "reconnecting",
    "DISCONNECT_REQUEST",
    "disconnected",
    DISCONNECT_WITH_CLOSE,
  ),
  edge("reconnecting", "LOGOUT_REQUEST", "logging_out", LOGOUT_START_ACTIONS),
  // logged_out
  edge("logged_out", "LOGOUT_REQUEST", "logging_out", LOGOUT_START_ACTIONS),
  edge(
    "logged_out",
    "DISCONNECT_REQUEST",
    "disconnected",
    DISCONNECT_WITH_CLOSE,
  ),
  edge("logged_out", "CONNECT_REQUEST", "connecting", CONNECT_ACTIONS),
  // logging_out
  edge("logging_out", "LOGOUT_COMPLETE", "disconnected", [
    "WIPE_AUTH_AND_SESSION_STATE",
    "CLEAR_QR",
  ]),
  // error
  edge("error", "CONNECT_REQUEST", "connecting", CONNECT_ACTIONS),
  edge("error", "DISCONNECT_REQUEST", "disconnected", DISCONNECT_NO_SOCKET),
  edge("error", "LOGOUT_REQUEST", "logging_out", LOGOUT_START_ACTIONS),
];

export function toPublicConnectionStatus(
  state: ConnectionState,
): PublicConnectionStatus {
  switch (state) {
    case "disconnected":
    case "reconnecting":
    case "logging_out":
      return "disconnected";
    case "connecting":
      return "connecting";
    case "qr":
      return "qr";
    case "connected":
      return "connected";
    case "logged_out":
      return "logged_out";
    case "error":
      return "error";
    default:
      return assertNever(state, "Unknown ConnectionState");
  }
}

export const CONNECTION_FSM: FsmSpec<
  ConnectionState,
  ConnectionEvent,
  ConnectionGuard,
  ConnectionAction
> = {
  id: "connection_fsm",
  states: STATES,
  initial: "disconnected",
  terminalStates: [],
  events: EVENTS,
  guards: GUARDS,
  actions: ACTIONS,
  defaultPolicy: "stay_noop",
  transitions: TRANSITIONS,
  invariants: CONNECTION_FSM_INVARIANTS,
};
