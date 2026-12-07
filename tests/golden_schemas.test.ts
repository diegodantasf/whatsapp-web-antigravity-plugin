import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, it } from "node:test";
import { readActiveBridgePort } from "../hooks/path_normalize.ts";
import { loadAllowlist } from "../shared/allowlist_read.ts";
import { saveAllowlist } from "../shared/allowlist_write.ts";
import { appendAudit } from "../shared/audit_store.ts";
import { readJsonLinesTail } from "../shared/fs_read.ts";
import { ensureDirSync } from "../shared/fs_write.ts";
import { isPlainObject, ownProp } from "../shared/json.ts";
import {
  getCanonicalSidecarDataRoot,
  getDataDir,
  getPaths,
  getPluginRoot,
  getProtectedPluginRoots,
  getProtectedSidecarRoots,
  getSidecarDataRoot,
  PLUGIN_NAME,
  SIDECAR_ID,
  SIDECAR_NAME,
} from "../shared/paths.ts";
import {
  DEFAULT_EVENT_TTL_MS,
  POLICY_MODE,
  POLICY_VERSION,
} from "../shared/types.ts";
import {
  removeBridgeFileIfOwned,
  writeBridgeFile,
} from "../sidecars/whatsapp-web/infra/bridge_file.ts";
import { createDiscoveredStore } from "../sidecars/whatsapp-web/infra/discovered_store.ts";
import { createSidecarEngine } from "../sidecars/whatsapp-web/service/engine.ts";
import {
  parseJsonObjectOrThrow,
  parseJsonUnknownOrThrow,
  withTempDataDir,
  withTempDataDirAsync,
} from "./test_helpers.ts";

describe("Golden Persisted Disk Schemas & Path Isolation Contracts", () => {
  it("preserves exact pre-refactor allowlist.json schema and strips group entries on load/round-trip", () => {
    withTempDataDir((dataDir) => {
      const legacyJson = {
        version: 1,
        mode: "individual_only",
        updatedAt: "2026-11-01T10:00:00.000Z",
        contacts: [
          {
            jid: "5511999991111@s.whatsapp.net",
            phone: "+5511999991111",
            lid: "100000000001@lid",
            label: "Alice",
            allowPull: true,
            allowSend: false,
            addedAt: "2026-10-01T00:00:00.000Z",
            updatedAt: "2026-11-01T10:00:00.000Z",
          },
          {
            jid: "120363012345678901@g.us",
            phone: "+120363012345678901",
            label: "Injected Group",
            allowPull: true,
            allowSend: true,
          },
        ],
      };
      writeFileSync(
        join(dataDir, "allowlist.json"),
        `${JSON.stringify(legacyJson, null, 2)}\n`,
        "utf-8",
      );

      const loaded = loadAllowlist(dataDir);
      assert.equal(loaded.ok, true);
      if (!loaded.ok) return;
      assert.equal(loaded.policy.version, POLICY_VERSION);
      assert.equal(loaded.policy.mode, POLICY_MODE);
      assert.equal(loaded.policy.contacts.length, 1);
      assert.equal(
        loaded.policy.contacts[0].jid,
        "5511999991111@s.whatsapp.net",
      );
      assert.equal(loaded.policy.contacts[0].lid, "100000000001@lid");

      saveAllowlist(loaded.policy, dataDir);
      const rawRoundTrip = parseJsonObjectOrThrow(
        readFileSync(join(dataDir, "allowlist.json"), "utf-8"),
      );
      assert.equal(ownProp(rawRoundTrip, "version"), 1);
      assert.equal(ownProp(rawRoundTrip, "mode"), "individual_only");
      const savedContacts = ownProp(rawRoundTrip, "contacts");
      assert.ok(Array.isArray(savedContacts) && savedContacts.length === 1);
    });
  });

  it("loads pre-refactor events.jsonl lines (with and without expiresAt) and round-trips all CapturedEvent keys", async () => {
    await withTempDataDirAsync(async (dataDir) => {
      const nowMs = Date.parse("2026-12-06T12:00:00.000Z");
      const freshTs = nowMs - 3600_000;
      saveAllowlist(
        {
          contacts: [
            {
              jid: "5511999991111@s.whatsapp.net",
              label: "Alice",
              allowPull: true,
              allowSend: false,
            },
          ],
        },
        dataDir,
      );

      const legacyLineMinimal = {
        id: "legacy_ev_1",
        timestamp: new Date(freshTs).toISOString(),
        unixTs: Math.floor(freshTs / 1000),
        contactJid: "5511999991111@s.whatsapp.net",
        contactPhone: "+5511999991111",
        contactLabel: "Alice",
        direction: "incoming",
        type: "text",
        text: "Pre-refactor minimal event",
        pushName: "Alice",
        source: "live",
      };
      const legacyLineFull = {
        ...legacyLineMinimal,
        id: "legacy_ev_2",
        ingestedAt: new Date(freshTs).toISOString(),
        expiresAt: new Date(freshTs + DEFAULT_EVENT_TTL_MS).toISOString(),
        text: "Pre-refactor full event",
      };
      writeFileSync(
        join(dataDir, "events.jsonl"),
        `${JSON.stringify(legacyLineMinimal)}\n${JSON.stringify(legacyLineFull)}\n`,
        "utf-8",
      );

      const engine = createSidecarEngine({
        dataDir,
        disableAutoReconnect: true,
        nowFn: () => nowMs,
      });
      try {
        const pulled = engine.pullEvents({ contact: "Alice" });
        assert.equal(pulled.ok, true);
        if (!pulled.ok) return;
        assert.equal(pulled.count, 2);
        const ev = pulled.events[0];
        for (const key of [
          "id",
          "timestamp",
          "unixTs",
          "ingestedAt",
          "expiresAt",
          "contactJid",
          "contactPhone",
          "contactLabel",
          "direction",
          "type",
          "text",
          "pushName",
          "source",
        ]) {
          assert.ok(Object.hasOwn(ev, key), `Missing CapturedEvent key ${key}`);
        }
      } finally {
        await engine.close();
      }
    });
  });

  it("round-trips audit.jsonl, bridge.json (PID-guarded), and discovered_contacts.json golden schemas", () => {
    withTempDataDir((dataDir) => {
      const nowMs = Date.parse("2026-12-06T12:00:00.000Z");

      assert.equal(
        appendAudit(
          {
            source: "pre_tool_guard",
            action: "whatsapp_send_message",
            decision: "force_ask",
            target: "+5511999992222",
            messageLength: 12,
          },
          dataDir,
        ),
        true,
      );
      const auditTail = readJsonLinesTail(join(dataDir, "audit.jsonl"), 10);
      assert.equal(auditTail.length, 1);
      const rec = auditTail[0];
      assert.ok(isPlainObject(rec));
      assert.equal(ownProp(rec, "source"), "pre_tool_guard");
      assert.equal(ownProp(rec, "decision"), "force_ask");
      assert.equal(typeof ownProp(rec, "ts"), "string");

      const bridgePath = join(dataDir, "bridge.json");
      const writtenBridge = writeBridgeFile(bridgePath, 54321, "b".repeat(64));
      assert.equal(writtenBridge.host, "127.0.0.1");
      assert.equal(writtenBridge.pid, process.pid);
      assert.equal(readActiveBridgePort(dataDir), 54321);
      assert.equal(removeBridgeFileIfOwned(bridgePath), true);
      assert.equal(existsSync(bridgePath), false);

      const discPath = join(dataDir, "discovered_contacts.json");
      const goldenDiscovered = [
        {
          jid: "5511999994444@s.whatsapp.net",
          phone: "+5511999994444",
          lid: "444000000004@lid",
          name: "Dave",
          pushName: "Dave P",
          lastSeenAt: new Date(nowMs - 10_000).toISOString(),
        },
        {
          jid: "120363012345678901@g.us",
          phone: "+120363012345678901",
          name: "Group Should Drop",
          pushName: "",
          lastSeenAt: new Date(nowMs - 10_000).toISOString(),
        },
      ];
      writeFileSync(
        discPath,
        `${JSON.stringify(goldenDiscovered, null, 2)}\n`,
        "utf-8",
      );

      const store = createDiscoveredStore({
        filePath: discPath,
        eventTtlMs: DEFAULT_EVENT_TTL_MS,
        nowFn: () => nowMs,
        getMappedPn: () => undefined,
        getMappedLid: () => undefined,
        onObserveLidMapping: () => {
          return;
        },
      });
      store.loadFromDisk();
      const unselected = store.listUnselected(new Set());
      assert.equal(unselected.length, 1);
      assert.equal(unselected[0].jid, "5511999994444@s.whatsapp.net");
      assert.equal(store.flush(), true);
      const persisted = parseJsonUnknownOrThrow(
        readFileSync(discPath, "utf-8"),
      );
      assert.ok(Array.isArray(persisted) && persisted.length === 1);
      store.close();
    });
  });

  it("verifies shared path resolution constants, override isolation, and ensureDirSync", () => {
    withTempDataDir((dataDir) => {
      assert.equal(PLUGIN_NAME, "whatsapp-web");
      assert.equal(SIDECAR_NAME, "whatsapp-web");
      assert.equal(SIDECAR_ID, "whatsapp-web/whatsapp-web");

      const prevDataDir = process.env.WHATSAPP_WEB_DATA_DIR;
      try {
        process.env.WHATSAPP_WEB_DATA_DIR = dataDir;
        assert.equal(getDataDir(), resolve(dataDir));
        assert.equal(getSidecarDataRoot(), resolve(dataDir));
        assert.ok(getProtectedPluginRoots().includes(getPluginRoot()));
        assert.ok(
          getProtectedSidecarRoots(dataDir).includes(
            getCanonicalSidecarDataRoot(),
          ),
        );
        const paths = getPaths(dataDir);
        assert.equal(
          paths.allowlistPath,
          join(resolve(dataDir), "allowlist.json"),
        );
      } finally {
        if (prevDataDir === undefined) {
          delete process.env.WHATSAPP_WEB_DATA_DIR;
        } else {
          process.env.WHATSAPP_WEB_DATA_DIR = prevDataDir;
        }
      }

      const nested = join(dataDir, "nested", "subdir");
      ensureDirSync(nested);
      assert.equal(existsSync(nested), true);
    });
  });
});
