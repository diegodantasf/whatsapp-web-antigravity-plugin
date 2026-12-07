const VALID_QR_DATA_URL_RE = /^data:image\/png;base64,[A-Za-z0-9+/=]+$/;

/** @type {Record<string, readonly [string, string]>} */
const STATUS_META = {
  connected: ["Connected", "badge-ok"],
  qr: ["Scan QR", "badge-warn"],
  connecting: ["Connecting...", "badge-warn"],
  logged_out: ["Logged Out", "badge-err"],
  error: ["Error", "badge-err"],
  disconnected: ["Disconnected", "badge-muted"],
};

/**
 * Resolve badge text and CSS class for a connection status string.
 * @param {string | undefined} status
 * @returns {readonly [string, string]}
 */
function resolveStatusBadge(status) {
  if (status && Object.hasOwn(STATUS_META, status)) {
    return STATUS_META[status];
  }
  return [status || "Unknown", "badge-muted"];
}

/**
 * Format the connection account summary text line.
 * @param {UiStatusSummary} summary
 * @returns {string}
 */
function formatAccountLine(summary) {
  if (summary.account) {
    const namePrefix = summary.account.name ? `${summary.account.name} ` : "";
    const handle = summary.account.phone || summary.account.jid || "";
    return `Signed in as ${namePrefix}(${handle})`;
  }
  if (summary.status === "qr") {
    return "Waiting for QR scan from your WhatsApp mobile app.";
  }
  return "Not linked yet.";
}

/**
 * Render or hide the PNG-validated QR code image container.
 * @param {UiStatusElements} els
 * @param {UiStatePayload} state
 * @param {string | undefined} status
 */
function renderQrCode(els, state, status) {
  if (
    typeof state.qrDataUrl === "string" &&
    VALID_QR_DATA_URL_RE.test(state.qrDataUrl) &&
    status === "qr"
  ) {
    els.qrImage.src = state.qrDataUrl;
    els.qrContainer.classList.remove("hidden");
  } else {
    els.qrContainer.classList.add("hidden");
  }
}

/**
 * Render connection status badge, account info, error banner, QR code,
 * allowlist summary counts, and event TTL badge.
 * @param {UiStatusElements} els
 * @param {UiStatePayload} state
 */
export function renderStatus(els, state) {
  const summary = state.summary || {};
  const [label, badgeClass] = resolveStatusBadge(summary.status);
  els.statusBadge.textContent = label;
  els.statusBadge.className = `badge ${badgeClass}`;
  els.accountInfo.textContent = formatAccountLine(summary);

  if (summary.lastError) {
    els.errorBanner.textContent = summary.lastError;
    els.errorBanner.classList.remove("hidden");
  } else {
    els.errorBanner.classList.add("hidden");
  }

  renderQrCode(els, state, summary.status);

  const selected = summary.selectedContactsCount || 0;
  const pullEnabled = summary.pullEnabledCount || 0;
  const sendEnabled = summary.sendEnabledCount || 0;
  els.allowlistCounts.textContent = `${selected} selected (${pullEnabled} pull, ${sendEnabled} send)`;

  if (summary.eventTtlDays) {
    els.ttlBadge.textContent = `${summary.eventTtlDays}-day TTL`;
  }
}
