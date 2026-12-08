import assert from "node:assert/strict";
import { spawn, type ChildProcessByStdio } from "node:child_process";
import { join } from "node:path";
import type { Readable } from "node:stream";
import { describe, it } from "node:test";
import { Script } from "node:vm";
import { ownProp } from "../shared/json.ts";
import {
  UI_SERVED_ROUTES,
  UI_STATIC_MANIFEST,
} from "../sidecars/whatsapp-web/infra/ui_assets.ts";
import {
  getPropObject,
  NODE_BIN,
  parseJsonObjectOrThrow,
  PLUGIN_ROOT,
  SIDECAR_MAIN_PATH,
  withTempDataDirAsync,
} from "./test_helpers.ts";

function waitForSidecarListening(
  proc: ChildProcessByStdio<null, Readable, Readable>,
  getStderr: () => string,
): Promise<void> {
  return new Promise((resolveReady, rejectReady) => {
    const timer = setTimeout(
      () =>
        rejectReady(
          new Error(`Sidecar UI startup timeout; stderr=${getStderr()}`),
        ),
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
      rejectReady(
        new Error(
          `Sidecar exited early (${String(code)}); stderr=${getStderr()}`,
        ),
      );
    });
  });
}

const EXPECTED_MIMES: Readonly<Record<string, string>> = {
  "/": "text/html",
  "/styles.css": "text/css",
  "/app.js": "application/javascript",
};

async function verifyAllStaticUiRoutes(uiPort: number): Promise<void> {
  for (const route of UI_SERVED_ROUTES) {
    const res = await fetch(`http://127.0.0.1:${uiPort}${route}`);
    assert.equal(res.status, 200, `Expected HTTP 200 for UI route ${route}`);
    const contentType = res.headers.get("content-type") ?? "";
    const expectedMime = EXPECTED_MIMES[route];
    assert.ok(
      contentType.includes(expectedMime),
      `Expected ${expectedMime} for ${route}, got "${contentType}"`,
    );
    assert.equal(res.headers.get("x-content-type-options"), "nosniff");
    const body = await res.text();
    assert.ok(body.length > 0, `UI asset ${route} should be non-empty`);
    if (route === "/") {
      assert.match(body, /WhatsApp Web/);
      assert.match(body, /id="input-event-search"/);
      assert.match(body, /href="\/styles\.css"/);
      assert.match(body, /<script src="\/app\.js"><\/script>/);
      assert.doesNotMatch(body, /type="module"/i);
      assert.match(
        res.headers.get("content-security-policy") ?? "",
        /default-src 'none'/,
      );
      assert.equal(res.headers.get("referrer-policy"), "no-referrer");
    } else if (route === "/styles.css") {
      assert.match(body, /--wa-bg/);
      assert.match(body, /\.contact-cluster/);
    } else if (route === "/app.js") {
      assert.doesNotMatch(body, /^\s*(?:import|export)\s+/m);
      assert.doesNotMatch(body, /\b(?:window\.)?(?:confirm|alert|prompt)\s*\(/);
      const parsed = new Script(body, { filename: "assembled-app.js" });
      assert.ok(parsed);
    }
  }
}

function postUiApi(
  uiPort: number,
  uiToken: string,
  path: string,
  body: Record<string, unknown>,
): Promise<Response> {
  return fetch(`http://127.0.0.1:${uiPort}${path}`, {
    method: "POST",
    headers: {
      "X-Sidecar-Token": uiToken,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
  });
}

async function verifySearchAndBackfillRoutes(
  uiPort: number,
  uiToken: string,
): Promise<void> {
  const unauthSearch = await fetch(
    `http://127.0.0.1:${uiPort}/api/events/search`,
    { method: "POST" },
  );
  assert.equal(unauthSearch.status, 401);

  const okSearch = await postUiApi(uiPort, uiToken, "/api/events/search", {
    query: "hello",
  });
  assert.equal(okSearch.status, 200);
  const searchJson = parseJsonObjectOrThrow(await okSearch.text());
  assert.equal(ownProp(searchJson, "ok"), true);
  assert.equal(ownProp(searchJson, "query"), "hello");
  assert.equal(ownProp(searchJson, "count"), 0);

  const badSearch = await postUiApi(uiPort, uiToken, "/api/events/search", {
    query: 123,
  });
  assert.equal(badSearch.status, 400);

  const unauthBackfill = await fetch(
    `http://127.0.0.1:${uiPort}/api/history/backfill`,
    { method: "POST" },
  );
  assert.equal(unauthBackfill.status, 401);

  const disconnectedBackfill = await postUiApi(
    uiPort,
    uiToken,
    "/api/history/backfill",
    {},
  );
  assert.equal(disconnectedBackfill.status, 400);
}

async function verifyAuthenticatedApiRoutes(
  uiPort: number,
  uiToken: string,
): Promise<void> {
  const unauth = await fetch(`http://127.0.0.1:${uiPort}/api/state`, {
    method: "POST",
  });
  assert.equal(unauth.status, 401);

  const authState = await postUiApi(uiPort, uiToken, "/api/state", {});
  assert.equal(authState.status, 200);
  assert.equal(authState.headers.get("cache-control"), "no-store");
  assert.equal(authState.headers.get("x-content-type-options"), "nosniff");
  const stateJson = parseJsonObjectOrThrow(await authState.text());
  const summary = getPropObject(stateJson, "summary");
  assert.equal(ownProp(summary, "policyMode"), "individual_only");
  assert.equal(ownProp(summary, "groupsBlocked"), true);

  const grpUpsert = await postUiApi(uiPort, uiToken, "/api/contacts/upsert", {
    jid: "120363012345678901@g.us",
    allowPull: true,
  });
  assert.equal(grpUpsert.status, 400);

  const okUpsert = await postUiApi(uiPort, uiToken, "/api/contacts/upsert", {
    phone: "+5511999994444",
    label: "Dave",
    allowPull: true,
    allowSend: false,
  });
  assert.equal(okUpsert.status, 200);

  const strBoolUpsert = await postUiApi(
    uiPort,
    uiToken,
    "/api/contacts/upsert",
    {
      phone: "+5511999995555",
      label: "Eve",
      allowPull: "false",
      allowSend: "false",
    },
  );
  assert.equal(strBoolUpsert.status, 200);
  const strBoolJson = parseJsonObjectOrThrow(await strBoolUpsert.text());
  const eveContact = getPropObject(strBoolJson, "contact");
  assert.equal(ownProp(eveContact, "allowPull"), false);
  assert.equal(ownProp(eveContact, "allowSend"), false);
  await verifySearchAndBackfillRoutes(uiPort, uiToken);

  const unauthLogout = await fetch(`http://127.0.0.1:${uiPort}/api/logout`, {
    method: "POST",
  });
  assert.equal(unauthLogout.status, 401);

  const authLogout = await postUiApi(uiPort, uiToken, "/api/logout", {});
  assert.equal(authLogout.status, 200);
}

describe("SidecarApp UI Host (main.ts) — Modular Assets, CSP & Token Auth", () => {
  it("boots main.ts cleanly, serves all 15 modular UI assets with CSP, and enforces X-Sidecar-Token + strict boolean upsert", async () => {
    await withTempDataDirAsync(async (dataDir) => {
      const uiPort = 43000 + Math.floor(Math.random() * 10000);
      const uiToken = "test-ui-token-12345";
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
        assert.equal(UI_STATIC_MANIFEST.length, 16);
        assert.equal(UI_SERVED_ROUTES.length, 3);
        await verifyAllStaticUiRoutes(uiPort);
        await verifyAuthenticatedApiRoutes(uiPort, uiToken);
      } finally {
        sidecarProc.kill();
        await new Promise<void>((resolveExit) => {
          sidecarProc.once("exit", () => resolveExit());
        });
      }
    });
  });
});
