import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { saveAllowlist } from "../shared/allowlist_write.ts";
import { ownProp } from "../shared/json.ts";
import {
  cleanupTempDir,
  makeTempDataDir,
  mcpCallPayload,
  parseJsonObjectOrThrow,
  runPreToolHookViaHooksJson,
  seedSampleAllowlist,
  toolCallPayload,
  withTempDataDir,
} from "./test_helpers.ts";

function assertDeniedTargets(
  toolName: string,
  targets: readonly string[],
  dataDir: string,
): void {
  for (const target of targets) {
    const res = runPreToolHookViaHooksJson(
      mcpCallPayload(toolName, { contact: target }),
      dataDir,
    );
    assert.equal(res.decision, "deny", `Expected deny for "${target}"`);
  }
}

function injectGroupIntoAllowlist(dataDir: string): void {
  const allowlistPath = join(dataDir, "allowlist.json");
  const rawPolicy = parseJsonObjectOrThrow(
    readFileSync(allowlistPath, "utf-8"),
  );
  const contacts = ownProp(rawPolicy, "contacts");
  assert.ok(Array.isArray(contacts));
  contacts.push({
    jid: "120363012345678901@g.us",
    phone: "+120363012345678901",
    label: "Family Group",
    allowPull: true,
    allowSend: true,
  });
  writeFileSync(allowlistPath, JSON.stringify(rawPolicy, null, 2), "utf-8");
}

describe("Deterministic PreToolUse Hook — Pull, Send & Fail-Closed", () => {
  it("enforces Pull Events ONLY for selected 1:1 contacts with allowPull=true", () => {
    const dataDir = makeTempDataDir();
    try {
      const emptyRes = runPreToolHookViaHooksJson(
        mcpCallPayload("whatsapp_pull_events", {}),
        dataDir,
      );
      assert.equal(emptyRes.decision, "deny");
      assert.match(emptyRes.reason ?? "", /no 1:1 contacts/i);

      seedSampleAllowlist(dataDir);

      const allowedCases: readonly [string, string][] = [
        ["+5511999991111", "whatsapp-web"],
        ["5511999991111@s.whatsapp.net", "whatsapp-web_whatsapp-web"],
        ["100000000001@lid", "whatsapp-web_whatsapp-web"],
        ["Alice", "whatsapp-web"],
        ["alice", "whatsapp-web_whatsapp-web"],
      ];
      for (const [id, srv] of allowedCases) {
        const res = runPreToolHookViaHooksJson(
          mcpCallPayload("whatsapp_pull_events", { contact: id }, srv),
          dataDir,
        );
        assert.equal(
          res.decision,
          "allow",
          `Expected allow for pull-enabled contact "${id}", got: ${JSON.stringify(res)}`,
        );
      }

      const allSelectedRes = runPreToolHookViaHooksJson(
        mcpCallPayload("whatsapp_pull_events", { limit: 10, query: "reunião" }),
        dataDir,
      );
      assert.equal(allSelectedRes.decision, "allow");

      const badQueryRes = runPreToolHookViaHooksJson(
        mcpCallPayload("whatsapp_pull_events", { query: "   " }),
        dataDir,
      );
      assert.equal(badQueryRes.decision, "deny");

      const eagerPullRes = runPreToolHookViaHooksJson(
        toolCallPayload(
          "mcp_whatsapp-web_whatsapp_pull_events",
          { contact: "Carol" },
          "toolu_eager",
        ),
        dataDir,
      );
      assert.equal(eagerPullRes.decision, "allow");

      const unlisted = runPreToolHookViaHooksJson(
        mcpCallPayload("whatsapp_pull_events", { contact: "+5511999999999" }),
        dataDir,
      );
      assert.equal(unlisted.decision, "deny");
      assert.match(unlisted.reason ?? "", /not in the selected/i);

      const sendOnly = runPreToolHookViaHooksJson(
        mcpCallPayload("whatsapp_pull_events", { contact: "Bob" }),
        dataDir,
      );
      assert.equal(sendOnly.decision, "deny");
      assert.match(sendOnly.reason ?? "", /not enabled for pulling/i);

      assertDeniedTargets(
        "whatsapp_pull_events",
        [
          "120363012345678901@g.us",
          "status@broadcast",
          "123456789@newsletter",
          "*",
          "all",
          "+5511999991111,+5511999993333",
        ],
        dataDir,
      );

      const includeGroupsRes = runPreToolHookViaHooksJson(
        mcpCallPayload("whatsapp_pull_events", { includeGroups: true }),
        dataDir,
      );
      assert.equal(includeGroupsRes.decision, "deny");

      const mixedRes = runPreToolHookViaHooksJson(
        mcpCallPayload("whatsapp_pull_events", { contacts: ["Alice", "Bob"] }),
        dataDir,
      );
      assert.equal(mixedRes.decision, "deny");
    } finally {
      cleanupTempDir(dataDir);
    }
  });

  it("enforces Send Messages ONLY to selected 1:1 contacts with allowSend=true AND ALWAYS returns force_ask", () => {
    const dataDir = makeTempDataDir();
    try {
      seedSampleAllowlist(dataDir);

      const unlisted = runPreToolHookViaHooksJson(
        mcpCallPayload("whatsapp_send_message", {
          contact: "+5511999998888",
          message: "Hi!",
        }),
        dataDir,
      );
      assert.equal(unlisted.decision, "deny");

      const pullOnly = runPreToolHookViaHooksJson(
        mcpCallPayload("whatsapp_send_message", {
          contact: "Alice",
          message: "Hi Alice",
        }),
        dataDir,
      );
      assert.equal(pullOnly.decision, "deny");
      assert.match(pullOnly.reason ?? "", /not enabled for sending/i);

      injectGroupIntoAllowlist(dataDir);

      const groupSend = runPreToolHookViaHooksJson(
        mcpCallPayload("whatsapp_send_message", {
          contact: "120363012345678901@g.us",
          message: "Hello group",
        }),
        dataDir,
      );
      assert.equal(groupSend.decision, "deny");

      const groupLabelSend = runPreToolHookViaHooksJson(
        mcpCallPayload("whatsapp_send_message", {
          contact: "Family Group",
          message: "Hello group by label",
        }),
        dataDir,
      );
      assert.equal(groupLabelSend.decision, "deny");

      assert.equal(
        runPreToolHookViaHooksJson(
          mcpCallPayload("whatsapp_send_message", {
            contact: "Bob",
            message: "   ",
          }),
          dataDir,
        ).decision,
        "deny",
      );
      assert.equal(
        runPreToolHookViaHooksJson(
          mcpCallPayload("whatsapp_send_message", {
            contact: "Bob,Carol",
            message: "Hi both",
          }),
          dataDir,
        ).decision,
        "deny",
      );

      const okSend = runPreToolHookViaHooksJson(
        mcpCallPayload("whatsapp_send_message", {
          contact: "Bob",
          message: "Hey Bob, confirming dinner at 8pm!",
        }),
        dataDir,
      );
      assert.equal(okSend.decision, "force_ask");
      assert.match(okSend.reason ?? "", /EXPLICIT APPROVAL REQUIRED/);
      assert.match(okSend.reason ?? "", /Bob/);
      assert.match(okSend.reason ?? "", /\+5511999992222/);
      assert.match(okSend.reason ?? "", /confirming dinner at 8pm/);

      const eagerSend = runPreToolHookViaHooksJson(
        toolCallPayload(
          "mcp_whatsapp-web_whatsapp_send_message",
          { contact: "+5511999993333", message: "Hi Carol!" },
          "toolu_eager_send",
        ),
        dataDir,
      );
      assert.equal(eagerSend.decision, "force_ask");
      assert.match(eagerSend.reason ?? "", /Carol/);
    } finally {
      cleanupTempDir(dataDir);
    }
  });

  it("fails closed on corrupt allowlist.json, malformed stdin, unknown tools, and ambiguous labels", () => {
    withTempDataDir((dataDir) => {
      const badStdin = runPreToolHookViaHooksJson("{not json", dataDir);
      assert.equal(badStdin.decision, "deny");

      const unknownTool = runPreToolHookViaHooksJson(
        mcpCallPayload("whatsapp_dump_all_chats", {}),
        dataDir,
      );
      assert.equal(unknownTool.decision, "deny");

      writeFileSync(join(dataDir, "allowlist.json"), "{broken json", "utf-8");
      const corruptPull = runPreToolHookViaHooksJson(
        mcpCallPayload("whatsapp_pull_events", { contact: "+5511999991111" }),
        dataDir,
      );
      assert.equal(corruptPull.decision, "deny");

      const corruptSend = runPreToolHookViaHooksJson(
        mcpCallPayload("whatsapp_send_message", {
          contact: "+5511999991111",
          message: "Hi",
        }),
        dataDir,
      );
      assert.equal(corruptSend.decision, "deny");

      saveAllowlist(
        {
          contacts: [
            {
              jid: "5511999991111@s.whatsapp.net",
              label: "Alex",
              allowPull: true,
              allowSend: true,
            },
            {
              jid: "5511999992222@s.whatsapp.net",
              label: "Alex",
              allowPull: true,
              allowSend: true,
            },
          ],
        },
        dataDir,
      );
      const ambig = runPreToolHookViaHooksJson(
        mcpCallPayload("whatsapp_send_message", {
          contact: "Alex",
          message: "Hello",
        }),
        dataDir,
      );
      assert.equal(ambig.decision, "deny");
      assert.match(ambig.reason ?? "", /matches multiple/i);
    });
  });
});
