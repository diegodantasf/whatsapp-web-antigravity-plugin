import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { connect as netConnect } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { saveAllowlist } from "../shared/allowlist_write.ts";
import {
  isPlainObject,
  ownProp,
  parseJsonObject,
  parseJsonUnknown,
} from "../shared/json.ts";
import type {
  AllowlistPolicy,
  GuardDecision,
  GuardDecisionKind,
} from "../shared/types.ts";
import type {
  BaileysIncomingMessage,
  BaileysMessageKey,
} from "../sidecars/whatsapp-web/contracts/socket_types.ts";

const __dirname = dirname(fileURLToPath(import.meta.url));
export const PLUGIN_ROOT = resolve(__dirname, "..");
export const HOOKS_JSON_PATH = join(PLUGIN_ROOT, "hooks.json");
export const MCP_SERVER_PATH = join(PLUGIN_ROOT, "mcp", "server.ts");
export const SIDECAR_MAIN_PATH = join(
  PLUGIN_ROOT,
  "sidecars",
  "whatsapp-web",
  "main.ts",
);
export const NODE_BIN = process.execPath;

export function makeTempDataDir(prefix = "wa-web-guard-test-"): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

export function cleanupTempDir(dir: string): void {
  rmSync(dir, { recursive: true, force: true });
}

export function withTempDataDir<T>(
  fn: (dir: string) => T,
  prefix = "wa-web-guard-test-",
): T {
  const dir = makeTempDataDir(prefix);
  try {
    return fn(dir);
  } finally {
    cleanupTempDir(dir);
  }
}

export async function withTempDataDirAsync<T>(
  fn: (dir: string) => Promise<T>,
  prefix = "wa-web-guard-test-",
): Promise<T> {
  const dir = makeTempDataDir(prefix);
  try {
    return await fn(dir);
  } finally {
    cleanupTempDir(dir);
  }
}

export function parseJsonObjectOrThrow(raw: string): Record<string, unknown> {
  const parsed = parseJsonObject(raw);
  if (!parsed.ok) {
    assert.fail(`Expected JSON object (${parsed.error}): ${raw.slice(0, 200)}`);
  }
  return parsed.value;
}

export function parseJsonUnknownOrThrow(raw: string): unknown {
  const parsed = parseJsonUnknown(raw);
  if (!parsed.ok) {
    assert.fail(`Expected valid JSON (${parsed.error}): ${raw.slice(0, 200)}`);
  }
  return parsed.value;
}

function readPreToolHookCommand(): string {
  const cfg = parseJsonObjectOrThrow(readFileSync(HOOKS_JSON_PATH, "utf-8"));
  const guard = ownProp(cfg, "whatsapp-web-guard");
  assert.ok(isPlainObject(guard), "hooks.json missing whatsapp-web-guard");
  const preTool = ownProp(guard, "PreToolUse");
  assert.ok(Array.isArray(preTool) && preTool.length > 0);
  const firstEntry = preTool[0];
  assert.ok(isPlainObject(firstEntry));
  const hooksList = ownProp(firstEntry, "hooks");
  assert.ok(Array.isArray(hooksList) && hooksList.length > 0);
  const firstHook = hooksList[0];
  assert.ok(isPlainObject(firstHook));
  const cmd = ownProp(firstHook, "command");
  assert.equal(typeof cmd, "string");
  return String(cmd);
}

function isDecisionKind(val: unknown): val is GuardDecisionKind {
  return val === "allow" || val === "deny" || val === "force_ask";
}

export function runPreToolHookViaHooksJson(
  payload: unknown,
  dataDir: string,
): GuardDecision {
  const cmd = readPreToolHookCommand();
  const isWin = process.platform === "win32";
  const shellExe = isWin ? "cmd.exe" : "sh";
  const shellArgs = isWin ? ["/d", "/s", "/c", cmd] : ["-c", cmd];

  const proc = spawnSync(shellExe, shellArgs, {
    cwd: PLUGIN_ROOT,
    input: typeof payload === "string" ? payload : JSON.stringify(payload),
    encoding: "utf-8",
    env: {
      ...process.env,
      PLUGIN_ROOT,
      WHATSAPP_WEB_DATA_DIR: dataDir,
    },
    timeout: 15000,
  });

  assert.equal(
    proc.status,
    0,
    `Hook exited non-zero (${String(proc.status)}): stderr=${proc.stderr}`,
  );
  const stdout = proc.stdout.trim();
  assert.ok(
    stdout.length > 0,
    `Hook returned empty stdout; stderr=${proc.stderr}`,
  );
  const parsed = parseJsonObjectOrThrow(stdout);
  const decision = ownProp(parsed, "decision");
  assert.ok(
    isDecisionKind(decision),
    `Unexpected guard decision: ${JSON.stringify(parsed)}`,
  );
  const reason = ownProp(parsed, "reason");
  return typeof reason === "string" ? { decision, reason } : { decision };
}

export function mcpCallPayload(
  toolName: string,
  toolArgs: Record<string, unknown>,
  serverName = "whatsapp-web",
): Record<string, unknown> {
  return {
    hookEventName: "PreToolUse",
    conversationId: "test-conv-1",
    stepIdx: 1,
    toolCall: {
      id: "toolu_test",
      name: "call_mcp_tool",
      args: {
        ServerName: serverName,
        ToolName: toolName,
        Arguments: toolArgs,
      },
    },
  };
}

export function toolCallPayload(
  name: string,
  args: Record<string, unknown>,
  id = "toolu_case",
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    hookEventName: "PreToolUse",
    ...extra,
    toolCall: { id, name, args },
  };
}

export function seedSampleAllowlist(dataDir: string): AllowlistPolicy {
  return saveAllowlist(
    {
      contacts: [
        {
          jid: "5511999991111@s.whatsapp.net",
          phone: "+5511999991111",
          lid: "100000000001@lid",
          label: "Alice",
          allowPull: true,
          allowSend: false,
        },
        {
          jid: "5511999992222@s.whatsapp.net",
          phone: "+5511999992222",
          label: "Bob",
          allowPull: false,
          allowSend: true,
        },
        {
          jid: "5511999993333@s.whatsapp.net",
          phone: "+5511999993333",
          label: "Carol",
          allowPull: true,
          allowSend: true,
        },
      ],
    },
    dataDir,
  );
}

export function seedBridgeFile(
  dataDir: string,
  port = 54321,
  token = "a".repeat(64),
): void {
  writeFileSync(
    join(dataDir, "bridge.json"),
    JSON.stringify({ host: "127.0.0.1", port, token }),
    "utf-8",
  );
}

export function tryCreateLink(target: string, linkPath: string): string | null {
  try {
    symlinkSync(
      target,
      linkPath,
      process.platform === "win32" ? "junction" : "dir",
    );
    return linkPath;
  } catch {
    return null;
  }
}

export function getPropString(
  obj: Record<string, unknown>,
  key: string,
): string {
  const val = ownProp(obj, key);
  assert.equal(
    typeof val,
    "string",
    `Expected string property "${key}" in ${JSON.stringify(obj)}`,
  );
  return String(val);
}

export function getPropObject(
  obj: Record<string, unknown>,
  key: string,
): Record<string, unknown> {
  const val = ownProp(obj, key);
  assert.ok(
    isPlainObject(val),
    `Expected object property "${key}" in ${JSON.stringify(obj)}`,
  );
  return val;
}

export function makeTextMsg(
  id: string,
  remoteJid: string,
  text: string,
  tsSec: number,
  extraKey: Partial<BaileysMessageKey> = {},
): BaileysIncomingMessage {
  return {
    key: { id, remoteJid, fromMe: false, ...extraKey },
    message: { conversation: text },
    messageTimestamp: tsSec,
  };
}

export function sendRawHttp10NoHost(
  port: number,
  token: string,
): Promise<string> {
  return new Promise((resolveTcp, rejectTcp) => {
    const client = netConnect({ host: "127.0.0.1", port }, () => {
      client.write(
        `GET /bridge/status HTTP/1.0\r\nX-Bridge-Token: ${token}\r\n\r\n`,
      );
    });
    let rawResp = "";
    client.on("data", (chunk: Buffer) => {
      rawResp += chunk.toString("utf-8");
    });
    client.on("end", () => resolveTcp(rawResp));
    client.on("error", rejectTcp);
  });
}

export function assertMainFailsWithoutUiToken(dataDir: string): void {
  const proc = spawnSync(NODE_BIN, [SIDECAR_MAIN_PATH], {
    cwd: join(PLUGIN_ROOT, "sidecars", "whatsapp-web"),
    env: {
      ...process.env,
      WHATSAPP_WEB_DATA_DIR: dataDir,
      WHATSAPP_WEB_SKIP_CONNECT: "1",
      ANTIGRAVITY_LS_ADDRESS: "localhost:5387",
      ANTIGRAVITY_CSRF_TOKEN: "dummy",
      ANTIGRAVITY_SIDECAR_WEB_PORT: "51111",
      ANTIGRAVITY_SIDECAR_UI_TOKEN: "",
    },
    encoding: "utf-8",
    timeout: 8000,
  });
  assert.notEqual(proc.status, 0);
  assert.match(proc.stderr, /ANTIGRAVITY_SIDECAR_UI_TOKEN/);
}
