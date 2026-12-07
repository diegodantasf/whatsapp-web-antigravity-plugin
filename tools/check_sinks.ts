import ts from "typescript";
import { errDiag, type Diagnostic } from "./diagnostics.ts";
import { toPosixPath, toRepoRelativePosix } from "./fs_paths.ts";
import type { ArchitectureManifest } from "./manifest_parse.ts";
import {
  getNodeLocation,
  resolveCallTarget,
  unwrapAliasedSymbol,
  unwrapExpr,
  type ResolvedCallTarget,
} from "./symbol_trace.ts";
import { checkDynamicNode, checkShellOption } from "./check_dynamic.ts";

const FS_WRITE_SINKS = new Set([
  "writeFileSync",
  "renameSync",
  "rmSync",
  "unlinkSync",
  "mkdirSync",
  "mkdtempSync",
  "appendFileSync",
  "copyFileSync",
  "chmodSync",
  "chownSync",
  "truncateSync",
  "rmdirSync",
  "openSync",
  "createWriteStream",
  "writeFile",
  "rename",
  "rm",
  "unlink",
  "mkdir",
  "mkdtemp",
  "appendFile",
  "copyFile",
  "chmod",
  "open",
]);
const CHILD_PROCESS_SINKS = new Set([
  "spawn",
  "spawnSync",
  "exec",
  "execSync",
  "execFile",
  "execFileSync",
  "fork",
]);

function getDeclPaths(symbol: ts.Symbol | undefined): string[] {
  return (symbol?.getDeclarations() ?? []).map((d) =>
    toPosixPath(d.getSourceFile().fileName),
  );
}

function isBaileysReceiver(
  checker: ts.TypeChecker,
  type: ts.Type | undefined,
): boolean {
  if (!type) return false;
  const sym = unwrapAliasedSymbol(
    checker,
    type.getSymbol() ?? type.aliasSymbol,
  );
  if (getDeclPaths(sym).some((p) => p.includes("/node_modules/baileys/"))) {
    return true;
  }
  const text = checker.typeToString(type);
  return text.includes("WASocket") && !text.includes("WhatsAppSocketPort");
}

function matchPath(paths: readonly string[], fragment: string): boolean {
  return paths.some((p) => p.includes(fragment));
}

function classifyNodeSink(
  name: string,
  paths: readonly string[],
): string | null {
  if (FS_WRITE_SINKS.has(name) && matchPath(paths, "/@types/node/fs")) {
    return "sink_fs_write";
  }
  if (name === "createServer" && matchPath(paths, "/@types/node/http")) {
    return "sink_http_server";
  }
  if (
    name === "fetch" &&
    (matchPath(paths, "/@types/node/") || matchPath(paths, "/typescript/lib/"))
  ) {
    return "sink_fetch";
  }
  if (
    CHILD_PROCESS_SINKS.has(name) &&
    matchPath(paths, "/@types/node/child_process")
  ) {
    return "sink_child_process";
  }
  return null;
}

function classifySink(
  repoRoot: string,
  checker: ts.TypeChecker,
  target: ResolvedCallTarget,
): string | null {
  const name = target.propertyName ?? target.symbol?.getName();
  if (!name) return null;
  const paths = getDeclPaths(target.symbol);
  if (name === "sendMessage") {
    const isBaileys =
      matchPath(paths, "/node_modules/baileys/") ||
      isBaileysReceiver(checker, target.receiverType);
    return isBaileys ? "sink_baileys_send" : null;
  }
  if (name === "saveAllowlist") {
    const isWriter = paths.some(
      (p) => toRepoRelativePosix(repoRoot, p) === "shared/allowlist_write.ts",
    );
    return isWriter ? "sink_save_allowlist" : null;
  }
  return classifyNodeSink(name, paths);
}

function isReflectApplyCall(call: ts.CallExpression): boolean {
  const expr = unwrapExpr(call.expression);
  if (
    ts.isPropertyAccessExpression(expr) &&
    ts.isIdentifier(expr.expression) &&
    expr.expression.text === "Reflect" &&
    expr.name.text === "apply"
  ) {
    return true;
  }
  return (
    ts.isElementAccessExpression(expr) &&
    ts.isIdentifier(expr.expression) &&
    expr.expression.text === "Reflect" &&
    ts.isStringLiteral(expr.argumentExpression) &&
    expr.argumentExpression.text === "apply"
  );
}

function checkResolvedSink(
  repoRoot: string,
  sf: ts.SourceFile,
  rel: string,
  isTest: boolean,
  checker: ts.TypeChecker,
  call: ts.CallExpression,
  target: ResolvedCallTarget,
  manifest: ArchitectureManifest,
  diagnostics: Diagnostic[],
): void {
  const sink = classifySink(repoRoot, checker, target);
  if (!sink) return;
  if (sink === "sink_child_process") {
    checkShellOption(sf, rel, checker, call, diagnostics);
  }
  const allow = manifest.sinks[sink] ?? [];
  if (!(isTest && sink !== "sink_baileys_send") && !allow.includes(rel)) {
    const loc = getNodeLocation(sf, call);
    const sym = target.propertyName ?? target.symbol?.getName() ?? sink;
    diagnostics.push(
      errDiag(
        "CAP-002",
        rel,
        loc.line,
        loc.col,
        sym,
        `CAP-002: Sensitive sink "${sink}" is allowlist-only`,
        `Resolved sink "${sink}" ("${sym}") called outside allowlist.`,
        `Allowed only in [${allow.join(", ") || "none"}].`,
        `Route through the designated wrapper for "${sink}".`,
      ),
    );
  }
}

export function checkSinksAndDynamic(
  repoRoot: string,
  sf: ts.SourceFile,
  rel: string,
  isTest: boolean,
  checker: ts.TypeChecker | null,
  manifest: ArchitectureManifest,
  observedCaps: Map<string, Set<string>>,
  diagnostics: Diagnostic[],
): void {
  const visit = (node: ts.Node): void => {
    checkDynamicNode(
      sf,
      rel,
      node,
      checker,
      manifest,
      observedCaps,
      diagnostics,
    );
    if (checker && ts.isCallExpression(node)) {
      const targetExpr =
        isReflectApplyCall(node) && node.arguments.length >= 1
          ? node.arguments[0]
          : node.expression;
      const target = resolveCallTarget(checker, targetExpr);
      checkResolvedSink(
        repoRoot,
        sf,
        rel,
        isTest,
        checker,
        node,
        target,
        manifest,
        diagnostics,
      );
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
}
