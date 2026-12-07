import { timingSafeEqual } from "node:crypto";
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import { parseJsonObject } from "../../../shared/json.ts";
import { errorMessage } from "../../../shared/types.ts";
import type {
  EngineBridgeInfo,
  ListAllowedContactsResult,
  StartedBridgeInfo,
  StatusSummary,
} from "../contracts/engine_types.ts";
import type {
  GetMediaResult,
  PullEventsResult,
  SendMessageResult,
} from "../contracts/storage_types.ts";
import { removeBridgeFileIfOwned, writeBridgeFile } from "./bridge_file.ts";

const MAX_BRIDGE_BODY_BYTES = 64 * 1024;
const REQUEST_TIMEOUT_MS = 15000;
const HEADERS_TIMEOUT_MS = 10000;

export interface BridgeServerHandlers {
  getStatusSummary: () => StatusSummary;
  listAllowedContacts: () => ListAllowedContactsResult;
  pullEvents: (args: Record<string, unknown>) => PullEventsResult;
  getEventMedia: (args: Record<string, unknown>) => GetMediaResult;
  sendMessage: (args: Record<string, unknown>) => Promise<SendMessageResult>;
}

export interface BridgeServerOptions {
  bridgePath: string;
  bridgeToken: string;
  handlers: BridgeServerHandlers;
}

export interface BridgeServerController {
  start(listenPort?: number): Promise<StartedBridgeInfo>;
  close(): Promise<void>;
  getInfo(): EngineBridgeInfo;
}

interface BridgeServerState {
  readonly bridgePath: string;
  readonly bridgeToken: string;
  readonly handlers: BridgeServerHandlers;
  server: Server | null;
  port: number | null;
}

function constantTimeEquals(a: unknown, b: string): boolean {
  if (typeof a !== "string") {
    return false;
  }
  const bufA = Buffer.from(a, "utf-8");
  const bufB = Buffer.from(b, "utf-8");
  if (bufA.length !== bufB.length) {
    return false;
  }
  return timingSafeEqual(bufA, bufB);
}

function sendJson(
  res: ServerResponse,
  code: number,
  obj: unknown,
  extraHeaders: Record<string, string> = {},
): void {
  if (res.writableEnded || res.destroyed) {
    return;
  }
  res.writeHead(code, {
    "Content-Type": "application/json",
    "X-Content-Type-Options": "nosniff",
    "Cache-Control": "no-store",
    ...extraHeaders,
  });
  res.end(JSON.stringify(obj));
}

function validateBridgeRequestHeaders(
  req: IncomingMessage,
  res: ServerResponse,
  state: BridgeServerState,
): boolean {
  // Strict Host header required (also blocks HTTP/1.0 requests omitting Host and DNS rebinding).
  const expectedHost = `127.0.0.1:${String(state.port)}`;
  const rawHost = Array.isArray(req.headers.host)
    ? ""
    : String(req.headers.host ?? "");
  if (!rawHost || rawHost.toLowerCase() !== expectedHost) {
    sendJson(res, 403, {
      ok: false,
      error: "Forbidden or missing Host header.",
    });
    return false;
  }
  if (req.headers.origin) {
    sendJson(res, 403, {
      ok: false,
      error: "Cross-origin requests are forbidden.",
    });
    return false;
  }
  const secFetchSite = req.headers["sec-fetch-site"];
  if (secFetchSite && secFetchSite !== "none") {
    sendJson(res, 403, {
      ok: false,
      error: "Browser cross-site requests are forbidden.",
    });
    return false;
  }
  const rawToken = req.headers["x-bridge-token"];
  if (
    Array.isArray(rawToken) ||
    !constantTimeEquals(rawToken, state.bridgeToken)
  ) {
    sendJson(res, 401, { ok: false, error: "Unauthorized bridge request." });
    return false;
  }
  return true;
}

function rejectPayloadTooLarge(
  req: IncomingMessage,
  res: ServerResponse,
): void {
  // Close cleanly and drain remaining bytes so Windows loopback sockets do not emit TCP RST.
  sendJson(
    res,
    413,
    { ok: false, error: "Payload too large." },
    { Connection: "close" },
  );
  req.resume();
}

async function dispatchPostBody(
  pathname: "/bridge/events" | "/bridge/media" | "/bridge/send",
  rawBody: string,
  res: ServerResponse,
  handlers: BridgeServerHandlers,
): Promise<void> {
  let parsedBody: Record<string, unknown> = {};
  if (rawBody.trim().length > 0) {
    const parsed = parseJsonObject(rawBody);
    if (!parsed.ok) {
      sendJson(res, 400, { ok: false, error: "Invalid JSON request body." });
      return;
    }
    parsedBody = parsed.value;
  }

  try {
    if (pathname === "/bridge/events") {
      const result = handlers.pullEvents(parsedBody);
      sendJson(res, result.ok ? 200 : result.statusCode || 403, result);
      return;
    }
    if (pathname === "/bridge/media") {
      const result = handlers.getEventMedia(parsedBody);
      sendJson(res, result.ok ? 200 : result.statusCode || 403, result);
      return;
    }
    const result = await handlers.sendMessage(parsedBody);
    sendJson(res, result.ok ? 200 : result.statusCode || 403, result);
  } catch (err) {
    sendJson(res, 500, {
      ok: false,
      error: `Bridge internal error: ${errorMessage(err)}`,
    });
  }
}

function handleBridgePost(
  pathname: "/bridge/events" | "/bridge/media" | "/bridge/send",
  req: IncomingMessage,
  res: ServerResponse,
  handlers: BridgeServerHandlers,
): void {
  const declaredLen = Number(req.headers["content-length"]);
  if (Number.isFinite(declaredLen) && declaredLen > MAX_BRIDGE_BODY_BYTES) {
    rejectPayloadTooLarge(req, res);
    return;
  }

  const chunks: Buffer[] = [];
  let totalBytes = 0;
  let aborted = false;

  req.on("data", (chunk: Buffer | string) => {
    if (aborted) {
      return;
    }
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    totalBytes += buf.length;
    if (totalBytes > MAX_BRIDGE_BODY_BYTES) {
      aborted = true;
      rejectPayloadTooLarge(req, res);
      return;
    }
    chunks.push(buf);
  });

  req.on("end", () => {
    if (aborted) {
      return;
    }
    const rawBody = Buffer.concat(chunks).toString("utf-8");
    void dispatchPostBody(pathname, rawBody, res, handlers);
  });
}

function handleBridgeRequest(
  req: IncomingMessage,
  res: ServerResponse,
  state: BridgeServerState,
): void {
  if (!validateBridgeRequestHeaders(req, res, state)) {
    return;
  }
  let url: URL;
  try {
    url = new URL(req.url || "/", "http://127.0.0.1");
  } catch {
    sendJson(res, 400, { ok: false, error: "Malformed request URL." });
    return;
  }

  if (req.method === "GET" && url.pathname === "/bridge/status") {
    sendJson(res, 200, { ok: true, ...state.handlers.getStatusSummary() });
    return;
  }
  if (req.method === "GET" && url.pathname === "/bridge/contacts") {
    const result = state.handlers.listAllowedContacts();
    sendJson(res, result.ok ? 200 : 500, result);
    return;
  }
  if (
    req.method === "POST" &&
    (url.pathname === "/bridge/events" ||
      url.pathname === "/bridge/media" ||
      url.pathname === "/bridge/send")
  ) {
    handleBridgePost(url.pathname, req, res, state.handlers);
    return;
  }
  sendJson(res, 404, { ok: false, error: "Not found." });
}

function startBridgeImpl(
  state: BridgeServerState,
  listenPort: number,
): Promise<StartedBridgeInfo> {
  return new Promise((resolvePromise, rejectPromise) => {
    const server = createServer((req, res) =>
      handleBridgeRequest(req, res, state),
    );
    server.requestTimeout = REQUEST_TIMEOUT_MS;
    server.headersTimeout = HEADERS_TIMEOUT_MS;
    server.on("error", rejectPromise);
    server.listen(listenPort, "127.0.0.1", () => {
      const addr = server.address();
      if (!addr || typeof addr === "string") {
        rejectPromise(
          new Error("Bridge server failed to bind loopback TCP port."),
        );
        return;
      }
      state.server = server;
      state.port = addr.port;
      writeBridgeFile(state.bridgePath, addr.port, state.bridgeToken);
      resolvePromise({ port: addr.port, token: state.bridgeToken });
    });
  });
}

async function closeBridgeImpl(state: BridgeServerState): Promise<void> {
  removeBridgeFileIfOwned(state.bridgePath);
  const current = state.server;
  if (!current) {
    return;
  }
  state.server = null;
  await new Promise<void>((resolveClose) => {
    current.close(() => resolveClose());
  });
}

export function createBridgeServer(
  options: BridgeServerOptions,
): BridgeServerController {
  const state: BridgeServerState = {
    bridgePath: options.bridgePath,
    bridgeToken: options.bridgeToken,
    handlers: options.handlers,
    server: null,
    port: null,
  };

  return {
    start: (listenPort = 0) => startBridgeImpl(state, listenPort),
    close: () => closeBridgeImpl(state),
    getInfo: () => ({ port: state.port, token: state.bridgeToken }),
  };
}
