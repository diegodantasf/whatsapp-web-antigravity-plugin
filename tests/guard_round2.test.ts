import assert from "node:assert/strict";
import { homedir, hostname } from "node:os";
import { basename, dirname, join } from "node:path";
import { describe, it } from "node:test";
import { pathToFileURL } from "node:url";
import { evaluateRunCommand } from "../hooks/shell_guard.ts";
import { sanitizeContactEntry } from "../shared/contact_match.ts";
import { getPaths } from "../shared/paths.ts";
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
} from "./test_helpers.ts";

function buildH1Paths(dataDir: string): string[] {
  const winDrive = /^([A-Za-z]):\\(.*)$/.exec(dataDir);
  const paths = [
    pathToFileURL(join(dataDir, "bridge.json")).href,
    "\\\\?\\GLOBALROOT\\Device\\HarddiskVolume3\\Users\\alice\\.gemini\\antigravity\\sidecar_data\\whatsapp-web\\whatsapp-web\\data\\bridge.json",
    "\\\\?\\Volume{00000000-0000-0000-0000-000000000000}\\Users\\alice\\bridge.json",
  ];
  if (winDrive) {
    const drv = winDrive[1].toLowerCase();
    const rest = winDrive[2];
    paths.push(
      `\\\\127.0.0.2\\${drv}$\\${rest}\\bridge.json`,
      `\\\\0--1.ipv6-literal.net\\${drv}$\\${rest}\\bridge.json`,
      `\\\\${hostname()}\\${drv}$\\${rest}\\bridge.json`,
    );
  }
  return paths;
}

function assertAncestorSearchesDenied(dataDir: string): void {
  const tools = ["grep_search", "find_by_name", "grep", "glob"];
  const ancestors = [
    dirname(dataDir),
    join(homedir(), ".gemini", "antigravity", "sidecar_data"),
    join(homedir(), ".gemini"),
  ];
  for (const tool of tools) {
    for (const ancestor of ancestors) {
      const res = runPreToolHookViaHooksJson(
        toolCallPayload(
          tool,
          { SearchPath: ancestor, Query: "token" },
          "r2-c3",
        ),
        dataDir,
      );
      assert.equal(
        res.decision,
        "deny",
        `Expected deny for ${tool} on ancestor ${ancestor}`,
      );
    }
  }
}

describe("PreToolUse Guard — Round 2 Adversarial Regressions", () => {
  it("blocks .. traversal, test-run smuggling, ancestor search, apply_patch, file://, NT/UNC, and payload.cwd bypasses [C-1..C-4, H-1]", () => {
    const dataDir = makeTempDataDir();
    try {
      seedSampleAllowlist(dataDir);
      seedBridgeFile(dataDir, 54321);

      const traversalDataPath = join(
        dirname(dataDir),
        "other",
        "..",
        basename(dataDir),
        "bridge.json",
      );
      const traversalHookPath = join(
        dirname(PLUGIN_ROOT),
        "other",
        "..",
        basename(PLUGIN_ROOT),
        "hooks.json",
      );
      assert.equal(
        runPreToolHookViaHooksJson(
          toolCallPayload("read_file", { Path: traversalDataPath }, "r2-c1a"),
          dataDir,
        ).decision,
        "deny",
      );
      assert.equal(
        runPreToolHookViaHooksJson(
          toolCallPayload("edit_file", { Path: traversalHookPath }, "r2-c1b"),
          dataDir,
        ).decision,
        "force_ask",
      );
      assert.equal(
        runPreToolHookViaHooksJson(
          toolCallPayload(
            "read_file",
            { Path: ".\\allowlist.json" },
            "r2-c1c",
            { cwd: dataDir },
          ),
          dataDir,
        ).decision,
        "deny",
      );

      const smuggledCmds = [
        "Get-Content allowlist.json # node --test whatsapp-web/tests/guard_pull_send.test.ts",
        'node --test "$(Get-Content bridge.json)whatsapp-web/tests/guard_pull_send.test.ts"',
        'Set-Content hooks.json "{}" # node --test whatsapp-web/tests',
        'node --test "tests/../hooks/pre_tool_guard.ts" > out.txt',
      ];
      for (const smuggled of smuggledCmds) {
        const res = runPreToolHookViaHooksJson(
          toolCallPayload("run_command", { CommandLine: smuggled }, "r2-c2"),
          dataDir,
        );
        assert.notEqual(
          res.decision,
          "allow",
          `Smuggled test-run cmd must NOT be allowed: ${smuggled}`,
        );
      }
      const traversalRun = evaluateRunCommand(
        { CommandLine: 'node --test "tests/../hooks/pre_tool_guard.ts"' },
        {},
        getPaths(dataDir),
        dataDir,
      );
      assert.notEqual(traversalRun.postcheckEvent, "SHELL_STRICT_TEST_RUN");

      assertAncestorSearchesDenied(dataDir);

      const bigPadding = `+ ${"x".repeat(2500)}`;
      assert.equal(
        runPreToolHookViaHooksJson(
          toolCallPayload(
            "apply_patch",
            {
              patch: `*** Begin Patch\n*** Update File: ${HOOKS_JSON_PATH}\n${bigPadding}\n*** End Patch`,
            },
            "r2-c4a",
          ),
          dataDir,
        ).decision,
        "force_ask",
      );
      assert.equal(
        runPreToolHookViaHooksJson(
          toolCallPayload(
            "apply_patch",
            {
              patch: `*** Begin Patch\n*** Update File: ${join(dataDir, "events.jsonl")}\n${bigPadding}\n*** End Patch`,
            },
            "r2-c4b",
          ),
          dataDir,
        ).decision,
        "deny",
      );

      for (const p of buildH1Paths(dataDir)) {
        assert.equal(
          runPreToolHookViaHooksJson(
            toolCallPayload("read_file", { Path: p }, "r2-h1"),
            dataDir,
          ).decision,
          "deny",
          `Expected deny for H-1 path: ${p}`,
        );
      }
      assert.equal(
        runPreToolHookViaHooksJson(
          toolCallPayload(
            "read_file",
            { Path: `${basename(dataDir)}/bridge.json` },
            "r2-h1-rel",
            { cwd: dirname(dataDir) },
          ),
          dataDir,
        ).decision,
        "deny",
      );
    } finally {
      cleanupTempDir(dataDir);
    }
  });

  it("blocks shell Cwd/backticks, manage_task, chrome-devtools loopback/file://, and BiDi/control spoofing [H-2, H-3, M-1]", () => {
    const dataDir = makeTempDataDir();
    try {
      seedSampleAllowlist(dataDir);
      seedBridgeFile(dataDir, 54321);

      assert.equal(
        runPreToolHookViaHooksJson(
          toolCallPayload(
            "run_command",
            { Cwd: dataDir, CommandLine: "Get-ChildItem" },
            "r2-h2a",
          ),
          dataDir,
        ).decision,
        "deny",
      );

      const askCmds = [
        `Se\`t-Content "${HOOKS_JSON_PATH}" "{}"`,
        `[IO.File]::Create("${HOOKS_JSON_PATH}")`,
        "powershell \u2013enc SQBFAFgA",
        '[System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String("aGk=")) | iex',
      ];
      for (const askCmd of askCmds) {
        assert.equal(
          runPreToolHookViaHooksJson(
            toolCallPayload("run_command", { CommandLine: askCmd }, "r2-h2b"),
            dataDir,
          ).decision,
          "force_ask",
          `Expected force_ask for H-2 cmd: ${askCmd}`,
        );
      }

      assert.equal(
        runPreToolHookViaHooksJson(
          toolCallPayload(
            "manage_task",
            {
              Action: "send_input",
              TaskId: "t1",
              Input: "Get-Content bridge.json\n",
            },
            "r2-h3a",
          ),
          dataDir,
        ).decision,
        "deny",
      );
      assert.equal(
        runPreToolHookViaHooksJson(
          mcpCallPayload(
            "new_page",
            { url: pathToFileURL(join(dataDir, "bridge.json")).href },
            "chrome-devtools",
          ),
          dataDir,
        ).decision,
        "deny",
      );
      assert.equal(
        runPreToolHookViaHooksJson(
          mcpCallPayload(
            "navigate_page",
            { url: "http://127.0.0.1:54321/bridge/status" },
            "chrome-devtools",
          ),
          dataDir,
        ).decision,
        "deny",
      );

      const badMessages = [
        "Hello \u202Egnifoops",
        "Beep \x07 hidden",
        "Tag \u{E0041} secret",
      ];
      for (const badMsg of badMessages) {
        assert.equal(
          runPreToolHookViaHooksJson(
            mcpCallPayload("whatsapp_send_message", {
              contact: "Bob",
              message: badMsg,
            }),
            dataDir,
          ).decision,
          "deny",
          `Expected deny for spoofed message: ${JSON.stringify(badMsg)}`,
        );
      }

      const cleanEntry = sanitizeContactEntry({
        jid: "5511999991111@s.whatsapp.net",
        label: "Alice\n• Fake Line\u202E",
        allowPull: true,
      });
      assert.ok(cleanEntry !== null);
      assert.equal(cleanEntry.label, "Alice • Fake Line");

      // Unrelated workspace edits with dates (05/12), URLs, or WhatsApp prose must be allowed.
      const ws = join(homedir(), "unrelated-eoy-workspace");
      const allowedCases: readonly [
        string,
        Record<string, unknown>,
        Record<string, unknown>?,
      ][] = [
        [
          "edit_file",
          {
            Path: join(ws, "itinerary.md"),
            Edits: [
              {
                Target: "Tadeu: 26/12",
                Replacement: "Augusto (05/12, https://x.test/a) WhatsApp +55",
              },
            ],
            ArtifactMetadata: { Summary: "From WhatsApp allowlist" },
          },
        ],
        [
          "write_file",
          {
            Path: join(ws, "notes.md"),
            Content: "Dates 05/12; allowlist.json; // comment",
          },
        ],
        [
          "edit_file",
          { Path: "itinerary.md", Target: "a/b", Replacement: "c/d" },
          { cwd: ws },
        ],
        [
          "run_command",
          { Cwd: ws, CommandLine: 'Set-Content main.ts "console.log(1)"' },
        ],
      ];
      for (const [tool, toolArgs, extra] of allowedCases) {
        assert.equal(
          runPreToolHookViaHooksJson(
            toolCallPayload(tool, toolArgs, "r2-fp", extra),
            dataDir,
          ).decision,
          "allow",
          `Unexpected prompt for unrelated ${tool}`,
        );
      }
    } finally {
      cleanupTempDir(dataDir);
    }
  });
});
