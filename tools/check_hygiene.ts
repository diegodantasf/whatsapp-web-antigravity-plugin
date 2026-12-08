import ts from "typescript";
import { errDiag, type Diagnostic } from "./diagnostics.ts";
import { toRepoRelativePosix } from "./fs_paths.ts";
import type { ArchitectureManifest } from "./manifest_parse.ts";
import type { LoadedPrograms } from "./ast_program.ts";
import { getNodeLocation } from "./symbol_trace.ts";
import {
  checkAmbientStub,
  checkBoundaryHygiene,
  checkBrandCast,
} from "./check_hygiene_ast.ts";

export interface HygieneCheckResult {
  readonly diagnostics: Diagnostic[];
  readonly observedCaps: Map<string, Set<string>>;
}

const SUPPRESSION_RE =
  /@ts-(?:ignore|expect-error|nocheck)\b|\b(?:verify-disable|verifier-ignore|verifier-disable|eslint-disable|biome-ignore)\b/i;
const WA_JID_RE = /\b(\d{7,15})(?::\d+)?@s\.whatsapp\.net\b/gi;
const E164_PHONE_RE = /(?:^|[^0-9A-Za-z])(\+\d{7,15})(?!\d)/g;
const WA_LID_RE = /\b(\d{7,20})@lid\b/gi;
const HOME_PATH_RE =
  /(?:[A-Za-z]:[\\/]+Users|\/(?:Users|home))[\\/]+([^\\/\s"'`<>),.;:]+)/gi;
const SYNTHETIC_PHONE_RE =
  /^(?:551199999\d{4}|551100000\d{4}|55119?88887777)$|(\d)\1{4,}|000000|1234567/;
const SYNTHETIC_LID_RE = /000000|(\d)\1{5,}|1234567/;
const ALLOWED_HOME_USERS = new Set([
  "alice",
  "bob",
  "carol",
  "user",
  "username",
  "test",
  "testuser",
  "example",
  "fake",
  "dev",
  "runner",
  "public",
  "default",
  "<user>",
]);

function pushSec006(
  sf: ts.SourceFile,
  relPath: string,
  node: ts.Node,
  symbol: string,
  observed: string,
  diagnostics: Diagnostic[],
): void {
  const loc = getNodeLocation(sf, node);
  diagnostics.push(
    errDiag(
      "SEC-006",
      relPath,
      loc.line,
      loc.col,
      symbol,
      "SEC-006: Real phone numbers, LIDs, and personal home paths are banned in source/tests",
      observed,
      "Synthetic-only fixtures (e.g. +5511999991111, 100000000001@lid, C:/Users/alice).",
      "Replace with an approved synthetic placeholder.",
    ),
  );
}

function checkSyntheticFixtures(
  sf: ts.SourceFile,
  relPath: string,
  node: ts.Node,
  diagnostics: Diagnostic[],
): void {
  if (
    !ts.isStringLiteral(node) &&
    !ts.isNoSubstitutionTemplateLiteral(node) &&
    !ts.isTemplateHead(node) &&
    !ts.isTemplateMiddle(node) &&
    !ts.isTemplateTail(node)
  ) {
    return;
  }
  const text = node.text;
  for (const m of text.matchAll(WA_JID_RE)) {
    if (!SYNTHETIC_PHONE_RE.test(m[1])) {
      pushSec006(
        sf,
        relPath,
        node,
        "non_synthetic_jid",
        `Found non-synthetic WhatsApp JID "${m[0]}".`,
        diagnostics,
      );
    }
  }
  for (const m of text.matchAll(E164_PHONE_RE)) {
    const digits = m[1].slice(1);
    if (!SYNTHETIC_PHONE_RE.test(digits)) {
      pushSec006(
        sf,
        relPath,
        node,
        "non_synthetic_phone",
        `Found non-synthetic phone literal "${m[1]}".`,
        diagnostics,
      );
    }
  }
  for (const m of text.matchAll(WA_LID_RE)) {
    if (!SYNTHETIC_LID_RE.test(m[1])) {
      pushSec006(
        sf,
        relPath,
        node,
        "non_synthetic_lid",
        `Found non-synthetic LID literal "${m[0]}".`,
        diagnostics,
      );
    }
  }
  for (const m of text.matchAll(HOME_PATH_RE)) {
    if (!ALLOWED_HOME_USERS.has(m[1].toLowerCase())) {
      pushSec006(
        sf,
        relPath,
        node,
        "personal_home_path",
        `Found non-placeholder user home path "${m[0]}".`,
        diagnostics,
      );
    }
  }
}

function scanCommentSuppressions(
  sf: ts.SourceFile,
  relPath: string,
  diagnostics: Diagnostic[],
): void {
  const scanner = ts.createScanner(
    ts.ScriptTarget.Latest,
    false,
    sf.languageVariant,
    sf.text,
  );
  let token = scanner.scan();
  while (token !== ts.SyntaxKind.EndOfFileToken) {
    if (
      token === ts.SyntaxKind.SingleLineCommentTrivia ||
      token === ts.SyntaxKind.MultiLineCommentTrivia
    ) {
      const match = SUPPRESSION_RE.exec(scanner.getTokenText());
      if (match) {
        const pos = sf.getLineAndCharacterOfPosition(scanner.getTokenPos());
        diagnostics.push(
          errDiag(
            "SEC-001",
            relPath,
            pos.line + 1,
            pos.character + 1,
            match[0],
            "SEC-001: TypeScript and verifier suppression directives are banned",
            `Found banned suppression comment "${match[0]}".`,
            "Fix underlying issue without suppression comments.",
            `Remove "${match[0]}".`,
          ),
        );
      }
    }
    token = scanner.scan();
  }
}

function unwrapParens(expr: ts.Expression): ts.Expression {
  let cur = expr;
  while (ts.isParenthesizedExpression(cur)) cur = cur.expression;
  return cur;
}

function checkEscapeHatchesAndCatches(
  sf: ts.SourceFile,
  relPath: string,
  node: ts.Node,
  manifest: ArchitectureManifest,
  observedCaps: Map<string, Set<string>>,
  diagnostics: Diagnostic[],
): void {
  if (node.kind === ts.SyntaxKind.AnyKeyword) {
    const loc = getNodeLocation(sf, node);
    diagnostics.push(
      errDiag(
        "SEC-001",
        relPath,
        loc.line,
        loc.col,
        "any",
        'SEC-001: Explicit "any" types and casts are banned',
        'Found explicit "any".',
        'Use "unknown" with narrowing or strict types.',
        'Replace "any" with "unknown" and runtime guards.',
      ),
    );
  } else if (ts.isAsExpression(node)) {
    const inner = unwrapParens(node.expression);
    if (
      ts.isAsExpression(inner) &&
      inner.type.kind === ts.SyntaxKind.UnknownKeyword
    ) {
      const loc = getNodeLocation(sf, node);
      diagnostics.push(
        errDiag(
          "SEC-001",
          relPath,
          loc.line,
          loc.col,
          "as unknown as",
          'SEC-001: Double-cast "as unknown as T" is banned',
          `Found "${node.getText(sf).slice(0, 60)}".`,
          "Validated runtime type guards.",
          "Remove double cast and narrow properly.",
        ),
      );
    }
    checkBrandCast(sf, relPath, node, manifest, observedCaps, diagnostics);
  } else if (ts.isTypeAssertionExpression(node)) {
    checkBrandCast(sf, relPath, node, manifest, observedCaps, diagnostics);
  } else if (ts.isCatchClause(node) && node.block.statements.length === 0) {
    const loc = getNodeLocation(sf, node);
    diagnostics.push(
      errDiag(
        "SEC-002",
        relPath,
        loc.line,
        loc.col,
        "catch",
        "SEC-002: Empty catch {} blocks are banned",
        "Found empty or comment-only catch block.",
        "Explicit fail-closed return, throw, or error recording.",
        "Handle error explicitly in catch block.",
      ),
    );
  }
}

function inspectFileHygiene(
  sf: ts.SourceFile,
  relPath: string,
  isTestFile: boolean,
  checker: ts.TypeChecker | null,
  manifest: ArchitectureManifest,
  observedCaps: Map<string, Set<string>>,
  diagnostics: Diagnostic[],
): void {
  scanCommentSuppressions(sf, relPath, diagnostics);
  const visit = (node: ts.Node): void => {
    checkEscapeHatchesAndCatches(
      sf,
      relPath,
      node,
      manifest,
      observedCaps,
      diagnostics,
    );
    checkBoundaryHygiene(
      sf,
      relPath,
      isTestFile,
      checker,
      node,
      manifest,
      observedCaps,
      diagnostics,
    );
    checkAmbientStub(sf, relPath, node, diagnostics);
    checkSyntheticFixtures(sf, relPath, node, diagnostics);
    ts.forEachChild(node, visit);
  };
  visit(sf);
}

export function checkHygiene(
  repoRoot: string,
  manifest: ArchitectureManifest,
  programs: LoadedPrograms,
): HygieneCheckResult {
  const diagnostics: Diagnostic[] = [];
  const observedCaps = new Map<string, Set<string>>();
  for (const sf of programs.backendFiles) {
    const rel = toRepoRelativePosix(repoRoot, sf.fileName);
    const isTest = manifest.moduleByPath.get(rel)?.layer === "test";
    inspectFileHygiene(
      sf,
      rel,
      isTest,
      programs.backendChecker,
      manifest,
      observedCaps,
      diagnostics,
    );
  }
  for (const sf of programs.uiFiles) {
    const rel = toRepoRelativePosix(repoRoot, sf.fileName);
    inspectFileHygiene(
      sf,
      rel,
      false,
      programs.uiChecker,
      manifest,
      observedCaps,
      diagnostics,
    );
  }
  return { diagnostics, observedCaps };
}
