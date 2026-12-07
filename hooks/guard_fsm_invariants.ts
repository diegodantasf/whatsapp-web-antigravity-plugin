import type { FsmInvariant } from "../shared/fsm_core.ts";

export type GuardState =
  | "START"
  | "CLASSIFY_TOOL"
  | "WA_MCP_DISPATCH"
  | "WA_PULL_POLICY_CHECK"
  | "WA_SEND_POLICY_CHECK"
  | "NON_WA_MCP_INSPECT"
  | "MCP_RESOURCE_INSPECT"
  | "FILE_TOOL_INSPECT"
  | "SHELL_PRECHECK"
  | "SHELL_TEST_EXEMPT_OR_MUTATE"
  | "DECIDE_ALLOW"
  | "DECIDE_FORCE_ASK"
  | "DECIDE_DENY";

export type GuardEvent =
  | "PAYLOAD_INVALID"
  | "PAYLOAD_VALID"
  | "WA_MCP_PARSE_ERROR"
  | "WA_MCP_MATCHED"
  | "WA_TOOL_READONLY_SAFE"
  | "WA_TOOL_PULL"
  | "WA_TOOL_SEND"
  | "WA_TOOL_UNKNOWN"
  | "ALLOWLIST_ERROR"
  | "POLICY_DENIED"
  | "POLICY_PERMITTED"
  | "NON_WA_MCP_MATCHED"
  | "NON_WA_MCP_SIDECAR_HIT"
  | "NON_WA_MCP_CLEAN"
  | "RESOURCE_MATCHED"
  | "RESOURCE_WHATSAPP_OR_CONFLICT"
  | "RESOURCE_CLEAN"
  | "FILE_TOOL_MATCHED"
  | "FILE_SIDECAR_OR_NT_OR_BAD_URI"
  | "FILE_PLUGIN_MUTATION"
  | "FILE_PLUGIN_DISABLED_DEFER"
  | "FILE_CLEAN"
  | "SHELL_TOOL_MATCHED"
  | "SHELL_CONFLICT_OR_SIDECAR_OR_BRIDGE_OR_BAILEYS"
  | "SHELL_ENCODED_PS"
  | "SHELL_PLUGIN_DISABLED_DEFER"
  | "SHELL_PRECHECK_CLEAN"
  | "SHELL_STRICT_TEST_RUN"
  | "SHELL_PLUGIN_MUTATION"
  | "SHELL_CLEAN"
  | "UNRELATED_TOOL"
  | "UNEXPECTED_ERROR";

export type GuardAction =
  "AUDIT_ALLOW" | "AUDIT_DENY" | "AUDIT_FORCE_ASK" | "FORMAT_EXACT_APPROVAL";

export const GUARD_TERMINAL_STATES: readonly GuardState[] = [
  "DECIDE_ALLOW",
  "DECIDE_FORCE_ASK",
  "DECIDE_DENY",
];

const STRICT_DENY_EVENTS = new Set<GuardEvent>([
  "PAYLOAD_INVALID",
  "WA_MCP_PARSE_ERROR",
  "WA_TOOL_UNKNOWN",
  "ALLOWLIST_ERROR",
  "POLICY_DENIED",
  "NON_WA_MCP_SIDECAR_HIT",
  "RESOURCE_WHATSAPP_OR_CONFLICT",
  "FILE_SIDECAR_OR_NT_OR_BAD_URI",
  "SHELL_CONFLICT_OR_SIDECAR_OR_BRIDGE_OR_BAILEYS",
  "UNEXPECTED_ERROR",
]);

const FORCE_ASK_ONLY_EVENTS = new Set<GuardEvent>([
  "FILE_PLUGIN_MUTATION",
  "SHELL_PLUGIN_MUTATION",
  "SHELL_ENCODED_PS",
]);

type GuardInvariant = FsmInvariant<GuardState, GuardEvent, never, GuardAction>;

export const GUARD_FSM_INVARIANTS: readonly GuardInvariant[] = [
  {
    id: "INV-GUARD-001",
    description:
      "defaultPolicy is reject_fail_closed (DECIDE_DENY) and every error/deny event goes strictly to DECIDE_DENY.",
    check: (spec) => {
      if (
        spec.defaultPolicy !== "reject_fail_closed" ||
        spec.failClosedState !== "DECIDE_DENY"
      ) {
        return {
          ok: false,
          detail: "GUARD_FSM must use reject_fail_closed -> DECIDE_DENY.",
        };
      }
      const bad = spec.transitions.find(
        (t) => STRICT_DENY_EVENTS.has(t.event) && t.to !== "DECIDE_DENY",
      );
      return bad
        ? {
            ok: false,
            detail: `Deny event ${bad.event} transitioned to ${bad.to}.`,
          }
        : { ok: true };
    },
  },
  {
    id: "INV-GUARD-002",
    description:
      "DECIDE_ALLOW is strictly unreachable from WA_SEND_POLICY_CHECK.",
    check: (_spec, graph) => {
      if (graph.canReach("WA_SEND_POLICY_CHECK", "DECIDE_ALLOW")) {
        return {
          ok: false,
          detail: "DECIDE_ALLOW is reachable from WA_SEND_POLICY_CHECK.",
        };
      }
      return { ok: true };
    },
  },
  {
    id: "INV-GUARD-003",
    description:
      "WA_TOOL_PULL only reaches DECIDE_ALLOW via WA_PULL_POLICY_CHECK + POLICY_PERMITTED.",
    check: (spec, graph) => {
      const pullEdges = spec.transitions.filter(
        (t) => t.event === "WA_TOOL_PULL",
      );
      if (
        pullEdges.length === 0 ||
        pullEdges.some((t) => t.to !== "WA_PULL_POLICY_CHECK")
      ) {
        return {
          ok: false,
          detail:
            "WA_TOOL_PULL must transition strictly to WA_PULL_POLICY_CHECK.",
        };
      }
      const allowFromPull = (
        graph.outgoing.get("WA_PULL_POLICY_CHECK") ?? []
      ).filter((t) => t.to === "DECIDE_ALLOW");
      if (
        allowFromPull.length !== 1 ||
        allowFromPull[0].event !== "POLICY_PERMITTED"
      ) {
        return {
          ok: false,
          detail:
            "WA_PULL_POLICY_CHECK must reach DECIDE_ALLOW only via POLICY_PERMITTED.",
        };
      }
      return { ok: true };
    },
  },
  {
    id: "INV-GUARD-004",
    description:
      "SHELL_STRICT_TEST_RUN is accepted only from SHELL_TEST_EXEMPT_OR_MUTATE after SHELL_PRECHECK_CLEAN.",
    check: (spec, graph) => {
      const testRunEdges = spec.transitions.filter(
        (t) => t.event === "SHELL_STRICT_TEST_RUN",
      );
      if (
        testRunEdges.length === 0 ||
        testRunEdges.some((t) => t.from !== "SHELL_TEST_EXEMPT_OR_MUTATE")
      ) {
        return {
          ok: false,
          detail:
            "SHELL_STRICT_TEST_RUN allowed outside SHELL_TEST_EXEMPT_OR_MUTATE.",
        };
      }
      const incoming = graph.incoming.get("SHELL_TEST_EXEMPT_OR_MUTATE") ?? [];
      if (
        incoming.length === 0 ||
        incoming.some(
          (t) =>
            t.from !== "SHELL_PRECHECK" || t.event !== "SHELL_PRECHECK_CLEAN",
        )
      ) {
        return {
          ok: false,
          detail:
            "SHELL_TEST_EXEMPT_OR_MUTATE has non-prechecked incoming edge.",
        };
      }
      return { ok: true };
    },
  },
  {
    id: "INV-GUARD-005",
    description:
      "FILE_PLUGIN_MUTATION, SHELL_PLUGIN_MUTATION, and SHELL_ENCODED_PS strictly transition to DECIDE_FORCE_ASK.",
    check: (spec) => {
      const bad = spec.transitions.find(
        (t) =>
          FORCE_ASK_ONLY_EVENTS.has(t.event) && t.to !== "DECIDE_FORCE_ASK",
      );
      return bad
        ? {
            ok: false,
            detail: `Force-ask event ${bad.event} transitioned to ${bad.to}.`,
          }
        : { ok: true };
    },
  },
  {
    id: "INV-GUARD-006",
    description:
      "GUARD_FSM is acyclic (strict DAG) and every non-terminal state reaches a terminal decision.",
    check: (spec, graph) => {
      if (graph.hasCycle) {
        return { ok: false, detail: "GUARD_FSM contains a cycle." };
      }
      for (const state of spec.states) {
        if (GUARD_TERMINAL_STATES.includes(state)) {
          continue;
        }
        const reachesTerminal = GUARD_TERMINAL_STATES.some((term) =>
          graph.canReach(state, term),
        );
        if (!reachesTerminal) {
          return {
            ok: false,
            detail: `Non-terminal state ${state} cannot reach any terminal decision.`,
          };
        }
      }
      return { ok: true };
    },
  },
];
