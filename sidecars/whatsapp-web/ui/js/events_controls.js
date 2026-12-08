import { postSidecarApi, toErrorMessage } from "./api.js";
import { formatSyncFeedback } from "./events_model.js";
import { renderEvents, toggleAllEventClusters } from "./render_events.js";

/**
 * Show or hide an inline events card feedback banner (never cleared by polling).
 * @param {HTMLElement} node
 * @param {string} msg
 * @param {"error" | "info"} kind
 */
function setEventsFeedback(node, msg, kind) {
  node.textContent = msg;
  node.className = !msg
    ? "alert hidden"
    : kind === "error"
      ? "alert alert-error"
      : "alert alert-info";
}

/**
 * Bind Captured Events toolbar, sync, and clear controls.
 * @param {UiElements} els
 * @param {UiStore} store
 */
export function bindEventsControls(els, store) {
  const showFeedback = (
    /** @type {string} */ msg,
    /** @type {"error" | "info"} */ kind,
  ) => setEventsFeedback(els.eventsFeedback, msg, kind);

  els.btnSyncHistory.addEventListener("click", () => {
    showFeedback("", "info");
    els.btnSyncHistory.disabled = true;
    void store
      .runMutation(() => {
        store.resetEventsSignature();
        return postSidecarApi("/api/history/backfill", {});
      })
      .then((res) => {
        showFeedback(
          formatSyncFeedback(/** @type {BackfillRunResponse} */ (res)),
          "info",
        );
      })
      .catch((err) => showFeedback(toErrorMessage(err), "error"))
      .finally(() => {
        els.btnSyncHistory.disabled = Boolean(
          store.getLastState()?.summary?.backfill?.running,
        );
      });
  });

  els.btnClearEvents.addEventListener("click", () => {
    showFeedback("", "info");
    els.btnClearEvents.disabled = true;
    els.eventsFilter.value = "";
    store.setEventsFilter("");
    store.resetEventsSignature();
    void store
      .runMutation(() => postSidecarApi("/api/events/clear"))
      .then(() => showFeedback("Cleared all captured events.", "info"))
      .catch((err) => showFeedback(toErrorMessage(err), "error"))
      .finally(() => {
        const count = store.getLastState()?.summary?.bufferedEventsCount || 0;
        els.btnClearEvents.disabled = count === 0;
      });
  });

  els.btnToggleClusters.addEventListener("click", () => {
    toggleAllEventClusters(els.eventsList, els.btnToggleClusters, store);
  });

  els.eventsFilter.addEventListener("input", () => {
    store.setEventsFilter(els.eventsFilter.value);
    const last = store.getLastState();
    if (!last) return;
    renderEvents(
      {
        container: els.eventsList,
        countEl: els.eventsCount,
        toggleBtn: els.btnToggleClusters,
        clearBtn: els.btnClearEvents,
      },
      last.recentEvents,
      last.allowlist,
      last.summary?.bufferedEventsCount || 0,
      store,
    );
  });
}
