import { join, sep } from "node:path";
import { ownProp } from "../shared/json.ts";
import { getCanonicalPluginRoot } from "../shared/paths.ts";
import type { PluginPaths } from "../shared/types.ts";
import { collectBaseDirs, pickArg } from "./arg_extract.ts";
import {
  isNormalizedPathInside,
  isRawNtDevicePath,
  normalizePathForCompare,
  readActiveBridgePort,
} from "./path_normalize.ts";
import {
  BAILEYS_INLINE_MARKERS,
  canonicalizeShellText,
  DOTNET_MUTATOR_RE,
  ENCODED_PS_FLAG_RE,
  GUARD_FILE_MARKERS,
  HARD_DENY_PATTERNS,
  INLINE_SCRIPT_RE,
  MUTATOR_CMD_RE,
  NT_DEVICE_SHELL_MARKERS,
} from "./shell_patterns.ts";

interface ShellGuardOutcome {
  readonly precheckEvent:
    | "SHELL_CONFLICT_OR_SIDECAR_OR_BRIDGE_OR_BAILEYS"
    | "SHELL_ENCODED_PS"
    | "SHELL_PLUGIN_DISABLED_DEFER"
    | "SHELL_PRECHECK_CLEAN";
  readonly postcheckEvent?:
    | "SHELL_STRICT_TEST_RUN"
    | "SHELL_PLUGIN_MUTATION"
    | "SHELL_PLUGIN_DISABLED_DEFER"
    | "SHELL_CLEAN";
  readonly reason?: string;
  readonly target?: string;
}

function isAllowedTestTargetPath(testToken: string, baseDir: string): boolean {
  if (/(?:^|[\\/])\.\.(?:$|[\\/])/.test(testToken)) return false;
  const normTarget = normalizePathForCompare(testToken, baseDir);
  const testsDir = normalizePathForCompare(
    join(getCanonicalPluginRoot(), "tests"),
  );
  if (!normTarget || !testsDir) return false;
  if (normTarget === testsDir) return true;
  const prefix = testsDir.endsWith(sep) ? testsDir : `${testsDir}${sep}`;
  if (!normTarget.startsWith(prefix)) return false;
  const rel = normTarget.slice(prefix.length);
  return (
    !rel.includes("/") &&
    !rel.includes("\\") &&
    /^[a-z0-9._-]+\.test\.ts$/i.test(rel) &&
    !rel.startsWith(".")
  );
}

function isStrictGuardTestRun(
  cmd: string,
  baseDirs: readonly string[],
): boolean {
  const withoutStderrMerge = cmd
    .trim()
    .replace(/\s+2>&1\s*$/, "")
    .trim();
  if (/[#$;|><`%\r\n*?()[\]{}]/.test(withoutStderrMerge)) return false;
  if (/[&><]/.test(withoutStderrMerge.replace(/^&\s+/, ""))) return false;
  const match =
    /^(?:&\s+)?(?:"([^"]+)"|'([^']+)'|(\S+))\s+--test\s+(?:"([^"]+)"|'([^']+)'|(\S+))$/.exec(
      withoutStderrMerge,
    );
  if (!match) return false;
  const nodeToken = match[1] ?? match[2] ?? match[3] ?? "";
  const testToken = match[4] ?? match[5] ?? match[6] ?? "";
  if (!/(?:^|[\\/])node(?:\.exe)?$/i.test(nodeToken)) return false;
  return isAllowedTestTargetPath(testToken, baseDirs[0] ?? process.cwd());
}

function denyShell(reason: string, target?: string): ShellGuardOutcome {
  return {
    precheckEvent: "SHELL_CONFLICT_OR_SIDECAR_OR_BRIDGE_OR_BAILEYS",
    reason,
    target,
  };
}

function passPrecheck(
  postcheckEvent:
    | "SHELL_STRICT_TEST_RUN"
    | "SHELL_PLUGIN_MUTATION"
    | "SHELL_PLUGIN_DISABLED_DEFER"
    | "SHELL_CLEAN",
  reason?: string,
  target?: string,
): ShellGuardOutcome {
  return {
    precheckEvent: "SHELL_PRECHECK_CLEAN",
    postcheckEvent,
    reason,
    target,
  };
}

function normalizeRoots(roots: readonly string[]): string[] {
  return roots.map((root) => normalizePathForCompare(root)).filter(Boolean);
}

function failCwd(
  reason: string,
  target?: string,
): {
  readonly deny: ShellGuardOutcome;
  readonly cwdInsidePlugin: false;
} {
  return { deny: denyShell(reason, target), cwdInsidePlugin: false };
}

function inspectCommandCwds(
  args: Record<string, unknown>,
  payload: Record<string, unknown>,
  normSidecarRoots: readonly string[],
  normPluginRoots: readonly string[],
): { readonly deny?: ShellGuardOutcome; readonly cwdInsidePlugin: boolean } {
  const explicitCwdPick = pickArg(args, [
    "Cwd",
    "cwd",
    "WorkingDirectory",
    "workingDirectory",
  ]);
  if (explicitCwdPick.conflict) {
    return failCwd(
      "BLOCKED: Conflicting working directory arguments in run_command (fail-closed).",
    );
  }
  const candidates = [
    explicitCwdPick.value,
    ownProp(payload, "cwd"),
    ownProp(payload, "workingDirectory"),
  ].filter(
    (val): val is string => typeof val === "string" && val.trim().length > 0,
  );
  let cwdInsidePlugin = false;
  for (const cwdStr of candidates) {
    if (isRawNtDevicePath(cwdStr)) {
      return failCwd(
        "BLOCKED: Raw NT device/volume working directory is forbidden.",
        cwdStr,
      );
    }
    const normCwd = normalizePathForCompare(cwdStr);
    if (
      normSidecarRoots.some((root) => isNormalizedPathInside(normCwd, root))
    ) {
      return failCwd(
        "BLOCKED: Executing shell commands with working directory inside WhatsApp sidecar data is forbidden.",
        cwdStr,
      );
    }
    if (normPluginRoots.some((root) => isNormalizedPathInside(normCwd, root))) {
      cwdInsidePlugin = true;
    }
  }
  return { cwdInsidePlugin };
}

function checkShellHardDenies(
  cmd: string,
  views: readonly string[],
  paths: PluginPaths,
  overrideDataDir?: string,
): ShellGuardOutcome | null {
  const sidecarRootsFwd = paths.protectedSidecarRoots.map((r) =>
    r.toLowerCase().replace(/[\\/]+/g, "/"),
  );
  const hitsSidecar =
    sidecarRootsFwd.some((root) => views.some((v) => v.includes(root))) ||
    HARD_DENY_PATTERNS.some((pat) => views.some((v) => v.includes(pat))) ||
    NT_DEVICE_SHELL_MARKERS.some((marker) =>
      views.some((v) => v.includes(marker)),
    );
  if (hitsSidecar) {
    return denyShell(
      "BLOCKED: Shell commands accessing WhatsApp sidecar data, allowlist, credentials, events, or internal HTTP APIs are forbidden. Use the guarded WhatsApp MCP tools instead.",
      cmd.slice(0, 160),
    );
  }
  const activePort = readActiveBridgePort(overrideDataDir);
  if (
    activePort !== null &&
    views.some((v) => new RegExp(`:${activePort}(?:\\b|/|\\s|$)`).test(v))
  ) {
    return denyShell(
      `BLOCKED: Direct shell calls referencing the WhatsApp sidecar loopback bridge port (${activePort}) are forbidden.`,
      `:${activePort}`,
    );
  }
  if (
    views.some(
      (v) =>
        v.includes("baileys") &&
        BAILEYS_INLINE_MARKERS.some((m) => v.includes(m)),
    )
  ) {
    return denyShell(
      "BLOCKED: Direct inline invocation of Baileys outside the guarded sidecar is forbidden.",
      cmd.slice(0, 160),
    );
  }
  return null;
}

function hasEncodedPowerShell(cmdCanon: string): boolean {
  const hasFlag =
    /\b(?:powershell|pwsh)(?:\.exe)?\b/i.test(cmdCanon) &&
    ENCODED_PS_FLAG_RE.test(cmdCanon);
  return (
    hasFlag ||
    (cmdCanon.includes("frombase64string") &&
      (/\biex\b/.test(cmdCanon) || cmdCanon.includes("invoke-expression")))
  );
}

function touchesAndMutatesPlugin(
  cmd: string,
  views: readonly string[],
  cwdInsidePlugin: boolean,
  paths: PluginPaths,
): boolean {
  const pluginRootsFwd = paths.protectedPluginRoots.map((r) =>
    r.toLowerCase().replace(/[\\/]+/g, "/"),
  );
  const touchesGuardCode =
    cwdInsidePlugin ||
    pluginRootsFwd.some((root) => views.some((v) => v.includes(root))) ||
    GUARD_FILE_MARKERS.some((marker) => views.some((v) => v.includes(marker)));
  if (!touchesGuardCode) return false;
  return (
    views.some((v) => MUTATOR_CMD_RE.test(v)) ||
    MUTATOR_CMD_RE.test(cmd) ||
    views.some((v) => DOTNET_MUTATOR_RE.test(v)) ||
    views.some((v) => INLINE_SCRIPT_RE.test(v))
  );
}

export function evaluateRunCommand(
  args: Record<string, unknown>,
  payload: Record<string, unknown>,
  paths: PluginPaths,
  overrideDataDir?: string,
  overrideCmdText: string | null = null,
  pluginDisabled = false,
): ShellGuardOutcome {
  let cmd = overrideCmdText ?? "";
  if (overrideCmdText === null) {
    const cmdPick = pickArg(args, [
      "CommandLine",
      "commandLine",
      "command_line",
      "command",
      "cmd",
    ]);
    if (cmdPick.conflict) {
      return denyShell(
        "BLOCKED: Conflicting command arguments in run_command (fail-closed).",
      );
    }
    cmd = String(cmdPick.value ?? "");
  }
  const baseDirs = collectBaseDirs(payload, args);
  const cwdCheck = inspectCommandCwds(
    args,
    payload,
    normalizeRoots(paths.protectedSidecarRoots),
    normalizeRoots(paths.protectedPluginRoots),
  );
  if (cwdCheck.deny) return cwdCheck.deny;
  if (!cmd.trim()) return passPrecheck("SHELL_CLEAN");

  const cmdCanon = canonicalizeShellText(cmd);
  const views = [cmd.toLowerCase().replace(/[\\/]+/g, "/"), cmdCanon];
  const hardDeny = checkShellHardDenies(cmd, views, paths, overrideDataDir);
  if (hardDeny) return hardDeny;
  if (hasEncodedPowerShell(cmdCanon)) {
    if (pluginDisabled) {
      return { precheckEvent: "SHELL_PLUGIN_DISABLED_DEFER" };
    }
    return {
      precheckEvent: "SHELL_ENCODED_PS",
      reason:
        "SECURITY GUARD: Encoded or dynamically decoded PowerShell commands require explicit approval under WhatsApp Web guard policy.",
      target: cmd.slice(0, 160),
    };
  }
  if (isStrictGuardTestRun(cmd, baseDirs)) {
    return passPrecheck("SHELL_STRICT_TEST_RUN");
  }
  if (touchesAndMutatesPlugin(cmd, views, cwdCheck.cwdInsidePlugin, paths)) {
    if (pluginDisabled) {
      return passPrecheck("SHELL_PLUGIN_DISABLED_DEFER");
    }
    return passPrecheck(
      "SHELL_PLUGIN_MUTATION",
      "SECURITY GUARD: Explicit approval required for shell command modifying WhatsApp Web plugin files.",
      cmd.slice(0, 160),
    );
  }
  return passPrecheck("SHELL_CLEAN");
}
