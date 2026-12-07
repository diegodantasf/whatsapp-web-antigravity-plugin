import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { evaluatePreToolUse } from "../hooks/pre_tool_evaluator.ts";
import {
  decryptBinaryBlob,
  encryptBinaryBlob,
  SQLITE_DB_AAD,
} from "../shared/crypto_envelope.ts";
import { toCanonicalIndividualJid } from "../shared/jid.ts";
import { DEFAULT_EVENT_TTL_MS, type CapturedEvent } from "../shared/types.ts";
import {
  buildFtsMatchQuery,
  MAX_SEARCH_QUERY_LENGTH,
  validateSearchQuery,
} from "../sidecars/whatsapp-web/domain/search_query.ts";
import { createAtRestKeyStore } from "../sidecars/whatsapp-web/infra/dpapi_key_store.ts";
import { createEncryptedSqliteStore } from "../sidecars/whatsapp-web/infra/sqlite_store.ts";
import { withTempDataDir } from "./test_helpers.ts";

const NOW_MS = Date.parse("2026-12-07T15:00:00.000Z");
const DAY_MS = 24 * 60 * 60 * 1000;

function makeEvent(
  id: string,
  jidRaw: string,
  label: string,
  text: string,
  offsetSec = 0,
  direction: "incoming" | "outgoing" = "incoming",
): CapturedEvent {
  const jid = toCanonicalIndividualJid(jidRaw);
  assert.ok(jid);
  const tsMs = NOW_MS + offsetSec * 1000;
  return {
    id,
    timestamp: new Date(tsMs).toISOString(),
    unixTs: Math.floor(tsMs / 1000),
    ingestedAt: new Date(tsMs).toISOString(),
    expiresAt: new Date(tsMs + DEFAULT_EVENT_TTL_MS).toISOString(),
    contactJid: jid,
    contactPhone: `+${jid.split("@")[0]}`,
    contactLabel: label,
    direction,
    type: "text",
    text,
    pushName: label,
    source: "live",
  };
}

function makeMemoryProtector() {
  return {
    scheme: "test-xor",
    protect: (plain: Buffer) => Buffer.from(plain.map((b) => b ^ 0x5a)),
    unprotect: (cipher: Buffer) => Buffer.from(cipher.map((b) => b ^ 0x5a)),
  };
}

describe("Encrypted node:sqlite Store & FTS5 Search", () => {
  it("encrypts/decrypts binary SQLite envelopes with AES-256-GCM and rejects tampering or wrong AAD/keys", () => {
    const key1 = randomBytes(32);
    const key2 = randomBytes(32);
    const payload = Buffer.from("SQLite format 3\0test payload", "utf-8");

    const enc = encryptBinaryBlob(payload, key1, SQLITE_DB_AAD);
    assert.equal(enc.subarray(0, 4).toString("ascii"), "WASQ");
    assert.equal(enc.toString("latin1").includes("SQLite format 3"), false);

    const ok = decryptBinaryBlob(enc, key1, SQLITE_DB_AAD);
    assert.equal(ok.ok, true);
    if (ok.ok) {
      assert.deepEqual(Buffer.from(ok.data), payload);
    }

    assert.equal(decryptBinaryBlob(enc, key2, SQLITE_DB_AAD).ok, false);
    assert.equal(decryptBinaryBlob(enc, key1, "wrong-aad").ok, false);
    const tampered = Buffer.from(enc);
    tampered[tampered.length - 1] ^= 0xff;
    assert.equal(decryptBinaryBlob(tampered, key1, SQLITE_DB_AAD).ok, false);
  });

  it("validates search queries and builds injection-proof FTS5 MATCH expressions", () => {
    assert.equal(validateSearchQuery("").ok, false);
    assert.equal(validateSearchQuery("   ").ok, false);
    assert.equal(validateSearchQuery(123).ok, false);
    assert.equal(
      validateSearchQuery("a".repeat(MAX_SEARCH_QUERY_LENGTH + 1)).ok,
      false,
    );
    assert.equal(validateSearchQuery("hi\u202Espoof").ok, false);
    assert.deepEqual(validateSearchQuery("  reunião amanhã  "), {
      ok: true,
      query: "reunião amanhã",
    });

    assert.equal(buildFtsMatchQuery("reunião amanhã"), '"reunião"* "amanhã"*');
    assert.equal(
      buildFtsMatchQuery('foo" OR contact_jid:5511 *'),
      '"foo"* "OR"* "contact"* "jid"* "5511"*',
    );
    assert.equal(buildFtsMatchQuery('*** "" ---'), null);
  });

  it("persists whole DB encrypted at rest, supports fast accent-insensitive FTS5 search, and crypto-shreds on key rotation", () => {
    withTempDataDir((dataDir) => {
      const dbPath = join(dataDir, "whatsapp.db.enc");
      const cipher = createAtRestKeyStore({
        storeKeyPath: join(dataDir, "store.key"),
        auditPubKeyPath: join(dataDir, "audit.pub.json"),
        protector: makeMemoryProtector(),
      });

      const aliceJid = "5511999991111@s.whatsapp.net";
      const bobJid = "5511999992222@s.whatsapp.net";

      const store1 = createEncryptedSqliteStore({ dbPath, cipher });
      store1.upsertEventsBatch([
        makeEvent("e1", aliceJid, "Alice", "Reunião de orçamento às 14h", -300),
        makeEvent(
          "e2",
          aliceJid,
          "Alice",
          "Flight boarding pass attached",
          -200,
          "outgoing",
        ),
        makeEvent("e3", bobJid, "Bob", "Reunião secreta do Bob", -100),
      ]);
      store1.close();

      // Zero plaintext of SQLite header, message bodies, or FTS5 index tokens on disk
      const rawDisk = readFileSync(dbPath);
      const latin1 = rawDisk.toString("latin1");
      assert.equal(rawDisk.subarray(0, 4).toString("ascii"), "WASQ");
      assert.equal(latin1.includes("SQLite format 3"), false);
      assert.equal(latin1.includes("orcamento"), false);
      assert.equal(latin1.includes("boarding"), false);
      assert.equal(latin1.includes("Alice"), false);

      // Reopen from encrypted disk and verify FTS5 search + contact scoping + filters
      const store2 = createEncryptedSqliteStore({ dbPath, cipher });
      assert.equal(store2.getEventCount(), 3);

      // Accent-insensitive prefix FTS5 search scoped to Alice only (must NOT return Bob's match)
      const aliceMatches = store2.queryEvents({
        allowedJids: new Set([aliceJid]),
        query: "reuniao orcam",
      });
      assert.equal(aliceMatches.length, 1);
      assert.equal(aliceMatches[0].id, "e1");

      // Adversarial FTS5 operator injection cannot leak Bob or throw syntax error
      const injectionMatches = store2.queryEvents({
        allowedJids: new Set([aliceJid]),
        query: '"Reunião" OR contact_jid:5511999992222 NOT "" *',
      });
      assert.equal(injectionMatches.length, 0);

      // Direction & since filters combine cleanly with FTS5
      const outgoingFlight = store2.queryEvents({
        allowedJids: new Set([aliceJid, bobJid]),
        direction: "outgoing",
        query: "flight",
      });
      assert.equal(outgoingFlight.length, 1);
      assert.equal(outgoingFlight[0].id, "e2");
      store2.close();
    });
  });

  it("prunes expired rows from FTS5 and crypto-shreds encrypted SQLite DB on key rotation", () => {
    withTempDataDir((dataDir) => {
      const dbPath = join(dataDir, "whatsapp.db.enc");
      const cipher = createAtRestKeyStore({
        storeKeyPath: join(dataDir, "store.key"),
        auditPubKeyPath: join(dataDir, "audit.pub.json"),
        protector: makeMemoryProtector(),
      });
      const aliceJid = "5511999991111@s.whatsapp.net";
      const store = createEncryptedSqliteStore({ dbPath, cipher });
      store.upsertEvent(
        makeEvent("e1", aliceJid, "Alice", "Flight boarding pass"),
      );

      // TTL pruning removes expired rows and updates FTS5 index
      const pruned = store.pruneEvents({
        nowMs: NOW_MS + 15 * DAY_MS,
        eventTtlMs: DEFAULT_EVENT_TTL_MS,
      });
      assert.equal(pruned, 1);
      assert.equal(store.queryEvents({ query: "flight" }).length, 0);

      // Re-seed, save old ciphertext, rotate keys + reset DB -> old ciphertext cannot decrypt
      store.upsertEvent(
        makeEvent("e4", aliceJid, "Alice", "Before logout secret"),
      );
      const oldCiphertext = readFileSync(dbPath);
      cipher.rotateKeys();
      store.resetEncryptedDb();
      store.close();

      writeFileSync(dbPath, oldCiphertext);
      const reopened = createEncryptedSqliteStore({ dbPath, cipher });
      assert.equal(reopened.getEventCount(), 0);
      reopened.close();
    });
  });

  it("blocks direct file, patch, and shell access to whatsapp.db.enc in PreToolUse guard", () => {
    withTempDataDir((dataDir) => {
      const patchDb = evaluatePreToolUse(
        {
          toolCall: {
            name: "apply_patch",
            args: { patch: "*** Update File: whatsapp.db.enc" },
          },
        },
        dataDir,
      );
      assert.equal(patchDb.decision, "deny");

      const shellDb = evaluatePreToolUse(
        {
          toolCall: {
            name: "run_command",
            args: {
              CommandLine: "sqlite3 whatsapp.db.enc 'SELECT * FROM events'",
            },
          },
        },
        dataDir,
      );
      assert.equal(shellDb.decision, "deny");
    });
  });
});
