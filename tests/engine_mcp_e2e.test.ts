import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { isPlainObject, ownProp } from "../shared/json.ts";
import { createSidecarEngine } from "../sidecars/whatsapp-web/service/engine.ts";
import {
  cleanupTempDir,
  getPropObject,
  getPropString,
  makeTempDataDir,
  MCP_SERVER_PATH,
  NODE_BIN,
  parseJsonObjectOrThrow,
  withTempDataDirAsync,
} from "./test_helpers.ts";

interface McpClient {
  rpc(
    id: number,
    method: string,
    params: Record<string, unknown>,
  ): Promise<Record<string, unknown>>;
  close(): void;
}

function createMcpStdioClient(dataDir: string): McpClient {
  const mcp = spawn(NODE_BIN, [MCP_SERVER_PATH], {
    env: { ...process.env, WHATSAPP_WEB_DATA_DIR: dataDir },
    stdio: ["pipe", "pipe", "pipe"],
  });
  const pending = new Map<number, (msg: Record<string, unknown>) => void>();
  let buf = "";

  mcp.stdout.on("data", (chunk: Buffer) => {
    buf += chunk.toString("utf-8");
    let idx = buf.indexOf("\n");
    while (idx !== -1) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (line) {
        const msg = parseJsonObjectOrThrow(line);
        const msgId = ownProp(msg, "id");
        if (typeof msgId === "number") {
          const resolveFn = pending.get(msgId);
          if (resolveFn) {
            pending.delete(msgId);
            resolveFn(msg);
          }
        }
      }
      idx = buf.indexOf("\n");
    }
  });

  return {
    rpc: (id, method, params) =>
      new Promise((resolvePromise, rejectPromise) => {
        const timer = setTimeout(
          () => rejectPromise(new Error(`MCP timeout for ${method}`)),
          5000,
        );
        pending.set(id, (msg) => {
          clearTimeout(timer);
          resolvePromise(msg);
        });
        mcp.stdin.write(
          `${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`,
        );
      }),
    close: () => {
      mcp.kill();
    },
  };
}

function parseToolContent(
  rpcResp: Record<string, unknown>,
): Record<string, unknown> {
  const result = getPropObject(rpcResp, "result");
  const content = ownProp(result, "content");
  assert.ok(Array.isArray(content) && content.length > 0);
  const first = content[0];
  assert.ok(isPlainObject(first));
  return parseJsonObjectOrThrow(getPropString(first, "text"));
}

async function verifyMcpRpcSession(
  client: McpClient,
  sentMessages: readonly { jid: string; text: string }[],
): Promise<void> {
  const init = await client.rpc(1, "initialize", {
    protocolVersion: "2025-03-26",
  });
  const serverInfo = getPropObject(getPropObject(init, "result"), "serverInfo");
  assert.equal(ownProp(serverInfo, "name"), "whatsapp-web");

  const listed = await client.rpc(2, "tools/list", {});
  const tools = ownProp(getPropObject(listed, "result"), "tools");
  assert.ok(Array.isArray(tools));
  assert.deepEqual(
    tools.map((t) => (isPlainObject(t) ? ownProp(t, "name") : "")),
    [
      "whatsapp_status",
      "whatsapp_list_contacts",
      "whatsapp_pull_events",
      "whatsapp_get_media",
      "whatsapp_send_message",
    ],
  );

  const contactsCall = await client.rpc(3, "tools/call", {
    name: "whatsapp_list_contacts",
    arguments: {},
  });
  const contactsPayload = parseToolContent(contactsCall);
  assert.equal(ownProp(contactsPayload, "ok"), true);
  const contactsList = ownProp(contactsPayload, "contacts");
  assert.ok(Array.isArray(contactsList));
  assert.equal(contactsList.length, 2);

  const pullOk = await client.rpc(4, "tools/call", {
    name: "whatsapp_pull_events",
    arguments: { contact: "Alice", query: "meet 7pm" },
  });
  const pullOkData = parseToolContent(pullOk);
  assert.equal(ownProp(pullOkData, "ok"), true);
  assert.equal(ownProp(pullOkData, "count"), 1);
  const events = ownProp(pullOkData, "events");
  assert.ok(Array.isArray(events) && isPlainObject(events[0]));
  assert.equal(ownProp(events[0], "text"), "Meet at 7pm!");

  const pullMiss = await client.rpc(40, "tools/call", {
    name: "whatsapp_pull_events",
    arguments: { query: "Secret group chatter" },
  });
  const pullMissData = parseToolContent(pullMiss);
  assert.equal(ownProp(pullMissData, "ok"), true);
  assert.equal(ownProp(pullMissData, "count"), 0);

  const pullDenied = await client.rpc(5, "tools/call", {
    name: "whatsapp_pull_events",
    arguments: { contact: "Bob" },
  });
  assert.equal(ownProp(getPropObject(pullDenied, "result"), "isError"), true);

  const sendDenied = await client.rpc(6, "tools/call", {
    name: "whatsapp_send_message",
    arguments: { contact: "Alice", message: "Should fail" },
  });
  assert.equal(ownProp(getPropObject(sendDenied, "result"), "isError"), true);
  assert.equal(sentMessages.length, 0);

  const sendOk = await client.rpc(7, "tools/call", {
    name: "whatsapp_send_message",
    arguments: { contact: "Bob", message: "Approved message for Bob" },
  });
  const sendOkData = parseToolContent(sendOk);
  assert.equal(ownProp(sendOkData, "ok"), true);
  assert.equal(sentMessages.length, 1);
  assert.deepEqual(sentMessages[0], {
    jid: "5511999992222@s.whatsapp.net",
    text: "Approved message for Bob",
  });
}

describe("Sidecar Engine & MCP Stdio End-to-End Integration", () => {
  it("ingests ONLY pull-enabled 1:1 contacts, blocks groups, and enforces policy across MCP -> Bridge -> Sidecar", async () => {
    const dataDir = makeTempDataDir();
    const sentMessages: { jid: string; text: string }[] = [];
    const engine = createSidecarEngine({
      dataDir,
      disableAutoReconnect: true,
      sendFn: async (jid, text) => {
        sentMessages.push({ jid, text });
        return { key: { id: `mock_sent_${sentMessages.length}` } };
      },
    });

    try {
      await engine.startBridgeServer(0);
      const { port, token } = engine.getBridgeInfo();
      assert.ok(port !== null);

      const badUpsert = await engine.upsertContact({
        jid: "120363012345678901@g.us",
        label: "Group",
        allowPull: true,
        allowSend: true,
      });
      assert.equal(badUpsert.ok, false);

      const aliceUpsert = await engine.upsertContact({
        phone: "+5511999991111",
        lid: "100000000001@lid",
        label: "Alice",
        allowPull: true,
        allowSend: false,
      });
      assert.equal(aliceUpsert.ok, true);

      const bobUpsert = await engine.upsertContact({
        phone: "+5511999992222",
        label: "Bob",
        allowPull: false,
        allowSend: true,
      });
      assert.equal(bobUpsert.ok, true);

      const nowSec = Math.floor(Date.now() / 1000);

      const groupIngest = await engine.ingestMessage({
        key: {
          id: "m_grp",
          remoteJid: "120363012345678901@g.us",
          fromMe: false,
        },
        message: { conversation: "Secret group chatter" },
        messageTimestamp: nowSec - 30,
      });
      assert.equal(groupIngest.ingested, false);
      if (!groupIngest.ingested) {
        assert.equal(groupIngest.reason, "group_or_special_blocked");
      }

      const unlistedIngest = await engine.ingestMessage({
        key: {
          id: "m_unlisted",
          remoteJid: "5511999997777@s.whatsapp.net",
          fromMe: false,
        },
        pushName: "Stranger",
        message: { conversation: "Unselected private message" },
        messageTimestamp: nowSec - 20,
      });
      assert.equal(unlistedIngest.ingested, false);
      if (!unlistedIngest.ingested) {
        assert.equal(unlistedIngest.reason, "contact_not_allowed_for_pull");
      }

      const bobIngest = await engine.ingestMessage({
        key: {
          id: "m_bob",
          remoteJid: "5511999992222@s.whatsapp.net",
          fromMe: false,
        },
        pushName: "Bob",
        message: { conversation: "Bob message should not be captured" },
        messageTimestamp: nowSec - 10,
      });
      assert.equal(bobIngest.ingested, false);

      const aliceIngest = await engine.ingestMessage({
        key: {
          id: "m_alice_1",
          remoteJid: "100000000001@lid",
          remoteJidAlt: "5511999991111@s.whatsapp.net",
          fromMe: false,
        },
        pushName: "Alice",
        message: { conversation: "Meet at 7pm!" },
        messageTimestamp: nowSec,
      });
      assert.equal(aliceIngest.ingested, true);
      if (aliceIngest.ingested) {
        assert.equal(
          aliceIngest.event.contactJid,
          "5511999991111@s.whatsapp.net",
        );
        assert.equal(aliceIngest.event.text, "Meet at 7pm!");
      }

      const rawDbBytes = readFileSync(engine.paths.dbPath);
      const rawDbText = rawDbBytes.toString("latin1");
      assert.equal(rawDbBytes.subarray(0, 4).toString("ascii"), "WASQ");
      assert.doesNotMatch(rawDbText, /Meet at 7pm!/);
      assert.doesNotMatch(rawDbText, /Secret group chatter/);
      assert.doesNotMatch(rawDbText, /Unselected private message/);
      assert.doesNotMatch(rawDbText, /Bob message should not be captured/);

      const unauthRes = await fetch(`http://127.0.0.1:${port}/bridge/status`);
      assert.equal(unauthRes.status, 401);

      const noMutateRoute = await fetch(
        `http://127.0.0.1:${port}/api/contacts/upsert`,
        {
          method: "POST",
          headers: {
            "X-Bridge-Token": token,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ phone: "+5511999997777", allowPull: true }),
        },
      );
      assert.equal(noMutateRoute.status, 404);

      const client = createMcpStdioClient(dataDir);
      try {
        await verifyMcpRpcSession(client, sentMessages);
      } finally {
        client.close();
      }
    } finally {
      await engine.close();
      cleanupTempDir(dataDir);
    }
  });

  it("auto-resolves canonical Brazilian 8/9-digit WhatsApp JID via onWhatsApp during contact add", async () => {
    await withTempDataDirAsync(async (dataDir) => {
      const queriedArgs: string[][] = [];
      const engine = createSidecarEngine({
        dataDir,
        disableAutoReconnect: true,
        onWhatsAppFn: async (...nums) => {
          queriedArgs.push(nums);
          return [
            { exists: false, jid: "5511988887777@s.whatsapp.net" },
            { exists: true, jid: "551188887777@s.whatsapp.net" },
          ];
        },
      });

      try {
        const res = await engine.upsertContact({
          phone: "+5511988887777",
          label: "Self",
          allowPull: true,
          allowSend: true,
        });
        assert.equal(res.ok, true);
        assert.deepEqual(queriedArgs[0], ["5511988887777", "551188887777"]);
        if (res.ok) {
          assert.equal(res.contact.jid, "551188887777@s.whatsapp.net");
          assert.equal(res.contact.phone, "+551188887777");
          assert.equal(res.resolvedFrom, "+5511988887777");
          assert.equal(res.verifiedOnWhatsApp, true);
        }
      } finally {
        await engine.close();
      }
    });
  });
});
