export const HARD_DENY_PATTERNS: readonly string[] = [
  "sidecar_data/whatsapp-web",
  "whatsapp-web-data",
  "whatsapp-web/whatsapp-web/data",
  "allowlist.json",
  "bridge.json",
  "whatsapp.db.enc",
  "whatsapp.db",
  "whatsapp.db-wal",
  "whatsapp.db-shm",
  "discovered_contacts.json",
  "events.jsonl",
  "audit.jsonl",
  "store.key",
  "audit.pub.json",
  "creds.json",
  "x-bridge-token",
  "x-sidecar-token",
  "antigravity_sidecar_ui_token",
  "antigravity_sidecar_web_port",
  "antigravity_executable_data_dir",
  "whatsapp_web_data_dir",
  "/bridge/status",
  "/bridge/send",
  "/bridge/events",
  "/bridge/media",
  "/bridge/contacts",
  "/api/state",
  "/api/connect",
  "/api/disconnect",
  "/api/logout",
  "/api/events/clear",
  "/api/events/search",
  "/api/events/media",
  "/api/history/backfill",
  "/api/contacts/upsert",
  "/api/contacts/remove",
];

export const GUARD_FILE_MARKERS: readonly string[] = [
  "plugins/whatsapp-web",
  "sidecars/whatsapp-web",
  "pre_tool_guard.ts",
  "pre_tool_guard.cmd",
  "guard_fsm.ts",
  "pre_tool_evaluator.ts",
  "whatsapp_mcp_guard.ts",
  "file_mcp_guard.ts",
  "hooks.json",
  "policy_eval.ts",
  "allowlist_write.ts",
];

export const NT_DEVICE_SHELL_MARKERS: readonly string[] = [
  "//?/globalroot",
  "//./globalroot",
  "//?/volume{",
  "/??/",
];

export const BAILEYS_INLINE_MARKERS: readonly string[] = [
  "makewasocket",
  "sendmessage",
  "usemultifileauthstate",
];

export const MUTATOR_CMD_RE =
  /(?:^|[\s;|&])(?:rm|del|erase|rd|rmdir|remove-item|set-content|add-content|out-file|clear-content|new-item|set-item|set-itemproperty|move-item|rename-item|copy-item|cp|mv|copy|move|ren|robocopy|xcopy|tee|sed\s+-i|sc|ac|ni|ri|mi|cpi|rni|clc|si|sp|expand-archive|git\s+apply)\b|[>]{1,2}\s*['"]?[^\s|&]|\b(?:curl|iwr|invoke-webrequest)\b[^|&;]*(?:\s-o\b|\s--output\b|\s-outfile\b)/i;

export const DOTNET_MUTATOR_RE =
  /\[(?:system\.)?io\.(?:file|streamwriter|filestream)\](?:::(?:write|append|delete|move|copy|replace|open|create|createtext))?/i;

export const INLINE_SCRIPT_RE =
  /\b(?:node(?:\.exe)?|python(?:3)?(?:\.exe)?|py(?:\.exe)?|powershell(?:\.exe)?|pwsh(?:\.exe)?)\b[^|&;]*(?:\s-e\b|\s--eval\b|\s-c\b|\s-command\b)/i;

export const ENCODED_PS_FLAG_RE =
  /(?:^|\s)[-\u2010-\u2015](?:e|ec|en|enc|enco|encod|encode|encoded|encodedc|encodedco|encodedcom|encodedcomm|encodedcomma|encodedcomman|encodedcommand)\b/i;

export function canonicalizeShellText(cmd: string): string {
  return cmd
    .replace(/`/g, "")
    .replace(/\^/g, "")
    .replace(/['"]/g, "")
    .replace(/[\\/]+/g, "/")
    .toLowerCase();
}
