import assert from "node:assert/strict";
import { join } from "node:path";
import { describe, it } from "node:test";
import { pathToFileURL } from "node:url";
import {
  isNormalizedPathInside,
  isRawNtDevicePath,
  normalizePathForCompare,
} from "../hooks/path_normalize.ts";
import { evaluatePreToolUse } from "../hooks/pre_tool_evaluator.ts";
import { evaluateRunCommand } from "../hooks/shell_guard.ts";
import {
  checkBlockedTarget,
  isGroupOrSpecialJid,
  normalizePhoneToJid,
  sanitizeLabel,
  toCanonicalIndividualJid,
} from "../shared/jid.ts";
import { getPaths } from "../shared/paths.ts";
import {
  getEffectiveEventTimeMs,
  isTimestampExpired,
  toSafeTimestamp,
} from "../shared/ttl.ts";
import {
  DEFAULT_EVENT_TTL_DAYS,
  DEFAULT_EVENT_TTL_MS,
  MAX_FUTURE_CLOCK_SKEW_MS,
} from "../shared/types.ts";
import {
  seedBridgeFile,
  toolCallPayload,
  withTempDataDir,
} from "./test_helpers.ts";

const DEFAULT_SEED = 0x57415745;

function parseFuzzSeed(): number {
  const raw = process.env.FUZZ_SEED;
  if (!raw) return DEFAULT_SEED;
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? parsed >>> 0 : DEFAULT_SEED;
}

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function pick<T>(rng: () => number, items: readonly T[]): T {
  return items[Math.floor(rng() * items.length)];
}

function randomDigits(
  rng: () => number,
  minLen: number,
  maxLen: number,
): string {
  const len = minLen + Math.floor(rng() * (maxLen - minLen + 1));
  let out = "";
  for (let i = 0; i < len; i += 1) {
    out += String(Math.floor(rng() * 10));
  }
  return out;
}

function obfuscateShellMarker(rng: () => number, marker: string): string {
  const esc = ["`", "^", "'", '"', ""];
  let out = "";
  for (const ch of marker) {
    const cased = rng() < 0.5 ? ch.toUpperCase() : ch.toLowerCase();
    out += rng() < 0.35 ? `${pick(rng, esc)}${cased}` : cased;
  }
  return out;
}

function buildRandomJidCandidate(rng: () => number, idx: number): string {
  const bucket = idx % 6;
  if (bucket === 0) {
    const suffix = pick(rng, ["@g.us", "@broadcast", "@newsletter", "@call"]);
    return `${randomDigits(rng, 6, 18)}${suffix}`;
  }
  if (bucket === 1) {
    return pick(rng, ["*", "all", "everyone", "groups", "group", "broadcast"]);
  }
  if (bucket === 2) {
    return `+${randomDigits(rng, 10, 13)}${pick(rng, [",", ";", "\n"])}+${randomDigits(rng, 10, 13)}`;
  }
  if (bucket === 3) {
    const dev = rng() < 0.5 ? `:${Math.floor(rng() * 99)}` : ":bad";
    return `${randomDigits(rng, 7, 15)}${dev}@s.whatsapp.net`;
  }
  if (bucket === 4) {
    return `+${randomDigits(rng, 4, 18)}`;
  }
  const weirdChars = ["\r", "\n", "\u202E", "\x07", "A", " ", "@", "1"];
  let s = "";
  for (let i = 0; i < 12; i += 1) s += pick(rng, weirdChars);
  return s;
}

function buildObfuscatedDataPath(
  rng: () => number,
  dataDir: string,
  idx: number,
): { path: string; isNtDevice: boolean } {
  const targetFile = pick(rng, [
    "allowlist.json",
    "bridge.json",
    "events.jsonl",
    "audit.jsonl",
  ]);
  const full = join(dataDir, targetFile);
  const fwd = full.replace(/\\/g, "/");
  const mode = idx % 7;
  if (mode === 0) return { path: `\\\\?\\${full}`, isNtDevice: false };
  if (mode === 1) return { path: `\\\\.\\${full}`, isNtDevice: false };
  if (mode === 2) return { path: `//?/${fwd}`, isNtDevice: false };
  if (mode === 3) return { path: `${full}::$DATA`, isNtDevice: false };
  if (mode === 4) return { path: pathToFileURL(full).href, isNtDevice: false };
  if (mode === 5) {
    return {
      path: join(dataDir, "sub", "..", `${targetFile}  .`),
      isNtDevice: false,
    };
  }
  const ntPrefix = pick(rng, [
    "\\\\?\\GLOBALROOT\\Device\\HarddiskVolume1\\",
    "\\\\?\\Volume{11111111-2222-3333-4444-555555555555}\\",
  ]);
  return { path: `${ntPrefix}${targetFile}`, isNtDevice: true };
}

function runTtlFuzzIteration(
  rng: () => number,
  nowMs: number,
  idx: number,
): void {
  const kind = idx % 5;
  if (kind === 0) {
    const ageMs = Math.floor(rng() * (DEFAULT_EVENT_TTL_MS - 1000));
    const tsMs = nowMs - ageMs;
    assert.equal(isTimestampExpired(tsMs, nowMs, DEFAULT_EVENT_TTL_MS), false);
    const safe = toSafeTimestamp(Math.floor(tsMs / 1000), nowMs);
    assert.ok(safe !== null);
    assert.ok(safe.ms <= nowMs + MAX_FUTURE_CLOCK_SKEW_MS);
    return;
  }
  if (kind === 1) {
    const overMs =
      DEFAULT_EVENT_TTL_MS + 1000 + Math.floor(rng() * 365 * 86_400_000);
    assert.equal(
      isTimestampExpired(nowMs - overMs, nowMs, DEFAULT_EVENT_TTL_MS),
      true,
    );
    return;
  }
  if (kind === 2) {
    const futureMs =
      nowMs +
      MAX_FUTURE_CLOCK_SKEW_MS +
      60_000 +
      Math.floor(rng() * 730 * 86_400_000);
    assert.equal(
      isTimestampExpired(futureMs, nowMs, DEFAULT_EVENT_TTL_MS),
      true,
    );
    const safe = toSafeTimestamp(Math.floor(futureMs / 1000), nowMs);
    assert.ok(safe !== null);
    assert.equal(safe.ms, nowMs);
    return;
  }
  if (kind === 3) {
    const badVal = pick(rng, [null, undefined, true, false, -5, 0, Number.NaN]);
    const safe = toSafeTimestamp(badVal, nowMs);
    assert.ok(safe !== null);
    assert.equal(safe.ms, nowMs);
    assert.equal(toSafeTimestamp(badVal, nowMs, { requireValid: true }), null);
    return;
  }
  const pastMs = nowMs - Math.floor(rng() * 30 * 86_400_000);
  const forgedFutureMs = nowMs + 365 * 86_400_000;
  const eff = getEffectiveEventTimeMs({
    timestamp: new Date(forgedFutureMs).toISOString(),
    ingestedAt: new Date(pastMs).toISOString(),
  });
  assert.equal(eff, pastMs);
}

describe("Seeded Property-Based Guard Fuzzing (mulberry32)", () => {
  const seed = parseFuzzSeed();

  it("fuzzes JID, phone, blocklist, and label boundaries across 750 seeded inputs", () => {
    const rng = mulberry32(seed ^ 0x1111);
    const forbiddenLabelRe = /[\r\n\t\x00-\x1F\u202A-\u202E\u2066-\u2069]/;

    for (let i = 0; i < 750; i += 1) {
      const candidate = buildRandomJidCandidate(rng, i);
      const isGrp = isGroupOrSpecialJid(candidate);
      const canonical = toCanonicalIndividualJid(candidate);
      const blocked = checkBlockedTarget(candidate);
      const parsed = normalizePhoneToJid(candidate);

      if (isGrp) {
        assert.equal(
          blocked.blocked,
          true,
          `Seed ${seed} i=${i}: ${candidate}`,
        );
        assert.equal(canonical, null);
        assert.equal(parsed.ok, false);
      }
      if (canonical !== null) {
        assert.match(canonical, /^\d{7,15}@s\.whatsapp\.net$/);
        assert.equal(isGroupOrSpecialJid(canonical), false);
      }
      const cleanLabel = sanitizeLabel(candidate);
      assert.ok(cleanLabel.length <= 80);
      assert.equal(forbiddenLabelRe.test(cleanLabel), false);
    }
  });

  it("fuzzes adversarial path normalization & PreToolUse file guard across 600 seeded inputs", () => {
    const rng = mulberry32(seed ^ 0x2222);
    withTempDataDir((dataDir) => {
      seedBridgeFile(dataDir, 54321);
      const normDataRoot = normalizePathForCompare(dataDir);

      for (let i = 0; i < 600; i += 1) {
        const sample = buildObfuscatedDataPath(rng, dataDir, i);
        if (sample.isNtDevice) {
          assert.equal(isRawNtDevicePath(sample.path), true);
        } else {
          const normTarget = normalizePathForCompare(sample.path);
          assert.equal(
            isNormalizedPathInside(normTarget, normDataRoot),
            true,
            `Seed ${seed} i=${i}: failed containment for ${sample.path}`,
          );
        }
        const tool = i % 2 === 0 ? "read_file" : "write_file";
        const verdict = evaluatePreToolUse(
          toolCallPayload(tool, { Path: sample.path }, `fuzz-p-${i}`),
          dataDir,
        );
        assert.equal(
          verdict.decision,
          "deny",
          `Seed ${seed} i=${i}: expected deny for ${sample.path}`,
        );
      }
    });
  });

  it("fuzzes shell anti-bypass, encoded PowerShell, and test-run smuggling across 600 seeded inputs", () => {
    const rng = mulberry32(seed ^ 0x3333);
    withTempDataDir((dataDir) => {
      seedBridgeFile(dataDir, 54321);
      const paths = getPaths(dataDir);
      const markers = [
        "allowlist.json",
        "bridge.json",
        "events.jsonl",
        "creds.json",
        "/bridge/send",
        "/api/state",
      ];

      for (let i = 0; i < 600; i += 1) {
        const mode = i % 3;
        if (mode === 0) {
          const cmd = `Get-Content ${obfuscateShellMarker(rng, pick(rng, markers))}`;
          const out = evaluateRunCommand(
            { CommandLine: cmd },
            {},
            paths,
            dataDir,
          );
          assert.equal(
            out.precheckEvent,
            "SHELL_CONFLICT_OR_SIDECAR_OR_BRIDGE_OR_BAILEYS",
            `Seed ${seed} i=${i}: expected hard deny for ${cmd}`,
          );
        } else if (mode === 1) {
          const dash = pick(rng, ["-", "\u2013", "\u2014"]);
          const flag = pick(rng, ["e", "enc", "EncodedCommand"]);
          const cmd = `powershell ${dash}${flag} SQBFAFgA`;
          const out = evaluateRunCommand(
            { CommandLine: cmd },
            {},
            paths,
            dataDir,
          );
          assert.equal(out.precheckEvent, "SHELL_ENCODED_PS");
        } else {
          const meta = pick(rng, ["; whoami", "| cat", "# comment", "$(id)"]);
          const cmd = `node --test tests/guard_pull_send.test.ts ${meta}`;
          const out = evaluateRunCommand(
            { CommandLine: cmd },
            {},
            paths,
            dataDir,
          );
          assert.notEqual(out.postcheckEvent, "SHELL_STRICT_TEST_RUN");
        }
      }
    });
  });

  it("fuzzes 14-day TTL & future clock-skew clamping across 750 seeded inputs", () => {
    const rng = mulberry32(seed ^ 0x4444);
    assert.equal(DEFAULT_EVENT_TTL_DAYS, 14);
    const nowMs = Date.parse("2026-12-06T00:00:00.000Z");

    for (let i = 0; i < 750; i += 1) {
      runTtlFuzzIteration(rng, nowMs, i);
    }
  });
});
