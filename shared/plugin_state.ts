import { basename, join } from "node:path";
import { readTextFileOrNull } from "./fs_read.ts";
import { isPlainObject, ownProp, parseJsonObject } from "./json.ts";
import {
  getAntigravityConfigPath,
  getPluginRoot,
  PLUGIN_NAME,
} from "./paths.ts";

export interface PluginDisabledCheckOptions {
  overrideDataDir?: string;
  configPath?: string;
  pluginRoot?: string;
}

function collectPluginKeys(pluginRoot: string): string[] {
  const dirKey = basename(pluginRoot);
  if (dirKey && dirKey !== PLUGIN_NAME) {
    return [dirKey, PLUGIN_NAME];
  }
  return [PLUGIN_NAME];
}

function readConfigEnabledOverride(
  configPath: string,
  candidateKeys: readonly string[],
): boolean | null {
  const raw = readTextFileOrNull(configPath);
  if (raw === null) {
    return null;
  }
  const parsed = parseJsonObject(raw);
  if (!parsed.ok) {
    return null;
  }
  const pluginsMap = ownProp(parsed.value, "plugins");
  if (!isPlainObject(pluginsMap)) {
    return null;
  }
  for (const key of candidateKeys) {
    const entry = ownProp(pluginsMap, key);
    if (!isPlainObject(entry)) {
      continue;
    }
    const enabled = ownProp(entry, "enabled");
    if (typeof enabled === "boolean") {
      return enabled;
    }
    const disabled = ownProp(entry, "disabled");
    if (typeof disabled === "boolean") {
      return !disabled;
    }
  }
  return null;
}

function readManifestDisabled(pluginRoot: string): boolean {
  const raw = readTextFileOrNull(join(pluginRoot, "plugin.json"));
  if (raw === null) {
    return false;
  }
  const parsed = parseJsonObject(raw);
  if (!parsed.ok) {
    return false;
  }
  return ownProp(parsed.value, "disabled") === true;
}

/**
 * Determine whether the whatsapp-web plugin is currently disabled in Antigravity.
 * Matches Antigravity precedence: `config.json` (`plugins.<dir>.enabled`) overrides
 * `plugin.json` (`disabled`). Missing or corrupt config fails closed (treated as enabled).
 */
export function isPluginDisabled(
  options: PluginDisabledCheckOptions = {},
): boolean {
  const pluginRoot = options.pluginRoot ?? getPluginRoot();
  const configPath =
    options.configPath ?? getAntigravityConfigPath(options.overrideDataDir);
  const configEnabled = readConfigEnabledOverride(
    configPath,
    collectPluginKeys(pluginRoot),
  );
  if (configEnabled !== null) {
    return !configEnabled;
  }
  return readManifestDisabled(pluginRoot);
}
