import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { PluginPaths } from "./types.ts";

const __dirname = dirname(fileURLToPath(import.meta.url));

export const PLUGIN_NAME = "whatsapp-web";
export const SIDECAR_NAME = "whatsapp-web";
export const SIDECAR_ID = `${PLUGIN_NAME}/${SIDECAR_NAME}`;

function trimNonEmpty(raw: string | undefined): string | null {
  if (typeof raw !== "string") {
    return null;
  }
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function getCanonicalPluginRoot(): string {
  return resolve(__dirname, "..");
}

export function getCanonicalSidecarDataRoot(): string {
  return join(homedir(), ".gemini", "antigravity", "sidecar_data", PLUGIN_NAME);
}

export function getAntigravityConfigPath(overrideDataDir?: string): string {
  const explicitConfig = trimNonEmpty(process.env.WHATSAPP_WEB_CONFIG_PATH);
  if (explicitConfig) {
    return resolve(explicitConfig);
  }
  const isolatedDataDir =
    trimNonEmpty(overrideDataDir) ??
    trimNonEmpty(process.env.WHATSAPP_WEB_DATA_DIR);
  if (isolatedDataDir) {
    return join(resolve(isolatedDataDir), "config.json");
  }
  return join(homedir(), ".gemini", "config", "config.json");
}

export function getPluginRoot(): string {
  const envRoot = trimNonEmpty(process.env.PLUGIN_ROOT);
  return envRoot ? resolve(envRoot) : getCanonicalPluginRoot();
}

export function getProtectedPluginRoots(): string[] {
  const roots = new Set<string>([getCanonicalPluginRoot()]);
  const envRoot = trimNonEmpty(process.env.PLUGIN_ROOT);
  if (envRoot) {
    roots.add(resolve(envRoot));
  }
  return Array.from(roots);
}

export function getDataDir(): string {
  const explicitDataDir = trimNonEmpty(process.env.WHATSAPP_WEB_DATA_DIR);
  if (explicitDataDir) {
    return resolve(explicitDataDir);
  }
  const execDataDir = trimNonEmpty(process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR);
  if (execDataDir) {
    return resolve(execDataDir);
  }
  return join(getCanonicalSidecarDataRoot(), SIDECAR_NAME, "data");
}

export function getSidecarDataRoot(): string {
  const explicitDataDir = trimNonEmpty(process.env.WHATSAPP_WEB_DATA_DIR);
  return explicitDataDir
    ? resolve(explicitDataDir)
    : getCanonicalSidecarDataRoot();
}

// Always includes the canonical live sidecar data root even when env overrides are set.
export function getProtectedSidecarRoots(overrideDataDir?: string): string[] {
  const roots = new Set<string>([getCanonicalSidecarDataRoot()]);
  const execDataDir = trimNonEmpty(process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR);
  if (execDataDir) {
    roots.add(resolve(execDataDir));
  }
  const explicitDataDir = trimNonEmpty(process.env.WHATSAPP_WEB_DATA_DIR);
  if (explicitDataDir) {
    roots.add(resolve(explicitDataDir));
  }
  const overrideTrimmed = trimNonEmpty(overrideDataDir);
  if (overrideTrimmed) {
    roots.add(resolve(overrideTrimmed));
  }
  return Array.from(roots);
}

export function getPaths(overrideDataDir?: string): PluginPaths {
  const overrideTrimmed = trimNonEmpty(overrideDataDir);
  const dataDir = overrideTrimmed ? resolve(overrideTrimmed) : getDataDir();
  return {
    pluginRoot: getPluginRoot(),
    protectedPluginRoots: getProtectedPluginRoots(),
    dataDir,
    sidecarDataRoot: overrideTrimmed
      ? resolve(overrideTrimmed)
      : getSidecarDataRoot(),
    protectedSidecarRoots: getProtectedSidecarRoots(overrideDataDir),
    allowlistPath: join(dataDir, "allowlist.json"),
    bridgePath: join(dataDir, "bridge.json"),
    dbPath: join(dataDir, "whatsapp.db.enc"),
    eventsPath: join(dataDir, "events.jsonl"),
    auditPath: join(dataDir, "audit.jsonl"),
    authDir: join(dataDir, "auth"),
    discoveredContactsPath: join(dataDir, "discovered_contacts.json"),
    storeKeyPath: join(dataDir, "store.key"),
    auditPubKeyPath: join(dataDir, "audit.pub.json"),
  };
}
