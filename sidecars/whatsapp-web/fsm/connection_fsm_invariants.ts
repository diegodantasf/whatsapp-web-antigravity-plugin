import type { FsmInvariant } from "../../../shared/fsm_core.ts";

export type ConnectionState =
  | "disconnected"
  | "connecting"
  | "qr"
  | "connected"
  | "reconnecting"
  | "logged_out"
  | "logging_out"
  | "error";

export type ConnectionEvent =
  | "CONNECT_REQUEST"
  | "QR_RECEIVED"
  | "CONNECTION_OPEN"
  | "CONNECTION_CLOSE_TRANSIENT"
  | "CONNECTION_CLOSE_LOGGED_OUT"
  | "CONNECTION_CLOSE_MANUAL_OR_STALE"
  | "RECONNECT_TIMER_FIRED"
  | "CONNECT_ERROR"
  | "DISCONNECT_REQUEST"
  | "LOGOUT_REQUEST"
  | "LOGOUT_COMPLETE";

export type ConnectionGuard =
  "auto_reconnect_enabled" | "auto_reconnect_disabled";

export type ConnectionAction =
  | "BUMP_EPOCH"
  | "CLEAR_TIMERS"
  | "DETACH_AND_CLOSE_SOCKET"
  | "CLEAR_QR"
  | "SET_QR"
  | "RESET_RECONNECT_ATTEMPTS"
  | "SYNC_OWN_JIDS"
  | "PREFETCH_LIDS"
  | "SET_LOGGED_OUT_ERROR"
  | "SCHEDULE_RECONNECT"
  | "SET_LAST_ERROR"
  | "DETACH_BEFORE_LOGOUT"
  | "WIPE_AUTH_AND_SESSION_STATE";

type ConnectionInvariant = FsmInvariant<
  ConnectionState,
  ConnectionEvent,
  ConnectionGuard,
  ConnectionAction
>;

const CLEAR_QR_REQUIRED_TARGETS = new Set<ConnectionState>([
  "connected",
  "disconnected",
  "reconnecting",
  "logged_out",
  "error",
]);

export const CONNECTION_FSM_INVARIANTS: readonly ConnectionInvariant[] = [
  {
    id: "INV-CONN-001",
    description: "connected has incoming edges ONLY from connecting and qr.",
    check: (_spec, graph) => {
      const incoming = graph.incoming.get("connected") ?? [];
      const bad = incoming.find(
        (t) => t.from !== "connecting" && t.from !== "qr",
      );
      return incoming.length > 0 && !bad
        ? { ok: true }
        : {
            ok: false,
            detail: bad
              ? `Illegal connected entry from ${bad.from}.`
              : "No connected edges.",
          };
    },
  },
  {
    id: "INV-CONN-002",
    description:
      "Every CONNECTION_CLOSE_LOGGED_OUT edge goes strictly to logged_out and NEVER emits SCHEDULE_RECONNECT.",
    check: (spec) => {
      const edges = spec.transitions.filter(
        (t) => t.event === "CONNECTION_CLOSE_LOGGED_OUT",
      );
      const bad = edges.find(
        (t) =>
          t.to !== "logged_out" || t.actions.includes("SCHEDULE_RECONNECT"),
      );
      return edges.length > 0 && !bad
        ? { ok: true }
        : {
            ok: false,
            detail: bad
              ? `Invalid logged-out edge from ${bad.from}.`
              : "No logged-out edges.",
          };
    },
  },
  {
    id: "INV-CONN-003",
    description:
      "Every LOGOUT_REQUEST enters logging_out with DETACH_BEFORE_LOGOUT, and logging_out -> disconnected emits WIPE_AUTH_AND_SESSION_STATE.",
    check: (spec, graph) => {
      const logoutReqs = spec.transitions.filter(
        (t) => t.event === "LOGOUT_REQUEST",
      );
      const badReq = logoutReqs.find(
        (t) =>
          t.to !== "logging_out" || !t.actions.includes("DETACH_BEFORE_LOGOUT"),
      );
      if (logoutReqs.length === 0 || badReq) {
        return {
          ok: false,
          detail:
            "LOGOUT_REQUEST must target logging_out with DETACH_BEFORE_LOGOUT.",
        };
      }
      const outFromLoggingOut = graph.outgoing.get("logging_out") ?? [];
      const badExit = outFromLoggingOut.find(
        (t) =>
          t.to !== "disconnected" ||
          !t.actions.includes("WIPE_AUTH_AND_SESSION_STATE"),
      );
      return outFromLoggingOut.length > 0 && !badExit
        ? { ok: true }
        : {
            ok: false,
            detail:
              "logging_out must exit to disconnected with WIPE_AUTH_AND_SESSION_STATE.",
          };
    },
  },
  {
    id: "INV-CONN-004",
    description:
      "Every reachable state has a directed path back to disconnected.",
    check: (_spec, graph) => {
      for (const state of graph.reachable) {
        if (!graph.canReach(state, "disconnected")) {
          return {
            ok: false,
            detail: `Reachable state ${state} cannot return to disconnected.`,
          };
        }
      }
      return { ok: true };
    },
  },
  {
    id: "INV-CONN-005",
    description:
      "Every edge entering connected, disconnected, reconnecting, logged_out, or error includes CLEAR_QR.",
    check: (spec) => {
      const bad = spec.transitions.find(
        (t) =>
          CLEAR_QR_REQUIRED_TARGETS.has(t.to) &&
          !t.actions.includes("CLEAR_QR"),
      );
      return bad
        ? {
            ok: false,
            detail: `Edge ${bad.from} --${bad.event}--> ${bad.to} missing CLEAR_QR.`,
          }
        : { ok: true };
    },
  },
];
