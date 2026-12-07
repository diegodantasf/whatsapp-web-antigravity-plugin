import { appendAudit } from "../shared/audit_store.ts";
import { isPlainObject, ownProp } from "../shared/json.ts";
import { getPaths } from "../shared/paths.ts";
import {
  assertNever,
  type AuditRecordInput,
  type GuardDecision,
  type PluginPaths,
  type SendMessageVerdict,
} from "../shared/types.ts";
import {
  extractWhatsAppMcpCall,
  pickArg,
  READ_OR_SEARCH_FILE_TOOLS,
  WRITE_OR_MUTATE_FILE_TOOLS,
  type WhatsAppMcpCall,
} from "./arg_extract.ts";
import {
  evaluateFileTool,
  evaluateNonWhatsAppMcpCall,
} from "./file_mcp_guard.ts";
import {
  GUARD_FSM,
  runGuardTransition,
  type GuardAction,
  type GuardEvent,
  type GuardState,
} from "./guard_fsm.ts";
import { evaluateRunCommand } from "./shell_guard.ts";
import {
  evaluateWhatsAppMcpAction,
  formatSendApprovalPrompt,
} from "./whatsapp_mcp_guard.ts";

type AllowedSendVerdict = Extract<SendMessageVerdict, { allowed: true }>;
type AuditPayload = Omit<AuditRecordInput, "source" | "decision">;

interface GuardEvalContext {
  state: GuardState;
  reason?: string;
  audit?: AuditPayload;
  sendVerdict?: AllowedSendVerdict;
  overrideDataDir?: string;
}

function recordAudit(ctx: GuardEvalContext, decision: string): void {
  if (ctx.audit) {
    appendAudit(
      { source: "pre_tool_guard", ...ctx.audit, decision },
      ctx.overrideDataDir,
    );
  }
}

function executeGuardAction(ctx: GuardEvalContext, action: GuardAction): void {
  switch (action) {
    case "FORMAT_EXACT_APPROVAL":
      if (ctx.sendVerdict) {
        ctx.reason = formatSendApprovalPrompt(ctx.sendVerdict);
      }
      return;
    case "AUDIT_ALLOW":
      recordAudit(ctx, "allow");
      return;
    case "AUDIT_DENY":
      recordAudit(ctx, "deny");
      return;
    case "AUDIT_FORCE_ASK":
      recordAudit(ctx, "force_ask");
      return;
    default:
      return assertNever(action, "Unhandled GuardAction");
  }
}

function advance(ctx: GuardEvalContext, event: GuardEvent): void {
  const step = runGuardTransition(ctx.state, event);
  ctx.state = step.to;
  for (const action of step.actions) {
    executeGuardAction(ctx, action);
  }
}

function failWithAudit(
  ctx: GuardEvalContext,
  event: GuardEvent,
  action: string,
  reason: string,
  target?: string,
): void {
  ctx.reason = reason;
  ctx.audit = target ? { action, reason, target } : { action, reason };
  advance(ctx, event);
}

function stateToDecisionKind(state: GuardState): GuardDecision["decision"] {
  switch (state) {
    case "DECIDE_ALLOW":
      return "allow";
    case "DECIDE_FORCE_ASK":
      return "force_ask";
    case "DECIDE_DENY":
    case "START":
    case "CLASSIFY_TOOL":
    case "WA_MCP_DISPATCH":
    case "WA_PULL_POLICY_CHECK":
    case "WA_SEND_POLICY_CHECK":
    case "NON_WA_MCP_INSPECT":
    case "MCP_RESOURCE_INSPECT":
    case "FILE_TOOL_INSPECT":
    case "SHELL_PRECHECK":
    case "SHELL_TEST_EXEMPT_OR_MUTATE":
      return "deny";
    default:
      return assertNever(state, "Unhandled GuardState");
  }
}

function finalizeDecision(ctx: GuardEvalContext): GuardDecision {
  const decision = stateToDecisionKind(ctx.state);
  if (decision === "allow") {
    return { decision: "allow" };
  }
  const fallback =
    decision === "force_ask"
      ? "SECURITY GUARD: Explicit approval required."
      : "BLOCKED: Denied by fail-closed PreToolUse guard.";
  return { decision, reason: ctx.reason ?? fallback };
}

function runWhatsAppMcpFlow(
  ctx: GuardEvalContext,
  mcpCall: WhatsAppMcpCall,
): void {
  const outcome = evaluateWhatsAppMcpAction(mcpCall, ctx.overrideDataDir);
  if (outcome.stage === "parse_error") {
    ctx.reason = outcome.reason;
    ctx.audit = outcome.audit;
    advance(ctx, outcome.event);
    return;
  }
  advance(ctx, "WA_MCP_MATCHED");
  if (outcome.stage === "dispatch") {
    ctx.reason = outcome.reason;
    ctx.audit = outcome.audit;
    advance(ctx, outcome.dispatchEvent);
    return;
  }
  advance(ctx, outcome.dispatchEvent);
  ctx.reason = outcome.reason;
  ctx.audit = outcome.audit;
  ctx.sendVerdict = outcome.sendVerdict;
  advance(ctx, outcome.policyEvent);
}

function runShellEvaluation(
  ctx: GuardEvalContext,
  args: Record<string, unknown>,
  payload: Record<string, unknown>,
  paths: PluginPaths,
  overrideCmdText: string | null,
): void {
  advance(ctx, "SHELL_TOOL_MATCHED");
  const outcome = evaluateRunCommand(
    args,
    payload,
    paths,
    ctx.overrideDataDir,
    overrideCmdText,
  );
  if (outcome.precheckEvent !== "SHELL_PRECHECK_CLEAN") {
    failWithAudit(
      ctx,
      outcome.precheckEvent,
      "run_command",
      outcome.reason ?? "BLOCKED: Shell command denied.",
      outcome.target,
    );
    return;
  }
  advance(ctx, "SHELL_PRECHECK_CLEAN");
  if (outcome.reason) {
    failWithAudit(
      ctx,
      outcome.postcheckEvent ?? "SHELL_CLEAN",
      "run_command",
      outcome.reason,
      outcome.target,
    );
    return;
  }
  advance(ctx, outcome.postcheckEvent ?? "SHELL_CLEAN");
}

function evaluateResourceTool(
  ctx: GuardEvalContext,
  args: Record<string, unknown>,
): void {
  advance(ctx, "RESOURCE_MATCHED");
  const srvPick = pickArg(args, [
    "ServerName",
    "serverName",
    "server_name",
    "server",
  ]);
  const isWhatsApp = String(srvPick.value ?? "")
    .toLowerCase()
    .includes("whatsapp");
  if (srvPick.conflict || isWhatsApp) {
    ctx.reason =
      "BLOCKED: Direct MCP resource inspection is disabled for whatsapp-web.";
    advance(ctx, "RESOURCE_WHATSAPP_OR_CONFLICT");
    return;
  }
  advance(ctx, "RESOURCE_CLEAN");
}

function evaluateTaskInputTool(
  ctx: GuardEvalContext,
  lowerTool: string,
  args: Record<string, unknown>,
  payload: Record<string, unknown>,
  paths: PluginPaths,
): void {
  const inputPick = pickArg(args, [
    "Input",
    "input",
    "CommandLine",
    "commandLine",
  ]);
  if (inputPick.conflict) {
    advance(ctx, "SHELL_TOOL_MATCHED");
    failWithAudit(
      ctx,
      "SHELL_CONFLICT_OR_SIDECAR_OR_BRIDGE_OR_BAILEYS",
      lowerTool,
      "BLOCKED: Conflicting task input arguments (fail-closed).",
    );
    return;
  }
  if (inputPick.found && String(inputPick.value ?? "").trim()) {
    runShellEvaluation(ctx, args, payload, paths, String(inputPick.value));
    return;
  }
  advance(ctx, "UNRELATED_TOOL");
}

function dispatchClassifiedTool(
  ctx: GuardEvalContext,
  lowerTool: string,
  args: Record<string, unknown>,
  payload: Record<string, unknown>,
  paths: PluginPaths,
): void {
  const mcpCall = extractWhatsAppMcpCall(lowerTool, args);
  if (mcpCall) {
    runWhatsAppMcpFlow(ctx, mcpCall);
    return;
  }
  if (lowerTool === "call_mcp_tool" || lowerTool.startsWith("mcp_")) {
    advance(ctx, "NON_WA_MCP_MATCHED");
    const res = evaluateNonWhatsAppMcpCall(
      args,
      payload,
      paths,
      ctx.overrideDataDir,
    );
    if (res.reason) {
      failWithAudit(ctx, res.event, lowerTool, res.reason, res.target);
      return;
    }
    advance(ctx, res.event);
    return;
  }
  if (lowerTool === "list_resources" || lowerTool === "read_resource") {
    evaluateResourceTool(ctx, args);
    return;
  }
  if (
    READ_OR_SEARCH_FILE_TOOLS.has(lowerTool) ||
    WRITE_OR_MUTATE_FILE_TOOLS.has(lowerTool)
  ) {
    advance(ctx, "FILE_TOOL_MATCHED");
    const res = evaluateFileTool(lowerTool, args, payload, paths);
    if (res.reason) {
      failWithAudit(ctx, res.event, lowerTool, res.reason, res.target);
      return;
    }
    advance(ctx, res.event);
    return;
  }
  if (lowerTool === "run_command") {
    runShellEvaluation(ctx, args, payload, paths, null);
    return;
  }
  if (lowerTool === "manage_task" || lowerTool === "send_command_input") {
    evaluateTaskInputTool(ctx, lowerTool, args, payload, paths);
    return;
  }
  advance(ctx, "UNRELATED_TOOL");
}

export function evaluatePreToolUse(
  payload: unknown,
  overrideDataDir?: string,
): GuardDecision {
  const ctx: GuardEvalContext = { state: GUARD_FSM.initial, overrideDataDir };
  if (!isPlainObject(payload)) {
    ctx.reason = "PreToolUse guard received malformed payload (fail-closed).";
    advance(ctx, "PAYLOAD_INVALID");
    return finalizeDecision(ctx);
  }
  const toolCall =
    ownProp(payload, "toolCall") ?? ownProp(payload, "tool_call");
  if (!isPlainObject(toolCall)) {
    ctx.reason =
      "PreToolUse guard received malformed payload without toolCall (fail-closed).";
    advance(ctx, "PAYLOAD_INVALID");
    return finalizeDecision(ctx);
  }
  advance(ctx, "PAYLOAD_VALID");
  const lowerTool = String(ownProp(toolCall, "name") ?? "")
    .trim()
    .toLowerCase();
  const rawArgs =
    ownProp(toolCall, "args") ?? ownProp(toolCall, "arguments") ?? {};
  dispatchClassifiedTool(
    ctx,
    lowerTool,
    isPlainObject(rawArgs) ? rawArgs : {},
    payload,
    getPaths(overrideDataDir),
  );
  return finalizeDecision(ctx);
}
