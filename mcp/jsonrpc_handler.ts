import { isPlainObject, ownProp } from "../shared/json.ts";
import { handleToolCall } from "./tool_handler.ts";
import { MCP_SERVER_INFO, MCP_TOOLS } from "./tool_schemas.ts";

function jsonRpcError(
  id: unknown,
  code: number,
  message: string,
): Record<string, unknown> {
  return { jsonrpc: "2.0", id, error: { code, message } };
}

function handleInitialize(
  id: unknown,
  params: Record<string, unknown>,
): Record<string, unknown> {
  const rawProtocol = ownProp(params, "protocolVersion");
  const protocolVersion =
    typeof rawProtocol === "string" ? rawProtocol : "2025-03-26";
  return {
    jsonrpc: "2.0",
    id,
    result: {
      protocolVersion,
      capabilities: {
        tools: { listChanged: false },
      },
      serverInfo: MCP_SERVER_INFO,
    },
  };
}

function buildNativeMediaBlock(
  toolName: unknown,
  result: Record<string, unknown>,
): Record<string, unknown> | null {
  if (toolName !== "whatsapp_get_media" || result.ok !== true) return null;
  const rawMime = ownProp(result, "mimeType");
  const base64Data = ownProp(result, "base64Data");
  if (
    typeof rawMime !== "string" ||
    typeof base64Data !== "string" ||
    base64Data.length === 0
  ) {
    return null;
  }
  const mimeType = rawMime.split(";")[0].trim().toLowerCase();
  if (mimeType.startsWith("image/")) {
    return { type: "image", data: base64Data, mimeType };
  }
  if (mimeType.startsWith("audio/")) {
    return { type: "audio", data: base64Data, mimeType };
  }
  return null;
}

async function handleToolsCall(
  id: unknown,
  params: Record<string, unknown>,
  overrideDataDir?: string,
): Promise<Record<string, unknown>> {
  const toolName = ownProp(params, "name");
  const rawToolArgs = ownProp(params, "arguments");
  if (
    rawToolArgs !== undefined &&
    rawToolArgs !== null &&
    !isPlainObject(rawToolArgs)
  ) {
    return jsonRpcError(
      id,
      -32602,
      "Invalid params: tool arguments must be a JSON object.",
    );
  }
  const toolArgs = rawToolArgs ?? {};
  const result = await handleToolCall(toolName, toolArgs, overrideDataDir);
  const content: Record<string, unknown>[] = [
    { type: "text", text: JSON.stringify(result, null, 2) },
  ];
  const mediaBlock = buildNativeMediaBlock(toolName, result);
  if (mediaBlock) content.push(mediaBlock);
  return {
    jsonrpc: "2.0",
    id,
    result: {
      content,
      isError: result.ok === false,
    },
  };
}

export async function handleJsonRpcMessage(
  msg: unknown,
  overrideDataDir?: string,
): Promise<Record<string, unknown> | null> {
  if (Array.isArray(msg)) {
    return jsonRpcError(
      null,
      -32600,
      "Invalid Request: JSON-RPC batch arrays are not supported.",
    );
  }
  if (!isPlainObject(msg)) {
    return jsonRpcError(null, -32600, "Invalid Request.");
  }
  const id = ownProp(msg, "id");
  const method = ownProp(msg, "method");
  const rawParams = ownProp(msg, "params");

  // Notifications have no id and require no response
  if (id === undefined || id === null) {
    return null;
  }
  if (typeof method !== "string" || !method) {
    return jsonRpcError(id, -32600, "Invalid Request: missing method.");
  }

  const params = isPlainObject(rawParams) ? rawParams : {};
  if (method === "initialize") {
    return handleInitialize(id, params);
  }
  if (method === "ping") {
    return { jsonrpc: "2.0", id, result: {} };
  }
  if (method === "tools/list") {
    return { jsonrpc: "2.0", id, result: { tools: MCP_TOOLS } };
  }
  if (method === "tools/call") {
    return handleToolsCall(id, params, overrideDataDir);
  }
  return jsonRpcError(id, -32601, `Method not found: ${method}`);
}
