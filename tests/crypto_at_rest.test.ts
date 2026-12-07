import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { saveAllowlist } from "../shared/allowlist_write.ts";
import { appendAudit } from "../shared/audit_store.ts";
import {
  AUDIT_AAD,
  DISCOVERED_AAD,
  EVENT_AAD,
  decryptSymmetricJson,
  encryptSymmetricJson,
  generateMasterKeyMaterial,
  openSealedBox,
  sealWithPublicKey,
} from "../shared/crypto_envelope.ts";
import { isPlainObject, ownProp } from "../shared/json.ts";
import { DEFAULT_EVENT_TTL_MS } from "../shared/types.ts";
import { createAtRestKeyStore } from "../sidecars/whatsapp-web/infra/dpapi_key_store.ts";
import { createSidecarEngine } from "../sidecars/whatsapp-web/service/engine.ts";
import {
  parseJsonObjectOrThrow,
  withTempDataDir,
  withTempDataDirAsync,
} from "./test_helpers.ts";

const ALICE_JID = "5511999991111@s.whatsapp.net";
const NOW_MS = Date.now();

function flipLastChar(b64: string): string {
  const idx = Math.max(0, b64.length - 2);
  const alt = b64[idx] === "A" ? "B" : "A";
  return `${b64.slice(0, idx)}${alt}${b64.slice(idx + 1)}`;
}

function seedAliceAllowlist(dataDir: string, allowSend: boolean): void {
  saveAllowlist(
    {
      contacts: [
        { jid: ALICE_JID, label: "Alice", allowPull: true, allowSend },
      ],
    },
    dataDir,
  );
}

async function seedEncryptedSession(
  dataDir: string,
): Promise<{ oldDbCiphertext: Buffer; oldStoreKeyText: string }> {
  const engine = createSidecarEngine({
    dataDir,
    disableAutoReconnect: true,
    nowFn: () => NOW_MS,
  });
  try {
    const keyDoc = parseJsonObjectOrThrow(
      readFileSync(engine.paths.storeKeyPath, "utf-8"),
    );
    const expectedScheme =
      process.platform === "win32" ? "dpapi-current-user" : "raw-file-0600";
    assert.equal(ownProp(keyDoc, "scheme"), expectedScheme);
    const oldStoreKeyText = readFileSync(engine.paths.storeKeyPath, "utf-8");

    const ing = await engine.ingestMessage({
      key: { id: "enc_1", remoteJid: ALICE_JID, fromMe: false },
      pushName: "Alice",
      message: { conversation: "Top secret payload 42" },
      messageTimestamp: Math.floor(NOW_MS / 1000),
    });
    assert.equal(ing.ingested, true);
    await engine.ingestMessage({
      key: {
        id: "disc_1",
        remoteJid: "5511999998888@s.whatsapp.net",
        fromMe: false,
      },
      pushName: "Secret Stranger",
      message: { conversation: "Ignored body" },
      messageTimestamp: Math.floor(NOW_MS / 1000),
    });
    assert.equal(
      appendAudit(
        {
          source: "pre_tool_guard",
          action: "whatsapp_send_message",
          decision: "force_ask",
          target: "+5511999991111",
          reason: "Sensitive audit marker",
        },
        dataDir,
      ),
      true,
    );
    await engine.close();

    const oldDbCiphertext = readFileSync(engine.paths.dbPath);
    const dbLatin1 = oldDbCiphertext.toString("latin1");
    const auditDisk = readFileSync(engine.paths.auditPath, "utf-8");
    assert.equal(oldDbCiphertext.subarray(0, 4).toString("ascii"), "WASQ");
    assert.equal(dbLatin1.includes("SQLite format 3"), false);
    assert.doesNotMatch(dbLatin1, /Top secret payload 42/);
    assert.doesNotMatch(dbLatin1, /Secret Stranger/);
    assert.equal(existsSync(engine.paths.eventsPath), false);
    assert.equal(existsSync(engine.paths.discoveredContactsPath), false);
    assert.doesNotMatch(auditDisk, /Sensitive audit marker/);
    assert.match(auditDisk, /"alg":"x25519-aes-256-gcm"/);
    return { oldDbCiphertext, oldStoreKeyText };
  } finally {
    await engine.close();
  }
}

async function verifyReopenAndLogoutShred(
  dataDir: string,
  oldDbCiphertext: Buffer,
  oldStoreKeyText: string,
): Promise<void> {
  const engine = createSidecarEngine({
    dataDir,
    disableAutoReconnect: true,
    nowFn: () => NOW_MS,
  });
  try {
    const pulled = engine.pullEvents({ contact: "Alice" });
    assert.equal(pulled.ok, true);
    if (pulled.ok) {
      assert.equal(pulled.count, 1);
      assert.equal(pulled.events[0].text, "Top secret payload 42");
    }
    const ui = engine.getUiState();
    assert.equal(ui.discoveredContacts.length, 1);
    assert.equal(ui.discoveredContacts[0].pushName, "Secret Stranger");
    assert.ok(
      ui.recentAudit.some(
        (r) =>
          isPlainObject(r) && ownProp(r, "reason") === "Sensitive audit marker",
      ),
    );

    await engine.logout();
    assert.notEqual(
      readFileSync(engine.paths.storeKeyPath, "utf-8"),
      oldStoreKeyText,
    );
    await engine.close();

    writeFileSync(engine.paths.dbPath, oldDbCiphertext);
    const afterShredEngine = createSidecarEngine({
      dataDir,
      disableAutoReconnect: true,
      nowFn: () => NOW_MS,
    });
    try {
      const afterShred = afterShredEngine.pullEvents({ contact: "Alice" });
      assert.equal(afterShred.ok, true);
      if (afterShred.ok) assert.equal(afterShred.count, 0);
    } finally {
      await afterShredEngine.close();
    }
  } finally {
    await engine.close();
  }
}

function seedLegacyPlaintextFiles(dataDir: string): void {
  const tsIso = new Date(NOW_MS - 60_000).toISOString();
  const ev = {
    id: "plain_1",
    timestamp: tsIso,
    unixTs: Math.floor((NOW_MS - 60_000) / 1000),
    ingestedAt: tsIso,
    expiresAt: new Date(NOW_MS - 60_000 + DEFAULT_EVENT_TTL_MS).toISOString(),
    contactJid: ALICE_JID,
    contactPhone: "+5511999991111",
    contactLabel: "Alice",
    direction: "incoming",
    type: "text",
    text: "Legacy plaintext msg",
    pushName: "Alice",
    source: "live",
  };
  writeFileSync(join(dataDir, "events.jsonl"), `${JSON.stringify(ev)}\n`);
  writeFileSync(
    join(dataDir, "discovered_contacts.json"),
    `${JSON.stringify([
      {
        jid: "5511999997777@s.whatsapp.net",
        phone: "+5511999997777",
        name: "Legacy Friend",
        pushName: "Legacy Friend",
        lastSeenAt: tsIso,
      },
    ])}\n`,
  );
  writeFileSync(
    join(dataDir, "audit.jsonl"),
    `${JSON.stringify({
      ts: tsIso,
      source: "sidecar",
      action: "legacy_event",
      decision: "allowed",
      reason: "Legacy plaintext audit",
    })}\n`,
  );
}

describe("Encryption at Rest — AES-256-GCM, X25519 Sealed Boxes & Windows DPAPI", () => {
  it("encrypts/decrypts AES-256-GCM & X25519 sealed boxes and rejects tampered tags, wrong keys, and swapped AAD", () => {
    const key1 = randomBytes(32);
    const key2 = randomBytes(32);
    const sym = encryptSymmetricJson({ text: "secret body" }, key1, EVENT_AAD);
    const okSym = decryptSymmetricJson(sym, key1, EVENT_AAD);
    assert.equal(okSym.ok, true);
    if (okSym.ok && isPlainObject(okSym.value)) {
      assert.equal(ownProp(okSym.value, "text"), "secret body");
    }
    assert.equal(decryptSymmetricJson(sym, key2, EVENT_AAD).ok, false);
    assert.equal(decryptSymmetricJson(sym, key1, DISCOVERED_AAD).ok, false);
    assert.equal(
      decryptSymmetricJson(
        { ...sym, tag: flipLastChar(sym.tag) },
        key1,
        EVENT_AAD,
      ).ok,
      false,
    );
    assert.equal(
      decryptSymmetricJson(
        { ...sym, ct: flipLastChar(sym.ct) },
        key1,
        EVENT_AAD,
      ).ok,
      false,
    );

    const m1 = generateMasterKeyMaterial();
    const m2 = generateMasterKeyMaterial();
    const sealed = sealWithPublicKey(
      { source: "pre_tool_guard", decision: "deny" },
      m1.auditPubB64,
      AUDIT_AAD,
    );
    const okOpen = openSealedBox(sealed, m1.auditPrivB64, AUDIT_AAD);
    assert.equal(okOpen.ok, true);
    if (okOpen.ok && isPlainObject(okOpen.value)) {
      assert.equal(ownProp(okOpen.value, "decision"), "deny");
    }
    assert.equal(openSealedBox(sealed, m2.auditPrivB64, AUDIT_AAD).ok, false);
    assert.equal(openSealedBox(sealed, m1.auditPrivB64, EVENT_AAD).ok, false);
    assert.equal(
      openSealedBox(
        { ...sealed, epk: m2.auditPubB64 },
        m1.auditPrivB64,
        AUDIT_AAD,
      ).ok,
      false,
    );
  });

  it("uses real Windows DPAPI protection, leaves zero plaintext on disk, reopens across restarts, and crypto-shreds on logout", async () => {
    await withTempDataDirAsync(async (dataDir) => {
      seedAliceAllowlist(dataDir, true);
      const { oldDbCiphertext, oldStoreKeyText } =
        await seedEncryptedSession(dataDir);
      await verifyReopenAndLogoutShred(
        dataDir,
        oldDbCiphertext,
        oldStoreKeyText,
      );
    });
  });

  it("migrates legacy plaintext events/discovered/audit on boot and fails closed on corrupt store.key or audit.pub.json", async () => {
    await withTempDataDirAsync(async (dataDir) => {
      seedAliceAllowlist(dataDir, false);
      seedLegacyPlaintextFiles(dataDir);
      const engine = createSidecarEngine({
        dataDir,
        disableAutoReconnect: true,
        nowFn: () => NOW_MS,
      });
      try {
        const pulled = engine.pullEvents({ contact: "Alice" });
        assert.equal(pulled.ok, true);
        if (pulled.ok) {
          assert.equal(pulled.count, 1);
          assert.equal(pulled.events[0].text, "Legacy plaintext msg");
        }
        const dbDisk = readFileSync(engine.paths.dbPath);
        assert.equal(dbDisk.subarray(0, 4).toString("ascii"), "WASQ");
        assert.doesNotMatch(dbDisk.toString("latin1"), /Legacy plaintext msg/);
        assert.doesNotMatch(dbDisk.toString("latin1"), /Legacy Friend/);
        assert.equal(existsSync(engine.paths.eventsPath), false);
        assert.equal(existsSync(engine.paths.discoveredContactsPath), false);
        const ui = engine.getUiState();
        assert.equal(ui.discoveredContacts.length, 1);
        assert.equal(ui.discoveredContacts[0].name, "Legacy Friend");
        assert.doesNotMatch(
          readFileSync(engine.paths.auditPath, "utf-8"),
          /Legacy plaintext audit/,
        );
        writeFileSync(engine.paths.auditPubKeyPath, "{corrupt", "utf-8");
        assert.equal(
          appendAudit(
            {
              source: "pre_tool_guard",
              action: "downgrade_test",
              decision: "deny",
              reason: "Must never write plaintext",
            },
            dataDir,
          ),
          false,
        );
        assert.doesNotMatch(
          readFileSync(engine.paths.auditPath, "utf-8"),
          /Must never write plaintext/,
        );
      } finally {
        await engine.close();
      }
    });

    withTempDataDir((dataDir) => {
      const storeKeyPath = join(dataDir, "store.key");
      const auditPubKeyPath = join(dataDir, "audit.pub.json");
      writeFileSync(
        storeKeyPath,
        '{"v":1,"scheme":"dpapi-current-user","blob":"not-valid"}',
        "utf-8",
      );
      assert.throws(() =>
        createAtRestKeyStore({ storeKeyPath, auditPubKeyPath }),
      );
    });
  });
});
