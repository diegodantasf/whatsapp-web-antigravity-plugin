import { buildFsmGraph, stepFsm, type FsmSpec } from "../shared/fsm_core.ts";
import { CONTACT_LIFECYCLE_FSM } from "../shared/contact_lifecycle_fsm.ts";
import { GUARD_FSM } from "../hooks/guard_fsm.ts";
import { CONNECTION_FSM } from "../sidecars/whatsapp-web/fsm/connection_fsm.ts";
import type { Diagnostic } from "./diagnostics.ts";
import {
  checkDeadStates,
  checkDeterminism,
  checkReachability,
  fsmErr,
} from "./verify_fsm_graph.ts";

function collectGuardedPairs<
  S extends string,
  E extends string,
  G extends string,
  A extends string,
>(
  spec: FsmSpec<S, E, G, A>,
  file: string,
  diags: Diagnostic[],
): Map<string, Set<string>> {
  const byPair = new Map<string, Set<string>>();
  for (const t of spec.transitions) {
    if (t.guard === undefined) continue;
    const key = `${t.from}::${t.event}`;
    const set = byPair.get(key) ?? new Set<string>();
    set.add(t.guard);
    byPair.set(key, set);
  }
  for (const [pair, covered] of byPair.entries()) {
    for (const guard of spec.guards) {
      if (!covered.has(guard)) {
        diags.push(
          fsmErr(
            "FSM-004",
            file,
            `${pair}[${guard}]`,
            "FSM-004: Guarded transitions must cover all declared guards",
            `Guarded edge "${pair}" omits guard "${guard}".`,
            "Transition for every guard.",
            `Add guard "${guard}" transition for "${pair}".`,
          ),
        );
      }
    }
  }
  return byPair;
}

function checkCompleteness<
  S extends string,
  E extends string,
  G extends string,
  A extends string,
>(spec: FsmSpec<S, E, G, A>, file: string, diags: Diagnostic[]): void {
  if (
    spec.failClosedState !== undefined &&
    !spec.states.includes(spec.failClosedState)
  ) {
    diags.push(
      fsmErr(
        "FSM-004",
        file,
        spec.failClosedState,
        "FSM-004: failClosedState must be declared",
        `failClosedState "${spec.failClosedState}" missing from STATES.`,
        "Valid state in spec.states.",
        `Declare "${spec.failClosedState}".`,
      ),
    );
    return;
  }
  const guardedPairs = collectGuardedPairs(spec, file, diags);
  const expectReject = spec.defaultPolicy === "reject_fail_closed";
  for (const state of spec.states) {
    for (const event of spec.events) {
      if (guardedPairs.has(`${state}::${event}`)) continue;
      const step = stepFsm(spec, state, event);
      if (step.matched) continue;
      const expectTo = expectReject ? (spec.failClosedState ?? state) : state;
      if (
        step.rejected !== expectReject ||
        step.to !== expectTo ||
        step.actions.length > 0
      ) {
        diags.push(
          fsmErr(
            "FSM-004",
            file,
            `${state}:${event}`,
            "FSM-004: Unhandled events must honor defaultPolicy cleanly",
            `Unhandled (${state}, ${event}) produced rejected=${String(step.rejected)}, to=${step.to}.`,
            `rejected=${String(expectReject)}, to=${expectTo}, actions=[].`,
            "Ensure stepFsm honors defaultPolicy cleanly.",
          ),
        );
      }
    }
  }
}

function checkInvariants<
  S extends string,
  E extends string,
  G extends string,
  A extends string,
>(spec: FsmSpec<S, E, G, A>, file: string, diags: Diagnostic[]): void {
  if (spec.invariants.length === 0) {
    diags.push(
      fsmErr(
        "FSM-005",
        file,
        spec.id,
        "FSM-005: Every FSM must define formal invariants",
        `FSM "${spec.id}" declares 0 invariants.`,
        ">= 1 invariant.",
        `Add formal invariants to ${file}.`,
      ),
    );
    return;
  }
  const graph = buildFsmGraph(spec);
  for (const inv of spec.invariants) {
    const res = inv.check(spec, graph);
    if (!res.ok) {
      diags.push(
        fsmErr(
          "FSM-005",
          file,
          inv.id,
          `${inv.id}: ${inv.description}`,
          res.detail ?? `Invariant ${inv.id} failed.`,
          `Invariant ${inv.id} holds across all states/edges.`,
          `Fix transition table in ${file}.`,
        ),
      );
    }
  }
}

export function verifyFsmSpec<
  S extends string,
  E extends string,
  G extends string,
  A extends string,
>(spec: FsmSpec<S, E, G, A>, filePath: string): Diagnostic[] {
  const diags: Diagnostic[] = [];
  checkReachability(spec, filePath, diags);
  checkDeadStates(spec, filePath, diags);
  checkDeterminism(spec, filePath, diags);
  checkCompleteness(spec, filePath, diags);
  checkInvariants(spec, filePath, diags);
  return diags;
}

export function verifyAllFsms(): Diagnostic[] {
  return [
    ...verifyFsmSpec(
      CONNECTION_FSM,
      "sidecars/whatsapp-web/fsm/connection_fsm.ts",
    ),
    ...verifyFsmSpec(GUARD_FSM, "hooks/guard_fsm.ts"),
    ...verifyFsmSpec(CONTACT_LIFECYCLE_FSM, "shared/contact_lifecycle_fsm.ts"),
  ];
}
