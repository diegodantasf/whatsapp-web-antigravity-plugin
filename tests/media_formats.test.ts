import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { evaluatePreToolUse } from "../hooks/pre_tool_evaluator.ts";
import { handleJsonRpcMessage } from "../mcp/jsonrpc_handler.ts";
import { isPlainObject, ownProp } from "../shared/json.ts";
import { extractMessageContent } from "../sidecars/whatsapp-web/domain/message_extract.ts";
import { createSidecarEngine } from "../sidecars/whatsapp-web/service/engine.ts";
import {
  getPropObject,
  mcpCallPayload,
  withTempDataDirAsync,
} from "./test_helpers.ts";

const ALICE_JID = "5511999991111@s.whatsapp.net";
const NOW_MS = Date.parse("2026-12-07T18:00:00.000Z");
const NOW_SEC = Math.floor(NOW_MS / 1000);

function makeTestProtector() {
  return {
    scheme: "test-xor",
    protect: (plain: Buffer) => Buffer.from(plain.map((b) => b ^ 0x33)),
    unprotect: (cipher: Buffer) => Buffer.from(cipher.map((b) => b ^ 0x33)),
  };
}

async function seedAliceImageAndPdf(
  engine: ReturnType<typeof createSidecarEngine>,
  fakePngBytes: Buffer,
): Promise<void> {
  await engine.upsertContact({
    phone: "+5511999991111",
    label: "Alice",
    allowPull: true,
    allowSend: false,
    resolveCanonical: false,
  });
  const imgIngest = await engine.ingestMessage({
    key: { id: "m_img", remoteJid: ALICE_JID, fromMe: false },
    pushName: "Alice",
    messageTimestamp: NOW_SEC - 10,
    message: {
      imageMessage: {
        mimetype: "image/png",
        caption: "Receipt screenshot",
        width: 800,
        height: 600,
      },
    },
  });
  assert.equal(imgIngest.ingested, true);
  if (imgIngest.ingested) {
    assert.equal(imgIngest.event.media?.hasBinary, true);
    assert.equal(imgIngest.event.media?.fileSizeBytes, fakePngBytes.length);
  }
  const pdfIngest = await engine.ingestMessage({
    key: { id: "m_pdf", remoteJid: ALICE_JID, fromMe: false },
    pushName: "Alice",
    messageTimestamp: NOW_SEC - 5,
    message: {
      documentMessage: {
        fileName: "boarding_pass.pdf",
        mimetype: "application/pdf",
        caption: "GRU to JFK",
      },
    },
  });
  assert.equal(pdfIngest.ingested, true);
}

async function verifyMcpGetMediaImage(
  dataDir: string,
  fakePngBytes: Buffer,
): Promise<void> {
  assert.equal(
    evaluatePreToolUse(
      mcpCallPayload("whatsapp_get_media", { eventId: "m_img" }),
      dataDir,
    ).decision,
    "allow",
  );
  assert.equal(
    evaluatePreToolUse(
      mcpCallPayload("whatsapp_get_media", { eventId: "" }),
      dataDir,
    ).decision,
    "deny",
  );

  const rpcResp = await handleJsonRpcMessage(
    {
      jsonrpc: "2.0",
      id: 99,
      method: "tools/call",
      params: { name: "whatsapp_get_media", arguments: { eventId: "m_img" } },
    },
    dataDir,
  );
  assert.ok(isPlainObject(rpcResp));
  const resObj = getPropObject(rpcResp, "result");
  const content = ownProp(resObj, "content");
  assert.ok(Array.isArray(content) && content.length === 2);
  const imgBlock = content[1];
  assert.ok(isPlainObject(imgBlock));
  assert.equal(ownProp(imgBlock, "type"), "image");
  assert.equal(ownProp(imgBlock, "mimeType"), "image/png");
  assert.equal(ownProp(imgBlock, "data"), fakePngBytes.toString("base64"));
}

describe("WhatsApp Chat Media Formats — Extraction, Encrypted SQLite BLOBs & Guarded Retrieval", () => {
  it("extracts all binary media formats and wrappers with structured metadata", () => {
    const img = extractMessageContent({
      viewOnceMessageV2: {
        message: {
          imageMessage: {
            mimetype: "image/jpeg",
            caption: "Sunset photo",
            width: 1920,
            height: 1080,
            fileLength: 42000,
          },
        },
      },
    });
    assert.equal(img.type, "image");
    assert.equal(img.downloadable, true);
    assert.equal(img.media?.isViewOnce, true);
    assert.equal(img.media?.width, 1920);
    assert.match(img.text, /Sunset photo/);

    const gif = extractMessageContent({
      videoMessage: {
        mimetype: "video/mp4",
        gifPlayback: true,
        caption: "Yay",
      },
    });
    assert.equal(gif.type, "gif");
    assert.equal(gif.media?.isGif, true);

    const ptv = extractMessageContent({
      ptvMessage: { mimetype: "video/mp4", seconds: 12 },
    });
    assert.equal(ptv.type, "video_note");
    assert.equal(ptv.media?.durationSeconds, 12);

    const ptt = extractMessageContent({
      audioMessage: {
        mimetype: "audio/ogg; codecs=opus",
        ptt: true,
        seconds: 7,
      },
    });
    assert.equal(ptt.type, "voice_note");
    assert.equal(ptt.media?.isVoiceNote, true);

    const doc = extractMessageContent({
      documentWithCaptionMessage: {
        message: {
          documentMessage: {
            fileName: "Invoice_2026.pdf",
            mimetype: "application/pdf",
            pageCount: 3,
            caption: "Q4 receipt",
          },
        },
      },
    });
    assert.equal(doc.type, "document");
    assert.equal(doc.media?.fileName, "Invoice_2026.pdf");
    assert.equal(doc.media?.pageCount, 3);

    const sticker = extractMessageContent({
      lottieStickerMessage: {
        message: {
          stickerMessage: { isAnimated: true, width: 512, height: 512 },
        },
      },
    });
    assert.equal(sticker.type, "sticker");
    assert.equal(sticker.media?.isAnimated, true);
  });

  it("extracts rich non-binary chat formats (locations, contacts, polls, events, albums, interactive)", () => {
    const loc = extractMessageContent({
      locationMessage: {
        degreesLatitude: -23.55,
        degreesLongitude: -46.63,
        name: "Paulista",
      },
    });
    assert.equal(loc.type, "location");
    assert.match(loc.text, /Paulista/);

    const live = extractMessageContent({
      liveLocationMessage: {
        degreesLatitude: -23.55,
        degreesLongitude: -46.63,
        caption: "On my way",
      },
    });
    assert.equal(live.type, "live_location");
    assert.match(live.text, /On my way/);

    const contacts = extractMessageContent({
      contactsArrayMessage: {
        contacts: [{ displayName: "Ana" }, { displayName: "Bruno" }],
      },
    });
    assert.equal(contacts.type, "contacts");
    assert.match(contacts.text, /Ana, Bruno/);

    const poll = extractMessageContent({
      pollCreationMessageV3: {
        name: "Dinner?",
        options: [{ optionName: "Pizza" }, { optionName: "Sushi" }],
      },
    });
    assert.equal(poll.type, "poll");
    assert.match(poll.text, /Pizza \| Sushi/);

    assert.equal(
      extractMessageContent({ pollUpdateMessage: {} }).type,
      "poll_update",
    );
    assert.equal(
      extractMessageContent({
        eventMessage: { name: "Flight", description: "Terminal 3" },
      }).type,
      "event",
    );
    assert.equal(
      extractMessageContent({
        albumMessage: { expectedImageCount: 3, expectedVideoCount: 1 },
      }).type,
      "album",
    );
    assert.equal(
      extractMessageContent({
        interactiveMessage: {
          header: { title: "Order" },
          body: { text: "Confirmed" },
        },
      }).type,
      "interactive",
    );
    assert.equal(
      extractMessageContent({
        productMessage: { product: { title: "Coffee Beans" } },
      }).type,
      "product",
    );
    assert.equal(
      extractMessageContent({ orderMessage: { orderTitle: "Order #9" } }).type,
      "order",
    );
  });

  it("encrypts media BLOBs in SQLite, searches by filename/type, serves MCP image+metadata, and cascades purge on revoke", async () => {
    await withTempDataDirAsync(async (dataDir) => {
      const fakePngBytes = Buffer.from(
        "FAKE_PNG_SECRET_MARKER_987654",
        "utf-8",
      );
      const fakePdfBytes = Buffer.from("%PDF-1.7 SECRET_INVOICE_BODY", "utf-8");
      const engine = createSidecarEngine({
        dataDir,
        disableAutoReconnect: true,
        nowFn: () => NOW_MS,
        dpapiProtector: makeTestProtector(),
        downloadMediaFn: async (waMsg) =>
          waMsg.key?.id === "m_img" ? fakePngBytes : fakePdfBytes,
      });

      try {
        await engine.startBridgeServer(0);
        await seedAliceImageAndPdf(engine, fakePngBytes);

        // Zero plaintext of binary media payloads on disk
        const diskLatin1 = readFileSync(engine.paths.dbPath).toString("latin1");
        assert.equal(diskLatin1.includes("FAKE_PNG_SECRET_MARKER"), false);
        assert.equal(diskLatin1.includes("SECRET_INVOICE_BODY"), false);

        // FTS5 search matches media filename & type filter ("media" / "document")
        const pdfSearch = engine.pullEvents({
          contact: "Alice",
          type: "document",
          query: "boarding",
        });
        assert.equal(pdfSearch.ok, true);
        if (pdfSearch.ok) {
          assert.equal(pdfSearch.count, 1);
          assert.equal(pdfSearch.events[0].id, "m_pdf");
        }
        const allMedia = engine.pullEvents({ contact: "Alice", type: "media" });
        assert.equal(allMedia.ok, true);
        if (allMedia.ok) assert.equal(allMedia.count, 2);

        await verifyMcpGetMediaImage(dataDir, fakePngBytes);

        // Revoking Pull cascades deletion to event_media BLOBs as well
        await engine.upsertContact({
          phone: "+5511999991111",
          label: "Alice",
          allowPull: false,
          allowSend: false,
          resolveCanonical: false,
        });
        const afterRevoke = engine.getEventMedia({ eventId: "m_img" });
        assert.equal(afterRevoke.ok, false);
      } finally {
        await engine.close();
      }
    });
  });
});
