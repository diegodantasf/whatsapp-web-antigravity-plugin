import {
  CONTACT_LIFECYCLE_INVARIANTS,
  isPullPermittedState,
  isSendPermittedState,
  type ContactLifecycleAction,
  type ContactLifecycleEvent,
  type ContactLifecycleState,
} from "./contact_lifecycle_invariants.ts";
import type { FsmSpec, FsmTransition } from "./fsm_core.ts";
import type { ContactEntry } from "./types.ts";

export type {
  ContactLifecycleAction,
  ContactLifecycleEvent,
  ContactLifecycleState,
};

type ContactTransition = FsmTransition<
  ContactLifecycleState,
  ContactLifecycleEvent,
  never,
  ContactLifecycleAction
>;

const STATES: readonly ContactLifecycleState[] = [
  "UNLISTED",
  "BLOCKED_NON_INDIVIDUAL",
  "SELECTED_NONE",
  "SEND_ONLY",
  "PULL_ONLY_EMPTY",
  "PULL_ONLY_ACTIVE_EVENTS",
  "PULL_AND_SEND_EMPTY",
  "PULL_AND_SEND_ACTIVE_EVENTS",
];

const EVENTS: readonly ContactLifecycleEvent[] = [
  "TARGET_GROUP_OR_INVALID",
  "UI_UPSERT_NONE",
  "UI_UPSERT_PULL_ONLY",
  "UI_UPSERT_SEND_ONLY",
  "UI_UPSERT_PULL_AND_SEND",
  "UI_REMOVE_CONTACT",
  "INGEST_VALID_FRESH_MESSAGE",
  "INGEST_EXPIRED_OR_UNDECRYPTED",
  "TTL_14D_EXPIRED",
  "UI_CLEAR_EVENTS",
  "SESSION_LOGOUT",
  "REQUEST_PULL",
  "REQUEST_SEND",
];

const ACTIONS: readonly ContactLifecycleAction[] = [
  "DROP_PRE_DECRYPT",
  "SAVE_ALLOWLIST",
  "REFRESH_IGNORE_CACHE",
  "STORE_EVENT_WITH_14D_TTL",
  "DROP_MESSAGE",
  "PURGE_CONTACT_EVENTS",
  "COMPACT_EXPIRED_FROM_DISK_AND_MEMORY",
  "CLEAR_PERSISTED_LID",
  "SERVE_PRUNED_EVENTS",
  "REQUIRE_FORCE_ASK_APPROVAL",
];

const KEEP_ACTIONS: readonly ContactLifecycleAction[] = [
  "SAVE_ALLOWLIST",
  "REFRESH_IGNORE_CACHE",
];
const REVOKE_ACTIONS: readonly ContactLifecycleAction[] = [
  "SAVE_ALLOWLIST",
  "REFRESH_IGNORE_CACHE",
  "PURGE_CONTACT_EVENTS",
];
const LOGOUT_ACTIONS: readonly ContactLifecycleAction[] = [
  "CLEAR_PERSISTED_LID",
  "PURGE_CONTACT_EVENTS",
  "REFRESH_IGNORE_CACHE",
];

function edge(
  from: ContactLifecycleState,
  event: ContactLifecycleEvent,
  to: ContactLifecycleState,
  actions: readonly ContactLifecycleAction[],
): ContactTransition {
  return { from, event, to, actions };
}

export function deriveContactLifecycleState(
  entry: Pick<ContactEntry, "allowPull" | "allowSend"> | null | undefined,
  hasActiveEvents = false,
): ContactLifecycleState {
  if (!entry) return "UNLISTED";
  if (entry.allowPull && entry.allowSend) {
    return hasActiveEvents
      ? "PULL_AND_SEND_ACTIVE_EVENTS"
      : "PULL_AND_SEND_EMPTY";
  }
  if (entry.allowPull) {
    return hasActiveEvents ? "PULL_ONLY_ACTIVE_EVENTS" : "PULL_ONLY_EMPTY";
  }
  return entry.allowSend ? "SEND_ONLY" : "SELECTED_NONE";
}

function buildUpsertTransitions(
  from: ContactLifecycleState,
  hasEvents: boolean,
): ContactTransition[] {
  const dropPull = isPullPermittedState(from) ? REVOKE_ACTIONS : KEEP_ACTIONS;
  const pullTarget: ContactLifecycleState = hasEvents
    ? "PULL_ONLY_ACTIVE_EVENTS"
    : "PULL_ONLY_EMPTY";
  const bothTarget: ContactLifecycleState = hasEvents
    ? "PULL_AND_SEND_ACTIVE_EVENTS"
    : "PULL_AND_SEND_EMPTY";
  return [
    edge(from, "UI_UPSERT_NONE", "SELECTED_NONE", dropPull),
    edge(from, "UI_UPSERT_SEND_ONLY", "SEND_ONLY", dropPull),
    edge(from, "UI_UPSERT_PULL_ONLY", pullTarget, KEEP_ACTIONS),
    edge(from, "UI_UPSERT_PULL_AND_SEND", bothTarget, KEEP_ACTIONS),
  ];
}

function buildSelectedCommonTransitions(
  from: ContactLifecycleState,
  emptyTarget: ContactLifecycleState,
): ContactTransition[] {
  return [
    edge(from, "UI_REMOVE_CONTACT", "UNLISTED", REVOKE_ACTIONS),
    edge(from, "SESSION_LOGOUT", emptyTarget, LOGOUT_ACTIONS),
  ];
}

function buildPullStateTransitions(
  from: ContactLifecycleState,
  emptyState: ContactLifecycleState,
  activeState: ContactLifecycleState,
  hasEvents: boolean,
): ContactTransition[] {
  const list: ContactTransition[] = [
    ...buildUpsertTransitions(from, hasEvents),
    ...buildSelectedCommonTransitions(from, emptyState),
    edge(from, "INGEST_VALID_FRESH_MESSAGE", activeState, [
      "STORE_EVENT_WITH_14D_TTL",
    ]),
    edge(from, "INGEST_EXPIRED_OR_UNDECRYPTED", from, ["DROP_MESSAGE"]),
    edge(from, "UI_CLEAR_EVENTS", emptyState, ["PURGE_CONTACT_EVENTS"]),
    edge(from, "REQUEST_PULL", from, ["SERVE_PRUNED_EVENTS"]),
  ];
  if (hasEvents) {
    list.push(
      edge(from, "TTL_14D_EXPIRED", emptyState, [
        "COMPACT_EXPIRED_FROM_DISK_AND_MEMORY",
      ]),
    );
  }
  if (isSendPermittedState(from)) {
    list.push(edge(from, "REQUEST_SEND", from, ["REQUIRE_FORCE_ASK_APPROVAL"]));
  }
  return list;
}

const TRANSITIONS: readonly ContactTransition[] = [
  edge("UNLISTED", "TARGET_GROUP_OR_INVALID", "BLOCKED_NON_INDIVIDUAL", [
    "DROP_PRE_DECRYPT",
  ]),
  ...buildUpsertTransitions("UNLISTED", false),
  ...buildUpsertTransitions("SELECTED_NONE", false),
  ...buildSelectedCommonTransitions("SELECTED_NONE", "SELECTED_NONE"),
  ...buildUpsertTransitions("SEND_ONLY", false),
  ...buildSelectedCommonTransitions("SEND_ONLY", "SEND_ONLY"),
  edge("SEND_ONLY", "REQUEST_SEND", "SEND_ONLY", [
    "REQUIRE_FORCE_ASK_APPROVAL",
  ]),
  ...buildPullStateTransitions(
    "PULL_ONLY_EMPTY",
    "PULL_ONLY_EMPTY",
    "PULL_ONLY_ACTIVE_EVENTS",
    false,
  ),
  ...buildPullStateTransitions(
    "PULL_ONLY_ACTIVE_EVENTS",
    "PULL_ONLY_EMPTY",
    "PULL_ONLY_ACTIVE_EVENTS",
    true,
  ),
  ...buildPullStateTransitions(
    "PULL_AND_SEND_EMPTY",
    "PULL_AND_SEND_EMPTY",
    "PULL_AND_SEND_ACTIVE_EVENTS",
    false,
  ),
  ...buildPullStateTransitions(
    "PULL_AND_SEND_ACTIVE_EVENTS",
    "PULL_AND_SEND_EMPTY",
    "PULL_AND_SEND_ACTIVE_EVENTS",
    true,
  ),
];

export const CONTACT_LIFECYCLE_FSM: FsmSpec<
  ContactLifecycleState,
  ContactLifecycleEvent,
  never,
  ContactLifecycleAction
> = {
  id: "contact_lifecycle_fsm",
  states: STATES,
  initial: "UNLISTED",
  terminalStates: ["BLOCKED_NON_INDIVIDUAL"],
  events: EVENTS,
  guards: [],
  actions: ACTIONS,
  defaultPolicy: "reject_fail_closed",
  transitions: TRANSITIONS,
  invariants: CONTACT_LIFECYCLE_INVARIANTS,
};
