import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { evaluatePreToolUse } from "../hooks/pre_tool_evaluator.ts";
import type {
  SidecarEngine,
  SidecarEngineOptions,
} from "../sidecars/whatsapp-web/contracts/engine_types.ts";
import type {
  BaileysIncomingMessage,
  HistoryAnchorKey,
} from "../sidecars/whatsapp-web/contracts/socket_types.ts";
import { createSidecarEngine } from "../sidecars/whatsapp-web/service/engine.ts";
import { mcpCallPayload, withTempDataDirAsync } from "./test_helpers.ts";

const DAY_MS = 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;
const NOW_MS = Date.parse("2026-12-07T18:00:00.000Z");
const ALICE_JID = "5511999991111@s.whatsapp.net";
const ALICE_LID = "100000000001@lid";

function makeMsg(
  id: string,
  remoteJid: string,
  text: string,
  tsMs: number,
  fromMe = false,
): BaileysIncomingMessage {
  return {
    key: { id, remoteJid, fromMe },
    message: { conversation: text },
    messageTimestamp: Math.floor(tsMs / 1000),
    pushName: fromMe ? "Me" : "Contact",
  };
}

function buildMixedInitialSyncMessages(): BaileysIncomingMessage[] {
  const h2 = NOW_MS - 2 * HOUR_MS;
  return [
    makeMsg("grp_1", "120363012345678901@g.us", "Secret group", h2),
    makeMsg("status_1", "status@broadcast", "Status broadcast", h2),
    makeMsg("stranger_1", "5511999997777@s.whatsapp.net", "Unselected", h2),
    makeMsg("bob_1", "5511999992222@s.whatsapp.net", "Bob send-only", h2),
    makeMsg("alice_expired", ALICE_JID, "Alice 16d", NOW_MS - 16 * DAY_MS),
    makeMsg("alice_pn_2d", ALICE_JID, "Alice 2d", NOW_MS - 2 * DAY_MS),
    makeMsg("alice_lid_1d", ALICE_LID, "Alice 1d", NOW_MS - 1 * DAY_MS, true),
  ];
}

async function seedContactsForBackfill(engine: SidecarEngine): Promise<void> {
  const rows = [
    {
      phone: "+5511999991111",
      lid: ALICE_LID,
      label: "Alice",
      pull: true,
      send: false,
    },
    { phone: "+5511999992222", label: "Bob", pull: false, send: true },
    { phone: "+5511999993333", label: "Carol", pull: true, send: false },
  ];
  for (const r of rows) {
    await engine.upsertContact({
      phone: r.phone,
      lid: r.lid,
      label: r.label,
      allowPull: r.pull,
      allowSend: r.send,
      resolveCanonical: false,
    });
  }
}

function createTestEngine(
  dataDir: string,
  extra: SidecarEngineOptions = {},
): SidecarEngine {
  return createSidecarEngine({
    dataDir,
    disableAutoReconnect: true,
    disableAutoBackfill: true,
    nowFn: () => NOW_MS,
    ...extra,
  });
}

function emitOnDemandBatch(
  engine: SidecarEngine,
  reqId: string,
  messages: readonly BaileysIncomingMessage[],
): void {
  queueMicrotask(() => {
    void engine.ingestHistorySync({
      syncType: 6,
      peerDataRequestSessionId: reqId,
      messages,
    });
  });
}

function createTwoPageBackfillEngine(
  dataDir: string,
  calls: { count: number; key: HistoryAnchorKey; tsSec: number }[],
): SidecarEngine {
  let ref!: SidecarEngine;
  const engine = createTestEngine(dataDir, {
    backfillPageDelayMs: 0,
    backfillPageTimeoutMs: 500,
    fetchHistoryFn: async (count, key, tsSec) => {
      calls.push({ count, key, tsSec });
      const reqId = `req_${calls.length}`;
      const batch =
        calls.length === 1
          ? [
              makeMsg("a_4d", key.remoteJid, "4d", NOW_MS - 4 * DAY_MS),
              makeMsg("a_8d", key.remoteJid, "8d", NOW_MS - 8 * DAY_MS, true),
            ]
          : [
              makeMsg("a_12d", key.remoteJid, "12d", NOW_MS - 12 * DAY_MS),
              makeMsg("a_16d", key.remoteJid, "16d", NOW_MS - 16 * DAY_MS),
            ];
      emitOnDemandBatch(ref, reqId, batch);
      return reqId;
    },
  });
  ref = engine;
  return engine;
}

function createFallbackBackfillEngine(
  dataDir: string,
  attemptedRemotes: string[],
): SidecarEngine {
  let ref!: SidecarEngine;
  const engine = createTestEngine(dataDir, {
    backfillPageDelayMs: 0,
    backfillPageTimeoutMs: 40,
    fetchHistoryFn: async (_count, key) => {
      attemptedRemotes.push(key.remoteJid);
      const reqId = `fb_${attemptedRemotes.length}`;
      if (key.remoteJid === ALICE_LID) {
        const batch =
          attemptedRemotes.length === 2
            ? [makeMsg("lid_old", key.remoteJid, "LID", NOW_MS - 3 * DAY_MS)]
            : [];
        emitOnDemandBatch(ref, reqId, batch);
      }
      return reqId;
    },
  });
  ref = engine;
  return engine;
}

function assertBeforeCursorHook(dataDir: string, validBefore: string): void {
  const allowHook = evaluatePreToolUse(
    mcpCallPayload("whatsapp_pull_events", {
      contact: "Alice",
      before: validBefore,
      limit: 2,
    }),
    dataDir,
  );
  assert.equal(allowHook.decision, "allow");
  const badHook = evaluatePreToolUse(
    mcpCallPayload("whatsapp_pull_events", {
      contact: "Alice",
      before: "not-a-timestamp",
    }),
    dataDir,
  );
  assert.equal(badHook.decision, "deny");
}

describe("Retroactive 14-Day History Sync & On-Demand Backfill", () => {
  it("filters INITIAL_BOOTSTRAP/RECENT strictly in RAM to pull-allowed 1:1 contacts within 14-day TTL", async () => {
    await withTempDataDirAsync(async (dataDir) => {
      const engine = createTestEngine(dataDir);
      try {
        await seedContactsForBackfill(engine);
        const stats = await engine.ingestHistorySync({
          syncType: 0,
          messages: buildMixedInitialSyncMessages(),
        });
        assert.equal(stats.rawMatchedCount, 3);
        assert.equal(stats.ingestedCount, 2);
        assert.equal(stats.skippedExpiredCount, 1);

        const pulled = engine.pullEvents({ contact: "Alice" });
        assert.equal(pulled.ok, true);
        if (!pulled.ok) return;
        assert.deepEqual(
          pulled.events.map((e) => e.id),
          ["alice_pn_2d", "alice_lid_1d"],
        );
        assert.equal(pulled.events[1].chatRemoteJid, ALICE_LID);

        const ui = engine.getUiState();
        assert.equal(
          ui.discoveredContacts.some(
            (c) => c.jid === "5511999997777@s.whatsapp.net",
          ),
          false,
        );
        const disk = readFileSync(engine.paths.dbPath, "latin1");
        assert.doesNotMatch(disk, /Secret group|Unselected|Bob send-only|16d/);
      } finally {
        await engine.close();
      }
    });
  });

  it("maintains chronological order on retroactive inserts and paginates with before-cursor + PreToolUse guard", async () => {
    await withTempDataDirAsync(async (dataDir) => {
      const engine = createTestEngine(dataDir);
      try {
        await seedContactsForBackfill(engine);
        await engine.ingestMessage(
          makeMsg("m_1h", ALICE_JID, "Newest", NOW_MS - HOUR_MS),
          { source: "live" },
        );
        await engine.ingestHistorySync({
          syncType: 6,
          messages: [
            makeMsg("m_3d", ALICE_JID, "3d", NOW_MS - 3 * DAY_MS),
            makeMsg("m_1d", ALICE_JID, "1d", NOW_MS - 1 * DAY_MS),
            makeMsg("m_5d", ALICE_JID, "5d", NOW_MS - 5 * DAY_MS),
          ],
        });

        const latest2 = engine.pullEvents({ contact: "Alice", limit: 2 });
        assert.equal(latest2.ok, true);
        if (!latest2.ok) return;
        assert.deepEqual(
          latest2.events.map((e) => e.id),
          ["m_1d", "m_1h"],
        );

        const older2 = engine.pullEvents({
          contact: "Alice",
          before: latest2.events[0].timestamp,
          limit: 2,
        });
        assert.equal(older2.ok, true);
        if (!older2.ok) return;
        assert.deepEqual(
          older2.events.map((e) => e.id),
          ["m_5d", "m_3d"],
        );
        assertBeforeCursorHook(dataDir, latest2.events[0].timestamp);
      } finally {
        await engine.close();
      }
    });
  });

  it("paginates on-demand history backwards using Unix seconds until crossing 14-day TTL and handles needs_anchor", async () => {
    await withTempDataDirAsync(async (dataDir) => {
      const calls: { count: number; key: HistoryAnchorKey; tsSec: number }[] =
        [];
      const engine = createTwoPageBackfillEngine(dataDir, calls);
      try {
        await seedContactsForBackfill(engine);
        await engine.ingestMessage(
          makeMsg("a_now", ALICE_JID, "Anchor", NOW_MS - HOUR_MS),
          { source: "live" },
        );
        const run = await engine.backfillHistory();
        assert.equal(run.ok, true);
        assert.equal(run.ingestedCount, 3);
        assert.equal(calls.length, 2);
        assert.equal(calls[0].count, 50);
        assert.equal(calls[0].tsSec, Math.floor((NOW_MS - HOUR_MS) / 1000));
        assert.equal(calls[1].key.id, "a_8d");
        assert.equal(calls[1].key.fromMe, true);
        assert.equal(
          run.contacts.find((c) => c.jid === ALICE_JID)?.state,
          "complete",
        );
        assert.equal(
          run.contacts.find((c) => c.jid === "5511999993333@s.whatsapp.net")
            ?.state,
          "needs_anchor",
        );
        const pulled = engine.pullEvents({ contact: "Alice" });
        assert.equal(pulled.ok, true);
        if (pulled.ok) {
          assert.deepEqual(
            pulled.events.map((e) => e.id),
            ["a_12d", "a_8d", "a_4d", "a_now"],
          );
        }
      } finally {
        await engine.close();
      }
    });
  });

  it("falls back from PN to LID on first-page timeout and purges retroactive history immediately on Pull revoke", async () => {
    await withTempDataDirAsync(async (dataDir) => {
      const attemptedRemotes: string[] = [];
      const engine = createFallbackBackfillEngine(dataDir, attemptedRemotes);
      try {
        await seedContactsForBackfill(engine);
        await engine.ingestMessage(
          makeMsg("a_pn", ALICE_JID, "PN anchor", NOW_MS - HOUR_MS),
          { source: "live" },
        );
        const run = await engine.backfillHistory(ALICE_JID);
        assert.equal(run.ok, true);
        assert.equal(run.ingestedCount, 1);
        assert.deepEqual(attemptedRemotes, [ALICE_JID, ALICE_LID, ALICE_LID]);

        const revoke = await engine.upsertContact({
          jid: ALICE_JID,
          label: "Alice",
          allowPull: false,
          allowSend: false,
          resolveCanonical: false,
        });
        assert.equal(revoke.ok, true);
        assert.equal(engine.getStatusSummary().bufferedEventsCount, 0);
        const reopened = createTestEngine(dataDir);
        try {
          assert.equal(reopened.getStatusSummary().bufferedEventsCount, 0);
        } finally {
          await reopened.close();
        }
      } finally {
        await engine.close();
      }
    });
  });
});
