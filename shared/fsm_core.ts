import { assertNever } from "./types.ts";

export type FsmDefaultPolicy = "stay_noop" | "reject_fail_closed";

export interface FsmTransition<
  TState extends string,
  TEvent extends string,
  TGuard extends string = never,
  TAction extends string = string,
> {
  readonly from: TState;
  readonly event: TEvent;
  readonly guard?: TGuard;
  readonly to: TState;
  readonly actions: readonly TAction[];
}

export interface FsmGraph<
  TState extends string,
  TEvent extends string,
  TGuard extends string = never,
  TAction extends string = string,
> {
  readonly states: readonly TState[];
  readonly initial: TState;
  readonly terminalStates: readonly TState[];
  readonly outgoing: ReadonlyMap<
    TState,
    readonly FsmTransition<TState, TEvent, TGuard, TAction>[]
  >;
  readonly incoming: ReadonlyMap<
    TState,
    readonly FsmTransition<TState, TEvent, TGuard, TAction>[]
  >;
  readonly reachable: ReadonlySet<TState>;
  readonly unreachable: readonly TState[];
  readonly hasCycle: boolean;
  readonly canReach: (from: TState, target: TState) => boolean;
}

export interface FsmInvariantResult {
  readonly ok: boolean;
  readonly detail?: string;
}

export interface FsmInvariant<
  TState extends string,
  TEvent extends string,
  TGuard extends string = never,
  TAction extends string = string,
> {
  readonly id: string;
  readonly description: string;
  readonly check: (
    spec: FsmSpec<TState, TEvent, TGuard, TAction>,
    graph: FsmGraph<TState, TEvent, TGuard, TAction>,
  ) => FsmInvariantResult;
}

export interface FsmSpec<
  TState extends string,
  TEvent extends string,
  TGuard extends string = never,
  TAction extends string = string,
> {
  readonly id: string;
  readonly states: readonly TState[];
  readonly initial: TState;
  readonly terminalStates: readonly TState[];
  readonly events: readonly TEvent[];
  readonly guards: readonly TGuard[];
  readonly actions: readonly TAction[];
  readonly defaultPolicy: FsmDefaultPolicy;
  readonly failClosedState?: TState;
  readonly transitions: readonly FsmTransition<
    TState,
    TEvent,
    TGuard,
    TAction
  >[];
  readonly invariants: readonly FsmInvariant<TState, TEvent, TGuard, TAction>[];
}

export interface FsmStepResult<
  TState extends string,
  TAction extends string = string,
> {
  readonly matched: boolean;
  readonly rejected: boolean;
  readonly from: TState;
  readonly to: TState;
  readonly actions: readonly TAction[];
}

function bfsReachable<TState extends string>(
  start: TState,
  outgoing: ReadonlyMap<TState, readonly { readonly to: TState }[]>,
): Set<TState> {
  const visited = new Set<TState>([start]);
  const queue: TState[] = [start];
  for (let i = 0; i < queue.length; i += 1) {
    const current = queue[i];
    const edges = outgoing.get(current) ?? [];
    for (const edge of edges) {
      if (!visited.has(edge.to)) {
        visited.add(edge.to);
        queue.push(edge.to);
      }
    }
  }
  return visited;
}

function bfsCanReach<TState extends string>(
  from: TState,
  target: TState,
  outgoing: ReadonlyMap<TState, readonly { readonly to: TState }[]>,
): boolean {
  if (from === target) {
    return true;
  }
  const visited = new Set<TState>([from]);
  const queue: TState[] = [from];
  for (let i = 0; i < queue.length; i += 1) {
    const current = queue[i];
    const edges = outgoing.get(current) ?? [];
    for (const edge of edges) {
      if (edge.to === target) {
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

function detectCycle<TState extends string>(
  states: readonly TState[],
  outgoing: ReadonlyMap<TState, readonly { readonly to: TState }[]>,
): boolean {
  const color = new Map<TState, 0 | 1 | 2>();
  for (const state of states) {
    color.set(state, 0);
  }
  const visit = (node: TState): boolean => {
    color.set(node, 1);
    const edges = outgoing.get(node) ?? [];
    for (const edge of edges) {
      const nextColor = color.get(edge.to) ?? 0;
      if (nextColor === 1) {
        return true;
      }
      if (nextColor === 0 && visit(edge.to)) {
        return true;
      }
    }
    color.set(node, 2);
    return false;
  };
  for (const state of states) {
    if (color.get(state) === 0 && visit(state)) {
      return true;
    }
  }
  return false;
}

export function buildFsmGraph<
  TState extends string,
  TEvent extends string,
  TGuard extends string,
  TAction extends string,
>(
  spec: FsmSpec<TState, TEvent, TGuard, TAction>,
): FsmGraph<TState, TEvent, TGuard, TAction> {
  const outgoing = new Map<
    TState,
    FsmTransition<TState, TEvent, TGuard, TAction>[]
  >();
  const incoming = new Map<
    TState,
    FsmTransition<TState, TEvent, TGuard, TAction>[]
  >();
  for (const state of spec.states) {
    outgoing.set(state, []);
    incoming.set(state, []);
  }
  for (const transition of spec.transitions) {
    const outList = outgoing.get(transition.from);
    if (outList) {
      outList.push(transition);
    }
    const inList = incoming.get(transition.to);
    if (inList) {
      inList.push(transition);
    }
  }
  const reachable = bfsReachable(spec.initial, outgoing);
  const unreachable = spec.states.filter((s) => !reachable.has(s));
  const hasCycle = detectCycle(spec.states, outgoing);
  return {
    states: spec.states,
    initial: spec.initial,
    terminalStates: spec.terminalStates,
    outgoing,
    incoming,
    reachable,
    unreachable,
    hasCycle,
    canReach: (from, target) => bfsCanReach(from, target, outgoing),
  };
}

export function stepFsm<
  TState extends string,
  TEvent extends string,
  TGuard extends string,
  TAction extends string,
>(
  spec: FsmSpec<TState, TEvent, TGuard, TAction>,
  state: TState,
  event: TEvent,
  guard?: TGuard,
): FsmStepResult<TState, TAction> {
  let matched = spec.transitions.find(
    (t) => t.from === state && t.event === event && t.guard === guard,
  );
  if (!matched && guard !== undefined) {
    matched = spec.transitions.find(
      (t) => t.from === state && t.event === event && t.guard === undefined,
    );
  }
  if (matched) {
    return {
      matched: true,
      rejected: false,
      from: state,
      to: matched.to,
      actions: matched.actions,
    };
  }
  switch (spec.defaultPolicy) {
    case "stay_noop":
      return {
        matched: false,
        rejected: false,
        from: state,
        to: state,
        actions: [],
      };
    case "reject_fail_closed":
      return {
        matched: false,
        rejected: true,
        from: state,
        to: spec.failClosedState ?? state,
        actions: [],
      };
    default:
      return assertNever(
        spec.defaultPolicy,
        `Unhandled defaultPolicy in FSM "${spec.id}"`,
      );
  }
}
