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
 * @param {HTMLButtonElement} removeBtn
 */
function disableRowControls(pullBox, sendBox, removeBtn) {
  pullBox.disabled = true;
  sendBox.disabled = true;
  removeBtn.disabled = true;
}

/**
 * Build a single allowlist contact row with Pull/Send toggles and Remove action.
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
  const removeBtn = el("button", {
    className: "btn btn-sm btn-danger",
    text: "Remove",
    attrs: { type: "button" },
  });

  const savePermissions = async () => {
    disableRowControls(pullToggle.input, sendToggle.input, removeBtn);
    try {
      await store.runMutation(() =>
        postSidecarApi("/api/contacts/upsert", {
          jid: contact.jid,
          label: contact.label,
          allowPull: pullToggle.input.checked === true,
          allowSend: sendToggle.input.checked === true,
          resolveCanonical: false,
        }),
      );
    } catch (err) {
      onError(toErrorMessage(err));
    }
  };

  pullToggle.input.addEventListener("change", () => {
    void savePermissions();
  });
  sendToggle.input.addEventListener("change", () => {
    void savePermissions();
  });

  removeBtn.addEventListener("click", () => {
    disableRowControls(pullToggle.input, sendToggle.input, removeBtn);
    void store
      .runMutation(() =>
        postSidecarApi("/api/contacts/remove", { jid: contact.jid }),
      )
      .catch((err) => {
        onError(toErrorMessage(err));
      });
  });

  const controls = el("div", { className: "item-controls" }, [
    pullToggle.label,
    sendToggle.label,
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
