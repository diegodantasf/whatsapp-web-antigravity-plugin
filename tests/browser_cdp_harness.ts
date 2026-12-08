import { spawn, type ChildProcessByStdio } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Readable } from "node:stream";
import { isPlainObject, ownProp } from "../shared/json.ts";
import { errorMessage } from "../shared/types.ts";
import {
  NODE_BIN,
  PLUGIN_ROOT,
  SIDECAR_MAIN_PATH,
  parseJsonObjectOrThrow,
  parseJsonUnknownOrThrow,
} from "./test_helpers.ts";

interface PendingCdpCall {
  resolve: (value: Record<string, unknown>) => void;
  reject: (reason: Error) => void;
}

interface CdpConnection {
  send(
    method: string,
    params?: Record<string, unknown>,
  ): Promise<Record<string, unknown>>;
  close(): void;
}

export interface BrowserCdpPage {
  readonly uiPort: number;
  readonly uiToken: string;
  readonly consoleErrors: string[];
  readonly pageErrors: string[];
  evaluate<T>(expression: string): Promise<T>;
  setViewport(width: number, height: number): Promise<void>;
  close(): Promise<void>;
}

export interface BrowserTestSession {
  readonly page: BrowserCdpPage;
  readonly dataDir: string;
  close(): Promise<void>;
}

function findBrowserExecutable(): string {
  const candidates = [
    process.env.CHROME_PATH ?? "",
    "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
    "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
    "/usr/bin/google-chrome",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  ];
  for (const candidate of candidates) {
    if (candidate && existsSync(candidate)) {
      return candidate;
    }
  }
  throw new Error("No Chromium/Chrome/Edge executable found for browser E2E.");
}

function waitForSidecarListening(
  proc: ChildProcessByStdio<null, Readable, Readable>,
  getStderr: () => string,
): Promise<void> {
  return new Promise((resolveReady, rejectReady) => {
    const timer = setTimeout(
      () => rejectReady(new Error(`Sidecar timeout; stderr=${getStderr()}`)),
      10000,
    );
    proc.stdout.on("data", (d: Buffer) => {
      if (d.toString("utf-8").includes("[sidecar] listening")) {
        clearTimeout(timer);
        resolveReady();
      }
    });
    proc.on("exit", (code) => {
      clearTimeout(timer);
      rejectReady(
        new Error(`Sidecar exited (${String(code)}); stderr=${getStderr()}`),
      );
    });
  });
}

async function discoverCdpWebSocketUrl(dbgPort: number): Promise<string> {
  let lastError = "no page target yet";
  for (let i = 0; i < 60; i++) {
    try {
      const res = await fetch(`http://127.0.0.1:${dbgPort}/json/list`);
      const parsed = parseJsonUnknownOrThrow(await res.text());
      if (Array.isArray(parsed)) {
        for (const entry of parsed) {
          if (!isPlainObject(entry) || ownProp(entry, "type") !== "page") {
            continue;
          }
          const wsUrl = ownProp(entry, "webSocketDebuggerUrl");
          if (typeof wsUrl === "string" && wsUrl.length > 0) {
            return wsUrl;
          }
        }
      }
    } catch (err) {
      lastError = errorMessage(err);
    }
    await new Promise((r) => setTimeout(r, 120));
  }
  throw new Error(
    `Timed out connecting to Chrome CDP on port ${dbgPort}: ${lastError}`,
  );
}

function recordCdpEvent(
  msg: Record<string, unknown>,
  consoleErrors: string[],
  pageErrors: string[],
): void {
  const method = ownProp(msg, "method");
  const params = ownProp(msg, "params");
  if (!isPlainObject(params)) return;
  if (method === "Runtime.exceptionThrown") {
    const details = ownProp(params, "exceptionDetails");
    const text = isPlainObject(details)
      ? String(ownProp(details, "text") ?? "Unhandled page exception")
      : "Unhandled page exception";
    pageErrors.push(text);
  } else if (method === "Runtime.consoleAPICalled") {
    if (ownProp(params, "type") === "error") {
      consoleErrors.push(JSON.stringify(ownProp(params, "args") ?? []));
    }
  }
}

async function connectCdpSocket(
  wsUrl: string,
  consoleErrors: string[],
  pageErrors: string[],
): Promise<CdpConnection> {
  const ws = new WebSocket(wsUrl);
  await new Promise<void>((resolveOpen, rejectOpen) => {
    ws.addEventListener("open", () => resolveOpen());
    ws.addEventListener("error", () =>
      rejectOpen(new Error("WebSocket error connecting to CDP.")),
    );
  });
  let nextId = 1;
  const pending = new Map<number, PendingCdpCall>();
  ws.addEventListener("message", (ev) => {
    const msg = parseJsonObjectOrThrow(String(ev.data));
    const rawId = ownProp(msg, "id");
    if (typeof rawId === "number" && pending.has(rawId)) {
      const waiter = pending.get(rawId);
      pending.delete(rawId);
      if (!waiter) return;
      const errObj = ownProp(msg, "error");
      if (errObj) {
        waiter.reject(new Error(`CDP error: ${JSON.stringify(errObj)}`));
      } else {
        const res = ownProp(msg, "result");
        waiter.resolve(isPlainObject(res) ? res : {});
      }
      return;
    }
    recordCdpEvent(msg, consoleErrors, pageErrors);
  });

  return {
    send(method, params = {}) {
      const id = nextId++;
      return new Promise((resolveCall, rejectCall) => {
        pending.set(id, { resolve: resolveCall, reject: rejectCall });
        ws.send(JSON.stringify({ id, method, params }));
      });
    },
    close() {
      ws.close();
    },
  };
}

async function killProcessCleanly(
  proc: ChildProcessByStdio<null, Readable, Readable>,
): Promise<void> {
  if (proc.exitCode !== null) return;
  proc.kill();
  await new Promise<void>((resolveExit) => {
    const timer = setTimeout(() => resolveExit(), 3000);
    proc.once("exit", () => {
      clearTimeout(timer);
      resolveExit();
    });
  });
}

function buildPageHandle(
  cdp: CdpConnection,
  chromeProc: ChildProcessByStdio<null, Readable, Readable>,
  profileDir: string,
  opts: {
    uiPort: number;
    uiToken: string;
    consoleErrors: string[];
    pageErrors: string[];
  },
): BrowserCdpPage {
  const setViewport = async (width: number, height: number): Promise<void> => {
    await cdp.send("Emulation.setDeviceMetricsOverride", {
      width,
      height,
      deviceScaleFactor: 2,
      mobile: false,
    });
  };
  const evaluate = async <T>(expression: string): Promise<T> => {
    const res = await cdp.send("Runtime.evaluate", {
      expression,
      returnByValue: true,
      awaitPromise: true,
    });
    const ex = ownProp(res, "exceptionDetails");
    if (ex) {
      throw new Error(`Browser eval failed: ${JSON.stringify(ex)}`);
    }
    const resultObj = ownProp(res, "result");
    const value = isPlainObject(resultObj) ? ownProp(resultObj, "value") : null;
    return value as T;
  };
  return {
    uiPort: opts.uiPort,
    uiToken: opts.uiToken,
    consoleErrors: opts.consoleErrors,
    pageErrors: opts.pageErrors,
    evaluate,
    setViewport,
    async close() {
      cdp.close();
      await killProcessCleanly(chromeProc);
      rmSync(profileDir, { recursive: true, force: true });
    },
  };
}

async function createBrowserPage(
  uiPort: number,
  uiToken: string,
  width: number,
  height: number,
): Promise<BrowserCdpPage> {
  const chromeBin = findBrowserExecutable();
  const profileDir = mkdtempSync(join(tmpdir(), "wa-e2e-chrome-"));
  const dbgPort = 52000 + Math.floor(Math.random() * 8000);
  const chromeProc = spawn(
    chromeBin,
    [
      "--headless=new",
      "--disable-gpu",
      "--no-sandbox",
      `--remote-debugging-port=${dbgPort}`,
      `--user-data-dir=${profileDir}`,
      "about:blank",
    ],
    { stdio: ["ignore", "pipe", "pipe"] },
  );
  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  const wsUrl = await discoverCdpWebSocketUrl(dbgPort);
  const cdp = await connectCdpSocket(wsUrl, consoleErrors, pageErrors);
  await cdp.send("Page.enable");
  await cdp.send("Network.enable");
  await cdp.send("Network.setExtraHTTPHeaders", {
    headers: { "X-Sidecar-Token": uiToken },
  });
  await cdp.send("Runtime.enable");
  const page = buildPageHandle(cdp, chromeProc, profileDir, {
    uiPort,
    uiToken,
    consoleErrors,
    pageErrors,
  });
  await page.setViewport(width, height);
  await cdp.send("Page.navigate", { url: `http://127.0.0.1:${uiPort}/` });
  return page;
}

export async function waitForBrowserCondition(
  page: BrowserCdpPage,
  predicateExpr: string,
  timeoutMs = 8000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const ok = await page.evaluate<boolean>(`Boolean(${predicateExpr})`);
    if (ok) return;
    await new Promise((r) => setTimeout(r, 80));
  }
  throw new Error(`Timed out waiting for browser condition: ${predicateExpr}`);
}

export async function startSidecarBrowserSession(
  dataDir: string,
  viewport: { width: number; height: number } = { width: 520, height: 900 },
): Promise<BrowserTestSession> {
  const uiPort = 43000 + Math.floor(Math.random() * 8000);
  const uiToken = "browser-e2e-ui-token-987654321";
  const sidecarProc = spawn(NODE_BIN, [SIDECAR_MAIN_PATH], {
    cwd: join(PLUGIN_ROOT, "sidecars", "whatsapp-web"),
    env: {
      ...process.env,
      WHATSAPP_WEB_DATA_DIR: dataDir,
      WHATSAPP_WEB_SKIP_CONNECT: "1",
      ANTIGRAVITY_LS_ADDRESS: "localhost:5387",
      ANTIGRAVITY_CSRF_TOKEN: "dummy-csrf",
      ANTIGRAVITY_SIDECAR_WEB_PORT: String(uiPort),
      ANTIGRAVITY_SIDECAR_UI_TOKEN: uiToken,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stderr = "";
  sidecarProc.stderr.on("data", (d: Buffer) => {
    stderr += d.toString("utf-8");
  });

  try {
    await waitForSidecarListening(sidecarProc, () => stderr);
    const page = await createBrowserPage(
      uiPort,
      uiToken,
      viewport.width,
      viewport.height,
    );
    return {
      page,
      dataDir,
      async close() {
        await page.close();
        await killProcessCleanly(sidecarProc);
      },
    };
  } catch (err) {
    await killProcessCleanly(sidecarProc);
    throw err;
  }
}
