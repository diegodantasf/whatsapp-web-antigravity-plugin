import type { FsmGraph, FsmInvariant } from "./fsm_core.ts";
import { assertNever } from "./types.ts";

export type ContactLifecycleState =
  | "UNLISTED"
  | "BLOCKED_NON_INDIVIDUAL"
  | "SELECTED_NONE"
  | "SEND_ONLY"
  | "PULL_ONLY_EMPTY"
  | "PULL_ONLY_ACTIVE_EVENTS"
  | "PULL_AND_SEND_EMPTY"
  | "PULL_AND_SEND_ACTIVE_EVENTS";

export type ContactLifecycleEvent =
  | "TARGET_GROUP_OR_INVALID"
  | "UI_UPSERT_NONE"
  | "UI_UPSERT_PULL_ONLY"
  | "UI_UPSERT_SEND_ONLY"
  | "UI_UPSERT_PULL_AND_SEND"
  | "UI_REMOVE_CONTACT"
  | "INGEST_VALID_FRESH_MESSAGE"
  | "INGEST_EXPIRED_OR_UNDECRYPTED"
  | "TTL_14D_EXPIRED"
  | "UI_CLEAR_EVENTS"
  | "SESSION_LOGOUT"
  | "REQUEST_PULL"
  | "REQUEST_SEND";

export type ContactLifecycleAction =
  | "DROP_PRE_DECRYPT"
  | "SAVE_ALLOWLIST"
  | "REFRESH_IGNORE_CACHE"
  | "STORE_EVENT_WITH_14D_TTL"
  | "DROP_MESSAGE"
  | "PURGE_CONTACT_EVENTS"
  | "COMPACT_EXPIRED_FROM_DISK_AND_MEMORY"
  | "CLEAR_PERSISTED_LID"
  | "SERVE_PRUNED_EVENTS"
  | "REQUIRE_FORCE_ASK_APPROVAL";

type ContactGraph = FsmGraph<
  ContactLifecycleState,
  ContactLifecycleEvent,
  never,
  ContactLifecycleAction
>;
type ContactInvariant = FsmInvariant<
  ContactLifecycleState,
  ContactLifecycleEvent,
  never,
  ContactLifecycleAction
>;

const ACTIVE_STATES: readonly ContactLifecycleState[] = [
  "PULL_ONLY_ACTIVE_EVENTS",
  "PULL_AND_SEND_ACTIVE_EVENTS",
];

export function isPullPermittedState(state: ContactLifecycleState): boolean {
  switch (state) {
    case "PULL_ONLY_EMPTY":
    case "PULL_ONLY_ACTIVE_EVENTS":
    case "PULL_AND_SEND_EMPTY":
    case "PULL_AND_SEND_ACTIVE_EVENTS":
      return true;
    case "UNLISTED":
    case "BLOCKED_NON_INDIVIDUAL":
    case "SELECTED_NONE":
    case "SEND_ONLY":
      return false;
    default:
      return assertNever(state, "Unknown ContactLifecycleState");
  }
}

export function isSendPermittedState(state: ContactLifecycleState): boolean {
  switch (state) {
    case "SEND_ONLY":
    case "PULL_AND_SEND_EMPTY":
    case "PULL_AND_SEND_ACTIVE_EVENTS":
      return true;
    case "UNLISTED":
    case "BLOCKED_NON_INDIVIDUAL":
    case "SELECTED_NONE":
    case "PULL_ONLY_EMPTY":
    case "PULL_ONLY_ACTIVE_EVENTS":
      return false;
    default:
      return assertNever(state, "Unknown ContactLifecycleState");
  }
}

function reachesActiveWithoutPullUpsert(
  start: ContactLifecycleState,
  graph: ContactGraph,
): boolean {
  const visited = new Set<ContactLifecycleState>([start]);
  const queue: ContactLifecycleState[] = [start];
  for (let i = 0; i < queue.length; i += 1) {
    for (const edge of graph.outgoing.get(queue[i]) ?? []) {
      if (
        edge.event === "UI_UPSERT_PULL_ONLY" ||
        edge.event === "UI_UPSERT_PULL_AND_SEND"
      ) {
        continue;
      }
      if (ACTIVE_STATES.includes(edge.to)) {
        return true;
      }
      if (!visited.has(edge.to)) {
        visited.add(edge.to);
        queue.push(edge.to);
      }
    }
  }
  return false;
}

export const CONTACT_LIFECYCLE_INVARIANTS: readonly ContactInvariant[] = [
  {
    id: "INV-LIFE-001",
    description:
      "BLOCKED_NON_INDIVIDUAL is terminal (0 outgoing edges) and cannot reach any selected state.",
    check: (spec, graph) => {
      const outCount = (graph.outgoing.get("BLOCKED_NON_INDIVIDUAL") ?? [])
        .length;
      const reachesOther = spec.states.some(
        (s) =>
          s !== "BLOCKED_NON_INDIVIDUAL" &&
          graph.canReach("BLOCKED_NON_INDIVIDUAL", s),
      );
      return outCount === 0 && !reachesOther
        ? { ok: true }
        : {
            ok: false,
            detail: `BLOCKED_NON_INDIVIDUAL has ${outCount} outgoing edges.`,
          };
    },
  },
  {
    id: "INV-LIFE-002",
    description:
      "INGEST_VALID_FRESH_MESSAGE only fires in allowPull=true states; no allowPull=false state reaches *_ACTIVE_EVENTS without UI_UPSERT_PULL_*.",
    check: (spec, graph) => {
      const badIngest = spec.transitions.find(
        (t) =>
          t.event === "INGEST_VALID_FRESH_MESSAGE" &&
          !isPullPermittedState(t.from),
      );
      if (badIngest) {
        return { ok: false, detail: `Illegal ingest from ${badIngest.from}.` };
      }
      const bypass = spec.states.find(
        (s) =>
          !isPullPermittedState(s) && reachesActiveWithoutPullUpsert(s, graph),
      );
      return bypass
        ? {
            ok: false,
            detail: `State ${bypass} reaches active events without UI_UPSERT_PULL_*.`,
          }
        : { ok: true };
    },
  },
  {
    id: "INV-LIFE-003",
    description:
      "Every transition from *_ACTIVE_EVENTS to an allowPull=false state includes PURGE_CONTACT_EVENTS.",
    check: (spec) => {
      const bad = spec.transitions.find(
        (t) =>
          ACTIVE_STATES.includes(t.from) &&
          !isPullPermittedState(t.to) &&
          !t.actions.includes("PURGE_CONTACT_EVENTS"),
      );
      return bad
        ? {
            ok: false,
            detail: `Transition ${bad.from} --${bad.event}--> ${bad.to} missing PURGE_CONTACT_EVENTS.`,
          }
        : { ok: true };
    },
  },
  {
    id: "INV-LIFE-004",
    description:
      "Every *_ACTIVE_EVENTS state handles TTL_14D_EXPIRED -> *_EMPTY with COMPACT_EXPIRED_FROM_DISK_AND_MEMORY.",
    check: (_spec, graph) => {
      for (const active of ACTIVE_STATES) {
        const expectedEmpty: ContactLifecycleState =
          active === "PULL_ONLY_ACTIVE_EVENTS"
            ? "PULL_ONLY_EMPTY"
            : "PULL_AND_SEND_EMPTY";
        const match = (graph.outgoing.get(active) ?? []).find(
          (t) =>
            t.event === "TTL_14D_EXPIRED" &&
            t.to === expectedEmpty &&
            t.actions.includes("COMPACT_EXPIRED_FROM_DISK_AND_MEMORY"),
        );
        if (!match) {
          return {
            ok: false,
            detail: `Missing valid TTL_14D_EXPIRED edge on ${active}.`,
          };
        }
      }
      return { ok: true };
    },
  },
  {
    id: "INV-LIFE-005",
    description:
      "Every REQUEST_SEND edge originates ONLY from allowSend=true states and includes REQUIRE_FORCE_ASK_APPROVAL.",
    check: (spec) => {
      const bad = spec.transitions.find(
        (t) =>
          t.event === "REQUEST_SEND" &&
          (!isSendPermittedState(t.from) ||
            !t.actions.includes("REQUIRE_FORCE_ASK_APPROVAL")),
      );
      return bad
        ? { ok: false, detail: `Invalid REQUEST_SEND edge from ${bad.from}.` }
        : { ok: true };
    },
  },
  {
    id: "INV-LIFE-006",
    description:
      "Every REQUEST_PULL edge originates ONLY from allowPull=true states.",
    check: (spec) => {
      const bad = spec.transitions.find(
        (t) => t.event === "REQUEST_PULL" && !isPullPermittedState(t.from),
      );
      return bad
        ? { ok: false, detail: `Invalid REQUEST_PULL edge from ${bad.from}.` }
        : { ok: true };
    },
  },
];
