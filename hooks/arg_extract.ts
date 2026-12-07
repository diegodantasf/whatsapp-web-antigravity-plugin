import { isPlainObject, ownProp, parseJsonUnknown } from "../shared/json.ts";

const KNOWN_WHATSAPP_TOOLS: readonly string[] = [
  "whatsapp_status",
  "whatsapp_list_contacts",
  "whatsapp_pull_events",
  "whatsapp_send_message",
];
export const RECURSIVE_SEARCH_TOOLS = new Set<string>([
  "grep_search",
  "find_by_name",
  "grep",
  "glob",
]);
export const READ_OR_SEARCH_FILE_TOOLS = new Set<string>([
  "read_file",
  "view_file",
  "view_file_outline",
  "view_code_item",
  "grep_search",
  "find_by_name",
  "list_dir",
  "grep",
  "glob",
]);
export const WRITE_OR_MUTATE_FILE_TOOLS = new Set<string>([
  "write_file",
  "write_to_file",
  "create_file",
  "edit_file",
  "multi_edit",
  "replace_file_content",
  "multi_replace_file_content",
  "delete_file",
  "move_file",
  "rename_file",
  "copy_file",
  "notebook_edit",
  "apply_patch",
]);
const PATH_ARG_KEYS: readonly string[] = [
  "Path",
  "path",
  "filePath",
  "file_path",
  "TargetFile",
  "targetFile",
  "target_file",
  "SourcePath",
  "sourcePath",
  "source_path",
  "DestinationPath",
  "destinationPath",
  "destination_path",
  "AbsolutePath",
  "absolutePath",
  "absolute_path",
  "DirectoryPath",
  "directoryPath",
  "directory_path",
  "SearchPath",
  "searchPath",
  "search_path",
  "SearchDirectory",
  "searchDirectory",
  "search_directory",
  "Directory",
  "directory",
  "Dir",
  "dir",
  "Folder",
  "folder",
  "Root",
  "root",
  "Uri",
  "uri",
  "File",
  "file",
  "OldPath",
  "oldPath",
  "old_path",
  "NewPath",
  "newPath",
  "new_path",
  "Src",
  "src",
  "Dest",
  "dest",
  "cwd",
  "Cwd",
];
const PATH_ARRAY_ARG_KEYS: readonly string[] = [
  "Paths",
  "paths",
  "Files",
  "files",
  "TargetFiles",
  "targetFiles",
  "target_files",
];

type PickArgResult =
  | {
      readonly found: false;
      readonly value: undefined;
      readonly conflict: false;
    }
  | { readonly found: true; readonly value: unknown; readonly conflict: false }
  | {
      readonly found: true;
      readonly value: undefined;
      readonly conflict: true;
      readonly keys: string[];
    };
export type WhatsAppMcpCall =
  | {
      readonly matched: true;
      readonly parseError: string;
      readonly serverName: string;
      readonly mcpToolName: string;
    }
  | {
      readonly matched: true;
      readonly parseError?: undefined;
      readonly serverName: string;
      readonly mcpToolName: string;
      readonly toolArgs: Record<string, unknown>;
    };

export function pickArg(
  args: unknown,
  candidateKeys: readonly string[],
): PickArgResult {
  if (!isPlainObject(args))
    return { found: false, value: undefined, conflict: false };
  const matched: Array<{ key: string; value: unknown }> = [];
  for (const key of candidateKeys) {
    const val = ownProp(args, key);
    if (val !== undefined && val !== null) matched.push({ key, value: val });
  }
  if (matched.length === 0)
    return { found: false, value: undefined, conflict: false };
  if (matched.length > 1) {
    const firstJson = JSON.stringify(matched[0].value);
    if (!matched.every((entry) => JSON.stringify(entry.value) === firstJson)) {
      return {
        found: true,
        value: undefined,
        conflict: true,
        keys: matched.map((m) => m.key),
      };
    }
  }
  return { found: true, value: matched[0].value, conflict: false };
}

function resolveCanonicalEagerWhatsAppTool(lowerTool: string): string | null {
  const stripped = lowerTool.replace(
    /^(?:mcp[_:])?(?:whatsapp[-_]web[_:])?(?:whatsapp[-_]web[_:])?/,
    "",
  );
  return KNOWN_WHATSAPP_TOOLS.includes(stripped) ? stripped : null;
}

function parseMcpToolArguments(
  argPick: PickArgResult,
):
  | { ok: true; toolArgs: Record<string, unknown> }
  | { ok: false; error: string } {
  if (!argPick.found) return { ok: true, toolArgs: {} };
  if (typeof argPick.value === "string") {
    const parsed = parseJsonUnknown(argPick.value);
    if (!parsed.ok)
      return {
        ok: false,
        error: `Invalid JSON string in MCP Arguments: ${parsed.error}`,
      };
    if (!isPlainObject(parsed.value))
      return { ok: false, error: "MCP Arguments must be a JSON object." };
    return { ok: true, toolArgs: parsed.value };
  }
  if (isPlainObject(argPick.value))
    return { ok: true, toolArgs: argPick.value };
  return { ok: false, error: "MCP Arguments must be a JSON object." };
}

function extractCallMcpTool(
  args: Record<string, unknown>,
): WhatsAppMcpCall | null {
  const serverPick = pickArg(args, [
    "ServerName",
    "serverName",
    "server_name",
    "server",
  ]);
  const toolPick = pickArg(args, ["ToolName", "toolName", "tool_name", "tool"]);
  const argPick = pickArg(args, ["Arguments", "arguments", "args"]);
  if (serverPick.conflict || toolPick.conflict || argPick.conflict) {
    return {
      matched: true,
      parseError:
        "Conflicting MCP call argument aliases detected (fail-closed).",
      serverName: "",
      mcpToolName: "",
    };
  }
  const serverName = String(serverPick.value ?? "").trim();
  const lowerMcpTool = String(toolPick.value ?? "")
    .trim()
    .toLowerCase();
  if (
    !serverName.toLowerCase().includes("whatsapp") &&
    !lowerMcpTool.includes("whatsapp")
  )
    return null;
  const parsed = parseMcpToolArguments(argPick);
  if (!parsed.ok)
    return {
      matched: true,
      parseError: parsed.error,
      serverName,
      mcpToolName: lowerMcpTool,
    };
  return {
    matched: true,
    serverName,
    mcpToolName: lowerMcpTool,
    toolArgs: parsed.toolArgs,
  };
}

export function extractWhatsAppMcpCall(
  lowerTool: string,
  rawArgs: unknown,
): WhatsAppMcpCall | null {
  const args = isPlainObject(rawArgs) ? rawArgs : {};
  if (lowerTool === "call_mcp_tool") return extractCallMcpTool(args);
  if (lowerTool.includes("whatsapp")) {
    const canonical = resolveCanonicalEagerWhatsAppTool(lowerTool);
    return {
      matched: true,
      serverName: "whatsapp-web",
      mcpToolName: canonical ?? lowerTool,
      toolArgs: args,
    };
  }
  return null;
}

export function sanitizeDisplayText(str: unknown): string {
  return String(str ?? "")
    .replace(/[\u202A-\u202E\u2066-\u2069\u200E\u200F\u061C]/g, "")
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F-\x9F]/g, "");
}

export function collectRawStrings(
  node: unknown,
  out: string[] = [],
  visited: Set<object> = new Set(),
  depth = 0,
): string[] {
  if (depth > 6 || node === null || node === undefined) return out;
  if (typeof node === "string") {
    out.push(node);
    return out;
  }
  if (typeof node !== "object" || visited.has(node)) return out;
  visited.add(node);
  for (const item of Array.isArray(node) ? node : Object.values(node))
    collectRawStrings(item, out, visited, depth + 1);
  return out;
}

function extractPatchHeaderPaths(text: string): string[] {
  const found: string[] = [];
  for (const line of text.split(/\r?\n/)) {
    const m1 = /^\*{3}\s+(?:Update|Add|Delete)\s+File:\s*(.+?)\s*$/i.exec(line);
    if (m1?.[1]) found.push(m1[1].trim());
    const m2 = /^\*{3}\s+Move\s+to:\s*(.+?)\s*$/i.exec(line);
    if (m2?.[1]) found.push(m2[1].trim());
    const m3 = /^(?:\+\+\+|---)\s+(?:[ab]\/)?(.+?)(?:\t.*)?$/i.exec(line);
    if (m3?.[1] && m3[1] !== "/dev/null") found.push(m3[1].trim());
  }
  return found;
}

export function collectBaseDirs(
  payload: Record<string, unknown>,
  args: Record<string, unknown>,
): string[] {
  const bases = new Set<string>();
  for (const candidate of [
    ownProp(args, "Cwd"),
    ownProp(args, "cwd"),
    ownProp(args, "DirectoryPath"),
    ownProp(args, "directoryPath"),
    ownProp(args, "directory_path"),
    ownProp(args, "SearchDirectory"),
    ownProp(args, "searchDirectory"),
    ownProp(payload, "cwd"),
    ownProp(payload, "workingDirectory"),
    ownProp(payload, "working_directory"),
  ]) {
    if (typeof candidate === "string" && candidate.trim())
      bases.add(candidate.trim());
  }
  return Array.from(bases);
}

export function collectCandidatePaths(
  args: Record<string, unknown>,
  lowerTool: string,
): string[] {
  const candidates: string[] = [];
  for (const key of PATH_ARG_KEYS) {
    const val = ownProp(args, key);
    if (typeof val === "string" && val.trim()) candidates.push(val.trim());
  }
  for (const key of PATH_ARRAY_ARG_KEYS) {
    const val = ownProp(args, key);
    if (!Array.isArray(val)) continue;
    for (const item of val) {
      if (typeof item === "string" && item.trim()) candidates.push(item.trim());
    }
  }
  if (lowerTool === "apply_patch") {
    for (const raw of collectRawStrings(args)) {
      const trimmed = raw.trim();
      if (trimmed) candidates.push(...extractPatchHeaderPaths(trimmed));
    }
  }
  return Array.from(new Set(candidates));
}
