import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type {
  Response as SidecarResponseClass,
  SidecarApp as SidecarAppClass,
} from "sidecar_sdk";

export interface LoadedSidecarSdk {
  SidecarApp: typeof SidecarAppClass;
  Response: typeof SidecarResponseClass;
}

function isLoadedSidecarSdk(mod: unknown): mod is LoadedSidecarSdk {
  return (
    typeof mod === "object" &&
    mod !== null &&
    "SidecarApp" in mod &&
    typeof mod.SidecarApp === "function" &&
    "Response" in mod &&
    typeof mod.Response === "function"
  );
}

export async function loadSidecarSdk(): Promise<LoadedSidecarSdk> {
  try {
    const primary: unknown = await import("sidecar_sdk");
    if (isLoadedSidecarSdk(primary)) {
      return { SidecarApp: primary.SidecarApp, Response: primary.Response };
    }
  } catch {
    // Fall through to Antigravity config node_modules fallback below.
    return await loadFallbackSidecarSdk();
  }
  return await loadFallbackSidecarSdk();
}

async function loadFallbackSidecarSdk(): Promise<LoadedSidecarSdk> {
  const fallbackUrl = pathToFileURL(
    join(
      homedir(),
      ".gemini",
      "config",
      "node_modules",
      "sidecar_sdk",
      "index.mjs",
    ),
  ).href;
  const fallback: unknown = await import(fallbackUrl);
  if (!isLoadedSidecarSdk(fallback)) {
    throw new Error(
      "Loaded sidecar_sdk fallback module is missing SidecarApp or Response.",
    );
  }
  return { SidecarApp: fallback.SidecarApp, Response: fallback.Response };
}
