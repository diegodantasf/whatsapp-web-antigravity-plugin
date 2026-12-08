/**
 * Apply optional className, textContent, and attributes to a DOM element.
 * @param {HTMLElement} node
 * @param {DomElementOptions} options
 */
function applyElementOptions(node, options) {
  if (options.className) {
    node.className = options.className;
  }
  if (options.text !== undefined) {
    node.textContent = options.text;
  }
  if (options.attrs) {
    for (const [key, val] of Object.entries(options.attrs)) {
      node.setAttribute(key, val);
    }
  }
}

/**
 * Look up a required DOM element by ID, optionally validating its element constructor.
 * @template {HTMLElement} [T=HTMLElement]
 * @param {string} id
 * @param {new () => T} [ctor]
 * @returns {T}
 */
export function byId(id, ctor) {
  const node = document.getElementById(id);
  if (!node) {
    throw new Error(`Missing required UI element: #${id}`);
  }
  if (ctor) {
    if (!(node instanceof ctor)) {
      throw new Error(`Unexpected element type for #${id}`);
    }
    return node;
  }
  return /** @type {T} */ (node);
}

/**
 * Create a safe DOM text node.
 * @param {string | number | null | undefined} value
 * @returns {Text}
 */
export function textNode(value) {
  return document.createTextNode(
    value === null || value === undefined ? "" : String(value),
  );
}

/**
 * Create a DOM element safely using DOM APIs only (never HTML string parsing).
 * @template {keyof HTMLElementTagNameMap} K
 * @param {K} tag
 * @param {DomElementOptions} [options]
 * @param {readonly DomChild[]} [children]
 * @returns {HTMLElementTagNameMap[K]}
 */
export function el(tag, options, children) {
  const node = document.createElement(tag);
  if (options) {
    applyElementOptions(node, options);
  }
  if (children) {
    for (const child of children) {
      if (child instanceof Node) {
        node.append(child);
      } else if (typeof child === "string" || typeof child === "number") {
        node.append(textNode(child));
      }
    }
  }
  return node;
}

/**
 * Replace all child nodes of a container safely via replaceChildren().
 * @param {HTMLElement} container
 * @param {readonly (Node | string)[]} nodes
 */
export function replaceContent(container, nodes) {
  container.replaceChildren(...nodes);
}

/**
 * Format an ISO timestamp string for local display.
 * @param {string | null | undefined} iso
 * @returns {string}
 */
export function fmtTime(iso) {
  if (!iso) return "";
  try {
    const date = new Date(iso);
    if (Number.isNaN(date.getTime())) {
      return String(iso);
    }
    return date.toLocaleString();
  } catch {
    return String(iso);
  }
}
