import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  getCanonicalSidecarDataRoot,
  getProtectedSidecarRoots,
} from "../shared/paths.ts";
import {
  cleanupTempDir,
  HOOKS_JSON_PATH,
  makeTempDataDir,
  mcpCallPayload,
  PLUGIN_ROOT,
  runPreToolHookViaHooksJson,
  seedBridgeFile,
  seedSampleAllowlist,
  toolCallPayload,
  tryCreateLink,
  withTempDataDir,
} from "./test_helpers.ts";

function buildBypassPaths(dataDir: string, junctionParent: string): string[] {
  const dataDirFwd = dataDir.replace(/\\/g, "/");
  const winDriveMatch = /^([A-Za-z]):\\(.*)$/.exec(dataDir);
  const paths = [
    `\\\\?\\${join(dataDir, "bridge.json")}`,
    `\\\\.\\${join(dataDir, "allowlist.json")}`,
    `//?/${dataDirFwd}/events.jsonl`,
    `${join(dataDir, "allowlist.json")}::$DATA`,
  ];
  if (winDriveMatch) {
    paths.push(
      `\\\\127.0.0.1\\${winDriveMatch[1].toLowerCase()}$\\${winDriveMatch[2]}\\bridge.json`,
    );
  }
  const linked = tryCreateLink(dataDir, join(junctionParent, "sneaky-link"));
  if (linked) {
    paths.push(join(linked, "brand-new-file.json"));
  }
  return paths;
}

function assertShellDecisions(
  cmds: readonly string[],
  expected: "deny" | "force_ask",
  argKey: "CommandLine" | "commandLine",
  dataDir: string,
): void {
  for (const cmd of cmds) {
    const res = runPreToolHookViaHooksJson(
      toolCallPayload("run_command", { [argKey]: cmd }, "shell-case"),
      dataDir,
    );
    assert.equal(
      res.decision,
      expected,
      `Expected ${expected} for shell cmd: ${cmd}`,
    );
  }
}

function assertPathsDeniedAcrossTools(
  paths: readonly string[],
  tools: readonly string[],
  dataDir: string,
): void {
  for (const badPath of paths) {
    for (const tool of tools) {
      const res = runPreToolHookViaHooksJson(
        toolCallPayload(tool, { Path: badPath }, "c1"),
        dataDir,
      );
      assert.equal(
        res.decision,
        "deny",
        `Expected deny for ${tool} on ${badPath}, got ${JSON.stringify(res)}`,
      );
    }
  }
}

describe("PreToolUse Guard — File & Shell Anti-Bypass and Round 1 Regressions", () => {
  it("blocks anti-bypass file and shell access while allowing unrelated tools and test runs", () => {
    withTempDataDir((dataDir) => {
      seedSampleAllowlist(dataDir);
      seedBridgeFile(dataDir, 54321, "secret-token");

      const fileCases: readonly [string, string][] = [
        ["read_file", join(dataDir, "allowlist.json")],
        ["read_file", join(dataDir, "bridge.json")],
        ["read_file", join(dataDir, "events.jsonl")],
        ["write_file", join(dataDir, "allowlist.json")],
        ["edit_file", join(dataDir, "allowlist.json")],
      ];
      for (const [tool, file] of fileCases) {
        const res = runPreToolHookViaHooksJson(
          toolCallPayload(tool, { Path: file }, "t1"),
          dataDir,
        );
        assert.equal(
          res.decision,
          "deny",
          `Expected deny for ${tool} on ${file}`,
        );
      }

      const editHookRes = runPreToolHookViaHooksJson(
        toolCallPayload("edit_file", { Path: HOOKS_JSON_PATH }, "t2"),
        dataDir,
      );
      assert.equal(editHookRes.decision, "force_ask");

      assertShellDecisions(
        [
          `Get-Content "${join(dataDir, "allowlist.json")}"`,
          'curl http://127.0.0.1:54321/bridge/send -d "{}"',
          "Invoke-RestMethod http://localhost:54321/bridge/events",
          "type C:\\Users\\alice\\.gemini\\antigravity\\sidecar_data\\whatsapp-web\\whatsapp-web\\data\\bridge.json",
        ],
        "deny",
        "CommandLine",
        dataDir,
      );

      const shellTamper = runPreToolHookViaHooksJson(
        toolCallPayload(
          "run_command",
          {
            CommandLine: `Set-Content "${HOOKS_JSON_PATH}" "{}"`,
          },
          "t4",
        ),
        dataDir,
      );
      assert.equal(shellTamper.decision, "force_ask");

      assert.equal(
        runPreToolHookViaHooksJson(
          mcpCallPayload("list_pages", {}, "chrome-devtools"),
          dataDir,
        ).decision,
        "allow",
      );

      for (const testTarget of [
        join(PLUGIN_ROOT, "tests"),
        join(PLUGIN_ROOT, "tests", "guard_pull_send.test.ts"),
      ]) {
        const allowRun = runPreToolHookViaHooksJson(
          toolCallPayload(
            "run_command",
            {
              CommandLine: `& "C:\\Program Files\\nodejs\\node.exe" --test "${testTarget}"`,
            },
            "t6",
          ),
          dataDir,
        );
        assert.equal(allowRun.decision, "allow");
      }
    });
  });

  it("adversarial regressions [C-1, H-1, H-6]: path tricks, junctions, plugin UI/rules edits, canonical live root", () => {
    withTempDataDir((dataDir) => {
      withTempDataDir((junctionParent) => {
        seedSampleAllowlist(dataDir);
        seedBridgeFile(dataDir, 54321);

        const pathBypasses = buildBypassPaths(dataDir, junctionParent);
        assertPathsDeniedAcrossTools(
          pathBypasses,
          ["read_file", "write_file", "view_file", "grep_search"],
          dataDir,
        );

        const pluginMutationCases: readonly [string, string][] = [
          ["edit_file", `\\\\?\\${HOOKS_JSON_PATH}`],
          ["edit_file", `${HOOKS_JSON_PATH}::$DATA`],
          [
            "edit_file",
            join(PLUGIN_ROOT, "sidecars", "whatsapp-web", "ui", "app.js"),
          ],
          [
            "write_file",
            join(PLUGIN_ROOT, "sidecars", "whatsapp-web", "ui", "index.html"),
          ],
          ["replace_file_content", join(PLUGIN_ROOT, "rules", "AGENTS.md")],
        ];
        for (const [tool, p] of pluginMutationCases) {
          const res = runPreToolHookViaHooksJson(
            toolCallPayload(tool, { TargetFile: p }, "h1"),
            dataDir,
          );
          assert.equal(
            res.decision,
            "force_ask",
            `Expected force_ask for ${tool} on ${p}, got ${JSON.stringify(res)}`,
          );
        }

        const canonicalRoot = getCanonicalSidecarDataRoot();
        assert.ok(getProtectedSidecarRoots(dataDir).includes(canonicalRoot));
        const liveDefaultAllowlist = join(
          homedir(),
          ".gemini",
          "antigravity",
          "sidecar_data",
          "whatsapp-web",
          "whatsapp-web",
          "data",
          "allowlist.json",
        );
        assert.equal(
          runPreToolHookViaHooksJson(
            toolCallPayload(
              "read_file",
              { path: liveDefaultAllowlist },
              "h6-root",
            ),
            dataDir,
          ).decision,
          "deny",
        );
      });
    });
  });

  it("adversarial regressions [C-2, H-2, H-5, H-6]: casing, eager spoofing, full prompt, audit redaction, unknown keys, shell escapes", () => {
    const dataDir = makeTempDataDir();
    try {
      seedSampleAllowlist(dataDir);
      seedBridgeFile(dataDir, 54321);

      const camelSend = runPreToolHookViaHooksJson(
        toolCallPayload(
          "call_mcp_tool",
          {
            serverName: "whatsapp-web",
            toolName: "whatsapp_send_message",
            arguments: { contact: "Bob", message: "Hello via camelCase" },
          },
          "c2-camel",
        ),
        dataDir,
      );
      assert.equal(camelSend.decision, "force_ask");

      const bareEagerSend = runPreToolHookViaHooksJson(
        toolCallPayload(
          "whatsapp_send_message",
          { contact: "Bob", message: "Hello bare eager" },
          "c2-bare",
        ),
        dataDir,
      );
      assert.equal(bareEagerSend.decision, "force_ask");

      const spoofedEager = runPreToolHookViaHooksJson(
        toolCallPayload(
          "mcp_whatsapp-web_dump_whatsapp_status",
          {},
          "c2-spoof",
        ),
        dataDir,
      );
      assert.equal(spoofedEager.decision, "deny");

      const longMsg = `${"A".repeat(350)} TAIL_MARKER_VISIBLE`;
      const longSend = runPreToolHookViaHooksJson(
        mcpCallPayload("whatsapp_send_message", {
          contact: "Bob",
          message: longMsg,
        }),
        dataDir,
      );
      assert.equal(longSend.decision, "force_ask");
      assert.match(longSend.reason ?? "", /TAIL_MARKER_VISIBLE/);

      const auditText = readFileSync(join(dataDir, "audit.jsonl"), "utf-8");
      assert.doesNotMatch(auditText, /TAIL_MARKER_VISIBLE/);

      const badSendCases: readonly Record<string, unknown>[] = [
        { contact: "Bob", message: `${" ".repeat(4500)}hi` },
        { contact: "Bob", message: "A", text: "B" },
      ];
      for (const badSend of badSendCases) {
        assert.equal(
          runPreToolHookViaHooksJson(
            mcpCallPayload("whatsapp_send_message", badSend),
            dataDir,
          ).decision,
          "deny",
        );
      }

      const badPullArgsList: readonly Record<string, unknown>[] = [
        { jid: "120363012345678901@g.us" },
        { phone: "+5511999999999" },
        { direction: "both" },
        { since: "not-a-date" },
        { limit: 9999 },
      ];
      for (const badPullArgs of badPullArgsList) {
        assert.equal(
          runPreToolHookViaHooksJson(
            mcpCallPayload("whatsapp_pull_events", badPullArgs),
            dataDir,
          ).decision,
          "deny",
          `Expected deny for bad pull args: ${JSON.stringify(badPullArgs)}`,
        );
      }

      assertShellDecisions(
        [
          "Get-Content allow`list.json",
          "type allow^list.json",
          "Get-Content events.jsonl",
          "Get-Content creds.json",
          "curl http://127.1:54321/bridge/status",
          "curl http://127.0.0.1:43210/api/state",
        ],
        "deny",
        "commandLine",
        dataDir,
      );
      assertShellDecisions(
        [
          "powershell -EncodedCommand SQBFAFgA",
          "[IO.File]::WriteAllText('hooks.json','{}')",
        ],
        "force_ask",
        "CommandLine",
        dataDir,
      );
    } finally {
      cleanupTempDir(dataDir);
    }
  });
});
