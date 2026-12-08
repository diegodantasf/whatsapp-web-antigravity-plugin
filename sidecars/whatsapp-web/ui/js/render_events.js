import { postSidecarApi, toErrorMessage } from "./api.js";
import { el, fmtTime, replaceContent, textNode } from "./dom.js";
import {
  buildEventsSignature,
  filterClustersByQuery,
  formatEmptyEventsText,
  formatEventsCountLabel,
  formatMediaSummary,
  groupEventsByContact,
} from "./events_model.js";

/**
 * Render decrypted binary media inside a preview host using safe DOM elements.
 * @param {HTMLElement} host
 * @param {GetMediaResponse} res
 */
function renderLoadedMedia(host, res) {
  const mime = res.mimeType || "application/octet-stream";
  const b64 = res.base64Data || "";
  const dataUrl = `data:${mime};base64,${b64}`;
  if (mime.startsWith("image/")) {
    const img = el("img", {
      attrs: { src: dataUrl, alt: res.fileName || "image" },
    });
    replaceContent(host, [img]);
    return;
  }
  if (mime.startsWith("audio/")) {
    const audio = el("audio", { attrs: { controls: "", src: dataUrl } });
    replaceContent(host, [audio]);
    return;
  }
  if (mime.startsWith("video/")) {
    const video = el("video", { attrs: { controls: "", src: dataUrl } });
    replaceContent(host, [video]);
    return;
  }
  const link = el("a", {
    className: "btn btn-sm",
    text: `Download ${res.fileName || "attachment"}`,
    attrs: { href: dataUrl, download: res.fileName || "attachment" },
  });
  replaceContent(host, [link]);
}

/**
 * Build the media metadata pill and optional lazy load button for media events.
 * @param {UiEventItem} ev
 * @returns {HTMLDivElement | null}
 */
function buildMediaBar(ev) {
  if (!ev.media) return null;
  const bar = el("div", { className: "media-meta-bar" }, [
    el("span", { text: formatMediaSummary(ev.media) }),
  ]);
  if (!ev.media.hasBinary) return bar;
  const previewHost = el("div", { className: "media-preview hidden" });
  const btn = el("button", {
    className: "btn btn-sm",
    text: "Load media",
    attrs: { type: "button" },
  });
  btn.addEventListener("click", async () => {
    btn.disabled = true;
    btn.textContent = "Loading...";
    try {
      /** @type {GetMediaResponse} */
      const res = await postSidecarApi("/api/events/media", { eventId: ev.id });
      previewHost.classList.remove("hidden");
      renderLoadedMedia(previewHost, res);
      btn.remove();
    } catch (err) {
      btn.disabled = false;
      btn.textContent = toErrorMessage(err);
    }
  });
  bar.append(btn);
  return el("div", undefined, [bar, previewHost]);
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
  const hasText = Boolean(ev.text && ev.text.length > 0);
  const body = el("div", {
    className: hasText ? "event-text" : "event-text event-text-empty",
    text: hasText ? ev.text : `(${ev.type || "media"} — no text)`,
  });
  const mediaBar = buildMediaBar(ev);
  return el("div", { className: `event-row ${dirClass}` }, [
    meta,
    body,
    mediaBar,
  ]);
}

/**
 * Find the `.cluster-messages` child element inside a cluster `<details>` node.
 * @param {Element} clusterNode
 * @returns {HTMLElement | null}
 */
function findClusterMessagesNode(clusterNode) {
  for (const child of Array.from(clusterNode.children)) {
    if (
      child instanceof HTMLElement &&
      child.classList.contains("cluster-messages")
    ) {
      return child;
    }
  }
  return null;
}

/**
 * Collect rendered contact cluster `<details>` nodes from the events container.
 * @param {HTMLElement} container
 * @returns {HTMLElement[]}
 */
function getRenderedClusters(container) {
  /** @type {HTMLElement[]} */
  const out = [];
  for (const child of Array.from(container.children)) {
    if (child instanceof HTMLElement && child.dataset.clusterKey) {
      out.push(child);
    }
  }
  return out;
}

/**
 * Check whether a rendered cluster element is currently open.
 * @param {HTMLElement} node
 * @returns {boolean}
 */
function isClusterOpen(node) {
  return "open" in node && typeof node.open === "boolean" && node.open;
}

/**
 * Snapshot live cluster open/closed state and scroll positions before DOM updates.
 * @param {HTMLElement} container
 * @param {UiStore} store
 * @returns {number}
 */
function snapshotEventsScrollState(container, store) {
  const listScrollTop =
    typeof container.scrollTop === "number" ? container.scrollTop : 0;
  for (const child of getRenderedClusters(container)) {
    const key = child.dataset.clusterKey;
    if (!key) continue;
    store.clusterOpenState.set(key, isClusterOpen(child));
    const msgBox = findClusterMessagesNode(child);
    if (msgBox && typeof msgBox.scrollTop === "number") {
      store.clusterScrollState.set(key, msgBox.scrollTop);
    }
  }
  return listScrollTop;
}

/**
 * Sync the Expand All / Collapse All toggle button label and disabled state.
 * @param {HTMLElement} container
 * @param {HTMLButtonElement} toggleBtn
 */
function syncClusterToggleButton(container, toggleBtn) {
  const clusters = getRenderedClusters(container);
  toggleBtn.disabled = clusters.length === 0;
  toggleBtn.textContent =
    clusters.length === 0 || clusters.some(isClusterOpen)
      ? "Collapse All"
      : "Expand All";
}

/**
 * Render a collapsible per-contact event cluster while preserving open/closed state.
 * @param {ContactCluster} cluster
 * @param {HTMLElement} container
 * @param {HTMLButtonElement} toggleBtn
 * @param {UiStore} store
 * @returns {{ details: HTMLDetailsElement; msgList: HTMLDivElement }}
 */
function buildClusterElement(cluster, container, toggleBtn, store) {
  const details = el("details", { className: "contact-cluster" });
  details.dataset.clusterKey = cluster.key;
  details.open = store.clusterOpenState.has(cluster.key)
    ? Boolean(store.clusterOpenState.get(cluster.key))
    : true;
  details.addEventListener("toggle", () => {
    store.clusterOpenState.set(cluster.key, details.open);
    syncClusterToggleButton(container, toggleBtn);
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
  msgList.addEventListener("scroll", () => {
    if (typeof msgList.scrollTop === "number") {
      store.clusterScrollState.set(cluster.key, msgList.scrollTop);
    }
  });

  details.append(summary, msgList);
  return { details, msgList };
}

/**
 * Toggle all currently displayed contact clusters between expanded and collapsed states.
 * @param {HTMLElement} container
 * @param {HTMLButtonElement} toggleBtn
 * @param {UiStore} store
 */
export function toggleAllEventClusters(container, toggleBtn, store) {
  const clusters = getRenderedClusters(container);
  if (clusters.length === 0) return;
  const nextOpen = !clusters.some(isClusterOpen);
  for (const node of clusters) {
    const key = node.dataset.clusterKey;
    if (key) store.clusterOpenState.set(key, nextOpen);
    if ("open" in node && typeof node.open === "boolean") {
      node.open = nextOpen;
    }
  }
  syncClusterToggleButton(container, toggleBtn);
}

/**
 * Mount rendered cluster nodes and restore saved outer and per-cluster scroll positions.
 * @param {UiEventsRenderElements} els
 * @param {readonly ContactCluster[]} clusters
 * @param {number} prevListScroll
 * @param {UiStore} store
 */
function mountEventClusters(els, clusters, prevListScroll, store) {
  const built = clusters.map((cluster) => ({
    key: cluster.key,
    ...buildClusterElement(cluster, els.container, els.toggleBtn, store),
  }));
  replaceContent(
    els.container,
    built.map((item) => item.details),
  );
  if (typeof els.container.scrollTop === "number") {
    els.container.scrollTop = prevListScroll;
  }
  for (const item of built) {
    const saved = store.clusterScrollState.get(item.key);
    if (
      typeof saved === "number" &&
      typeof item.msgList.scrollTop === "number"
    ) {
      item.msgList.scrollTop = saved;
    }
  }
  syncClusterToggleButton(els.container, els.toggleBtn);
}

/**
 * Render per-contact clustered events, preserving scroll position and open/closed state.
 * @param {UiEventsRenderElements} els
 * @param {readonly UiEventItem[] | undefined} events
 * @param {readonly UiContactEntry[] | undefined} allowlist
 * @param {number} bufferedEventsCount
 * @param {UiStore} store
 */
export function renderEvents(
  els,
  events,
  allowlist,
  bufferedEventsCount,
  store,
) {
  const list = events || [];
  const totalBuffered = Math.max(Number(bufferedEventsCount) || 0, list.length);
  const filterQuery = store.getEventsFilter();
  const allowlistByJid = new Map((allowlist || []).map((c) => [c.jid, c]));
  const sig = buildEventsSignature(
    list,
    allowlistByJid,
    totalBuffered,
    filterQuery,
  );
  els.clearBtn.disabled = totalBuffered === 0;
  if (!store.shouldRenderEvents(sig)) return;

  const prevListScroll = snapshotEventsScrollState(els.container, store);
  const allClusters = groupEventsByContact(list, allowlistByJid);
  const filteredClusters = filterClustersByQuery(allClusters, filterQuery);
  const shownCount = filteredClusters.reduce(
    (sum, cluster) => sum + cluster.events.length,
    0,
  );
  els.countEl.textContent = formatEventsCountLabel(
    shownCount,
    list.length,
    totalBuffered,
    filterQuery.trim().length > 0,
  );

  if (list.length === 0 || filteredClusters.length === 0) {
    replaceContent(els.container, [
      el("div", {
        className: "empty",
        text: formatEmptyEventsText(list.length, filterQuery),
      }),
    ]);
    syncClusterToggleButton(els.container, els.toggleBtn);
    return;
  }

  mountEventClusters(els, filteredClusters, prevListScroll, store);
}
