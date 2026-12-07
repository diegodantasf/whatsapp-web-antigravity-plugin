import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { realpathSafe } from "../shared/fs_read.ts";
import { parseJsonUnknown } from "../shared/json.ts";
import { errorMessage, type GuardDecision } from "../shared/types.ts";
import { evaluatePreToolUse } from "./pre_tool_evaluator.ts";

const MAX_STDIN_BYTES = 512 * 1024;

function writeDecision(decision: GuardDecision): void {
  process.stdout.write(`${JSON.stringify(decision)}\n`);
}

async function readBoundedStdin(): Promise<
  { ok: true; text: string } | { ok: false }
> {
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  for await (const chunk of process.stdin) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    totalBytes += buf.length;
    if (totalBytes > MAX_STDIN_BYTES) {
      return { ok: false };
    }
    chunks.push(buf);
  }
  return { ok: true, text: Buffer.concat(chunks).toString("utf-8") };
}

async function runCli(): Promise<void> {
  try {
    const stdinResult = await readBoundedStdin();
    if (!stdinResult.ok) {
      writeDecision({
        decision: "deny",
        reason:
          "PreToolUse guard rejected oversized stdin payload (fail-closed).",
      });
      return;
    }

    const parsed = parseJsonUnknown(stdinResult.text);
    if (!parsed.ok) {
      writeDecision({
        decision: "deny",
        reason: `PreToolUse guard failed to parse stdin JSON (${parsed.error}); failing closed.`,
      });
      return;
    }

    writeDecision(evaluatePreToolUse(parsed.value));
  } catch (err) {
    writeDecision({
      decision: "deny",
      reason: `PreToolUse guard encountered an unexpected error (${errorMessage(err)}); failing closed.`,
    });
  }
}

function isDirectEntrypoint(): boolean {
  if (!process.argv[1]) {
    return false;
  }
  const resolvedArg = realpathSafe(resolve(process.argv[1]));
  return (
    pathToFileURL(resolvedArg).href.toLowerCase() ===
    import.meta.url.toLowerCase()
  );
}

if (isDirectEntrypoint()) {
  void runCli();
}
