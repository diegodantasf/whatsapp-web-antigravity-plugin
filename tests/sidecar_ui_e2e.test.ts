import assert from "node:assert/strict";
import { spawn, type ChildProcessByStdio } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Readable } from "node:stream";
import { describe, it } from "node:test";
import { loadAllowlist } from "../shared/allowlist_read.ts";
import { saveAllowlist } from "../shared/allowlist_write.ts";
import {
  NODE_BIN,
  PLUGIN_ROOT,
  SIDECAR_MAIN_PATH,
  withTempDataDirAsync,
} from "./test_helpers.ts";
import {
  bootSandboxedUiApp,
  type SandboxedUiHarness,
} from "./ui_dom_harness.ts";

function waitForSidecarListening(
  proc: ChildProcessByStdio<null, Readable, Readable>,
  getStderr: () => string,
): Promise<void> {
  return new Promise((resolveReady, rejectReady) => {
    const timer = setTimeout(
      () => rejectReady(new Error(`Startup timeout; stderr=${getStderr()}`)),
      8000,
    );
    proc.stdout.on("data", (d: Buffer) => {
      if (d.toString("utf-8").includes("[sidecar] listening")) {
        clearTimeout(timer);
        resolveReady();
      }
    });
    proc.on("exit", (code) => {
      clearTimeout(timer);
      rejectReady(new Error(`Exited early (${String(code)}): ${getStderr()}`));
    });
  });
}

async function waitUntil(
  predicate: () => boolean,
  timeoutMs = 5000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error("Timed out waiting for expected UI/sidecar state.");
}

function seedPairedState(dataDir: string): string {
  const authDir = join(dataDir, "auth");
  mkdirSync(authDir, { recursive: true });
  const credsPath = join(authDir, "creds.json");
  writeFileSync(
    credsPath,
    JSON.stringify({ me: { id: "5511999990000@s.whatsapp.net" } }),
    "utf-8",
  );
  saveAllowlist(
    {
      contacts: [
        {
          jid: "5511999991111@s.whatsapp.net",
          lid: "100000000001@lid",
          label: "Alice",
          allowPull: true,
          allowSend: true,
        },
      ],
    },
    dataDir,
  );
  const nowIso = new Date().toISOString();
  writeFileSync(
    join(dataDir, "events.jsonl"),
    `${JSON.stringify({
      id: "ev_e2e_1",
      timestamp: nowIso,
      unixTs: Math.floor(Date.now() / 1000),
      contactJid: "5511999991111@s.whatsapp.net",
      contactPhone: "+5511999991111",
      contactLabel: "Alice",
      direction: "incoming",
      type: "text",
      text: "Before reset message",
      pushName: "Alice",
      source: "live",
    })}\n`,
    "utf-8",
  );
  return credsPath;
}

async function exerciseResetAndRepairFlow(
  ui: SandboxedUiHarness,
  dataDir: string,
  credsPath: string,
): Promise<void> {
  await waitUntil(() =>
    (ui.byId.get("allowlist-counts")?.textContent ?? "").includes("1 selected"),
  );
  assert.match(
    ui.byId.get("events-list")?.collectText() ?? "",
    /Before reset message/,
  );

  const confirmBar = ui.byId.get("logout-confirm");
  const btnLogout = ui.byId.get("btn-logout");
  const btnCancel = ui.byId.get("btn-logout-cancel");
  const btnConfirm = ui.byId.get("btn-logout-confirm");
  assert.ok(confirmBar && btnLogout && btnCancel && btnConfirm);

  assert.equal(confirmBar.classList.contains("hidden"), true);
  btnLogout.click();
  assert.equal(confirmBar.classList.contains("hidden"), false);
  assert.equal(
    ui.apiCalls.some((c) => c.path === "/api/logout"),
    false,
  );

  btnCancel.click();
  assert.equal(confirmBar.classList.contains("hidden"), true);
  assert.equal(existsSync(credsPath), true);

  btnLogout.click();
  btnConfirm.click();
  await waitUntil(() =>
    ui.apiCalls.some((c) => c.path === "/api/logout" && c.status === 200),
  );
  await waitUntil(() => !btnLogout.disabled && !existsSync(credsPath));

  assert.equal(confirmBar.classList.contains("hidden"), true);
  assert.equal(ui.getModalBlockedCount(), 0);
  assert.equal(existsSync(join(dataDir, "events.jsonl")), false);
  assert.equal(existsSync(join(dataDir, "whatsapp.db.enc")), true);
  const reloaded = loadAllowlist(dataDir);
  assert.equal(reloaded.ok, true);
  if (reloaded.ok) {
    assert.equal(reloaded.policy.contacts.length, 1);
    assert.equal(reloaded.policy.contacts[0].label, "Alice");
    assert.equal(reloaded.policy.contacts[0].allowPull, true);
    assert.equal(reloaded.policy.contacts[0].lid, undefined);
  }
}

describe("Sidecar UI E2E — Sandboxed Reset & Re-Pair Flow (No window.confirm)", () => {
  it("completes Reset & Re-Pair end-to-end inside a modal-blocked SafeContentFrame sandbox", async () => {
    await withTempDataDirAsync(async (dataDir) => {
      const credsPath = seedPairedState(dataDir);
      const uiPort = 43000 + Math.floor(Math.random() * 10000);
      const uiToken = "e2e-reset-repair-token-12345";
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
        const html = await (await fetch(`http://127.0.0.1:${uiPort}/`)).text();
        const appJs = await (
          await fetch(`http://127.0.0.1:${uiPort}/app.js`)
        ).text();
        const ui = bootSandboxedUiApp(html, appJs, uiPort, uiToken);
        await exerciseResetAndRepairFlow(ui, dataDir, credsPath);
      } finally {
        sidecarProc.kill();
        await new Promise<void>((r) => {
          sidecarProc.once("exit", () => r());
        });
      }
    });
  });
});
