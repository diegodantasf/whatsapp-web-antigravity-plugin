import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { evaluatePreToolUse } from "../hooks/pre_tool_evaluator.ts";
import { handleJsonRpcMessage } from "../mcp/jsonrpc_handler.ts";
import { saveAllowlist } from "../shared/allowlist_write.ts";
import { isPlainObject, ownProp } from "../shared/json.ts";
import { createSidecarEngine } from "../sidecars/whatsapp-web/service/engine.ts";
import {
  getPropObject,
  mcpCallPayload,
  withTempDataDirAsync,
} from "./test_helpers.ts";

const ALICE_JID = "5511999991111@s.whatsapp.net";
const ALICE_PHONE = "+5511999991111";
const ALICE_LID = "100000000001@lid";
const NOW_MS = Date.parse("2026-12-07T23:55:00.000Z");
const NOW_SEC = Math.floor(NOW_MS / 1000);

function makeTestProtector() {
  return {
    scheme: "test-xor",
    protect: (plain: Buffer) => Buffer.from(plain.map((b) => b ^ 0x5a)),
    unprotect: (cipher: Buffer) => Buffer.from(cipher.map((b) => b ^ 0x5a)),
  };
}

function makeVoiceNoteMsg(
  id: string,
  tsSec: number,
  bytes: Buffer | null,
  remoteJid = ALICE_JID,
) {
  return {
    key: { id, remoteJid, fromMe: false },
    pushName: "Alice",
    messageTimestamp: tsSec,
    message: {
      audioMessage: {
        mimetype: "audio/ogg; codecs=opus",
        ptt: true,
        seconds: 9,
      },
    },
    ...(bytes ? { downloadMedia: async () => bytes } : {}),
  };
}

async function callMcpTool(
  dataDir: string,
  name: string,
  args: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const resp = await handleJsonRpcMessage(
    {
      jsonrpc: "2.0",
      id: 42,
      method: "tools/call",
      params: { name, arguments: args },
    },
    dataDir,
  );
  assert.ok(isPlainObject(resp));
  return getPropObject(resp, "result");
}

async function verifyMcpAudioBlock(
  dataDir: string,
  eventId: string,
  expectedBytes: Buffer,
): Promise<void> {
  assert.equal(
    evaluatePreToolUse(
      mcpCallPayload("whatsapp_get_media", { eventId }),
      dataDir,
    ).decision,
    "allow",
  );
  const resObj = await callMcpTool(dataDir, "whatsapp_get_media", { eventId });
  assert.equal(ownProp(resObj, "isError"), false);
  const content = ownProp(resObj, "content");
  assert.ok(Array.isArray(content) && content.length === 2);
  const audioBlock = content[1];
  assert.ok(isPlainObject(audioBlock));
  assert.equal(ownProp(audioBlock, "type"), "audio");
  assert.equal(ownProp(audioBlock, "mimeType"), "audio/ogg");
  assert.equal(ownProp(audioBlock, "data"), expectedBytes.toString("base64"));
}

async function seedAndVerifyTypeAliases(
  engine: ReturnType<typeof createSidecarEngine>,
): Promise<void> {
  const msgs = [
    {
      key: { id: "aud_2", remoteJid: ALICE_JID, fromMe: false },
      pushName: "Alice",
      messageTimestamp: NOW_SEC - 90,
      message: { audioMessage: { mimetype: "audio/mpeg", ptt: false } },
    },
    {
      key: { id: "gif_3", remoteJid: ALICE_JID, fromMe: false },
      pushName: "Alice",
      messageTimestamp: NOW_SEC - 60,
      message: { videoMessage: { mimetype: "video/mp4", gifPlayback: true } },
    },
    {
      key: { id: "ptv_4", remoteJid: ALICE_JID, fromMe: false },
      pushName: "Alice",
      messageTimestamp: NOW_SEC - 30,
      message: { ptvMessage: { mimetype: "video/mp4", seconds: 6 } },
    },
  ];
  for (const m of msgs) await engine.ingestMessage(m);

  const audioPulled = engine.pullEvents({ contact: "Alice", type: "audio" });
  assert.equal(audioPulled.ok, true);
  if (audioPulled.ok) {
    assert.deepEqual(
      audioPulled.events.map((e) => e.id),
      ["vn_stub_1", "aud_2"],
    );
    assert.equal(audioPulled.events[0].media?.hasBinary, true);
  }
  const voiceOnly = engine.pullEvents({ contact: "Alice", type: "voice_note" });
  assert.equal(voiceOnly.ok, true);
  if (voiceOnly.ok) {
    assert.deepEqual(
      voiceOnly.events.map((e) => e.id),
      ["vn_stub_1"],
    );
  }
  const videoPulled = engine.pullEvents({ contact: "Alice", type: "video" });
  assert.equal(videoPulled.ok, true);
  if (videoPulled.ok) {
    assert.deepEqual(
      videoPulled.events.map((e) => e.id),
      ["gif_3", "ptv_4"],
    );
  }
}

function legacyRow(
  id: string,
  offsetSec: number,
  direction: "incoming" | "outgoing",
  type: string,
  text: string,
) {
  const unixTs = NOW_SEC - offsetSec;
  return {
    id,
    timestamp: new Date(unixTs * 1000).toISOString(),
    unixTs,
    contactJid: ALICE_JID,
    contactPhone: ALICE_PHONE,
    contactLabel: "Alice",
    direction,
    type,
    text,
    pushName: direction === "outgoing" ? "Me" : "Alice",
    source: "history",
    chatRemoteJid: ALICE_LID,
  };
}

function seedLegacyEventsJsonl(dataDir: string): void {
  saveAllowlist(
    {
      contacts: [
        {
          jid: ALICE_JID,
          phone: ALICE_PHONE,
          lid: ALICE_LID,
          label: "Alice",
          allowPull: true,
          allowSend: true,
        },
      ],
    },
    dataDir,
  );
  const rows = [
    legacyRow("txt_old", 3600, "outgoing", "text", "Hello Alice, checking in"),
    legacyRow("vn_mid", 600, "incoming", "audio", "[voice note]"),
    legacyRow("txt_new", 300, "outgoing", "text", "Thanks!"),
  ];
  writeFileSync(
    join(dataDir, "events.jsonl"),
    `${rows.map((r) => JSON.stringify(r)).join("\n")}\n`,
    "utf-8",
  );
}

function createBackfillUpgradeEngine(
  dataDir: string,
  fakeAudio: Buffer,
  seenAnchors: string[],
) {
  let ref!: ReturnType<typeof createSidecarEngine>;
  const engine = createSidecarEngine({
    dataDir,
    disableAutoReconnect: true,
    disableAutoBackfill: true,
    backfillPageDelayMs: 0,
    backfillPageTimeoutMs: 500,
    nowFn: () => NOW_MS,
    dpapiProtector: makeTestProtector(),
    fetchHistoryFn: async (_count, key) => {
      seenAnchors.push(key.id);
      const reqId = `upgrade_req_${seenAnchors.length}`;
      queueMicrotask(() => {
        void ref.ingestHistorySync({
          syncType: 6,
          peerDataRequestSessionId: reqId,
          messages:
            key.id === "txt_new"
              ? [
                  makeVoiceNoteMsg(
                    "vn_mid",
                    NOW_SEC - 600,
                    fakeAudio,
                    ALICE_LID,
                  ),
                ]
              : [],
        });
      });
      return reqId;
    },
  });
  ref = engine;
  return engine;
}

describe("History Audio Media Downloads, Stub Upgrades, MCP Audio Blocks & Type Aliases", () => {
  it("downloads history voice notes, upgrades stub events on re-sync, emits MCP audio blocks, and matches audio/video type aliases", async () => {
    await withTempDataDirAsync(async (dataDir) => {
      const fakeOggBytes = Buffer.from("OggS_SYNTHETIC_OPUS_TEST_1", "utf-8");
      const engine = createSidecarEngine({
        dataDir,
        disableAutoReconnect: true,
        disableAutoBackfill: true,
        nowFn: () => NOW_MS,
        dpapiProtector: makeTestProtector(),
      });
      try {
        await engine.startBridgeServer(0);
        await engine.upsertContact({
          phone: ALICE_PHONE,
          label: "Alice",
          allowPull: true,
          allowSend: true,
          resolveCanonical: false,
        });
        const stubStats = await engine.ingestHistorySync({
          syncType: 0,
          messages: [makeVoiceNoteMsg("vn_stub_1", NOW_SEC - 120, null)],
        });
        assert.equal(stubStats.ingestedCount, 1);
        const before = engine.pullEvents({ contact: "Alice", type: "audio" });
        assert.equal(before.ok, true);
        if (before.ok) {
          assert.equal(before.count, 1);
          assert.equal(before.events[0].type, "voice_note");
          assert.equal(before.events[0].media?.hasBinary, false);
        }
        const upg = await engine.ingestHistorySync({
          syncType: 6,
          messages: [
            makeVoiceNoteMsg("vn_stub_1", NOW_SEC - 120, fakeOggBytes),
          ],
        });
        assert.equal(upg.ingestedCount, 1);
        await seedAndVerifyTypeAliases(engine);
        await verifyMcpAudioBlock(dataDir, "vn_stub_1", fakeOggBytes);
      } finally {
        await engine.close();
      }
    });
  });

  it("E2E: migrates legacy events.jsonl audio stub, anchors backfill at newest message, upgrades encrypted BLOB, delivers MCP audio, then resumes oldest anchor", async () => {
    await withTempDataDirAsync(async (dataDir) => {
      seedLegacyEventsJsonl(dataDir);
      const fakeAudio = Buffer.from(
        "OggS_SYNTHETIC_VOICE_NOTE_SECRET",
        "utf-8",
      );
      const seenAnchors: string[] = [];
      const engine = createBackfillUpgradeEngine(
        dataDir,
        fakeAudio,
        seenAnchors,
      );
      try {
        await engine.startBridgeServer(0);
        assert.equal(existsSync(join(dataDir, "events.jsonl")), false);
        assert.equal(existsSync(engine.paths.dbPath), true);

        const beforeMedia = await callMcpTool(dataDir, "whatsapp_get_media", {
          eventId: "vn_mid",
        });
        assert.equal(ownProp(beforeMedia, "isError"), true);

        const firstRun = await engine.backfillHistory(ALICE_JID);
        assert.equal(firstRun.ok, true);
        assert.equal(firstRun.ingestedCount, 1);
        assert.equal(seenAnchors[0], "txt_new");
        assert.equal(
          readFileSync(engine.paths.dbPath)
            .toString("latin1")
            .includes("SYNTHETIC_VOICE_NOTE_SECRET"),
          false,
        );
        const pulled = engine.pullEvents({ contact: "Alice" });
        assert.equal(pulled.ok, true);
        if (pulled.ok) {
          assert.deepEqual(
            pulled.events.map((e) => e.id),
            ["txt_old", "vn_mid", "txt_new"],
          );
          assert.equal(pulled.events[1].type, "voice_note");
          assert.equal(pulled.events[1].media?.hasBinary, true);
        }
        await verifyMcpAudioBlock(dataDir, "vn_mid", fakeAudio);

        const secondStart = seenAnchors.length;
        const secondRun = await engine.backfillHistory(ALICE_JID);
        assert.equal(secondRun.ok, true);
        assert.equal(seenAnchors[secondStart], "txt_old");
      } finally {
        await engine.close();
      }
    });
  });
});
