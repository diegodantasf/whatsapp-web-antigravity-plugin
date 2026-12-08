/**
 * Extract numeric Unix seconds for sorting captured events.
 * @param {UiEventItem} ev
 * @returns {number}
 */
function parseEventUnix(ev) {
  return Number(ev.unixTs) || Date.parse(ev.timestamp || "") / 1000 || 0;
}

/**
 * Initialize a new contact event cluster from its first observed event.
 * @param {string} key
 * @param {UiEventItem} ev
 * @param {UiContactEntry | undefined} currentMeta
 * @returns {ContactCluster}
 */
function createCluster(key, ev, currentMeta) {
  const label = currentMeta?.label || ev.contactLabel || ev.contactPhone || key;
  const phone = currentMeta?.phone || ev.contactPhone || "";
  return {
    key,
    label,
    phone,
    latestTs: ev.timestamp || "",
    latestUnix: parseEventUnix(ev),
    events: [],
  };
}

/**
 * Check whether an individual event matches the normalized search query.
 * @param {UiEventItem} ev
 * @param {string} queryLower
 * @returns {boolean}
 */
function eventMatchesQuery(ev, queryLower) {
  const fields = [ev.text, ev.type, ev.source, ev.direction, ev.pushName];
  return fields.some((f) =>
    String(f || "")
      .toLowerCase()
      .includes(queryLower),
  );
}

/**
 * Group captured events into per-contact clusters sorted newest-first.
 * @param {readonly UiEventItem[]} list
 * @param {Map<string, UiContactEntry>} allowlistByJid
 * @returns {ContactCluster[]}
 */
export function groupEventsByContact(list, allowlistByJid) {
  /** @type {Map<string, ContactCluster>} */
  const clustersMap = new Map();

  for (const ev of list) {
    const key = ev.contactJid || ev.contactPhone || "unknown";
    let cluster = clustersMap.get(key);
    if (!cluster) {
      cluster = createCluster(key, ev, allowlistByJid.get(key));
      clustersMap.set(key, cluster);
    }

    cluster.events.push(ev);
    const evUnix = parseEventUnix(ev);
    if (evUnix >= cluster.latestUnix) {
      cluster.latestUnix = evUnix;
      if (ev.timestamp) {
        cluster.latestTs = ev.timestamp;
      }
    }
  }

  const clusters = Array.from(clustersMap.values()).sort(
    (a, b) => b.latestUnix - a.latestUnix,
  );
  for (const cluster of clusters) {
    cluster.events.sort((a, b) => parseEventUnix(b) - parseEventUnix(a));
  }
  return clusters;
}

/**
 * Filter grouped contact clusters by contact label, phone, or message content.
 * @param {readonly ContactCluster[]} clusters
 * @param {string} query
 * @returns {ContactCluster[]}
 */
export function filterClustersByQuery(clusters, query) {
  const q = query.trim().toLowerCase();
  if (!q) {
    return [...clusters];
  }
  /** @type {ContactCluster[]} */
  const filtered = [];
  for (const cluster of clusters) {
    const headerHit =
      cluster.label.toLowerCase().includes(q) ||
      cluster.phone.toLowerCase().includes(q);
    if (headerHit) {
      filtered.push(cluster);
      continue;
    }
    const matchingEvents = cluster.events.filter((ev) =>
      eventMatchesQuery(ev, q),
    );
    if (matchingEvents.length > 0) {
      filtered.push({ ...cluster, events: matchingEvents });
    }
  }
  return filtered;
}

/**
 * Compute a deterministic render signature covering filter, totals, and event fields.
 * @param {readonly UiEventItem[]} list
 * @param {Map<string, UiContactEntry>} allowlistByJid
 * @param {number} totalBuffered
 * @param {string} filterQuery
 * @returns {string}
 */
export function buildEventsSignature(
  list,
  allowlistByJid,
  totalBuffered,
  filterQuery,
) {
  return JSON.stringify({
    filterQuery,
    totalBuffered,
    items: list.map((e) => {
      const meta = allowlistByJid.get(e.contactJid);
      return [
        e.id,
        meta?.label || e.contactLabel || "",
        meta?.phone || e.contactPhone || "",
        e.timestamp || "",
        e.direction || "",
        e.type || "",
        e.source || "",
        e.text || "",
      ];
    }),
  });
}

/**
 * Format the Captured Events count indicator for filtered, capped, or full views.
 * @param {number} shownCount
 * @param {number} loadedCount
 * @param {number} totalBuffered
 * @param {boolean} hasFilter
 * @returns {string}
 */
export function formatEventsCountLabel(
  shownCount,
  loadedCount,
  totalBuffered,
  hasFilter,
) {
  const effectiveTotal = Math.max(totalBuffered, loadedCount);
  if (effectiveTotal === 0) {
    return "0 events";
  }
  if (hasFilter) {
    return `${shownCount} matching (${effectiveTotal} total)`;
  }
  if (effectiveTotal > loadedCount) {
    return `Showing ${loadedCount} of ${effectiveTotal} events`;
  }
  return effectiveTotal === 1 ? "1 event" : `${effectiveTotal} events`;
}

/**
 * Format inline feedback for a completed history backfill response.
 * @param {BackfillRunResponse} res
 * @returns {string}
 */
export function formatSyncFeedback(res) {
  const added = Number(res.ingestedCount) || 0;
  if (added <= 0) {
    return "History sync complete: no new retroactive events found.";
  }
  const unit = added === 1 ? "event" : "events";
  return `History sync complete: loaded ${added} retroactive ${unit}.`;
}

/**
 * Compute empty-state display text for Captured Events when no clusters render.
 * @param {number} totalLoaded
 * @param {string} filterQuery
 * @returns {string}
 */
export function formatEmptyEventsText(totalLoaded, filterQuery) {
  if (totalLoaded === 0) {
    return "No captured events yet. Messages from unselected contacts and groups are dropped before decryption and never stored.";
  }
  return `No captured events match "${filterQuery.trim()}".`;
}

/**
 * Format a compact human-readable media summary string.
 * @param {UiEventMedia} media
 * @returns {string}
 */
export function formatMediaSummary(media) {
  const parts = [media.mimeType];
  if (media.fileName) parts.push(media.fileName);
  if (media.width && media.height) parts.push(`${media.width}x${media.height}`);
  if (media.durationSeconds) parts.push(`${media.durationSeconds}s`);
  if (media.fileSizeBytes) {
    const kb = Math.max(1, Math.round(media.fileSizeBytes / 1024));
    parts.push(`${kb} KB`);
  }
  return parts.join(" \u2022 ");
}
