/**
 * Extract a readable error string from an unknown thrown value.
 * @param {unknown} err
 * @returns {string}
 */
export function toErrorMessage(err) {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Send an authenticated POST request to the sidecar API.
 * Uses window.sidecar.fetch (injected by /preload.js with X-Sidecar-Token) when present.
 * @template [T=Record<string, unknown>]
 * @param {string} path
 * @param {Record<string, unknown>} [body]
 * @returns {Promise<T>}
 */
export async function postSidecarApi(path, body = {}) {
  const fetcher = window.sidecar?.fetch ?? fetch;
  const res = await fetcher(path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });

  /** @type {ApiErrorPayload} */
  let data = {};
  try {
    const parsed = await res.json();
    if (parsed && typeof parsed === "object") {
      data = /** @type {ApiErrorPayload} */ (parsed);
    }
  } catch {
    data = {};
  }

  if (!res.ok) {
    throw new Error(data.error || `Request failed (${res.status})`);
  }
  return /** @type {T} */ (data);
}
