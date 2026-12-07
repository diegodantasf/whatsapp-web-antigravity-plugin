import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";
import { errDiag, type Diagnostic } from "./diagnostics.ts";
import {
  existsCaseExact,
  toPosixPath,
  toRepoRelativePosix,
} from "./fs_paths.ts";
import type { LoadedPrograms } from "./ast_program.ts";
import { getNodeLocation } from "./symbol_trace.ts";

function lineAtOffset(text: string, offset: number): number {
  return text.slice(0, offset).split("\n").length;
}

function checkHtmlScripts(
  repoRoot: string,
  htmlRel: string,
  html: string,
  diagnostics: Diagnostic[],
): void {
  const scriptRe = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi;
  let m = scriptRe.exec(html);
  while (m) {
    const attrs = m[1] ?? "";
    const body = (m[2] ?? "").trim();
    const line = lineAtOffset(html, m.index);
    const srcMatch = /\bsrc\s*=\s*["']([^"']+)["']/i.exec(attrs);
    const isModule = /\btype\s*=\s*["']module["']/i.test(attrs);
    if (isModule) {
      diagnostics.push(
        errDiag(
          "UI-002",
          htmlRel,
          line,
          1,
          '<script type="module">',
          "UI-002: Classic <script> is required for SafeContentFrame Aux Pane compatibility",
          'Found type="module" on <script> in index.html.',
          'Classic <script src="/app.js"></script> assembled by ui_assets.ts.',
          'Remove type="module" so ui_assets.ts serves classic IIFE /app.js.',
        ),
      );
    }
    if (!srcMatch || body.length > 0) {
      diagnostics.push(
        errDiag(
          "UI-002",
          htmlRel,
          line,
          1,
          "<script>",
          "UI-002: Inline <script> blocks are banned in index.html",
          "Found inline <script> or non-empty body.",
          'External <script src="..."> only.',
          "Move script code to an external ESM module under ui/js/.",
        ),
      );
    } else if (srcMatch[1] !== "/preload.js") {
      const targetRel = `sidecars/whatsapp-web/ui/${srcMatch[1].replace(/^\/+/, "")}`;
      if (!existsCaseExact(repoRoot, targetRel)) {
        diagnostics.push(
          errDiag(
            "UI-002",
            htmlRel,
            line,
            1,
            srcMatch[1],
            "UI-002: Every <script src> must exist on disk",
            `Missing "${targetRel}" (case-exact).`,
            `Existing file "${targetRel}".`,
            `Fix src="${srcMatch[1]}" or create "${targetRel}".`,
          ),
        );
      }
    }
    m = scriptRe.exec(html);
  }
}

function checkHtmlHandlersAndLinks(
  repoRoot: string,
  htmlRel: string,
  html: string,
  diagnostics: Diagnostic[],
): void {
  const tagRe = /<[a-zA-Z][^>]*>/g;
  for (let m = tagRe.exec(html); m; m = tagRe.exec(html)) {
    const handler = /\s(on[a-z]{2,})\s*=/i.exec(m[0]);
    if (handler) {
      diagnostics.push(
        errDiag(
          "UI-002",
          htmlRel,
          lineAtOffset(html, m.index),
          1,
          handler[1],
          "UI-002: Inline on*= attributes are banned",
          `Found "${handler[1]}=".`,
          "Event listeners bound in JS.",
          `Remove "${handler[1]}=" and bind via addEventListener.`,
        ),
      );
    }
  }
  const linkRe = /<link\b([^>]*)>/gi;
  for (let m = linkRe.exec(html); m; m = linkRe.exec(html)) {
    const href = /\bhref\s*=\s*["']([^"']+)["']/i.exec(m[1] ?? "");
    if (!href || href[1] === "/styles.css") continue;
    const targetRel = `sidecars/whatsapp-web/ui/${href[1].replace(/^\/+/, "")}`;
    if (!existsCaseExact(repoRoot, targetRel)) {
      diagnostics.push(
        errDiag(
          "UI-002",
          htmlRel,
          lineAtOffset(html, m.index),
          1,
          href[1],
          "UI-002: Every <link href> must exist on disk",
          `Missing "${targetRel}" (case-exact).`,
          `Existing file "${targetRel}".`,
          `Fix href="${href[1]}" or create "${targetRel}".`,
        ),
      );
    }
  }
}

function checkUiDomIds(
  repoRoot: string,
  html: string,
  programs: LoadedPrograms,
  diagnostics: Diagnostic[],
): void {
  const htmlIds = new Set<string>();
  const idRe = /\bid\s*=\s*["']([^"']+)["']/gi;
  for (let m = idRe.exec(html); m; m = idRe.exec(html)) htmlIds.add(m[1]);
  for (const sf of programs.uiFiles) {
    if (sf.isDeclarationFile) continue;
    const rel = toRepoRelativePosix(repoRoot, sf.fileName);
    const visit = (node: ts.Node): void => {
      if (
        ts.isCallExpression(node) &&
        node.arguments.length >= 1 &&
        ts.isStringLiteral(node.arguments[0])
      ) {
        const isById =
          ts.isIdentifier(node.expression) && node.expression.text === "byId";
        const isGetById =
          ts.isPropertyAccessExpression(node.expression) &&
          node.expression.name.text === "getElementById";
        if ((isById || isGetById) && !htmlIds.has(node.arguments[0].text)) {
          const domId = node.arguments[0].text;
          const loc = getNodeLocation(sf, node.arguments[0]);
          diagnostics.push(
            errDiag(
              "UI-002",
              rel,
              loc.line,
              loc.col,
              `#${domId}`,
              "UI-002: Literal DOM IDs must exist in index.html",
              `DOM ID "#${domId}" not found in index.html.`,
              `Element id="${domId}" in index.html.`,
              `Add id="${domId}" to index.html or fix reference.`,
            ),
          );
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }
}

export function checkIndexHtmlContract(
  repoRoot: string,
  programs: LoadedPrograms,
  diagnostics: Diagnostic[],
): void {
  const htmlRel = "sidecars/whatsapp-web/ui/index.html";
  const htmlAbs = join(repoRoot, htmlRel);
  if (!existsSync(htmlAbs)) return;
  let html: string;
  try {
    html = readFileSync(htmlAbs, "utf-8");
  } catch {
    return;
  }
  checkHtmlScripts(repoRoot, htmlRel, html, diagnostics);
  checkHtmlHandlersAndLinks(repoRoot, htmlRel, html, diagnostics);
  checkUiDomIds(repoRoot, html, programs, diagnostics);
}

function collectUiAssetsOnDisk(
  uiRootAbs: string,
  curAbs: string,
  out: string[],
): void {
  let entries: string[];
  try {
    entries = readdirSync(curAbs);
  } catch {
    return;
  }
  for (const entry of entries) {
    const full = join(curAbs, entry);
    let isDir = false;
    try {
      isDir = statSync(full).isDirectory();
    } catch {
      continue;
    }
    if (isDir) {
      collectUiAssetsOnDisk(uiRootAbs, full, out);
    } else if (
      (entry.endsWith(".html") ||
        entry.endsWith(".css") ||
        entry.endsWith(".js")) &&
      !entry.endsWith(".d.ts")
    ) {
      out.push(toPosixPath(full.slice(uiRootAbs.length + 1)));
    }
  }
}

export function checkUiAssetsPreload(
  repoRoot: string,
  diagnostics: Diagnostic[],
): void {
  const assetsRel = "sidecars/whatsapp-web/infra/ui_assets.ts";
  const assetsAbs = join(repoRoot, assetsRel);
  const uiRootAbs = join(repoRoot, "sidecars/whatsapp-web/ui");
  if (!existsSync(assetsAbs) || !existsSync(uiRootAbs)) return;
  let text: string;
  try {
    text = readFileSync(assetsAbs, "utf-8");
  } catch {
    return;
  }
  const sf = ts.createSourceFile(assetsAbs, text, ts.ScriptTarget.ESNext, true);
  const literals = new Set<string>();
  const walk = (n: ts.Node): void => {
    if (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n)) {
      literals.add(toPosixPath(n.text));
    }
    ts.forEachChild(n, walk);
  };
  walk(sf);
  const uiAssets: string[] = [];
  collectUiAssetsOnDisk(uiRootAbs, uiRootAbs, uiAssets);
  for (const asset of uiAssets.sort()) {
    const ok =
      literals.has(asset) ||
      literals.has(`ui/${asset}`) ||
      (asset !== "index.html" && literals.has(`/${asset}`));
    if (!ok) {
      diagnostics.push(
        errDiag(
          "UI-002",
          assetsRel,
          1,
          1,
          asset,
          "UI-002: ui_assets.ts must preload every UI .html/.css/.js file",
          `UI asset "${asset}" is not preloaded in ${assetsRel}.`,
          `Entry for "${asset}" in UI_STATIC_MANIFEST.`,
          `Add "${asset}" to UI_STATIC_MANIFEST in ${assetsRel}.`,
        ),
      );
    }
  }
}
