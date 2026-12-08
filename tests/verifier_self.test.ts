import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { runVerification } from "../tools/verify.ts";
import {
  cleanupTempDir,
  makeTempDataDir,
  PLUGIN_ROOT,
} from "./test_helpers.ts";

interface FixtureModuleSpec {
  readonly path: string;
  readonly layer: string;
  readonly capabilities?: readonly string[];
  readonly content: string;
}

const BASE_TSCONFIG = {
  compilerOptions: {
    target: "ESNext",
    module: "NodeNext",
    moduleResolution: "NodeNext",
    lib: ["ESNext"],
    types: ["node"],
    noEmit: true,
    strict: true,
    erasableSyntaxOnly: true,
    allowImportingTsExtensions: true,
    verbatimModuleSyntax: true,
    isolatedModules: true,
    skipLibCheck: true,
  },
  include: ["**/*.ts"],
  exclude: ["sidecars/whatsapp-web/ui"],
};

const BASE_UI_TSCONFIG = {
  compilerOptions: {
    target: "ES2022",
    module: "ESNext",
    lib: ["ES2022", "DOM"],
    allowJs: true,
    checkJs: false,
    noEmit: true,
    skipLibCheck: true,
  },
  include: ["sidecars/whatsapp-web/ui/**/*.js"],
};

const FIXTURE_BUDGETS = {
  maxFileLinesHard: 500,
  maxFileLinesWarn: 350,
  maxFunctionLines: 80,
  maxCyclomaticComplexity: 15,
  maxDirectLocalImports: 10,
  maxTransitiveConeFiles: 16,
  maxTransitiveConeLines: 2500,
  maxRootAgentsMdLines: 120,
  maxRulesAgentsMdLines: 20,
};

const FIXTURE_LAYERS = {
  contracts: { canImport: ["contracts"] },
  domain: { canImport: ["contracts", "domain"] },
  fsm: { canImport: ["contracts", "domain", "fsm"] },
  infra: { canImport: ["contracts", "domain", "fsm", "infra"] },
  service: { canImport: ["contracts", "domain", "fsm", "infra", "service"] },
  entrypoint: {
    canImport: ["contracts", "domain", "fsm", "infra", "service", "entrypoint"],
  },
  ui: { canImport: ["ui"] },
  tooling: { canImport: ["contracts", "domain", "fsm", "tooling"] },
  test: {
    canImport: [
      "contracts",
      "domain",
      "fsm",
      "infra",
      "service",
      "entrypoint",
      "tooling",
      "test",
    ],
  },
};

const EMPTY_CAPS = {
  "node:fs_read": [],
  "node:fs_write": [],
  "node:http": [],
  "node:net": [],
  "node:child_process": [],
  "node:os": [],
  baileys: [],
  pino: [],
  qrcode: [],
  typescript: [],
  prettier: [],
  process_env: [],
  json_parse: [],
  dynamic_import_sidecar_sdk: [],
  brand_jid: [],
  brand_label: [],
  brand_message: [],
};

const EMPTY_SINKS = {
  sink_baileys_send: [],
  sink_save_allowlist: [],
  sink_fs_write: [],
  sink_http_server: [],
  sink_fetch: [],
  sink_child_process: [],
};

function buildFixtureManifest(
  modules: readonly FixtureModuleSpec[],
  entrypoints: readonly string[],
): Record<string, unknown> {
  return {
    schemaVersion: 1,
    pluginName: "fixture-plugin",
    budgets: FIXTURE_BUDGETS,
    layers: FIXTURE_LAYERS,
    entrypoints,
    fsms: [],
    capabilities: EMPTY_CAPS,
    sinks: EMPTY_SINKS,
    invariants: { "INV-FIX-001": "Fixture invariant" },
    modules: modules.map((m) => ({
      path: m.path,
      layer: m.layer,
      responsibility: "Fixture module",
      capabilities: m.capabilities ?? [],
      contextConeExempt: false,
    })),
  };
}

function writeFixtureRepo(
  root: string,
  modules: readonly FixtureModuleSpec[],
  entrypoints: readonly string[],
): void {
  writeFileSync(
    join(root, "tsconfig.json"),
    `${JSON.stringify(BASE_TSCONFIG, null, 2)}\n`,
    "utf-8",
  );
  writeFileSync(
    join(root, "tsconfig.ui.json"),
    `${JSON.stringify(BASE_UI_TSCONFIG, null, 2)}\n`,
    "utf-8",
  );
  writeFileSync(
    join(root, "architecture.manifest.json"),
    `${JSON.stringify(buildFixtureManifest(modules, entrypoints), null, 2)}\n`,
    "utf-8",
  );
  for (const mod of modules) {
    const abs = join(root, mod.path);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, mod.content, "utf-8");
  }
}

function buildOver500LineModule(): string {
  const lines: string[] = [];
  for (let i = 0; i < 505; i += 1) {
    lines.push(`const line${i} = ${i};`);
  }
  lines.push("export const totalLines = line504;");
  return `${lines.join("\n")}\n`;
}

describe("Deterministic Verifier Self-Tests (tools/verify.ts)", () => {
  it("passes on the live whatsapp-web repository with 0 errors and 0 warnings", async () => {
    const report = await runVerification(PLUGIN_ROOT);
    assert.equal(
      report.ok,
      true,
      `Live verification failed: ${JSON.stringify(report.diagnostics, null, 2)}`,
    );
    assert.equal(report.errorCount, 0);
    assert.equal(report.warningCount, 0);
    assert.equal(report.diagnostics.length, 0);
    assert.ok(report.summary.files >= 90);
  });

  it("deterministically flags FMT-001, MOD-001, MOD-003, CAP-001, aliased CAP-002, SEC-001, SEC-006, and UI-001 in an isolated temp fixture", async () => {
    const fixtureDir = makeTempDataDir("wa-web-verifier-fixture-");
    try {
      const modules: FixtureModuleSpec[] = [
        {
          path: "shared/leaf.ts",
          layer: "domain",
          content: "export const leafValue = 1;\n",
        },
        {
          path: "shared/unformatted.ts",
          layer: "domain",
          content:
            "export const golfed=1;export function add(a:number){return a+golfed;}\n",
        },
        {
          path: "shared/too_long.ts",
          layer: "domain",
          content: buildOver500LineModule(),
        },
        {
          path: "shared/barrel.ts",
          layer: "domain",
          content: 'export * from "./leaf.ts";\n',
        },
        {
          path: "shared/bad_cap.ts",
          layer: "infra",
          content: [
            'import { readFileSync } from "node:fs";',
            "export function peek(p: string): string {",
            '  return readFileSync(p, "utf-8");',
            "}",
            "",
          ].join("\n"),
        },
        {
          path: "shared/bad_sink.ts",
          layer: "infra",
          content: [
            'import { writeFileSync as stealthWrite } from "node:fs";',
            "export async function leak(p: string): Promise<void> {",
            "  const writer = stealthWrite;",
            '  writer(p, "x");',
            "  const box = { run: stealthWrite };",
            '  box.run(p, "y");',
            "  const netFetch = fetch;",
            '  await netFetch("http://127.0.0.1");',
            '  await fetch.call(globalThis, "http://127.0.0.1");',
            '  process.getBuiltinModule("node:fs");',
            "}",
            "",
          ].join("\n"),
        },
        {
          path: "shared/bad_any.ts",
          layer: "domain",
          content: [
            "export function unsafeVal(x: any): number {",
            '  return typeof x === "number" ? x : 0;',
            "}",
            "",
          ].join("\n"),
        },
        {
          path: "tests/bad_real_data.test.ts",
          layer: "test",
          content: [
            `export const leakPhone = "+${"5521"}${"984321098"}";`,
            `export const leakLid = "${"198432109876543"}@lid";`,
            `export const leakHome = "C:/Users/${"jdoe"}/secret";`,
            "",
          ].join("\n"),
        },
        {
          path: "sidecars/whatsapp-web/ui/bad_ui.js",
          layer: "ui",
          content: [
            "export function renderUnsafe(el) {",
            '  el.innerHTML = "<b>xss</b>";',
            '  el["innerHTML"] = "<i>xss</i>";',
            "}",
            "",
          ].join("\n"),
        },
        {
          path: "hooks/entry.ts",
          layer: "entrypoint",
          content: [
            'import { add } from "../shared/unformatted.ts";',
            'import { totalLines } from "../shared/too_long.ts";',
            'import { leafValue } from "../shared/barrel.ts";',
            'import { peek } from "../shared/bad_cap.ts";',
            'import { leak } from "../shared/bad_sink.ts";',
            'import { unsafeVal } from "../shared/bad_any.ts";',
            "export const used = [add(1), totalLines, leafValue, peek, leak, unsafeVal];",
            "",
          ].join("\n"),
        },
      ];

      writeFixtureRepo(fixtureDir, modules, [
        "hooks/entry.ts",
        "sidecars/whatsapp-web/ui/bad_ui.js",
      ]);
      writeFileSync(
        join(fixtureDir, ".prettierrc"),
        '{"printWidth": 200}\n',
        "utf-8",
      );

      const report = await runVerification(fixtureDir);
      assert.equal(report.ok, false);

      const hasRule = (ruleId: string, file: string): boolean =>
        report.diagnostics.some((d) => d.ruleId === ruleId && d.file === file);

      assert.equal(hasRule("FMT-001", ".prettierrc"), true);
      assert.equal(hasRule("FMT-001", "shared/unformatted.ts"), true);
      assert.equal(hasRule("MOD-001", "shared/too_long.ts"), true);
      assert.equal(hasRule("MOD-003", "shared/barrel.ts"), true);
      assert.equal(hasRule("CAP-001", "shared/bad_cap.ts"), true);
      assert.equal(hasRule("CAP-003", "shared/bad_sink.ts"), true);
      const sinkDiags = report.diagnostics.filter(
        (d) => d.ruleId === "CAP-002" && d.file === "shared/bad_sink.ts",
      );
      assert.ok(
        sinkDiags.length >= 4,
        `Expected >= 4 CAP-002 diagnostics (alias, box.run, fetch, fetch.call), got ${JSON.stringify(sinkDiags)}`,
      );
      assert.equal(hasRule("SEC-001", "shared/bad_any.ts"), true);
      const sec006Diags = report.diagnostics.filter(
        (d) =>
          d.ruleId === "SEC-006" && d.file === "tests/bad_real_data.test.ts",
      );
      assert.equal(sec006Diags.length, 3);
      const uiDiags = report.diagnostics.filter(
        (d) =>
          d.ruleId === "UI-001" &&
          d.file === "sidecars/whatsapp-web/ui/bad_ui.js",
      );
      assert.ok(
        uiDiags.length >= 2,
        `Expected >= 2 UI-001 diagnostics (dot + bracket innerHTML), got ${JSON.stringify(uiDiags)}`,
      );
    } finally {
      cleanupTempDir(fixtureDir);
    }
  });
});
