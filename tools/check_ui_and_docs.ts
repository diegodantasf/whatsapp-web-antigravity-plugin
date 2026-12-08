import ts from "typescript";
import { errDiag, type Diagnostic } from "./diagnostics.ts";
import { toRepoRelativePosix } from "./fs_paths.ts";
import type { ArchitectureManifest } from "./manifest_parse.ts";
import type { LoadedPrograms } from "./ast_program.ts";
import { getNodeLocation } from "./symbol_trace.ts";
import {
  checkIndexHtmlContract,
  checkUiAssetsPreload,
} from "./check_ui_html.ts";
import { checkDocsDrift } from "./check_docs.ts";

const BANNED_UI_PROPS = new Set(["innerHTML", "outerHTML", "srcdoc"]);
const BANNED_UI_HTML_METHODS = new Set([
  "insertAdjacentHTML",
  "parseFromString",
  "createContextualFragment",
]);
const BANNED_MODAL_DIALOGS = new Set(["confirm", "alert", "prompt"]);
const BANNED_BRACKET_SINKS = new Set([
  "innerHTML",
  "outerHTML",
  "srcdoc",
  "insertAdjacentHTML",
  "write",
  "writeln",
  "parseFromString",
  "createContextualFragment",
  "confirm",
  "alert",
  "prompt",
]);
const TIMER_FNS = new Set(["setTimeout", "setInterval"]);
const JAVASCRIPT_URI_RE = /^\s*javascript\s*:/i;

function isStringLike(node: ts.Expression): boolean {
  return (
    ts.isStringLiteral(node) ||
    ts.isNoSubstitutionTemplateLiteral(node) ||
    ts.isTemplateExpression(node)
  );
}

function getLiteralKey(node: ts.Expression): string | null {
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
    return node.text;
  }
  return null;
}

function uiXssErr(
  sf: ts.SourceFile,
  rel: string,
  node: ts.Node,
  sym: string,
  obs: string,
  fix: string,
): Diagnostic {
  const loc = getNodeLocation(sf, node);
  return errDiag(
    "UI-001",
    rel,
    loc.line,
    loc.col,
    sym,
    "UI-001: Browser UI DOM XSS sinks are banned",
    obs,
    "Safe DOM builders (createElement, textContent, replaceChildren).",
    fix,
  );
}

function checkUiPropCallXss(
  sf: ts.SourceFile,
  relPath: string,
  call: ts.CallExpression,
  expr: ts.PropertyAccessExpression,
  diagnostics: Diagnostic[],
): void {
  const prop = expr.name.text;
  const obj = ts.isIdentifier(expr.expression) ? expr.expression.text : "";
  if (BANNED_UI_HTML_METHODS.has(prop)) {
    diagnostics.push(
      uiXssErr(
        sf,
        relPath,
        call,
        prop,
        `Found ${prop}(...) DOM parsing sink.`,
        "Use el()/textNode()/replaceContent() from ./dom.js.",
      ),
    );
  } else if (BANNED_MODAL_DIALOGS.has(prop)) {
    diagnostics.push(
      uiXssErr(
        sf,
        relPath,
        call,
        `${obj ? `${obj}.` : ""}${prop}`,
        `Found ${prop}(...) native modal dialog (silently blocked in SafeContentFrame).`,
        "Use an inline HTML confirmation UI instead of window.confirm/alert/prompt.",
      ),
    );
  } else if (obj === "document" && (prop === "write" || prop === "writeln")) {
    diagnostics.push(
      uiXssErr(
        sf,
        relPath,
        call,
        `document.${prop}`,
        `Found document.${prop}(...).`,
        "Use createElement and textContent.",
      ),
    );
  } else if (
    prop === "setAttribute" &&
    call.arguments.length >= 1 &&
    ts.isStringLiteral(call.arguments[0]) &&
    /^on[a-z]+$/i.test(call.arguments[0].text)
  ) {
    diagnostics.push(
      uiXssErr(
        sf,
        relPath,
        call,
        call.arguments[0].text,
        `Found setAttribute("${call.arguments[0].text}", ...).`,
        'Use addEventListener instead of setAttribute("on...").',
      ),
    );
  } else if (
    TIMER_FNS.has(prop) &&
    call.arguments.length >= 1 &&
    isStringLike(call.arguments[0])
  ) {
    diagnostics.push(
      uiXssErr(
        sf,
        relPath,
        call,
        prop,
        `Found ${prop}(string, ...).`,
        `Pass a function callback to ${prop}.`,
      ),
    );
  }
}

function checkUiCallXss(
  sf: ts.SourceFile,
  relPath: string,
  call: ts.CallExpression,
  diagnostics: Diagnostic[],
): void {
  if (ts.isPropertyAccessExpression(call.expression)) {
    checkUiPropCallXss(sf, relPath, call, call.expression, diagnostics);
    return;
  }
  if (ts.isElementAccessExpression(call.expression)) {
    const key = getLiteralKey(call.expression.argumentExpression);
    if (
      key &&
      TIMER_FNS.has(key) &&
      call.arguments.length >= 1 &&
      isStringLike(call.arguments[0])
    ) {
      diagnostics.push(
        uiXssErr(
          sf,
          relPath,
          call,
          key,
          `Found bracketed ${key}(string, ...).`,
          `Pass a function callback to ${key}.`,
        ),
      );
    }
    return;
  }
  if (!ts.isIdentifier(call.expression)) return;
  const name = call.expression.text;
  if (name === "eval" || name === "Function") {
    diagnostics.push(
      uiXssErr(
        sf,
        relPath,
        call,
        name,
        `Found ${name}(...) in browser UI.`,
        `Remove ${name} from ${relPath}.`,
      ),
    );
  } else if (BANNED_MODAL_DIALOGS.has(name)) {
    diagnostics.push(
      uiXssErr(
        sf,
        relPath,
        call,
        name,
        `Found ${name}(...) native modal dialog (silently blocked in SafeContentFrame).`,
        "Use an inline HTML confirmation UI instead of confirm/alert/prompt.",
      ),
    );
  } else if (
    TIMER_FNS.has(name) &&
    call.arguments.length >= 1 &&
    isStringLike(call.arguments[0])
  ) {
    diagnostics.push(
      uiXssErr(
        sf,
        relPath,
        call,
        name,
        `Found ${name}(string, ...).`,
        `Pass a function callback to ${name}.`,
      ),
    );
  }
}

function checkUiNodeXss(
  sf: ts.SourceFile,
  rel: string,
  node: ts.Node,
  diagnostics: Diagnostic[],
): void {
  if (
    ts.isPropertyAccessExpression(node) &&
    BANNED_UI_PROPS.has(node.name.text)
  ) {
    diagnostics.push(
      uiXssErr(
        sf,
        rel,
        node,
        node.name.text,
        `Found ".${node.name.text}" access.`,
        "Use el()/textNode()/replaceContent() from ./dom.js.",
      ),
    );
  } else if (ts.isElementAccessExpression(node)) {
    const key = getLiteralKey(node.argumentExpression);
    if (key && BANNED_BRACKET_SINKS.has(key)) {
      diagnostics.push(
        uiXssErr(
          sf,
          rel,
          node,
          key,
          `Found bracket-notation DOM sink ["${key}"].`,
          "Use el()/textNode()/replaceContent() from ./dom.js.",
        ),
      );
    }
  } else if (ts.isCallExpression(node)) {
    checkUiCallXss(sf, rel, node, diagnostics);
  } else if (
    ts.isNewExpression(node) &&
    ts.isIdentifier(node.expression) &&
    node.expression.text === "Function"
  ) {
    diagnostics.push(
      uiXssErr(
        sf,
        rel,
        node,
        "new Function",
        "Found new Function(...) in UI.",
        `Remove new Function from ${rel}.`,
      ),
    );
  } else if (
    (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) &&
    JAVASCRIPT_URI_RE.test(node.text)
  ) {
    diagnostics.push(
      uiXssErr(
        sf,
        rel,
        node,
        "javascript:",
        "Found javascript: URI literal.",
        "Remove javascript: URI and bind an event listener.",
      ),
    );
  }
}

function checkUiXssSinks(
  repoRoot: string,
  programs: LoadedPrograms,
  diagnostics: Diagnostic[],
): void {
  for (const sf of programs.uiFiles) {
    if (sf.isDeclarationFile) continue;
    const rel = toRepoRelativePosix(repoRoot, sf.fileName);
    const visit = (node: ts.Node): void => {
      checkUiNodeXss(sf, rel, node, diagnostics);
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }
}

export function checkUiAndDocs(
  repoRoot: string,
  manifest: ArchitectureManifest,
  programs: LoadedPrograms,
): Diagnostic[] {
  const diagnostics: Diagnostic[] = [];
  checkUiXssSinks(repoRoot, programs, diagnostics);
  checkIndexHtmlContract(repoRoot, programs, diagnostics);
  checkUiAssetsPreload(repoRoot, diagnostics);
  checkDocsDrift(repoRoot, manifest, programs, diagnostics);
  return diagnostics;
}
