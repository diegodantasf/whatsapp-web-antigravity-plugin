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
 * Format compact retroactive history backfill status for the Captured Events card.
 * @param {UiBackfillSummary | undefined} backfill
 * @returns {string}
 */
function formatBackfillLine(backfill) {
  if (!backfill) return "";
  if (backfill.running) {
    return "Syncing 14-day retroactive history for pull-allowed contacts...";
  }
  const contacts = backfill.contacts || [];
  const needsAnchor = contacts.filter((c) => c.state === "needs_anchor").length;
  const timedOut = contacts.filter((c) => c.state === "timed_out").length;
  const completed = contacts.filter((c) => c.state === "complete").length;
  const parts = [];
  if (backfill.totalHistoryIngested > 0) {
    parts.push(`${backfill.totalHistoryIngested} retroactive loaded`);
  }
  if (completed > 0) {
    parts.push(`${completed} synced`);
  }
  if (needsAnchor > 0) {
    parts.push(`${needsAnchor} awaiting 1st message or Reset & Re-Pair`);
  }
  if (timedOut > 0) {
    parts.push(`${timedOut} phone timeout`);
  }
  return parts.length > 0 ? `History sync: ${parts.join(" \u2022 ")}` : "";
}

/**
 * Render connection status badge, account info, error banner, QR code,
 * allowlist summary counts, event TTL badge, and history backfill status.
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

  const backfillRunning = Boolean(summary.backfill?.running);
  els.btnSyncHistory.textContent = backfillRunning
    ? "Syncing..."
    : "Sync 14d History";
  if (backfillRunning) {
    els.btnSyncHistory.disabled = true;
  }

  const backfillText = formatBackfillLine(summary.backfill);
  if (backfillText) {
    els.backfillStatus.textContent = backfillText;
    els.backfillStatus.classList.remove("hidden");
  } else {
    els.backfillStatus.textContent = "";
    els.backfillStatus.classList.add("hidden");
  }
}
