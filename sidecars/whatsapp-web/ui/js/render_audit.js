import { el, fmtTime, replaceContent, textNode } from "./dom.js";

const EMPTY_AUDIT_TEXT = "No guard or tool activity recorded yet.";

/**
 * Map an audit decision string to a semantic badge CSS class.
 * @param {string} decision
 * @returns {string}
 */
function decisionBadgeClass(decision) {
  if (decision === "deny") return "badge-err";
  if (decision === "force_ask") return "badge-warn";
  return "badge-ok";
}

/**
 * Format an audit target string or string array for display.
 * @param {string | string[] | null | undefined} target
 * @returns {string}
 */
function formatAuditTarget(target) {
  if (Array.isArray(target)) {
    return target.join(", ");
  }
  return target || "";
}

/**
 * Build a single audit log row using safe DOM constructors.
 * @param {UiAuditItem} entry
 * @returns {HTMLDivElement}
 */
function buildAuditRow(entry) {
  const targetStr = formatAuditTarget(entry.target);
  /** @type {DomChild[]} */
  const leftChildren = [
    el("span", {
      className: `badge ${decisionBadgeClass(entry.decision)}`,
      text: entry.decision,
    }),
    textNode(" "),
    el("strong", { text: `${entry.source}:${entry.action}` }),
  ];
  if (targetStr) {
    leftChildren.push(textNode(` \u2192 ${targetStr}`));
  }

  const meta = el("div", { className: "audit-meta" }, [
    el("span", undefined, leftChildren),
    el("span", { text: fmtTime(entry.ts) }),
  ]);

  /** @type {DomChild[]} */
  const rowChildren = [meta];
  if (entry.reason) {
    rowChildren.push(
      el("div", { className: "audit-reason", text: entry.reason }),
    );
  }
  return el("div", { className: "audit-row" }, rowChildren);
}

/**
 * Render the guard and activity audit log list.
 * @param {HTMLElement} container
 * @param {readonly UiAuditItem[] | undefined} audit
 */
export function renderAudit(container, audit) {
  if (!audit || audit.length === 0) {
    replaceContent(container, [
      el("div", { className: "empty", text: EMPTY_AUDIT_TEXT }),
    ]);
    return;
  }

  replaceContent(container, audit.map(buildAuditRow));
}
