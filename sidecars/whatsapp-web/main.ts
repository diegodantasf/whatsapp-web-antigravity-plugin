import { isPlainObject, ownProp } from "../../shared/json.ts";
import type { SidecarEngine } from "./contracts/engine_types.ts";
import {
  MIN_UI_TOKEN_LENGTH,
  readSidecarEnvConfig,
} from "./infra/sidecar_config.ts";
import {
  loadSidecarSdk,
  type LoadedSidecarSdk,
} from "./infra/sidecar_sdk_loader.ts";
import {
  API_SECURITY_HEADERS,
  STATIC_ASSET_HEADERS,
  UI_SECURITY_HEADERS,
  UI_SERVED_ROUTES,
  loadUiAssets,
  type PreloadedUiAsset,
} from "./infra/ui_assets.ts";
import { createSidecarEngine } from "./service/engine.ts";

type SidecarAppInstance = InstanceType<LoadedSidecarSdk["SidecarApp"]>;
type SidecarResponseInstance = InstanceType<LoadedSidecarSdk["Response"]>;

function createJsonResponder(ResponseCtor: LoadedSidecarSdk["Response"]) {
  return (body: unknown, status = 200): SidecarResponseInstance =>
    new ResponseCtor(JSON.stringify(body), {
      status,
      contentType: "application/json",
      headers: { ...API_SECURITY_HEADERS },
    });
}

function registerUiRoutes(
  app: SidecarAppInstance,
  ResponseCtor: LoadedSidecarSdk["Response"],
  assets: readonly PreloadedUiAsset[],
): void {
  if (assets.length !== UI_SERVED_ROUTES.length) {
    throw new Error("Preloaded UI asset count mismatch with UI_SERVED_ROUTES.");
  }
  for (const asset of assets) {
    const baseHeaders =
      asset.route === "/" ? UI_SECURITY_HEADERS : STATIC_ASSET_HEADERS;
    app.page(
      asset.route,
      () =>
        new ResponseCtor(asset.body, {
          contentType: asset.contentType,
          headers: { ...baseHeaders, ...asset.headers },
        }),
    );
  }
}

type JsonResponder = ReturnType<typeof createJsonResponder>;

function registerConnectionApiRoutes(
  app: SidecarAppInstance,
  jsonResponse: JsonResponder,
  engine: SidecarEngine,
  skipConnect: boolean,
): void {
  // All UI APIs use POST so SidecarApp enforces X-Sidecar-Token validation,
  // and all responses include Cache-Control: no-store + X-Content-Type-Options: nosniff.
  app.api("/api/state", () => jsonResponse(engine.getUiState()), "POST");
  app.api(
    "/api/connect",
    async () => {
      await engine.connect();
      return jsonResponse({ ok: true, summary: engine.getStatusSummary() });
    },
    "POST",
  );
  app.api(
    "/api/disconnect",
    () => {
      engine.disconnect();
      return jsonResponse({ ok: true, summary: engine.getStatusSummary() });
    },
    "POST",
  );
  app.api(
    "/api/logout",
    async () => {
      await engine.logout();
      if (!skipConnect) {
        await engine.connect();
      }
      return jsonResponse({ ok: true, summary: engine.getStatusSummary() });
    },
    "POST",
  );
}

function registerContactRoutes(
  app: SidecarAppInstance,
  jsonResponse: JsonResponder,
  engine: SidecarEngine,
): void {
  app.api(
    "/api/contacts/upsert",
    async (data) => {
      if (!isPlainObject(data)) {
        return jsonResponse({ ok: false, error: "Invalid request body." }, 400);
      }
      // Read own properties only (prototype-pollution proof) and enforce strict booleans.
      const res = await engine.upsertContact({
        phone: ownProp(data, "phone"),
        jid: ownProp(data, "jid"),
        lid: ownProp(data, "lid"),
        label: ownProp(data, "label"),
        allowPull: ownProp(data, "allowPull") === true,
        allowSend: ownProp(data, "allowSend") === true,
        resolveCanonical: ownProp(data, "resolveCanonical") !== false,
      });
      return jsonResponse(res, res.ok ? 200 : 400);
    },
    "POST",
  );
  app.api(
    "/api/contacts/remove",
    (data) => {
      if (!isPlainObject(data)) {
        return jsonResponse({ ok: false, error: "Invalid request body." }, 400);
      }
      const res = engine.removeContact({
        jid: ownProp(data, "jid"),
        phone: ownProp(data, "phone"),
      });
      return jsonResponse(res, res.ok ? 200 : 400);
    },
    "POST",
  );
}

function registerEventAndHistoryRoutes(
  app: SidecarAppInstance,
  jsonResponse: JsonResponder,
  engine: SidecarEngine,
): void {
  app.api(
    "/api/events/clear",
    () => jsonResponse(engine.clearEvents()),
    "POST",
  );
  app.api(
    "/api/events/search",
    (data) => {
      if (data !== undefined && data !== null && !isPlainObject(data)) {
        return jsonResponse({ ok: false, error: "Invalid request body." }, 400);
      }
      const body = isPlainObject(data) ? data : {};
      const res = engine.searchEvents(
        ownProp(body, "query"),
        ownProp(body, "limit"),
      );
      return jsonResponse(res, res.ok ? 200 : 400);
    },
    "POST",
  );
  app.api(
    "/api/events/media",
    (data) => {
      if (!isPlainObject(data)) {
        return jsonResponse({ ok: false, error: "Invalid request body." }, 400);
      }
      const res = engine.getEventMedia({ eventId: ownProp(data, "eventId") });
      return jsonResponse(res, res.ok ? 200 : res.statusCode || 400);
    },
    "POST",
  );
  app.api(
    "/api/history/backfill",
    async (data) => {
      const rawJid = isPlainObject(data) ? ownProp(data, "jid") : undefined;
      const targetJid =
        typeof rawJid === "string" && rawJid.trim() ? rawJid.trim() : undefined;
      const res = await engine.backfillHistory(targetJid);
      return jsonResponse(res, res.ok ? 200 : 400);
    },
    "POST",
  );
}

function registerApiRoutes(
  app: SidecarAppInstance,
  ResponseCtor: LoadedSidecarSdk["Response"],
  engine: SidecarEngine,
  skipConnect: boolean,
): void {
  const jsonResponse = createJsonResponder(ResponseCtor);
  registerConnectionApiRoutes(app, jsonResponse, engine, skipConnect);
  registerContactRoutes(app, jsonResponse, engine);
  registerEventAndHistoryRoutes(app, jsonResponse, engine);
}

function registerProcessHandlers(
  engine: SidecarEngine,
  app: SidecarAppInstance,
): void {
  let shuttingDown = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    console.log(`[whatsapp-web] shutting down (${signal})`);
    try {
      await engine.close();
      await app.close();
    } finally {
      process.exit(0);
    }
  };

  process.on("SIGINT", () => {
    void shutdown("SIGINT");
  });
  process.on("SIGTERM", () => {
    void shutdown("SIGTERM");
  });
  process.on("uncaughtException", (err) => {
    console.error("[whatsapp-web] uncaughtException:", err);
  });
  process.on("unhandledRejection", (err) => {
    console.error("[whatsapp-web] unhandledRejection:", err);
  });
}

async function startSidecar(): Promise<void> {
  // Fail-closed: SidecarApp disables token checks when ANTIGRAVITY_SIDECAR_UI_TOKEN is empty.
  const config = readSidecarEnvConfig();
  if (config.uiToken.length < MIN_UI_TOKEN_LENGTH) {
    console.error(
      "[whatsapp-web] Refusing to start UI server without a valid ANTIGRAVITY_SIDECAR_UI_TOKEN (fail-closed).",
    );
    process.exit(1);
  }

  const uiAssets = loadUiAssets();
  const { SidecarApp, Response } = await loadSidecarSdk();

  const engine = createSidecarEngine();
  await engine.startBridgeServer();
  console.log("[whatsapp-web] local bridge ready");

  const app = new SidecarApp();
  registerUiRoutes(app, Response, uiAssets);
  registerApiRoutes(app, Response, engine, config.skipConnect);
  await app.run();

  if (!config.skipConnect) {
    engine.connect().catch((err: unknown) => {
      console.error("[whatsapp-web] initial connect failed:", err);
    });
  }

  registerProcessHandlers(engine, app);
}

await startSidecar();
