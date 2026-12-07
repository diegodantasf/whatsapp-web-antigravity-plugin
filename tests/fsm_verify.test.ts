import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { GUARD_FSM, runGuardTransition } from "../hooks/guard_fsm.ts";
import {
  CONTACT_LIFECYCLE_FSM,
  deriveContactLifecycleState,
} from "../shared/contact_lifecycle_fsm.ts";
import { stepFsm } from "../shared/fsm_core.ts";
import {
  CONNECTION_FSM,
  toPublicConnectionStatus,
} from "../sidecars/whatsapp-web/fsm/connection_fsm.ts";
import { verifyAllFsms, verifyFsmSpec } from "../tools/verify_fsms.ts";

describe("Declarative FSM Runtime & Exhaustive BFS Verification", () => {
  it("verifies all 3 live FSM specs pass exhaustive BFS & invariant verification with 0 diagnostics", () => {
    const diagnostics = verifyAllFsms();
    assert.deepEqual(diagnostics, []);
  });

  it("steps CONNECTION_FSM through connect, QR, open, reconnect, logged_out, and logout wipe", () => {
    const s1 = stepFsm(CONNECTION_FSM, "disconnected", "CONNECT_REQUEST");
    assert.equal(s1.matched, true);
    assert.equal(s1.to, "connecting");
    assert.ok(s1.actions.includes("BUMP_EPOCH"));

    const s2 = stepFsm(CONNECTION_FSM, s1.to, "QR_RECEIVED");
    assert.equal(s2.to, "qr");
    assert.deepEqual(s2.actions, ["SET_QR"]);

    const s3 = stepFsm(CONNECTION_FSM, s2.to, "CONNECTION_OPEN");
    assert.equal(s3.to, "connected");
    assert.ok(s3.actions.includes("CLEAR_QR"));
    assert.ok(s3.actions.includes("PREFETCH_LIDS"));

    const s4 = stepFsm(
      CONNECTION_FSM,
      s3.to,
      "CONNECTION_CLOSE_TRANSIENT",
      "auto_reconnect_enabled",
    );
    assert.equal(s4.to, "reconnecting");
    assert.ok(s4.actions.includes("SCHEDULE_RECONNECT"));
    assert.equal(toPublicConnectionStatus(s4.to), "disconnected");

    const s5 = stepFsm(CONNECTION_FSM, s4.to, "RECONNECT_TIMER_FIRED");
    assert.equal(s5.to, "connecting");

    const loggedOut = stepFsm(
      CONNECTION_FSM,
      "connected",
      "CONNECTION_CLOSE_LOGGED_OUT",
    );
    assert.equal(loggedOut.to, "logged_out");
    assert.equal(loggedOut.actions.includes("SCHEDULE_RECONNECT"), false);

    const logStart = stepFsm(CONNECTION_FSM, "connected", "LOGOUT_REQUEST");
    assert.equal(logStart.to, "logging_out");
    assert.ok(logStart.actions.includes("DETACH_BEFORE_LOGOUT"));
    assert.equal(toPublicConnectionStatus(logStart.to), "disconnected");

    const logDone = stepFsm(CONNECTION_FSM, logStart.to, "LOGOUT_COMPLETE");
    assert.equal(logDone.to, "disconnected");
    assert.ok(logDone.actions.includes("WIPE_AUTH_AND_SESSION_STATE"));

    const noop = stepFsm(CONNECTION_FSM, "disconnected", "QR_RECEIVED");
    assert.equal(noop.matched, false);
    assert.equal(noop.rejected, false);
    assert.equal(noop.to, "disconnected");
    assert.deepEqual(noop.actions, []);
  });

  it("steps GUARD_FSM strictly fail-closed and never permits DECIDE_ALLOW from send policy check", () => {
    const c1 = runGuardTransition("START", "PAYLOAD_VALID");
    assert.equal(c1.to, "CLASSIFY_TOOL");
    const c2 = runGuardTransition(c1.to, "WA_MCP_MATCHED");
    assert.equal(c2.to, "WA_MCP_DISPATCH");
    const c3 = runGuardTransition(c2.to, "WA_TOOL_SEND");
    assert.equal(c3.to, "WA_SEND_POLICY_CHECK");
    const c4 = runGuardTransition(c3.to, "POLICY_PERMITTED");
    assert.equal(c4.to, "DECIDE_FORCE_ASK");
    assert.ok(c4.actions.includes("FORMAT_EXACT_APPROVAL"));

    const unhandled = runGuardTransition("WA_SEND_POLICY_CHECK", "SHELL_CLEAN");
    assert.equal(unhandled.matched, false);
    assert.equal(unhandled.rejected, true);
    assert.equal(unhandled.to, "DECIDE_DENY");

    const shell1 = runGuardTransition("CLASSIFY_TOOL", "SHELL_TOOL_MATCHED");
    const shell2 = runGuardTransition(shell1.to, "SHELL_PRECHECK_CLEAN");
    const shell3 = runGuardTransition(shell2.to, "SHELL_STRICT_TEST_RUN");
    assert.equal(shell3.to, "DECIDE_ALLOW");
  });

  it("steps CONTACT_LIFECYCLE_FSM through allowlist, ingest, 14-day TTL expiry, revoke purge, and fail-closed rejection", () => {
    assert.equal(deriveContactLifecycleState(null), "UNLISTED");
    assert.equal(
      deriveContactLifecycleState({ allowPull: true, allowSend: false }, true),
      "PULL_ONLY_ACTIVE_EVENTS",
    );
    assert.equal(
      deriveContactLifecycleState({ allowPull: false, allowSend: true }, false),
      "SEND_ONLY",
    );

    const grp = stepFsm(
      CONTACT_LIFECYCLE_FSM,
      "UNLISTED",
      "TARGET_GROUP_OR_INVALID",
    );
    assert.equal(grp.to, "BLOCKED_NON_INDIVIDUAL");
    assert.deepEqual(grp.actions, ["DROP_PRE_DECRYPT"]);

    const added = stepFsm(
      CONTACT_LIFECYCLE_FSM,
      "UNLISTED",
      "UI_UPSERT_PULL_ONLY",
    );
    assert.equal(added.to, "PULL_ONLY_EMPTY");

    const ingested = stepFsm(
      CONTACT_LIFECYCLE_FSM,
      added.to,
      "INGEST_VALID_FRESH_MESSAGE",
    );
    assert.equal(ingested.to, "PULL_ONLY_ACTIVE_EVENTS");
    assert.deepEqual(ingested.actions, ["STORE_EVENT_WITH_14D_TTL"]);

    const expired = stepFsm(
      CONTACT_LIFECYCLE_FSM,
      ingested.to,
      "TTL_14D_EXPIRED",
    );
    assert.equal(expired.to, "PULL_ONLY_EMPTY");
    assert.deepEqual(expired.actions, ["COMPACT_EXPIRED_FROM_DISK_AND_MEMORY"]);

    const revoked = stepFsm(
      CONTACT_LIFECYCLE_FSM,
      "PULL_ONLY_ACTIVE_EVENTS",
      "UI_UPSERT_SEND_ONLY",
    );
    assert.equal(revoked.to, "SEND_ONLY");
    assert.ok(revoked.actions.includes("PURGE_CONTACT_EVENTS"));

    const sendOnlyIngest = stepFsm(
      CONTACT_LIFECYCLE_FSM,
      "SEND_ONLY",
      "INGEST_VALID_FRESH_MESSAGE",
    );
    assert.equal(sendOnlyIngest.matched, false);
    assert.equal(sendOnlyIngest.rejected, true);
  });

  it("rejects mutated FSM specs with broken invariants, dead states, unreachable states, duplicate edges, and missing guards", () => {
    const brokenGuardSend = {
      ...GUARD_FSM,
      transitions: GUARD_FSM.transitions.map((t) =>
        t.from === "WA_SEND_POLICY_CHECK" && t.event === "POLICY_PERMITTED"
          ? { ...t, to: "DECIDE_ALLOW" as const }
          : t,
      ),
    };
    const sendInvDiags = verifyFsmSpec(brokenGuardSend, "hooks/guard_fsm.ts");
    assert.ok(
      sendInvDiags.some(
        (d) => d.ruleId === "FSM-005" && d.symbol === "INV-GUARD-002",
      ),
      `Expected INV-GUARD-002 failure, got ${JSON.stringify(sendInvDiags)}`,
    );

    const brokenConnInv = {
      ...CONNECTION_FSM,
      transitions: [
        ...CONNECTION_FSM.transitions,
        {
          from: "disconnected" as const,
          event: "CONNECTION_OPEN" as const,
          to: "connected" as const,
          actions: ["CLEAR_QR" as const],
        },
      ],
    };
    const connInvDiags = verifyFsmSpec(
      brokenConnInv,
      "sidecars/whatsapp-web/fsm/connection_fsm.ts",
    );
    assert.ok(
      connInvDiags.some(
        (d) => d.ruleId === "FSM-005" && d.symbol === "INV-CONN-001",
      ),
    );

    const brokenRevoke = {
      ...CONTACT_LIFECYCLE_FSM,
      transitions: CONTACT_LIFECYCLE_FSM.transitions.map((t) =>
        t.from === "PULL_ONLY_ACTIVE_EVENTS" && t.event === "UI_UPSERT_NONE"
          ? { ...t, actions: ["SAVE_ALLOWLIST" as const] }
          : t,
      ),
    };
    const lifeInvDiags = verifyFsmSpec(
      brokenRevoke,
      "shared/contact_lifecycle_fsm.ts",
    );
    assert.ok(
      lifeInvDiags.some(
        (d) => d.ruleId === "FSM-005" && d.symbol === "INV-LIFE-003",
      ),
    );

    const deadStateSpec = {
      ...GUARD_FSM,
      transitions: GUARD_FSM.transitions.filter(
        (t) => t.from !== "FILE_TOOL_INSPECT",
      ),
    };
    const deadDiags = verifyFsmSpec(deadStateSpec, "hooks/guard_fsm.ts");
    assert.ok(
      deadDiags.some(
        (d) => d.ruleId === "FSM-002" && d.symbol === "FILE_TOOL_INSPECT",
      ),
    );

    const unreachableSpec = {
      ...CONNECTION_FSM,
      transitions: CONNECTION_FSM.transitions.filter((t) => t.to !== "error"),
    };
    const unreachDiags = verifyFsmSpec(
      unreachableSpec,
      "sidecars/whatsapp-web/fsm/connection_fsm.ts",
    );
    assert.ok(
      unreachDiags.some((d) => d.ruleId === "FSM-001" && d.symbol === "error"),
    );

    const dupEdgeSpec = {
      ...CONTACT_LIFECYCLE_FSM,
      transitions: [
        ...CONTACT_LIFECYCLE_FSM.transitions,
        CONTACT_LIFECYCLE_FSM.transitions[0],
      ],
    };
    const dupDiags = verifyFsmSpec(
      dupEdgeSpec,
      "shared/contact_lifecycle_fsm.ts",
    );
    assert.ok(dupDiags.some((d) => d.ruleId === "FSM-003"));

    const missingGuardSpec = {
      ...CONNECTION_FSM,
      transitions: CONNECTION_FSM.transitions.filter(
        (t) =>
          !(
            t.from === "connected" &&
            t.event === "CONNECTION_CLOSE_TRANSIENT" &&
            t.guard === "auto_reconnect_disabled"
          ),
      ),
    };
    const guardDiags = verifyFsmSpec(
      missingGuardSpec,
      "sidecars/whatsapp-web/fsm/connection_fsm.ts",
    );
    assert.ok(guardDiags.some((d) => d.ruleId === "FSM-004"));

    const unusedEventSpec = {
      ...GUARD_FSM,
      transitions: GUARD_FSM.transitions.filter(
        (t) => t.event !== "SHELL_ENCODED_PS",
      ),
    };
    const unusedEventDiags = verifyFsmSpec(
      unusedEventSpec,
      "hooks/guard_fsm.ts",
    );
    assert.ok(
      unusedEventDiags.some(
        (d) => d.ruleId === "FSM-001" && d.symbol === "SHELL_ENCODED_PS",
      ),
    );
  });
});
