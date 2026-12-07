import { pathExists, readTextFile } from "../shared/fs_read.ts";
import { ownProp, parseJsonObject } from "../shared/json.ts";
import { getPaths } from "../shared/paths.ts";
import { errorMessage } from "../shared/types.ts";

type BridgeInfoResult =
  | {
      readonly ok: true;
      readonly host: "127.0.0.1";
      readonly port: number;
      readonly token: string;
    }
  | { readonly ok: false; readonly error: string };

function readBridgeInfo(overrideDataDir?: string): BridgeInfoResult {
  const { bridgePath } = getPaths(overrideDataDir);
  if (!pathExists(bridgePath)) {
    return {
      ok: false,
      error:
        'WhatsApp Web sidecar is not running (bridge.json not found). Enable and start the "whatsapp-web" sidecar in Antigravity Customizations first.',
    };
  }
  const raw = readTextFile(bridgePath);
  if (!raw.ok) {
    return {
      ok: false,
      error: `Failed to read sidecar bridge info: ${raw.error}`,
    };
  }
  const parsed = parseJsonObject(raw.text);
  if (!parsed.ok) {
    return {
      ok: false,
      error: `Failed to read sidecar bridge info: ${parsed.error}`,
    };
  }
  const host = ownProp(parsed.value, "host");
  const port = ownProp(parsed.value, "port");
  const token = ownProp(parsed.value, "token");

  // Strictly pin bridge host to loopback 127.0.0.1 to prevent SSRF/token exfiltration if bridge.json is tampered
  if (host !== "127.0.0.1") {
    return {
      ok: false,
      error: "Refused bridge connection: bridge.json host must be 127.0.0.1.",
    };
  }
  if (
    typeof port !== "number" ||
    !Number.isInteger(port) ||
    port < 1 ||
    port > 65535
  ) {
    return {
      ok: false,
      error: "Refused bridge connection: invalid port in bridge.json.",
    };
  }
  if (typeof token !== "string" || token.length < 32) {
    return {
      ok: false,
      error: "Refused bridge connection: invalid token in bridge.json.",
    };
  }
  return { ok: true, host: "127.0.0.1", port, token };
}

async function parseResponseObject(
  res: Response,
): Promise<Record<string, unknown>> {
  try {
    const text = await res.text();
    const parsed = parseJsonObject(text);
    return parsed.ok
      ? parsed.value
      : { ok: false, error: `HTTP ${res.status}` };
  } catch {
    return { ok: false, error: `HTTP ${res.status}` };
  }
}

export async function callBridge(
  method: "GET" | "POST",
  path: string,
  body: unknown,
  overrideDataDir?: string,
): Promise<Record<string, unknown>> {
  const bridge = readBridgeInfo(overrideDataDir);
  if (!bridge.ok) {
    return { ok: false, code: "SIDECAR_OFFLINE", error: bridge.error };
  }
  const url = `http://127.0.0.1:${bridge.port}${path}`;
  try {
    const res = await fetch(url, {
      method,
      headers: {
        "Content-Type": "application/json",
        "X-Bridge-Token": bridge.token,
      },
      body: method === "POST" ? JSON.stringify(body ?? {}) : undefined,
      signal: AbortSignal.timeout(15000),
    });
    const data = await parseResponseObject(res);
    if (!res.ok) {
      return { ...data, ok: false, statusCode: res.status };
    }
    return data;
  } catch (err) {
    return {
      ok: false,
      code: "SIDECAR_UNREACHABLE",
      error: `Could not reach WhatsApp Web sidecar (${errorMessage(err)}). Make sure the sidecar is enabled and running.`,
    };
  }
}
