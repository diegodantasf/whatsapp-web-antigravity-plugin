import { postSidecarApi, toErrorMessage } from "./api.js";

/**
 * @typedef {object} StoreInternalState
 * @property {Map<string, boolean>} clusterOpenState
 * @property {Map<string, number>} clusterScrollState
 * @property {string} eventsFilter
 * @property {UiStatePayload | null} lastState
 * @property {string} lastEventsSignature
 * @property {string} lastAllowlistSignature
 * @property {number} refreshSeq
 * @property {number} minValidRefreshSeq
 * @property {number} pendingMutations
 * @property {boolean} isRefreshing
 * @property {boolean} refreshQueued
 * @property {(state: UiStatePayload, store: UiStore) => void} onState
 * @property {(message: string) => void} onError
 * @property {UiStore | null} storeRef
 */

/**
 * Fetch fresh UI state while suppressing stale poll snapshots that started before a mutation.
 * @param {StoreInternalState} ctx
 * @param {boolean} force
 * @returns {Promise<void>}
 */
async function runRefresh(ctx, force) {
  if (ctx.isRefreshing) {
    if (force) ctx.refreshQueued = true;
    return;
  }
  if (!force && ctx.pendingMutations > 0) {
    return;
  }

  ctx.isRefreshing = true;
  const seq = ++ctx.refreshSeq;
  try {
    /** @type {UiStatePayload} */
    const state = await postSidecarApi("/api/state");
    if (seq < ctx.minValidRefreshSeq || ctx.pendingMutations > 0) {
      return;
    }
    if (ctx.storeRef) {
      ctx.lastState = state;
      ctx.onState(state, ctx.storeRef);
    }
  } catch (err) {
    ctx.onError(toErrorMessage(err));
  } finally {
    ctx.isRefreshing = false;
    if (ctx.refreshQueued) {
      ctx.refreshQueued = false;
      void runRefresh(ctx, true);
    }
  }
}

/**
 * Run a state-mutating request, invalidating any older in-flight polls and forcing a refresh after.
 * @template T
 * @param {StoreInternalState} ctx
 * @param {() => Promise<T>} fn
 * @returns {Promise<T>}
 */
async function executeMutation(ctx, fn) {
  ctx.pendingMutations += 1;
  ctx.minValidRefreshSeq = ctx.refreshSeq + 1;
  try {
    return await fn();
  } finally {
    ctx.pendingMutations -= 1;
    ctx.lastAllowlistSignature = "";
    await runRefresh(ctx, true);
  }
}

/**
 * Create the UI store coordinating polling races, mutations, render signatures,
 * and persistent `<details>` open/closed state for event clusters.
 * @param {UiStoreOptions} options
 * @returns {UiStore}
 */
export function createUiStore(options) {
  /** @type {StoreInternalState} */
  const ctx = {
    clusterOpenState: new Map(),
    clusterScrollState: new Map(),
    eventsFilter: "",
    lastState: null,
    lastEventsSignature: "",
    lastAllowlistSignature: "",
    refreshSeq: 0,
    minValidRefreshSeq: 0,
    pendingMutations: 0,
    isRefreshing: false,
    refreshQueued: false,
    onState: options.onState,
    onError: options.onError,
    storeRef: null,
  };

  /** @type {UiStore} */
  const store = {
    clusterOpenState: ctx.clusterOpenState,
    clusterScrollState: ctx.clusterScrollState,
    getEventsFilter() {
      return ctx.eventsFilter;
    },
    setEventsFilter(query) {
      ctx.eventsFilter = query;
    },
    getLastState() {
      return ctx.lastState;
    },
    isMutating() {
      return ctx.pendingMutations > 0;
    },
    shouldRenderAllowlist(signature) {
      if (
        ctx.pendingMutations > 0 ||
        signature === ctx.lastAllowlistSignature
      ) {
        return false;
      }
      ctx.lastAllowlistSignature = signature;
      return true;
    },
    shouldRenderEvents(signature) {
      if (signature === ctx.lastEventsSignature) {
        return false;
      }
      ctx.lastEventsSignature = signature;
      return true;
    },
    resetEventsSignature() {
      ctx.lastEventsSignature = "";
    },
    runMutation(fn) {
      return executeMutation(ctx, fn);
    },
    refresh(force = false) {
      return runRefresh(ctx, force);
    },
  };

  ctx.storeRef = store;
  return store;
}
