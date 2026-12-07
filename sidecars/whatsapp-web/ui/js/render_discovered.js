import { postSidecarApi, toErrorMessage } from "./api.js";
import { el, replaceContent } from "./dom.js";

const EMPTY_DISCOVERED_TEXT =
  "No other 1:1 contacts discovered yet. Link WhatsApp or add contacts manually above.";

/**
 * Build a row for a discovered 1:1 contact with a Pull-only quick-select action.
 * @param {UiDiscoveredContact} contact
 * @param {UiStore} store
 * @param {(message: string) => void} onError
 * @returns {HTMLDivElement}
 */
function buildDiscoveredRow(contact, store, onError) {
  const displayName = contact.name || contact.pushName || contact.phone;
  const main = el("div", { className: "item-main" }, [
    el("span", { className: "item-title", text: displayName }),
    el("span", { className: "item-sub", text: contact.phone }),
  ]);

  const addBtn = el("button", {
    className: "btn btn-sm",
    text: "+ Select (Pull Only)",
    attrs: { type: "button" },
  });

  addBtn.addEventListener("click", () => {
    addBtn.disabled = true;
    void store
      .runMutation(() =>
        postSidecarApi("/api/contacts/upsert", {
          jid: contact.jid,
          lid: contact.lid,
          label: displayName,
          allowPull: true,
          allowSend: false,
          resolveCanonical: false,
        }),
      )
      .catch((err) => {
        onError(toErrorMessage(err));
      });
  });

  return el("div", { className: "item-row" }, [main, addBtn]);
}

/**
 * Render discovered 1:1 contact metadata entries and update count badge.
 * @param {HTMLElement} countEl
 * @param {HTMLElement} listEl
 * @param {readonly UiDiscoveredContact[] | undefined} discoveredContacts
 * @param {UiStore} store
 * @param {(message: string) => void} onError
 */
export function renderDiscovered(
  countEl,
  listEl,
  discoveredContacts,
  store,
  onError,
) {
  const items = discoveredContacts || [];
  countEl.textContent = `(${items.length})`;
  if (items.length === 0) {
    replaceContent(listEl, [
      el("div", { className: "empty", text: EMPTY_DISCOVERED_TEXT }),
    ]);
    return;
  }

  const rows = items.map((contact) =>
    buildDiscoveredRow(contact, store, onError),
  );
  replaceContent(listEl, rows);
}
