import { buildFsmGraph, type FsmSpec } from "../shared/fsm_core.ts";
import { errDiag, type Diagnostic } from "./diagnostics.ts";

export function fsmErr(
  ruleId: string,
  file: string,
  sym: string,
  inv: string,
  obs: string,
  exp: string,
  fix: string,
): Diagnostic {
  return errDiag(ruleId, file, 1, 1, sym, inv, obs, exp, fix);
}

function checkTransitionRefs<
  S extends string,
  E extends string,
  G extends string,
  A extends string,
>(
  spec: FsmSpec<S, E, G, A>,
  file: string,
  states: ReadonlySet<string>,
  diags: Diagnostic[],
): void {
  const events = new Set<string>(spec.events);
  const guards = new Set<string>(spec.guards);
  const actions = new Set<string>(spec.actions);
  for (const t of spec.transitions) {
    const edge = `${t.from} --${t.event}--> ${t.to}`;
    if (!states.has(t.from) || !states.has(t.to) || !events.has(t.event)) {
      diags.push(
        fsmErr(
          "FSM-001",
          file,
          edge,
          "FSM-001: Transition states/events must be declared",
          `Undeclared state or event in "${edge}".`,
          "All states/events declared in spec.",
          `Declare all states/events in ${file}.`,
        ),
      );
    }
    if (t.guard !== undefined && !guards.has(t.guard)) {
      diags.push(
        fsmErr(
          "FSM-001",
          file,
          t.guard,
          "FSM-001: Transition guard must be declared",
          `Undeclared guard "${t.guard}" on "${edge}".`,
          "Guard declared in spec.guards.",
          `Add "${t.guard}" to GUARDS.`,
        ),
      );
    }
    for (const act of t.actions) {
      if (!actions.has(act)) {
        diags.push(
          fsmErr(
            "FSM-001",
            file,
            act,
            "FSM-001: Transition actions must be declared",
            `Undeclared action "${act}" on "${edge}".`,
            "Action declared in spec.actions.",
            `Add "${act}" to ACTIONS.`,
          ),
        );
      }
    }
  }
}

function checkUnusedDeclarations<
  S extends string,
  E extends string,
  G extends string,
  A extends string,
>(spec: FsmSpec<S, E, G, A>, file: string, diags: Diagnostic[]): void {
  const usedEvents = new Set<string>();
  const usedGuards = new Set<string>();
  const usedActions = new Set<string>();
  for (const t of spec.transitions) {
    usedEvents.add(t.event);
    if (t.guard !== undefined) usedGuards.add(t.guard);
    for (const act of t.actions) usedActions.add(act);
  }
  for (const ev of spec.events) {
    if (!usedEvents.has(ev)) {
      diags.push(
        fsmErr(
          "FSM-001",
          file,
          ev,
          "FSM-001: Every declared FSM event must be referenced by at least one transition",
          `Declared event "${ev}" in "${spec.id}" is unused by any transition.`,
          "0 dead declared events.",
          `Remove unused event "${ev}" or add a valid transition for it.`,
        ),
      );
    }
  }
  for (const g of spec.guards) {
    if (!usedGuards.has(g)) {
      diags.push(
        fsmErr(
          "FSM-001",
          file,
          g,
          "FSM-001: Every declared FSM guard must be referenced by at least one transition",
          `Declared guard "${g}" in "${spec.id}" is unused by any transition.`,
          "0 dead declared guards.",
          `Remove unused guard "${g}" or attach it to a transition.`,
        ),
      );
    }
  }
  for (const act of spec.actions) {
    if (!usedActions.has(act)) {
      diags.push(
        fsmErr(
          "FSM-001",
          file,
          act,
          "FSM-001: Every declared FSM action must be emitted by at least one transition",
          `Declared action "${act}" in "${spec.id}" is unused by any transition.`,
          "0 dead declared actions.",
          `Remove unused action "${act}" or emit it from a transition.`,
        ),
      );
    }
  }
}

export function checkReachability<
  S extends string,
  E extends string,
  G extends string,
  A extends string,
>(spec: FsmSpec<S, E, G, A>, file: string, diags: Diagnostic[]): void {
  const states = new Set<string>(spec.states);
  if (!states.has(spec.initial)) {
    diags.push(
      fsmErr(
        "FSM-001",
        file,
        spec.initial,
        "FSM-001: Initial state must be declared",
        `Initial state "${spec.initial}" missing from STATES.`,
        "spec.initial in spec.states.",
        `Add "${spec.initial}" to STATES.`,
      ),
    );
  }
  for (const term of spec.terminalStates) {
    if (!states.has(term)) {
      diags.push(
        fsmErr(
          "FSM-001",
          file,
          term,
          "FSM-001: Terminal states must be declared",
          `Terminal state "${term}" missing from STATES.`,
          "Every terminal state in spec.states.",
          `Declare "${term}" in STATES.`,
        ),
      );
    }
  }
  checkTransitionRefs(spec, file, states, diags);
  checkUnusedDeclarations(spec, file, diags);
  for (const state of buildFsmGraph(spec).unreachable) {
    diags.push(
      fsmErr(
        "FSM-001",
        file,
        state,
        "FSM-001: Every declared FSM state must be reachable",
        `State "${state}" unreachable from "${spec.initial}".`,
        "0 unreachable states.",
        `Add transition path to "${state}" or remove dead state.`,
      ),
    );
  }
}

export function checkDeadStates<
  S extends string,
  E extends string,
  G extends string,
  A extends string,
>(spec: FsmSpec<S, E, G, A>, file: string, diags: Diagnostic[]): void {
  const graph = buildFsmGraph(spec);
  const terminals = new Set<string>(spec.terminalStates);
  for (const state of spec.states) {
    const out = (graph.outgoing.get(state) ?? []).length;
    if (terminals.has(state) && out > 0) {
      diags.push(
        fsmErr(
          "FSM-002",
          file,
          state,
          "FSM-002: Terminal states must have 0 outgoing transitions",
          `Terminal "${state}" has ${out} outgoing edge(s).`,
          "0 outgoing edges.",
          `Remove outgoing edges from "${state}".`,
        ),
      );
    } else if (!terminals.has(state) && out === 0) {
      diags.push(
        fsmErr(
          "FSM-002",
          file,
          state,
          "FSM-002: Non-terminal states must have >= 1 outgoing transition",
          `Non-terminal "${state}" is a dead state.`,
          ">= 1 outgoing edge.",
          `Add outgoing transition from "${state}".`,
        ),
      );
    }
  }
}

export function checkDeterminism<
  S extends string,
  E extends string,
  G extends string,
  A extends string,
>(spec: FsmSpec<S, E, G, A>, file: string, diags: Diagnostic[]): void {
  const exactKeys = new Set<string>();
  const guarded = new Set<string>();
  const unguarded = new Set<string>();
  for (const t of spec.transitions) {
    const pair = `${t.from}::${t.event}`;
    const exact = `${pair}::${t.guard ?? "<unguarded>"}`;
    if (exactKeys.has(exact)) {
      diags.push(
        fsmErr(
          "FSM-003",
          file,
          exact,
          "FSM-003: Zero duplicate (state, event, guard) edges",
          `Duplicate transition "${exact}".`,
          "Unique transition key.",
          `Deduplicate "${exact}".`,
        ),
      );
    }
    exactKeys.add(exact);
    if (t.guard !== undefined) guarded.add(pair);
    else unguarded.add(pair);
  }
  for (const pair of guarded) {
    if (unguarded.has(pair)) {
      diags.push(
        fsmErr(
          "FSM-003",
          file,
          pair,
          "FSM-003: Cannot mix guarded and unguarded transitions",
          `Ambiguous guarded + unguarded edges on "${pair}".`,
          "Disjoint guarded edges or single unguarded edge.",
          `Use mutually exclusive guards on "${pair}".`,
        ),
      );
    }
  }
}
