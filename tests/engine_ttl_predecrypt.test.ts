import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { saveAllowlist } from "../shared/allowlist_write.ts";
import { DEFAULT_EVENT_TTL_DAYS } from "../shared/types.ts";
import { createSidecarEngine } from "../sidecars/whatsapp-web/service/engine.ts";
import {
  cleanupTempDir,
  makeTempDataDir,
  withTempDataDirAsync,
} from "./test_helpers.ts";

const DAY_MS = 24 * 60 * 60 * 1000;

function buildSeededCompactionLines(nowMs: number): string[] {
  const lines: string[] = [];
  for (let i = 0; i < 5; i += 1) {
    lines.push(
      JSON.stringify({
        id: `old_${i}`,
        timestamp: new Date(nowMs - 20 * DAY_MS).toISOString(),
        unixTs: Math.floor((nowMs - 20 * DAY_MS) / 1000),
        contactJid: "5511999991111@s.whatsapp.net",
        contactPhone: "+5511999991111",
        contactLabel: "Alice",
        direction: "incoming",
        type: "text",
        text: `EXPIRED_HEAD_LINE_${i}`,
      }),
    );
  }
  for (let i = 0; i < 1005; i += 1) {
    const ts = nowMs - 1000 * (1005 - i);
    lines.push(
      JSON.stringify({
        id: `fresh_${i}`,
        timestamp: new Date(ts).toISOString(),
        unixTs: Math.floor(ts / 1000),
        contactJid: "5511999991111@s.whatsapp.net",
        contactPhone: "+5511999991111",
        contactLabel: "Alice",
        direction: "incoming",
        type: "text",
        text: `FRESH_${i}`,
      }),
    );
  }
  return lines;
}

describe("Sidecar Engine — 14-Day TTL, Disk Compaction & Pre-Decryption Filtering", () => {
  it("enforces a strict 14-day TTL on ingested, pulled, sent, and persisted messages + audit entries", async () => {
    const dataDir = makeTempDataDir();
    let fakeNowMs = Date.parse("2026-12-05T12:00:00.000Z");
    const engine = createSidecarEngine({
      dataDir,
      disableAutoReconnect: true,
      nowFn: () => fakeNowMs,
      sendFn: async () => ({ key: { id: "sent_ttl_1" } }),
    });

    try {
      await engine.upsertContact({
        phone: "+5511999991111",
        label: "Alice",
        allowPull: true,
        allowSend: true,
        resolveCanonical: false,
      });

      const oldIngest = await engine.ingestMessage({
        key: {
          id: "m_old_15d",
          remoteJid: "5511999991111@s.whatsapp.net",
          fromMe: false,
        },
        message: { conversation: "Expired 15-day-old message" },
        messageTimestamp: Math.floor((fakeNowMs - 15 * DAY_MS) / 1000),
      });
      assert.equal(oldIngest.ingested, false);
      if (!oldIngest.ingested) {
        assert.equal(oldIngest.reason, "expired_ttl");
      }

      const freshIngest = await engine.ingestMessage({
        key: {
          id: "m_fresh_1d",
          remoteJid: "5511999991111@s.whatsapp.net",
          fromMe: false,
        },
        message: { conversation: "Fresh 1-day-old message" },
        messageTimestamp: Math.floor((fakeNowMs - 1 * DAY_MS) / 1000),
      });
      assert.equal(freshIngest.ingested, true);
      if (freshIngest.ingested) {
        assert.ok(freshIngest.event.expiresAt);
      }

      const sentRes = await engine.sendMessage({
        contact: "Alice",
        message: "Fresh outgoing message",
      });
      assert.equal(sentRes.ok, true);

      const pullBefore = engine.pullEvents({ contact: "Alice" });
      assert.equal(pullBefore.ok, true);
      if (pullBefore.ok) {
        assert.equal(pullBefore.ttlDays, DEFAULT_EVENT_TTL_DAYS);
        assert.equal(pullBefore.count, 2);
      }

      writeFileSync(
        engine.paths.auditPath,
        `${JSON.stringify({
          ts: new Date(fakeNowMs - 16 * DAY_MS).toISOString(),
          source: "sidecar",
          action: "send_message",
          decision: "sent",
          preview: "Ancient preview to purge",
        })}\n`,
        "utf-8",
      );

      fakeNowMs += Math.floor(13.5 * DAY_MS);
      const pullMid = engine.pullEvents({ contact: "Alice" });
      assert.equal(pullMid.ok, true);
      if (pullMid.ok) {
        assert.equal(pullMid.count, 1);
        assert.equal(pullMid.events[0].id, "sent_ttl_1");
      }

      const dbMid = readFileSync(engine.paths.dbPath);
      assert.equal(dbMid.subarray(0, 4).toString("ascii"), "WASQ");
      assert.doesNotMatch(dbMid.toString("latin1"), /Fresh 1-day-old message/);
      assert.doesNotMatch(dbMid.toString("latin1"), /Fresh outgoing message/);
      assert.equal(engine.getStatusSummary().bufferedEventsCount, 1);

      const auditDiskMid = readFileSync(engine.paths.auditPath, "utf-8");
      assert.doesNotMatch(auditDiskMid, /Ancient preview to purge/);

      fakeNowMs += 2 * DAY_MS;
      const pullAfter = engine.pullEvents({ contact: "Alice" });
      assert.equal(pullAfter.ok, true);
      if (pullAfter.ok) {
        assert.equal(pullAfter.count, 0);
      }
      assert.equal(engine.getStatusSummary().bufferedEventsCount, 0);
    } finally {
      await engine.close();
      cleanupTempDir(dataDir);
    }
  });

  it("drops groups, broadcasts, channels, and unselected/send-only 1:1 JIDs before decryption via shouldIgnoreJid & skips bulk history sync", async () => {
    const dataDir = makeTempDataDir();
    const engine = createSidecarEngine({
      dataDir,
      disableAutoReconnect: true,
      ownJids: ["551188887777:12@s.whatsapp.net", "999999999999@lid"],
      getLidForPnFn: async (pn) =>
        pn === "5511999991111@s.whatsapp.net" ? "777777777777@lid" : null,
    });

    try {
      assert.equal(engine.shouldIgnoreJid("120363012345678901@g.us"), true);
      assert.equal(engine.shouldIgnoreJid("status@broadcast"), true);
      assert.equal(engine.shouldIgnoreJid("123456@newsletter"), true);
      assert.equal(
        engine.shouldIgnoreJid("5511999991111@s.whatsapp.net"),
        true,
      );
      assert.equal(engine.shouldIgnoreJid("777777777777@lid"), true);
      assert.equal(
        engine.shouldIgnoreJid("551188887777@s.whatsapp.net"),
        false,
      );
      assert.equal(
        engine.shouldIgnoreJid("551188887777:3@s.whatsapp.net"),
        false,
      );
      assert.equal(engine.shouldIgnoreJid("999999999999@lid"), false);

      const aliceAdd = await engine.upsertContact({
        phone: "+5511999991111",
        label: "Alice",
        allowPull: true,
        allowSend: false,
      });
      assert.equal(aliceAdd.ok, true);
      if (aliceAdd.ok) {
        assert.equal(aliceAdd.contact.lid, "777777777777@lid");
      }

      await engine.upsertContact({
        phone: "+5511999992222",
        label: "Bob",
        allowPull: false,
        allowSend: true,
      });

      assert.equal(
        engine.shouldIgnoreJid("5511999991111@s.whatsapp.net"),
        false,
      );
      assert.equal(
        engine.shouldIgnoreJid("5511999991111:5@s.whatsapp.net"),
        false,
      );
      assert.equal(engine.shouldIgnoreJid("777777777777@lid"), false);

      assert.equal(
        engine.shouldIgnoreJid("5511999992222@s.whatsapp.net"),
        true,
      );
      assert.equal(
        engine.shouldIgnoreJid("5511999998888@s.whatsapp.net"),
        true,
      );
      assert.equal(engine.shouldIgnoreJid("888888888888@lid"), true);
      assert.equal(engine.shouldIgnoreJid("120363012345678901@g.us"), true);
      assert.equal(engine.shouldIgnoreJid("status@broadcast"), true);
      assert.equal(engine.shouldIgnoreJid("123456@newsletter"), true);

      for (const allowedType of [0, 3, 4, 6]) {
        assert.equal(
          engine.shouldSyncHistoryMessage({ syncType: allowedType }),
          true,
        );
      }
      for (const blockedType of [1, 2, 5]) {
        assert.equal(
          engine.shouldSyncHistoryMessage({ syncType: blockedType }),
          false,
        );
      }

      engine.removeContact({ phone: "+5511999991111" });
      assert.equal(
        engine.shouldIgnoreJid("5511999991111@s.whatsapp.net"),
        true,
      );
      assert.equal(engine.shouldIgnoreJid("777777777777@lid"), true);

      await engine.logout();
      assert.equal(engine.shouldIgnoreJid("551188887777@s.whatsapp.net"), true);
      assert.equal(engine.shouldIgnoreJid("999999999999@lid"), true);
    } finally {
      await engine.close();
      cleanupTempDir(dataDir);
    }
  });

  it("adversarial regression [H-3]: compacts expired events beyond the 1000-line tail window on startup", async () => {
    await withTempDataDirAsync(async (dataDir) => {
      const nowMs = Date.parse("2026-12-05T12:00:00.000Z");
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

      const lines = buildSeededCompactionLines(nowMs);
      writeFileSync(
        join(dataDir, "events.jsonl"),
        `${lines.join("\n")}\n`,
        "utf-8",
      );

      const engine = createSidecarEngine({
        dataDir,
        disableAutoReconnect: true,
        maxEvents: 1000,
        nowFn: () => nowMs,
      });
      try {
        const dbAfterBoot = readFileSync(engine.paths.dbPath);
        assert.equal(dbAfterBoot.subarray(0, 4).toString("ascii"), "WASQ");
        assert.doesNotMatch(
          dbAfterBoot.toString("latin1"),
          /EXPIRED_HEAD_LINE_/,
        );
        assert.equal(existsSync(engine.paths.eventsPath), false);
        assert.equal(engine.getStatusSummary().bufferedEventsCount, 1000);
      } finally {
        await engine.close();
      }
    });
  });
});
