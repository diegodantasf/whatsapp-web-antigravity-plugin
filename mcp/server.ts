import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { realpathSafe } from "../shared/fs_read.ts";
import { isPlainObject, ownProp, parseJsonUnknown } from "../shared/json.ts";
import { errorMessage } from "../shared/types.ts";
import { handleJsonRpcMessage } from "./jsonrpc_handler.ts";

const MAX_STDIO_LINE_BYTES = 256 * 1024;

interface FramingState {
  buffer: Buffer;
  skippingOversizedLine: boolean;
}

function writeJsonRpc(msg: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify(msg)}\n`);
}

function writeOversizedLineError(): void {
  writeJsonRpc({
    jsonrpc: "2.0",
    id: null,
    error: {
      code: -32600,
      message: "Invalid Request: JSON-RPC line exceeds size limit.",
    },
  });
}

async function processLine(lineStr: string): Promise<void> {
  const trimmed = lineStr.trim();
  if (!trimmed) {
    return;
  }
  const parsed = parseJsonUnknown(trimmed);
  if (!parsed.ok) {
    writeJsonRpc({
      jsonrpc: "2.0",
      id: null,
      error: { code: -32700, message: `Parse error: ${parsed.error}` },
    });
    return;
  }
  try {
    const response = await handleJsonRpcMessage(parsed.value);
    if (response) {
      writeJsonRpc(response);
    }
  } catch (err) {
    if (isPlainObject(parsed.value)) {
      const reqId = ownProp(parsed.value, "id");
      if (reqId !== undefined && reqId !== null) {
        writeJsonRpc({
          jsonrpc: "2.0",
          id: reqId,
          error: {
            code: -32603,
            message: `Internal error: ${errorMessage(err)}`,
          },
        });
      }
    }
  }
}

function consumePartialSlice(state: FramingState, slice: Buffer): void {
  if (state.skippingOversizedLine) {
    return;
  }
  if (state.buffer.length + slice.length > MAX_STDIO_LINE_BYTES) {
    state.skippingOversizedLine = true;
    state.buffer = Buffer.alloc(0);
    writeOversizedLineError();
  } else {
    state.buffer = Buffer.concat([state.buffer, slice]);
  }
}

function consumeChunk(
  state: FramingState,
  buf: Buffer,
  enqueueLine: (lineStr: string) => void,
): void {
  let offset = 0;
  while (offset < buf.length) {
    const nlIdx = buf.indexOf(0x0a, offset);
    if (nlIdx === -1) {
      consumePartialSlice(state, buf.subarray(offset));
      return;
    }
    const slice = buf.subarray(offset, nlIdx);
    offset = nlIdx + 1;
    if (state.skippingOversizedLine) {
      state.skippingOversizedLine = false;
      continue;
    }
    if (state.buffer.length + slice.length > MAX_STDIO_LINE_BYTES) {
      state.buffer = Buffer.alloc(0);
      writeOversizedLineError();
      continue;
    }
    const lineBuf =
      state.buffer.length > 0 ? Buffer.concat([state.buffer, slice]) : slice;
    state.buffer = Buffer.alloc(0);
    enqueueLine(lineBuf.toString("utf-8"));
  }
}

function runStdioServer(): void {
  process.stdout.on("error", () => process.exit(0));
  const state: FramingState = {
    buffer: Buffer.alloc(0),
    skippingOversizedLine: false,
  };
  let queue: Promise<void> = Promise.resolve();

  const enqueueLine = (lineStr: string): void => {
    queue = queue
      .then(() => processLine(lineStr))
      .catch((err: unknown) => {
        writeJsonRpc({
          jsonrpc: "2.0",
          id: null,
          error: {
            code: -32603,
            message: `Internal error: ${errorMessage(err)}`,
          },
        });
      });
  };

  process.stdin.on("data", (chunk: Buffer | string) => {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    consumeChunk(state, buf, enqueueLine);
  });

  process.stdin.on("end", () => {
    if (!state.skippingOversizedLine && state.buffer.length > 0) {
      const tail = state.buffer.toString("utf-8");
      state.buffer = Buffer.alloc(0);
      enqueueLine(tail);
    }
  });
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
  runStdioServer();
}
