import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { readTextFile } from "../../../shared/fs_read.ts";

const UI_CSP =
  "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; media-src 'self' data:; connect-src 'self'; form-action 'self'; base-uri 'none'; object-src 'none'";

export const UI_SECURITY_HEADERS: Readonly<Record<string, string>> = {
  "Content-Security-Policy": UI_CSP,
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
};

export const STATIC_ASSET_HEADERS: Readonly<Record<string, string>> = {
  "X-Content-Type-Options": "nosniff",
};

export const API_SECURITY_HEADERS: Readonly<Record<string, string>> = {
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
};

export interface UiStaticManifestEntry {
  readonly route: "/" | "/styles.css" | "/app.js";
  readonly diskRelPath: string;
  readonly contentType: string;
  readonly headers: Readonly<Record<string, string>>;
}

export interface PreloadedUiAsset {
  readonly route: "/" | "/styles.css" | "/app.js";
  readonly contentType: string;
  readonly body: string;
  readonly headers: Readonly<Record<string, string>>;
}

const CSS_CONTENT_TYPE = "text/css; charset=utf-8";
const JS_CONTENT_TYPE = "application/javascript; charset=utf-8";
const HTML_CONTENT_TYPE = "text/html; charset=utf-8";

export const UI_SERVED_ROUTES: readonly ("/" | "/styles.css" | "/app.js")[] = [
  "/",
  "/styles.css",
  "/app.js",
];

// Explicit topological order: CSS cascade first, then JS dependency leaves to app.js.
export const UI_STATIC_MANIFEST: readonly UiStaticManifestEntry[] = [
  {
    route: "/",
    diskRelPath: "index.html",
    contentType: HTML_CONTENT_TYPE,
    headers: UI_SECURITY_HEADERS,
  },
  {
    route: "/styles.css",
    diskRelPath: "css/tokens.css",
    contentType: CSS_CONTENT_TYPE,
    headers: STATIC_ASSET_HEADERS,
  },
  {
    route: "/styles.css",
    diskRelPath: "css/base.css",
    contentType: CSS_CONTENT_TYPE,
    headers: STATIC_ASSET_HEADERS,
  },
  {
    route: "/styles.css",
    diskRelPath: "css/components.css",
    contentType: CSS_CONTENT_TYPE,
    headers: STATIC_ASSET_HEADERS,
  },
  {
    route: "/styles.css",
    diskRelPath: "css/events.css",
    contentType: CSS_CONTENT_TYPE,
    headers: STATIC_ASSET_HEADERS,
  },
  {
    route: "/app.js",
    diskRelPath: "js/dom.js",
    contentType: JS_CONTENT_TYPE,
    headers: STATIC_ASSET_HEADERS,
  },
  {
    route: "/app.js",
    diskRelPath: "js/theme.js",
    contentType: JS_CONTENT_TYPE,
    headers: STATIC_ASSET_HEADERS,
  },
  {
    route: "/app.js",
    diskRelPath: "js/api.js",
    contentType: JS_CONTENT_TYPE,
    headers: STATIC_ASSET_HEADERS,
  },
  {
    route: "/app.js",
    diskRelPath: "js/store.js",
    contentType: JS_CONTENT_TYPE,
    headers: STATIC_ASSET_HEADERS,
  },
  {
    route: "/app.js",
    diskRelPath: "js/render_status.js",
    contentType: JS_CONTENT_TYPE,
    headers: STATIC_ASSET_HEADERS,
  },
  {
    route: "/app.js",
    diskRelPath: "js/render_allowlist.js",
    contentType: JS_CONTENT_TYPE,
    headers: STATIC_ASSET_HEADERS,
  },
  {
    route: "/app.js",
    diskRelPath: "js/render_discovered.js",
    contentType: JS_CONTENT_TYPE,
    headers: STATIC_ASSET_HEADERS,
  },
  {
    route: "/app.js",
    diskRelPath: "js/events_model.js",
    contentType: JS_CONTENT_TYPE,
    headers: STATIC_ASSET_HEADERS,
  },
  {
    route: "/app.js",
    diskRelPath: "js/render_events.js",
    contentType: JS_CONTENT_TYPE,
    headers: STATIC_ASSET_HEADERS,
  },
  {
    route: "/app.js",
    diskRelPath: "js/events_controls.js",
    contentType: JS_CONTENT_TYPE,
    headers: STATIC_ASSET_HEADERS,
  },
  {
    route: "/app.js",
    diskRelPath: "js/render_audit.js",
    contentType: JS_CONTENT_TYPE,
    headers: STATIC_ASSET_HEADERS,
  },
  {
    route: "/app.js",
    diskRelPath: "app.js",
    contentType: JS_CONTENT_TYPE,
    headers: STATIC_ASSET_HEADERS,
  },
];

const UI_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "ui");
const ESM_IMPORT_RE =
  /^import\s+(?:\{[\s\S]*?\}|\*\s+as\s+\w+|\w+)\s+from\s+["'][^"']+["'];?\r?\n?/gm;
const ESM_EXPORT_RE =
  /^export\s+(?=(?:async\s+)?function\b|const\b|let\b|class\b)/gm;

function readManifestAsset(diskRelPath: string): string {
  const read = readTextFile(join(UI_DIR, diskRelPath));
  if (!read.ok) {
    throw new Error(
      `Failed to preload UI asset "${diskRelPath}": ${read.error}`,
    );
  }
  return read.text;
}

function stripEsmModuleSyntax(source: string): string {
  return source.replace(ESM_IMPORT_RE, "").replace(ESM_EXPORT_RE, "").trim();
}

function assembleClassicJs(parts: readonly string[]): string {
  return `(function () {\n  "use strict";\n\n${parts.join("\n\n")}\n})();\n`;
}

// Load all modular UI files once at startup and serve `/`, `/styles.css`, and classic `/app.js`
// so Antigravity SafeContentFrame Aux Panes never hit ESM CORS or relative-import failures.
export function loadUiAssets(): readonly PreloadedUiAsset[] {
  let htmlBody = "";
  const cssParts: string[] = [];
  const jsParts: string[] = [];

  for (const entry of UI_STATIC_MANIFEST) {
    const text = readManifestAsset(entry.diskRelPath);
    if (entry.route === "/") {
      htmlBody = text;
    } else if (entry.route === "/styles.css") {
      cssParts.push(text.trim());
    } else {
      jsParts.push(stripEsmModuleSyntax(text));
    }
  }

  return [
    {
      route: "/",
      contentType: HTML_CONTENT_TYPE,
      body: htmlBody,
      headers: UI_SECURITY_HEADERS,
    },
    {
      route: "/styles.css",
      contentType: CSS_CONTENT_TYPE,
      body: `${cssParts.join("\n\n")}\n`,
      headers: STATIC_ASSET_HEADERS,
    },
    {
      route: "/app.js",
      contentType: JS_CONTENT_TYPE,
      body: assembleClassicJs(jsParts),
      headers: STATIC_ASSET_HEADERS,
    },
  ];
}
