import type { PluginPaths } from "../shared/types.ts";
import {
  collectBaseDirs,
  collectCandidatePaths,
  collectRawStrings,
  pickArg,
  RECURSIVE_SEARCH_TOOLS,
  sanitizeDisplayText,
  WRITE_OR_MUTATE_FILE_TOOLS,
} from "./arg_extract.ts";
import {
  decodeIfFileUri,
  getNormalizedVariants,
  isNormalizedPathInside,
  isRawNtDevicePath,
  normalizePathForCompare,
  readActiveBridgePort,
} from "./path_normalize.ts";

interface FileGuardOutcome {
  readonly event:
    | "FILE_SIDECAR_OR_NT_OR_BAD_URI"
    | "FILE_PLUGIN_MUTATION"
    | "FILE_PLUGIN_DISABLED_DEFER"
    | "FILE_CLEAN";
  readonly reason?: string;
  readonly target?: string;
}
interface NonWaMcpOutcome {
  readonly event: "NON_WA_MCP_SIDECAR_HIT" | "NON_WA_MCP_CLEAN";
  readonly reason?: string;
  readonly target?: string;
}

const BAD_URI_PROTECTED_RE = /whatsapp|sidecar_data|allowlist|bridge|hooks/i;
const PATH_LIKE_ARG_RE = /^(?:file:|[a-z]:[\\/]|\\\\)/i;
const ABSOLUTE_OR_HOME_RE = /^(?:file:|[a-z]:[\\/]|\\\\|~(?:[\\/]|$)|\/)/i;
const APPLY_PATCH_SIDECAR_MARKERS: readonly string[] = [
  "sidecar_data/whatsapp-web",
  "allowlist.json",
  "bridge.json",
  "whatsapp.db.enc",
  "whatsapp.db",
  "events.jsonl",
  "audit.jsonl",
  "creds.json",
  "discovered_contacts.json",
];
const NON_WA_MCP_SIDECAR_MARKERS: readonly string[] = [
  "sidecar_data/whatsapp-web",
  "bridge.json",
  "allowlist.json",
  "whatsapp.db.enc",
  "whatsapp.db",
  "/bridge/send",
  "/bridge/events",
  "/bridge/media",
];

function denyFile(reason: string, target?: string): FileGuardOutcome {
  return { event: "FILE_SIDECAR_OR_NT_OR_BAD_URI", reason, target };
}

function checkSidecarHit(
  targetPath: string,
  variants: readonly string[],
  normSidecarRoots: readonly string[],
  isMutating: boolean,
  isRecursiveSearch: boolean,
): FileGuardOutcome | null {
  for (const normTarget of variants) {
    for (const normSidecar of normSidecarRoots) {
      const insideSidecar = isNormalizedPathInside(normTarget, normSidecar);
      const ancestorOfSidecar =
        isRecursiveSearch && isNormalizedPathInside(normSidecar, normTarget);
      if (insideSidecar || ancestorOfSidecar) {
        const reason = ancestorOfSidecar
          ? "BLOCKED: Recursive search/glob on an ancestor directory of WhatsApp sidecar data is forbidden (would expose credentials, bridge token, allowlist, or raw events)."
          : isMutating
            ? "BLOCKED: Direct modification of WhatsApp allowlist, credentials, or sidecar data is forbidden. Manage selected 1:1 contacts from the WhatsApp Web sidecar UI."
            : "BLOCKED: Direct reading or searching of WhatsApp sidecar credentials, bridge token, allowlist, or event store is forbidden. Use the guarded WhatsApp MCP tools instead.";
        return denyFile(reason, targetPath);
      }
    }
  }
  return null;
}

function checkPluginMutation(
  targetPath: string,
  variants: readonly string[],
  normPluginRoots: readonly string[],
): FileGuardOutcome | null {
  for (const normTarget of variants) {
    if (
      normPluginRoots.some((normPlugin) =>
        isNormalizedPathInside(normTarget, normPlugin),
      )
    ) {
      return {
        event: "FILE_PLUGIN_MUTATION",
        reason: `SECURITY GUARD: Explicit approval required before modifying WhatsApp Web plugin file (${sanitizeDisplayText(targetPath)}).`,
        target: targetPath,
      };
    }
  }
  return null;
}

function checkApplyPatchFallback(
  args: Record<string, unknown>,
  paths: PluginPaths,
): FileGuardOutcome | null {
  const rawNorm = collectRawStrings(args)
    .join("\n")
    .replace(/[\\/]+/g, "/")
    .toLowerCase();
  const sidecarMarkers = [
    ...paths.protectedSidecarRoots.map((r) =>
      r.replace(/[\\/]+/g, "/").toLowerCase(),
    ),
    ...APPLY_PATCH_SIDECAR_MARKERS,
  ];
  if (sidecarMarkers.some((marker) => rawNorm.includes(marker))) {
    return denyFile(
      "BLOCKED: Patch targeting WhatsApp sidecar data or credentials is forbidden.",
    );
  }
  const pluginMarkers = [
    ...paths.protectedPluginRoots.map((r) =>
      r.replace(/[\\/]+/g, "/").toLowerCase(),
    ),
    "plugins/whatsapp-web",
  ];
  if (pluginMarkers.some((marker) => rawNorm.includes(marker))) {
    return {
      event: "FILE_PLUGIN_MUTATION",
      reason:
        "SECURITY GUARD: Explicit approval required before patching WhatsApp Web plugin files.",
    };
  }
  return null;
}

function inspectTargetPath(
  targetPath: string,
  baseDirs: readonly string[],
  normSidecarRoots: readonly string[],
  normPluginRoots: readonly string[],
  isMutating: boolean,
  isRecursiveSearch: boolean,
): FileGuardOutcome | null {
  if (isRawNtDevicePath(targetPath)) {
    return denyFile(
      "BLOCKED: Raw NT device/volume namespace paths are forbidden under WhatsApp Web guard policy.",
      targetPath,
    );
  }
  if (
    !decodeIfFileUri(targetPath).ok &&
    BAD_URI_PROTECTED_RE.test(targetPath)
  ) {
    return denyFile(
      "BLOCKED: Malformed file:// URI targeting protected WhatsApp resources.",
      targetPath,
    );
  }
  const variants = getNormalizedVariants(targetPath, baseDirs);
  const sidecarHit = checkSidecarHit(
    targetPath,
    variants,
    normSidecarRoots,
    isMutating,
    isRecursiveSearch,
  );
  if (sidecarHit) return sidecarHit;
  // Ignore bare relative paths when no workspace cwd was supplied (hook process.cwd is PLUGIN_ROOT).
  if (baseDirs.length === 0 && !ABSOLUTE_OR_HOME_RE.test(targetPath.trim())) {
    return null;
  }
  return isMutating
    ? checkPluginMutation(targetPath, variants, normPluginRoots)
    : null;
}

export function evaluateFileTool(
  lowerTool: string,
  args: Record<string, unknown>,
  payload: Record<string, unknown>,
  paths: PluginPaths,
  pluginDisabled = false,
): FileGuardOutcome {
  const isMutating = WRITE_OR_MUTATE_FILE_TOOLS.has(lowerTool);
  const isRecursiveSearch = RECURSIVE_SEARCH_TOOLS.has(lowerTool);
  const baseDirs = collectBaseDirs(payload, args);
  const normSidecarRoots = paths.protectedSidecarRoots
    .map((r) => normalizePathForCompare(r))
    .filter(Boolean);
  const normPluginRoots = paths.protectedPluginRoots
    .map((r) => normalizePathForCompare(r))
    .filter(Boolean);

  let pluginMutation: FileGuardOutcome | null = null;
  for (const targetPath of collectCandidatePaths(args, lowerTool)) {
    const hit = inspectTargetPath(
      targetPath,
      baseDirs,
      normSidecarRoots,
      normPluginRoots,
      isMutating,
      isRecursiveSearch,
    );
    if (hit?.event === "FILE_SIDECAR_OR_NT_OR_BAD_URI") return hit;
    if (hit && !pluginMutation) pluginMutation = hit;
  }
  if (isMutating && lowerTool === "apply_patch") {
    const patchHit = checkApplyPatchFallback(args, paths);
    if (patchHit?.event === "FILE_SIDECAR_OR_NT_OR_BAD_URI") return patchHit;
    if (patchHit && !pluginMutation) pluginMutation = patchHit;
  }
  if (pluginMutation && pluginDisabled) {
    return { event: "FILE_PLUGIN_DISABLED_DEFER" };
  }
  return pluginMutation ?? { event: "FILE_CLEAN" };
}

function hitsSidecarPath(
  trimmed: string,
  baseDirs: readonly string[],
  normSidecarRoots: readonly string[],
): boolean {
  if (!PATH_LIKE_ARG_RE.test(trimmed)) return false;
  return getNormalizedVariants(trimmed, baseDirs).some((norm) =>
    normSidecarRoots.some((root) => isNormalizedPathInside(norm, root)),
  );
}

function denyNonWaMcp(reason: string, target: string): NonWaMcpOutcome {
  return {
    event: "NON_WA_MCP_SIDECAR_HIT",
    reason,
    target: target.slice(0, 160),
  };
}

export function evaluateNonWhatsAppMcpCall(
  args: Record<string, unknown>,
  payload: Record<string, unknown>,
  paths: PluginPaths,
  overrideDataDir?: string,
): NonWaMcpOutcome {
  const strings = collectRawStrings(args);
  if (strings.length === 0) return { event: "NON_WA_MCP_CLEAN" };
  const baseDirs = collectBaseDirs(payload, args);
  const normSidecarRoots = paths.protectedSidecarRoots
    .map((r) => normalizePathForCompare(r))
    .filter(Boolean);
  const activePort = readActiveBridgePort(overrideDataDir);
  const portRe = activePort
    ? new RegExp(`:${activePort}(?:\\b|/|\\s|$)`)
    : null;

  for (const rawStr of strings) {
    const trimmed = rawStr.trim();
    if (!trimmed) continue;
    const lowerFwd = trimmed.replace(/[\\/]+/g, "/").toLowerCase();
    if (
      isRawNtDevicePath(trimmed) ||
      (portRe !== null && portRe.test(lowerFwd)) ||
      NON_WA_MCP_SIDECAR_MARKERS.some((m) => lowerFwd.includes(m))
    ) {
      return denyNonWaMcp(
        "BLOCKED: External MCP tool call targeting WhatsApp sidecar data or internal bridge endpoint is forbidden.",
        trimmed,
      );
    }
    if (hitsSidecarPath(trimmed, baseDirs, normSidecarRoots)) {
      return denyNonWaMcp(
        "BLOCKED: External MCP tool call targeting WhatsApp sidecar data is forbidden.",
        trimmed,
      );
    }
  }
  return { event: "NON_WA_MCP_CLEAN" };
}

export function evaluateMcpResourceCall(args: Record<string, unknown>): {
  readonly event: "RESOURCE_WHATSAPP_OR_CONFLICT" | "RESOURCE_CLEAN";
  readonly reason?: string;
} {
  const srvPick = pickArg(args, [
    "ServerName",
    "serverName",
    "server_name",
    "server",
  ]);
  const isWhatsApp = String(srvPick.value ?? "")
    .toLowerCase()
    .includes("whatsapp");
  if (srvPick.conflict || isWhatsApp) {
    return {
      event: "RESOURCE_WHATSAPP_OR_CONFLICT",
      reason:
        "BLOCKED: Direct MCP resource inspection is disabled for whatsapp-web.",
    };
  }
  return { event: "RESOURCE_CLEAN" };
}
