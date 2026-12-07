import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { evaluatePreToolUse } from "../hooks/pre_tool_evaluator.ts";
import { saveAllowlist } from "../shared/allowlist_write.ts";
import { isPluginDisabled } from "../shared/plugin_state.ts";
import {
  PLUGIN_ROOT,
  runPreToolHookViaHooksJson,
  withTempDataDir,
} from "./test_helpers.ts";

function writeConfigJson(
  configPath: string,
  plugins: Record<string, unknown>,
): void {
  writeFileSync(configPath, `${JSON.stringify({ plugins }, null, 2)}\n`);
}

function makeFakePluginDir(baseDir: string, dirName: string): string {
  const dir = join(baseDir, dirName);
  mkdirSync(dir, { recursive: true });
  return dir;
}

describe("Disabled Plugin Guard — Antigravity Permission Deferral", () => {
  it("resolves disabled status following Antigravity config.json > plugin.json precedence and fails closed on corrupt config", () => {
    withTempDataDir((tmpDir) => {
      const pluginDir = makeFakePluginDir(tmpDir, "whatsapp-web");
      const configPath = join(tmpDir, "config.json");

      // Default: neither config.json nor plugin.json disables the plugin
      writeFileSync(
        join(pluginDir, "plugin.json"),
        '{"name":"whatsapp-web"}\n',
      );
      assert.equal(
        isPluginDisabled({ configPath, pluginRoot: pluginDir }),
        false,
      );

      // plugin.json disabled: true takes effect when config.json has no entry
      writeFileSync(
        join(pluginDir, "plugin.json"),
        '{"name":"whatsapp-web","disabled":true}\n',
      );
      assert.equal(
        isPluginDisabled({ configPath, pluginRoot: pluginDir }),
        true,
      );

      // config.json enabled: true overrides plugin.json disabled: true
      writeConfigJson(configPath, { "whatsapp-web": { enabled: true } });
      assert.equal(
        isPluginDisabled({ configPath, pluginRoot: pluginDir }),
        false,
      );

      // config.json enabled: false overrides enabled plugin.json
      writeFileSync(
        join(pluginDir, "plugin.json"),
        '{"name":"whatsapp-web","disabled":false}\n',
      );
      writeConfigJson(configPath, { "whatsapp-web": { enabled: false } });
      assert.equal(
        isPluginDisabled({ configPath, pluginRoot: pluginDir }),
        true,
      );

      // Directory name key in config.json matches non-default install dirs
      const customDir = makeFakePluginDir(tmpDir, "custom-wa-dir");
      writeFileSync(
        join(customDir, "plugin.json"),
        '{"name":"whatsapp-web"}\n',
      );
      writeConfigJson(configPath, { "custom-wa-dir": { enabled: false } });
      assert.equal(
        isPluginDisabled({ configPath, pluginRoot: customDir }),
        true,
      );

      // Corrupt config.json fails closed to enabled (falls back to plugin.json)
      writeFileSync(configPath, "{not valid json", "utf-8");
      assert.equal(
        isPluginDisabled({ configPath, pluginRoot: pluginDir }),
        false,
      );
    });
  });

  it("defers plugin file writes, patches, shell mutations, and encoded PS to Antigravity permissions when disabled", () => {
    withTempDataDir((dataDir) => {
      const configPath = join(dataDir, "config.json");
      writeConfigJson(configPath, { "whatsapp-web": { enabled: false } });

      const guardFilePath = join(PLUGIN_ROOT, "hooks", "pre_tool_guard.ts");

      // Enabled: editing plugin file forces explicit approval
      const enabledEdit = evaluatePreToolUse(
        {
          toolCall: { name: "edit_file", args: { Path: guardFilePath } },
          cwd: PLUGIN_ROOT,
        },
        dataDir,
        { pluginDisabled: false },
      );
      assert.equal(enabledEdit.decision, "force_ask");

      // Disabled: editing plugin file returns "allow" (delegates to Antigravity/Turbo permissions)
      const disabledEdit = evaluatePreToolUse(
        {
          toolCall: { name: "edit_file", args: { Path: guardFilePath } },
          cwd: PLUGIN_ROOT,
        },
        dataDir,
      );
      assert.equal(disabledEdit.decision, "allow");

      // Disabled: apply_patch targeting plugin file defers to Antigravity permissions
      const disabledPatch = evaluatePreToolUse(
        {
          toolCall: {
            name: "apply_patch",
            args: { patch: "*** Update File: plugins/whatsapp-web/hooks.json" },
          },
          cwd: PLUGIN_ROOT,
        },
        dataDir,
      );
      assert.equal(disabledPatch.decision, "allow");

      // Disabled: shell command mutating plugin files defers to Antigravity permissions
      const disabledShell = evaluatePreToolUse(
        {
          toolCall: {
            name: "run_command",
            args: { CommandLine: "Set-Content hooks/pre_tool_guard.ts 'ok'" },
          },
          cwd: PLUGIN_ROOT,
        },
        dataDir,
      );
      assert.equal(disabledShell.decision, "allow");

      // Disabled: encoded PowerShell outside sidecar_data defers to Antigravity permissions
      const disabledEncodedPs = evaluatePreToolUse(
        {
          toolCall: {
            name: "run_command",
            args: { CommandLine: "powershell -EncodedCommand ZQBjAGgAbwA=" },
          },
          cwd: PLUGIN_ROOT,
        },
        dataDir,
      );
      assert.equal(disabledEncodedPs.decision, "allow");

      // End-to-end via hooks.json CLI subprocess (reads isolated dataDir/config.json)
      const cliEdit = runPreToolHookViaHooksJson(
        {
          toolCall: { name: "write_file", args: { Path: guardFilePath } },
          cwd: PLUGIN_ROOT,
        },
        dataDir,
      );
      assert.equal(cliEdit.decision, "allow");
    });
  });

  it("still hard-blocks sidecar_data access and keeps WhatsApp MCP policy/send gates intact when disabled", () => {
    withTempDataDir((dataDir) => {
      const configPath = join(dataDir, "config.json");
      writeConfigJson(configPath, { "whatsapp-web": { enabled: false } });
      saveAllowlist(
        {
          contacts: [
            {
              jid: "5511999991111@s.whatsapp.net",
              label: "Alice",
              allowPull: true,
              allowSend: true,
            },
          ],
        },
        dataDir,
      );

      // Direct read of sidecar_data allowlist or credentials is STILL hard-denied
      const readAllowlist = evaluatePreToolUse(
        {
          toolCall: {
            name: "read_file",
            args: { Path: join(dataDir, "allowlist.json") },
          },
        },
        dataDir,
      );
      assert.equal(readAllowlist.decision, "deny");

      // apply_patch targeting sidecar_data is STILL hard-denied
      const patchSidecar = evaluatePreToolUse(
        {
          toolCall: {
            name: "apply_patch",
            args: {
              patch: "*** Update File: sidecar_data/whatsapp-web/creds.json",
            },
          },
        },
        dataDir,
      );
      assert.equal(patchSidecar.decision, "deny");

      // Shell accessing sidecar_data / bridge / Baileys is STILL hard-denied
      const shellSidecar = evaluatePreToolUse(
        {
          toolCall: {
            name: "run_command",
            args: {
              CommandLine: "Get-Content sidecar_data/whatsapp-web/store.key",
            },
          },
        },
        dataDir,
      );
      assert.equal(shellSidecar.decision, "deny");

      // WhatsApp MCP send STILL requires force_ask even if somehow invoked while disabled
      const waSend = evaluatePreToolUse(
        {
          toolCall: {
            name: "call_mcp_tool",
            args: {
              ServerName: "whatsapp-web",
              ToolName: "whatsapp_send_message",
              Arguments: { contact: "Alice", message: "Hello" },
            },
          },
        },
        dataDir,
      );
      assert.equal(waSend.decision, "force_ask");
    });
  });
});
