import { postSidecarApi, toErrorMessage } from "./js/api.js";
import { byId } from "./js/dom.js";
import { createEventSearchController } from "./js/event_search.js";
import { renderAllowlist } from "./js/render_allowlist.js";
import { renderAudit } from "./js/render_audit.js";
import { renderDiscovered } from "./js/render_discovered.js";
import { renderEvents } from "./js/render_events.js";
import { renderStatus } from "./js/render_status.js";
import { createUiStore } from "./js/store.js";
import { initThemeSync } from "./js/theme.js";

/**
 * Resolve and validate all static DOM elements declared in index.html.
 * @returns {UiElements}
 */
function collectElements() {
  return {
    statusBadge: byId("status-badge"),
    accountInfo: byId("account-info"),
    errorBanner: byId("error-banner"),
    qrContainer: byId("qr-container"),
    qrImage: byId("qr-image", HTMLImageElement),
    allowlistCounts: byId("allowlist-counts"),
    allowlistList: byId("allowlist-list"),
    discoveredCount: byId("discovered-count"),
    discoveredList: byId("discovered-list"),
    ttlBadge: byId("ttl-badge"),
    backfillStatus: byId("backfill-status"),
    eventsList: byId("events-list"),
    auditList: byId("audit-list"),
    form: byId("add-contact-form", HTMLFormElement),
    inputPhone: byId("input-phone", HTMLInputElement),
    inputLabel: byId("input-label", HTMLInputElement),
    inputPull: byId("input-pull", HTMLInputElement),
    inputSend: byId("input-send", HTMLInputElement),
    formError: byId("form-error"),
    formInfo: byId("form-info"),
    btnConnect: byId("btn-connect", HTMLButtonElement),
    btnDisconnect: byId("btn-disconnect", HTMLButtonElement),
    btnLogout: byId("btn-logout", HTMLButtonElement),
    logoutConfirm: byId("logout-confirm"),
    btnLogoutConfirm: byId("btn-logout-confirm", HTMLButtonElement),
    btnLogoutCancel: byId("btn-logout-cancel", HTMLButtonElement),
    btnSyncHistory: byId("btn-sync-history", HTMLButtonElement),
    btnClearEvents: byId("btn-clear-events", HTMLButtonElement),
    inputEventSearch: byId("input-event-search", HTMLInputElement),
    btnClearSearch: byId("btn-clear-search", HTMLButtonElement),
    eventsSearchStatus: byId("events-search-status"),
  };
}

/**
 * Show or hide an inline alert element with safe text content.
 * @param {HTMLElement} node
 * @param {string} msg
 */
function setAlertMessage(node, msg) {
  if (!msg) {
    node.classList.add("hidden");
    node.textContent = "";
  } else {
    node.textContent = msg;
    node.classList.remove("hidden");
  }
}

/**
 * Disable a button while an async action runs, re-enabling it afterward.
 * @param {HTMLButtonElement} btn
 * @param {() => Promise<void>} fn
 * @returns {Promise<void>}
 */
async function withButtonDisabled(btn, fn) {
  btn.disabled = true;
  try {
    await fn();
  } finally {
    btn.disabled = false;
  }
}

/**
 * Format post-submit WhatsApp lookup feedback for an allowlist upsert response.
 * @param {UpsertContactResponse} res
 * @returns {string}
 */
function formatUpsertFeedback(res) {
  const phone = res.contact?.phone || "";
  if (res.resolvedFrom && phone) {
    return `Auto-resolved ${res.resolvedFrom} \u2192 ${phone} (canonical WhatsApp JID).`;
  }
  if (res.verifiedOnWhatsApp === false && phone) {
    return `Saved ${phone} (not confirmed via WhatsApp lookup; double-check digits if messages do not deliver).`;
  }
  if (res.verifiedOnWhatsApp === true && phone) {
    return `Verified ${phone} on WhatsApp.`;
  }
  return "";
}

/**
 * Bind the add-contact form submission handler.
 * @param {UiElements} els
 * @param {UiStore} store
 * @param {(msg: string) => void} showFormError
 * @param {(msg: string) => void} showFormInfo
 */
function bindAddContactForm(els, store, showFormError, showFormInfo) {
  els.form.addEventListener("submit", async (event) => {
    event.preventDefault();
    showFormError("");
    showFormInfo("");

    const rawSubmit = els.form.querySelector('button[type="submit"]');
    const submitBtn = rawSubmit instanceof HTMLButtonElement ? rawSubmit : null;
    if (submitBtn) submitBtn.disabled = true;

    try {
      /** @type {UpsertContactResponse} */
      const res = await store.runMutation(() =>
        postSidecarApi("/api/contacts/upsert", {
          phone: els.inputPhone.value.trim(),
          label: els.inputLabel.value.trim(),
          allowPull: els.inputPull.checked === true,
          allowSend: els.inputSend.checked === true,
          resolveCanonical: true,
        }),
      );
      els.inputPhone.value = "";
      els.inputLabel.value = "";
      els.inputPull.checked = true;
      els.inputSend.checked = false;
      const feedback = formatUpsertFeedback(res);
      if (feedback) {
        showFormInfo(feedback);
      }
    } catch (err) {
      showFormError(toErrorMessage(err));
    } finally {
      if (submitBtn) submitBtn.disabled = false;
    }
  });
}

/**
 * Run a button-triggered mutation with loading disable state and error reporting.
 * @param {HTMLButtonElement} btn
 * @param {() => Promise<unknown>} action
 * @param {(msg: string) => void} showError
 */
function runButtonMutation(btn, action, showError) {
  void withButtonDisabled(btn, async () => {
    try {
      await action();
    } catch (err) {
      showError(toErrorMessage(err));
    }
  });
}

/**
 * Bind inline Reset & Re-Pair confirmation controls (sandbox-safe, no window.confirm).
 * @param {UiElements} els
 * @param {UiStore} store
 * @param {(msg: string) => void} showConnError
 */
function bindLogoutConfirmation(els, store, showConnError) {
  els.btnLogout.addEventListener("click", () => {
    els.logoutConfirm.classList.toggle("hidden");
  });

  els.btnLogoutCancel.addEventListener("click", () => {
    els.logoutConfirm.classList.add("hidden");
  });

  els.btnLogoutConfirm.addEventListener("click", () => {
    els.logoutConfirm.classList.add("hidden");
    els.btnLogout.disabled = true;
    runButtonMutation(
      els.btnLogoutConfirm,
      async () => {
        try {
          store.resetEventsSignature();
          await store.runMutation(() => postSidecarApi("/api/logout"));
        } finally {
          els.btnLogout.disabled = false;
        }
      },
      showConnError,
    );
  });
}

/**
 * Bind connection lifecycle and event-clearing buttons.
 * @param {UiElements} els
 * @param {UiStore} store
 * @param {(msg: string) => void} showConnError
 */
function bindActionButtons(els, store, showConnError) {
  els.btnConnect.addEventListener("click", () => {
    runButtonMutation(
      els.btnConnect,
      () => store.runMutation(() => postSidecarApi("/api/connect")),
      showConnError,
    );
  });

  els.btnDisconnect.addEventListener("click", () => {
    runButtonMutation(
      els.btnDisconnect,
      () => store.runMutation(() => postSidecarApi("/api/disconnect")),
      showConnError,
    );
  });

  bindLogoutConfirmation(els, store, showConnError);

  els.btnSyncHistory.addEventListener("click", () => {
    runButtonMutation(
      els.btnSyncHistory,
      async () => {
        store.resetEventsSignature();
        await store.runMutation(() =>
          postSidecarApi("/api/history/backfill", {}),
        );
      },
      showConnError,
    );
  });

  els.btnClearEvents.addEventListener("click", () => {
    runButtonMutation(
      els.btnClearEvents,
      () => {
        store.resetEventsSignature();
        return store.runMutation(() => postSidecarApi("/api/events/clear"));
      },
      showConnError,
    );
  });
}

/**
 * Boot the WhatsApp Web sidecar UI module.
 */
function initApp() {
  initThemeSync();
  const els = collectElements();
  const showFormError = (/** @type {string} */ msg) =>
    setAlertMessage(els.formError, msg);
  const showFormInfo = (/** @type {string} */ msg) =>
    setAlertMessage(els.formInfo, msg);
  /** @type {UiStatePayload | null} */
  let latestState = null;
  /** @type {UiStore | null} */
  let storeRef = null;
  const searchCtrl = createEventSearchController(
    els,
    () => storeRef,
    () => latestState,
    showFormError,
  );

  const store = createUiStore({
    onState: (state, uiStore) => {
      latestState = state;
      renderStatus(els, state);
      renderAllowlist(
        els.allowlistList,
        state.allowlist,
        uiStore,
        showFormError,
      );
      renderDiscovered(
        els.discoveredCount,
        els.discoveredList,
        state.discoveredContacts,
        uiStore,
        showFormError,
      );
      if (searchCtrl.isActive()) {
        searchCtrl.refreshActive();
      } else {
        renderEvents(
          els.eventsList,
          state.recentEvents,
          state.allowlist,
          uiStore,
        );
      }
      renderAudit(els.auditList, state.recentAudit);
    },
    onError: (msg) => {
      setAlertMessage(
        els.errorBanner,
        msg || "Failed to refresh sidecar state.",
      );
    },
  });
  storeRef = store;

  const showConnError = (/** @type {string} */ msg) =>
    setAlertMessage(els.errorBanner, msg);
  bindAddContactForm(els, store, showFormError, showFormInfo);
  bindActionButtons(els, store, showConnError);

  void store.refresh(true);
  window.setInterval(() => {
    void store.refresh(false);
  }, 3000);
}

initApp();
