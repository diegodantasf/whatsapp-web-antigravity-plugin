import { el, fmtTime, replaceContent, textNode } from "./dom.js";

const EMPTY_EVENTS_TEXT =
  "No captured events yet. Messages from unselected contacts and groups are dropped before decryption and never stored.";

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
 * Group captured events into per-contact clusters sorted by latest activity.
 * @param {readonly UiEventItem[]} list
 * @param {Map<string, UiContactEntry>} allowlistByJid
 * @returns {ContactCluster[]}
 */
function groupEventsByContact(list, allowlistByJid) {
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
    cluster.events.sort((a, b) => parseEventUnix(a) - parseEventUnix(b));
  }
  return clusters;
}

/**
 * Render a single incoming or outgoing event row using safe DOM builders.
 * @param {UiEventItem} ev
 * @returns {HTMLDivElement}
 */
function buildEventRow(ev) {
  const dirClass =
    ev.direction === "outgoing" ? "dir-outgoing" : "dir-incoming";
  const dirText = ev.direction === "outgoing" ? "Sent" : "Received";

  /** @type {DomChild[]} */
  const metaLeftChildren = [
    el("span", { className: "dir-pill", text: dirText }),
    textNode(` ${ev.type}`),
  ];
  if (ev.source) {
    metaLeftChildren.push(textNode(` \u2022 ${ev.source}`));
  }

  const meta = el("div", { className: "event-meta" }, [
    el("span", undefined, metaLeftChildren),
    el("span", { text: fmtTime(ev.timestamp) }),
  ]);
  const body = el("div", { className: "event-text", text: ev.text || "" });
  return el("div", { className: `event-row ${dirClass}` }, [meta, body]);
}

/**
 * Render a collapsible per-contact event cluster while preserving open/closed state.
 * @param {ContactCluster} cluster
 * @param {Map<string, boolean>} clusterOpenState
 * @returns {HTMLDetailsElement}
 */
function buildClusterElement(cluster, clusterOpenState) {
  const details = el("details", { className: "contact-cluster" });
  details.open = clusterOpenState.has(cluster.key)
    ? Boolean(clusterOpenState.get(cluster.key))
    : true;
  details.addEventListener("toggle", () => {
    clusterOpenState.set(cluster.key, details.open);
  });

  const countLabel =
    cluster.events.length === 1 ? "1 event" : `${cluster.events.length} events`;
  const titleWrap = el("div", { className: "cluster-title-wrap" }, [
    el("span", { className: "cluster-chevron", text: "\u25B6" }),
    el("span", { className: "cluster-name", text: cluster.label }),
    el("span", { className: "cluster-phone", text: cluster.phone }),
  ]);
  const clusterMeta = el("div", { className: "cluster-meta" }, [
    el("span", { className: "cluster-count", text: countLabel }),
    el("span", { className: "cluster-time", text: fmtTime(cluster.latestTs) }),
  ]);
  const summary = el("summary", { className: "cluster-summary" }, [
    titleWrap,
    clusterMeta,
  ]);
  const msgList = el(
    "div",
    { className: "cluster-messages" },
    cluster.events.map(buildEventRow),
  );

  details.append(summary, msgList);
  return details;
}

/**
 * Render per-contact clustered events, skipping unchanged snapshots to prevent DOM churn.
 * @param {HTMLElement} container
 * @param {readonly UiEventItem[] | undefined} events
 * @param {readonly UiContactEntry[] | undefined} allowlist
 * @param {UiStore} store
 * @param {string} [emptyText]
 */
export function renderEvents(
  container,
  events,
  allowlist,
  store,
  emptyText = EMPTY_EVENTS_TEXT,
) {
  const list = events || [];
  const allowlistByJid = new Map((allowlist || []).map((c) => [c.jid, c]));
  const sig = JSON.stringify({
    emptyText,
    items: list.map((e) => [
      e.id,
      allowlistByJid.get(e.contactJid)?.label || e.contactLabel,
    ]),
  });
  if (!store.shouldRenderEvents(sig)) {
    return;
  }

  if (list.length === 0) {
    replaceContent(container, [
      el("div", { className: "empty", text: emptyText }),
    ]);
    return;
  }

  const clusters = groupEventsByContact(list, allowlistByJid);
  const nodes = clusters.map((cluster) =>
    buildClusterElement(cluster, store.clusterOpenState),
  );
  replaceContent(container, nodes);
}
