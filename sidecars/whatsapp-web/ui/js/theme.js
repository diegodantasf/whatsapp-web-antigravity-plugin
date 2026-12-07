/**
 * Compute relative luminance from a computed CSS color string.
 * @param {string} computed
 * @returns {number | null}
 */
function parseColorLuminance(computed) {
  const nums = (computed.match(/[\d.]+/g) || []).map(Number);
  if (nums.length < 3) {
    return null;
  }
  const isNormalized = computed.startsWith("color(");
  const r = isNormalized ? nums[0] : nums[0] / 255;
  const g = isNormalized ? nums[1] : nums[1] / 255;
  const b = isNormalized ? nums[2] : nums[2] / 255;
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/**
 * Probe host CSS `--background` luminance and synchronize `data-theme`.
 */
function syncThemeScheme() {
  const probe = document.createElement("span");
  probe.style.cssText =
    "position:absolute;visibility:hidden;color:var(--background, #f7f7f8)";
  document.documentElement.appendChild(probe);
  const computed = getComputedStyle(probe).color;
  probe.remove();

  const lum = parseColorLuminance(computed);
  if (lum === null) {
    return;
  }
  const theme = lum < 0.5 ? "dark" : "light";
  if (document.documentElement.dataset.theme !== theme) {
    document.documentElement.dataset.theme = theme;
  }
}

/**
 * Check whether a postMessage payload represents a host theme change.
 * @param {unknown} data
 * @returns {boolean}
 */
function isThemeChangeMessage(data) {
  return (
    typeof data === "object" &&
    data !== null &&
    "type" in data &&
    data.type === "theme-change"
  );
}

/**
 * Initialize host theme synchronization via luminance probe, MutationObserver,
 * and `theme-change` postMessage notifications.
 */
export function initThemeSync() {
  syncThemeScheme();
  new MutationObserver(() => syncThemeScheme()).observe(
    document.documentElement,
    {
      attributes: true,
      attributeFilter: ["style"],
    },
  );
  window.addEventListener("message", (event) => {
    if (isThemeChangeMessage(event.data)) {
      requestAnimationFrame(syncThemeScheme);
    }
  });
}
