export type DiagnosticSeverity = "error" | "warning";

export interface Diagnostic {
  readonly ruleId: string;
  readonly severity: DiagnosticSeverity;
  readonly file: string;
  readonly line: number;
  readonly col: number;
  readonly symbol: string;
  readonly invariant: string;
  readonly observed: string;
  readonly expected: string;
  readonly remediationHint: string;
}

export interface VerifySummary {
  readonly files: number;
  readonly checks: number;
  readonly errors: number;
  readonly warnings: number;
  readonly durationMs: number;
}

export interface VerifyReport {
  readonly ok: boolean;
  readonly errorCount: number;
  readonly warningCount: number;
  readonly summary: VerifySummary;
  readonly diagnostics: readonly Diagnostic[];
}

export function errDiag(
  ruleId: string,
  file: string,
  line: number,
  col: number,
  symbol: string,
  invariant: string,
  observed: string,
  expected: string,
  remediationHint: string,
): Diagnostic {
  return {
    ruleId,
    severity: "error",
    file,
    line,
    col,
    symbol,
    invariant,
    observed,
    expected,
    remediationHint,
  };
}

export function warnDiag(
  ruleId: string,
  file: string,
  line: number,
  col: number,
  symbol: string,
  invariant: string,
  observed: string,
  expected: string,
  remediationHint: string,
): Diagnostic {
  return {
    ruleId,
    severity: "warning",
    file,
    line,
    col,
    symbol,
    invariant,
    observed,
    expected,
    remediationHint,
  };
}

function compareString(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function compareDiagnostic(a: Diagnostic, b: Diagnostic): number {
  return (
    compareString(a.file, b.file) ||
    a.line - b.line ||
    a.col - b.col ||
    compareString(a.ruleId, b.ruleId) ||
    compareString(a.symbol, b.symbol) ||
    compareString(a.observed, b.observed)
  );
}

export function buildVerifyReport(
  diagnostics: readonly Diagnostic[],
  files: number,
  checks: number,
  durationMs: number,
): VerifyReport {
  const sorted = [...diagnostics].sort(compareDiagnostic);
  let errorCount = 0;
  let warningCount = 0;
  for (const item of sorted) {
    if (item.severity === "error") errorCount += 1;
    else warningCount += 1;
  }
  return {
    ok: errorCount === 0,
    errorCount,
    warningCount,
    summary: {
      files,
      checks,
      errors: errorCount,
      warnings: warningCount,
      durationMs: Math.max(0, Math.round(durationMs)),
    },
    diagnostics: sorted,
  };
}

function formatSingleDiagnostic(d: Diagnostic): string {
  const tag = d.severity === "error" ? "ERROR" : "WARN";
  const symPart = d.symbol ? ` (${d.symbol})` : "";
  return [
    `[${tag}] ${d.ruleId} ${d.file}:${d.line}:${d.col}${symPart}`,
    `  invariant: ${d.invariant}`,
    `  observed:  ${d.observed}`,
    `  expected:  ${d.expected}`,
    `  fix:       ${d.remediationHint}`,
  ].join("\n");
}

export function formatReportText(report: VerifyReport): string {
  const { files, checks, errors, warnings, durationMs } = report.summary;
  if (report.ok && warnings === 0) {
    return `PASS: ${files} files, ${checks} checks, 0 errors, 0 warnings (${durationMs}ms)`;
  }
  const header = report.ok
    ? `PASS WITH WARNINGS: ${files} files, ${checks} checks, 0 errors, ${warnings} warnings (${durationMs}ms)`
    : `FAIL: ${files} files, ${checks} checks, ${errors} errors, ${warnings} warnings (${durationMs}ms)`;
  const body = report.diagnostics.map(formatSingleDiagnostic).join("\n\n");
  return body ? `${header}\n\n${body}` : header;
}

export function formatReportJson(report: VerifyReport): string {
  return JSON.stringify(report, null, 2);
}
