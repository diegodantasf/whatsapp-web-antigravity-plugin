import { postSidecarApi, toErrorMessage } from "./api.js";
import { renderEvents } from "./render_events.js";

const SEARCH_DEBOUNCE_MS = 180;
const NO_SEARCH_MATCHES_TEXT = "No captured events matched your search.";

/**
 * Show or hide an inline status message with safe textContent.
 * @param {HTMLElement} node
 * @param {string} msg
 */
function setSearchStatus(node, msg) {
  if (!msg) {
    node.classList.add("hidden");
    node.textContent = "";
  } else {
    node.textContent = msg;
    node.classList.remove("hidden");
  }
}

/**
 * Execute one SQLite FTS5 search request and render matches if still current.
 * @param {{
 *   els: UiElements;
 *   getStore: () => UiStore | null;
 *   getLatestState: () => UiStatePayload | null;
 *   showError: (msg: string) => void;
 *   isCurrent: (seq: number, query: string) => boolean;
 * }} ctx
 * @param {number} seq
 * @param {string} query
 * @returns {Promise<void>}
 */
async function executeSearchRequest(ctx, seq, query) {
  const store = ctx.getStore();
  if (!store) return;
  try {
    /** @type {SearchEventsResponse} */
    const res = await postSidecarApi("/api/events/search", {
      query,
      limit: 50,
    });
    if (!ctx.isCurrent(seq, query)) return;
    const matches = res.events || [];
    const label = matches.length === 1 ? "match" : "matches";
    setSearchStatus(
      ctx.els.eventsSearchStatus,
      `Showing ${matches.length} ${label} for "${query}".`,
    );
    renderEvents(
      ctx.els.eventsList,
      matches,
      ctx.getLatestState()?.allowlist,
      store,
      NO_SEARCH_MATCHES_TEXT,
    );
  } catch (err) {
    if (ctx.isCurrent(seq, query)) ctx.showError(toErrorMessage(err));
  }
}

/**
 * Create a debounced SQLite FTS5 search controller for the Captured Events card.
 * @param {UiElements} els
 * @param {() => UiStore | null} getStore
 * @param {() => UiStatePayload | null} getLatestState
 * @param {(msg: string) => void} showError
 */
export function createEventSearchController(
  els,
  getStore,
  getLatestState,
  showError,
) {
  let activeQuery = "";
  let searchSeq = 0;
  /** @type {number | null} */
  let debounceTimer = null;

  const ctx = {
    els,
    getStore,
    getLatestState,
    showError,
    isCurrent: (/** @type {number} */ seq, /** @type {string} */ query) =>
      seq === searchSeq && activeQuery === query,
  };

  function clearSearch() {
    if (debounceTimer !== null) {
      window.clearTimeout(debounceTimer);
      debounceTimer = null;
    }
    activeQuery = "";
    searchSeq += 1;
    els.inputEventSearch.value = "";
    els.btnClearSearch.classList.add("hidden");
    setSearchStatus(els.eventsSearchStatus, "");
    const store = getStore();
    const state = getLatestState();
    if (store && state) {
      store.resetEventsSignature();
      renderEvents(els.eventsList, state.recentEvents, state.allowlist, store);
    }
  }

  els.inputEventSearch.addEventListener("input", () => {
    const next = els.inputEventSearch.value.trim();
    activeQuery = next;
    els.btnClearSearch.classList.toggle("hidden", next.length === 0);
    if (debounceTimer !== null) {
      window.clearTimeout(debounceTimer);
      debounceTimer = null;
    }
    if (!next) {
      clearSearch();
      return;
    }
    debounceTimer = window.setTimeout(() => {
      debounceTimer = null;
      void executeSearchRequest(ctx, ++searchSeq, next);
    }, SEARCH_DEBOUNCE_MS);
  });

  els.btnClearSearch.addEventListener("click", clearSearch);
  return {
    isActive: () => activeQuery.length > 0,
    refreshActive: () => {
      if (activeQuery) void executeSearchRequest(ctx, ++searchSeq, activeQuery);
    },
    clear: clearSearch,
  };
}
