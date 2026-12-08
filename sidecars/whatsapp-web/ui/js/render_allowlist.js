import { postSidecarApi, toErrorMessage } from "./api.js";
import { el, replaceContent, textNode } from "./dom.js";

const EMPTY_ALLOWLIST_TEXT =
  "No contacts selected yet. Add a 1:1 phone number above — all unlisted contacts and groups are blocked by default.";

/**
 * Create a styled checkbox pill toggle for Pull or Send permission.
 * @param {string} labelText
 * @param {string} activeClass
 * @param {boolean} checked
 * @returns {{ label: HTMLLabelElement; input: HTMLInputElement }}
 */
function buildPermissionToggle(labelText, activeClass, checked) {
  const input = el("input", { attrs: { type: "checkbox" } });
  input.checked = Boolean(checked);
  const pillClass = checked ? `toggle-pill ${activeClass}` : "toggle-pill";
  const label = el("label", { className: pillClass }, [
    input,
    textNode(labelText),
  ]);
  return { label, input };
}

/**
 * Disable interactive controls on an allowlist contact row during mutation.
 * @param {HTMLInputElement} pullBox
 * @param {HTMLInputElement} sendBox
 * @param {HTMLButtonElement} syncBtn
 * @param {HTMLButtonElement} removeBtn
 */
function disableRowControls(pullBox, sendBox, syncBtn, removeBtn) {
  pullBox.disabled = true;
  sendBox.disabled = true;
  syncBtn.disabled = true;
  removeBtn.disabled = true;
}

/**
 * Bind Pull/Send toggles, Sync History, and Remove handlers for a contact row.
 * @param {UiContactEntry} contact
 * @param {{ pullBox: HTMLInputElement; sendBox: HTMLInputElement; syncBtn: HTMLButtonElement; removeBtn: HTMLButtonElement }} ctrls
 * @param {UiStore} store
 * @param {(message: string) => void} onError
 */
function bindAllowlistRowActions(contact, ctrls, store, onError) {
  const { pullBox, sendBox, syncBtn, removeBtn } = ctrls;
  const savePermissions = async () => {
    disableRowControls(pullBox, sendBox, syncBtn, removeBtn);
    try {
      await store.runMutation(() =>
        postSidecarApi("/api/contacts/upsert", {
          jid: contact.jid,
          label: contact.label,
          allowPull: pullBox.checked === true,
          allowSend: sendBox.checked === true,
          resolveCanonical: false,
        }),
      );
    } catch (err) {
      onError(toErrorMessage(err));
    }
  };
  pullBox.addEventListener("change", () => {
    void savePermissions();
  });
  sendBox.addEventListener("change", () => {
    void savePermissions();
  });
  syncBtn.addEventListener("click", () => {
    syncBtn.disabled = true;
    store.resetEventsSignature();
    void store
      .runMutation(() =>
        postSidecarApi("/api/history/backfill", { jid: contact.jid }),
      )
      .catch((err) => onError(toErrorMessage(err)))
      .finally(() => {
        syncBtn.disabled = !contact.allowPull;
      });
  });
  removeBtn.addEventListener("click", () => {
    disableRowControls(pullBox, sendBox, syncBtn, removeBtn);
    void store
      .runMutation(() =>
        postSidecarApi("/api/contacts/remove", { jid: contact.jid }),
      )
      .catch((err) => onError(toErrorMessage(err)));
  });
}

/**
 * Build a single allowlist contact row with Pull/Send toggles, Sync, and Remove actions.
 * @param {UiContactEntry} contact
 * @param {UiStore} store
 * @param {(message: string) => void} onError
 * @returns {HTMLDivElement}
 */
function buildAllowlistRow(contact, store, onError) {
  const main = el("div", { className: "item-main" }, [
    el("span", { className: "item-title", text: contact.label }),
    el("span", { className: "item-sub", text: contact.phone }),
  ]);
  const pullToggle = buildPermissionToggle(
    "Pull",
    "active-pull",
    contact.allowPull,
  );
  const sendToggle = buildPermissionToggle(
    "Send",
    "active-send",
    contact.allowSend,
  );
  const syncBtn = el("button", {
    className: "btn btn-sm",
    text: "Sync",
    attrs: { type: "button", title: "Backfill 14-day message history" },
  });
  syncBtn.disabled = !contact.allowPull;
  const removeBtn = el("button", {
    className: "btn btn-sm btn-danger",
    text: "Remove",
    attrs: { type: "button" },
  });
  bindAllowlistRowActions(
    contact,
    {
      pullBox: pullToggle.input,
      sendBox: sendToggle.input,
      syncBtn,
      removeBtn,
    },
    store,
    onError,
  );
  const controls = el("div", { className: "item-controls" }, [
    pullToggle.label,
    sendToggle.label,
    syncBtn,
    removeBtn,
  ]);
  return el("div", { className: "item-row" }, [main, controls]);
}

/**
 * Render selected allowlist contacts while preserving toggle stability during mutations.
 * @param {HTMLElement} container
 * @param {readonly UiContactEntry[] | undefined} contacts
 * @param {UiStore} store
 * @param {(message: string) => void} onError
 */
export function renderAllowlist(container, contacts, store, onError) {
  if (store.isMutating()) {
    return;
  }
  const list = contacts || [];
  const sig = JSON.stringify(
    list.map((c) => [c.jid, c.label, c.allowPull, c.allowSend]),
  );
  if (!store.shouldRenderAllowlist(sig)) {
    return;
  }

  if (list.length === 0) {
    replaceContent(container, [
      el("div", { className: "empty", text: EMPTY_ALLOWLIST_TEXT }),
    ]);
    return;
  }

  const rows = list.map((contact) =>
    buildAllowlistRow(contact, store, onError),
  );
  replaceContent(container, rows);
}
