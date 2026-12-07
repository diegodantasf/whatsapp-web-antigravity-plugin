import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { describe, it } from "node:test";
import { handleJsonRpcMessage } from "../mcp/jsonrpc_handler.ts";
import { handleToolCall } from "../mcp/tool_handler.ts";
import { normalizeJid } from "../shared/jid.ts";
import { isPlainObject, ownProp } from "../shared/json.ts";
import type { SidecarEngine } from "../sidecars/whatsapp-web/contracts/engine_types.ts";
import { createSidecarEngine } from "../sidecars/whatsapp-web/service/engine.ts";
import {
  assertMainFailsWithoutUiToken,
  cleanupTempDir,
  makeTempDataDir,
  makeTextMsg,
  parseJsonObjectOrThrow,
  sendRawHttp10NoHost,
} from "./test_helpers.ts";

const DAY_MS = 24 * 60 * 60 * 1000;
const ALICE_JID = "5511999991111@s.whatsapp.net";

async function assertSpoofedIngestsRejected(
  engine: SidecarEngine,
  nowSec: number,
): Promise<void> {
  const cases = [
    makeTextMsg("m_part", ALICE_JID, "Participant spoof", nowSec, {
      participant: "5511999992222@s.whatsapp.net",
    }),
    makeTextMsg("m_hosted", "123456@hosted", "Unknown domain spoof", nowSec, {
      remoteJidAlt: ALICE_JID,
    }),
    makeTextMsg(
      "m_conflict",
      "200000000002@lid",
      "Conflicting LID/PN",
      nowSec,
      {
        remoteJidAlt: "5511999998888@s.whatsapp.net",
      },
    ),
  ];
  for (const msg of cases) {
    assert.equal((await engine.ingestMessage(msg)).ingested, false);
  }
}

async function verifyBridgeAndMcpHardening(
  engine: SidecarEngine,
  port: number,
  token: string,
  dataDir: string,
): Promise<void> {
  const originRes = await fetch(`http://127.0.0.1:${port}/bridge/status`, {
    headers: { "X-Bridge-Token": token, Origin: "http://evil.example" },
  });
  assert.equal(originRes.status, 403);

  const bigRes = await fetch(`http://127.0.0.1:${port}/bridge/events`, {
    method: "POST",
    headers: { "X-Bridge-Token": token, "Content-Type": "application/json" },
    body: JSON.stringify({ pad: "x".repeat(70000) }),
  });
  assert.equal(bigRes.status, 413);

  writeFileSync(
    engine.paths.bridgePath,
    JSON.stringify({
      host: "attacker.example",
      port: 80,
      token: "a".repeat(64),
    }),
    "utf-8",
  );
  const ssrf = await handleToolCall("whatsapp_status", {}, dataDir);
  assert.equal(ownProp(ssrf, "ok"), false);
  assert.match(String(ownProp(ssrf, "error") ?? ""), /127\.0\.0\.1/);

  const batch = await handleJsonRpcMessage(
    [{ jsonrpc: "2.0", id: 1, method: "ping" }],
    dataDir,
  );
  const batchErr = batch ? ownProp(batch, "error") : null;
  assert.ok(isPlainObject(batchErr) && ownProp(batchErr, "code") === -32600);

  const badArgs = await handleJsonRpcMessage(
    {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "whatsapp_pull_events", arguments: "Bob" },
    },
    dataDir,
  );
  const badArgsErr = badArgs ? ownProp(badArgs, "error") : null;
  assert.ok(
    isPlainObject(badArgsErr) && ownProp(badArgsErr, "code") === -32602,
  );
}

describe("Sidecar Engine & MCP — Round 1 & Round 2 Adversarial Regressions", () => {
  it("Round 1 [C-3, H-3, M-1, M-3, L-1, L-3, L-5]: LID eviction, future ts, revoke purge, SSRF/DNS-rebinding, onWhatsApp pinning", async () => {
    assert.equal(normalizeJid("5511999991111:12@s.whatsapp.net"), ALICE_JID);
    assert.equal(
      normalizeJid("5511999991111:garbage@s.whatsapp.net"),
      "5511999991111:garbage@s.whatsapp.net",
    );

    const dataDir = makeTempDataDir();
    let fakeNowMs = Date.parse("2026-12-05T12:00:00.000Z");
    const engine = createSidecarEngine({
      dataDir,
      disableAutoReconnect: true,
      nowFn: () => fakeNowMs,
      onWhatsAppFn: async () => [
        { exists: true, jid: "5511000000000@s.whatsapp.net" },
      ],
    });

    try {
      await engine.startBridgeServer(0);
      const { port, token } = engine.getBridgeInfo();
      assert.ok(port !== null);

      const addAlice = await engine.upsertContact({
        phone: "+5511999991111",
        lid: "100000000001@lid",
        label: "Alice",
        allowPull: true,
        allowSend: true,
      });
      assert.equal(addAlice.ok, true);
      if (addAlice.ok) {
        assert.equal(addAlice.contact.jid, ALICE_JID);
        assert.equal(addAlice.verifiedOnWhatsApp, false);
      }

      assert.equal(engine.shouldIgnoreJid("100000000001@lid"), false);
      assert.equal(
        engine.recordLidMapping(ALICE_JID, "200000000002@lid"),
        false,
      );
      assert.equal(
        engine.recordLidMapping(ALICE_JID, "200000000002@lid", {
          authoritative: true,
        }),
        true,
      );
      assert.equal(engine.shouldIgnoreJid("100000000001@lid"), true);
      assert.equal(engine.shouldIgnoreJid("200000000002@lid"), false);

      await assertSpoofedIngestsRejected(engine, Math.floor(fakeNowMs / 1000));

      const nestedFuture = await engine.ingestMessage({
        key: { id: "m_nested_future", remoteJid: ALICE_JID, fromMe: false },
        message: {
          ephemeralMessage: {
            message: {
              viewOnceMessageV2: {
                message: { conversation: "Nested future msg" },
              },
            },
          },
        },
        messageTimestamp: Math.floor((fakeNowMs + 730 * DAY_MS) / 1000),
      });
      assert.equal(nestedFuture.ingested, true);
      if (nestedFuture.ingested) {
        assert.equal(nestedFuture.event.text, "Nested future msg");
      }

      fakeNowMs += 15 * DAY_MS;
      const pulled = engine.pullEvents({ contact: "Alice" });
      assert.equal(pulled.ok, true);
      if (pulled.ok) assert.equal(pulled.count, 0);

      const fresh2 = await engine.ingestMessage(
        makeTextMsg(
          "m_revoke_test",
          ALICE_JID,
          "Purge me on revoke",
          Math.floor(fakeNowMs / 1000),
        ),
      );
      assert.equal(fresh2.ingested, true);
      const encDbBefore = readFileSync(engine.paths.dbPath);
      assert.equal(encDbBefore.subarray(0, 4).toString("ascii"), "WASQ");
      assert.doesNotMatch(encDbBefore.toString("latin1"), /Purge me on revoke/);
      assert.equal(engine.getStatusSummary().bufferedEventsCount, 1);
      await engine.upsertContact({
        phone: "+5511999991111",
        label: "Alice",
        allowPull: false,
        allowSend: true,
        resolveCanonical: false,
      });
      assert.equal(engine.getStatusSummary().bufferedEventsCount, 0);

      await verifyBridgeAndMcpHardening(engine, port, token, dataDir);

      writeFileSync(engine.paths.allowlistPath, "{corrupt", "utf-8");
      const corruptUpsert = await engine.upsertContact({
        phone: "+5511999993333",
        allowPull: true,
        allowSend: false,
        resolveCanonical: false,
      });
      assert.equal(corruptUpsert.ok, false);
      assert.equal(
        readFileSync(engine.paths.allowlistPath, "utf-8"),
        "{corrupt",
      );
    } finally {
      await engine.close();
      cleanupTempDir(dataDir);
    }
  });

  it("Round 2 [H-4..H-6, M-2..M-4]: LID anti-hijack, upsert race, missing UI token exit, logout wipe, HTTP/1.0 no-Host, CIPHERTEXT stub", async () => {
    const dataDir = makeTempDataDir();
    let onWhatsAppDelay = 0;
    const engine = createSidecarEngine({
      dataDir,
      disableAutoReconnect: true,
      onWhatsAppFn: async (...nums) => {
        if (onWhatsAppDelay > 0) {
          await new Promise((r) => setTimeout(r, onWhatsAppDelay));
        }
        return nums.map((n) => ({ exists: true, jid: `${n}@s.whatsapp.net` }));
      },
    });

    try {
      await engine.startBridgeServer(0);
      const { port, token } = engine.getBridgeInfo();
      assert.ok(port !== null);

      await engine.upsertContact({
        phone: "+5511999991111",
        lid: "100000000001@lid",
        label: "Alice",
        allowPull: true,
        allowSend: true,
        resolveCanonical: false,
      });
      await engine.upsertContact({
        phone: "+5511999992222",
        label: "Bob",
        allowPull: true,
        allowSend: true,
        resolveCanonical: false,
      });

      assert.equal(
        engine.recordLidMapping(
          "5511999997777@s.whatsapp.net",
          "777000000001@lid",
          {
            persistAllowlist: false,
          },
        ),
        true,
      );
      assert.equal(
        engine.recordLidMapping(ALICE_JID, "777000000001@lid"),
        false,
      );
      assert.equal(engine.shouldIgnoreJid("777000000001@lid"), true);

      onWhatsAppDelay = 60;
      const carolPromise = engine.upsertContact({
        phone: "+5511999993333",
        label: "Carol",
        allowPull: true,
        allowSend: false,
        resolveCanonical: true,
      });
      await new Promise((r) => setTimeout(r, 15));
      engine.removeContact({ phone: "+5511999992222" });
      assert.equal((await carolPromise).ok, true);

      const listed = engine.listAllowedContacts();
      assert.equal(listed.ok, true);
      if (listed.ok) {
        const phones = listed.contacts.map((c) => c.phone);
        assert.ok(phones.includes("+5511999993333"));
        assert.ok(
          !phones.includes("+5511999992222"),
          "Removed Bob must NOT be resurrected!",
        );
      }

      const nowSec = Math.floor(Date.now() / 1000);
      const stubRes = await engine.ingestMessage({
        key: { id: "m_retry_1", remoteJid: ALICE_JID, fromMe: false },
        messageStubType: 2,
        messageTimestamp: nowSec,
      });
      assert.equal(stubRes.ingested, false);
      if (!stubRes.ingested)
        assert.equal(stubRes.reason, "ciphertext_or_stub_ignored");

      const retryRes = await engine.ingestMessage(
        makeTextMsg("m_retry_1", ALICE_JID, "Decrypted after retry!", nowSec),
      );
      assert.equal(retryRes.ingested, true);
      if (retryRes.ingested)
        assert.equal(retryRes.event.text, "Decrypted after retry!");

      assert.match(await sendRawHttp10NoHost(port, token), /^HTTP\/1\.1 403 /);
      const secFetchRes = await fetch(
        `http://127.0.0.1:${port}/bridge/status`,
        {
          headers: { "X-Bridge-Token": token, "Sec-Fetch-Site": "cross-site" },
        },
      );
      assert.equal(secFetchRes.status, 403);

      await engine.logout();
      assert.equal(engine.shouldIgnoreJid("100000000001@lid"), true);
      assert.equal(engine.getStatusSummary().bufferedEventsCount, 0);
      const rawAllow = parseJsonObjectOrThrow(
        readFileSync(engine.paths.allowlistPath, "utf-8"),
      );
      const contacts = ownProp(rawAllow, "contacts");
      assert.ok(Array.isArray(contacts));
      assert.equal(
        contacts.some((c) => isPlainObject(c) && Boolean(ownProp(c, "lid"))),
        false,
      );

      assertMainFailsWithoutUiToken(dataDir);
    } finally {
      await engine.close();
      cleanupTempDir(dataDir);
    }
  });
});
