export const MIN_UI_TOKEN_LENGTH = 16;

export interface SidecarEnvConfig {
  uiToken: string;
  skipConnect: boolean;
}

export function readSidecarEnvConfig(): SidecarEnvConfig {
  const rawToken = process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN;
  const uiToken = typeof rawToken === "string" ? rawToken.trim() : "";
  const skipConnect = process.env.WHATSAPP_WEB_SKIP_CONNECT === "1";
  return { uiToken, skipConnect };
}
