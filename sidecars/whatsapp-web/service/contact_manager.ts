import { loadAllowlist } from "../../../shared/allowlist_read.ts";
import { saveAllowlist } from "../../../shared/allowlist_write.ts";
import {
  CONTACT_LIFECYCLE_FSM,
  deriveContactLifecycleState,
  type ContactLifecycleAction,
  type ContactLifecycleEvent,
} from "../../../shared/contact_lifecycle_fsm.ts";
import { stepFsm } from "../../../shared/fsm_core.ts";
import { normalizePhoneToJid, toCanonicalLidJid } from "../../../shared/jid.ts";
import {
  assertNever,
  type AllowlistPolicy,
  type AuditRecordInput,
  type CanonicalIndividualJid,
  type CanonicalLidJid,
  type LoadAllowlistResult,
} from "../../../shared/types.ts";
import type {
  OnWhatsAppResultItem,
  RecordLidMappingOptions,
} from "../contracts/socket_types.ts";
import type {
  ListAllowedContactsResult,
  RemoveContactInput,
  RemoveContactResult,
  UpsertContactInput,
  UpsertContactResult,
} from "../contracts/storage_types.ts";
import type { CanonicalWhatsAppResolution } from "../domain/phone_candidates.ts";
import {
  buildUpsertEntry,
  pickSafeContactLid,
  resolveCanonicalWhatsAppJid,
} from "./contact_upsert_helpers.ts";

export interface ContactManagerDeps {
  overrideDataDir?: string;
  nowFn: () => number;
  queryOnWhatsApp: (
    ...nums: string[]
  ) => Promise<readonly OnWhatsAppResultItem[] | undefined> | null;
  resolveLidForPn: (
    pnJid: CanonicalIndividualJid,
  ) => Promise<CanonicalLidJid | undefined>;
  getMappedLid: (pnJid: CanonicalIndividualJid) => CanonicalLidJid | undefined;
  recordLidMapping: (
    pnRaw: string,
    lidRaw: string,
    opts?: RecordLidMappingOptions,
  ) => boolean;
  refreshAllowlistCache: (force: boolean) => void;
  purgeContactEvents: (jid: string) => number;
  hasActiveEventsForContact: (jid: string) => boolean;
  getDiscoveredLabel: (jid: CanonicalIndividualJid) => string;
  recordAudit: (entry: AuditRecordInput) => boolean;
  onContactPullEnabled?: (jid: CanonicalIndividualJid) => void;
  onContactPullRevoked?: (jid: CanonicalIndividualJid) => void;
}

export interface ContactManager {
  loadSnapshot(): LoadAllowlistResult;
  listAllowedContacts(): ListAllowedContactsResult;
  upsertContact(input: UpsertContactInput): Promise<UpsertContactResult>;
  removeContact(input: RemoveContactInput): RemoveContactResult;
}

function selectUpsertEvent(
  allowPull: boolean,
  allowSend: boolean,
): ContactLifecycleEvent {
  if (allowPull && allowSend) {
    return "UI_UPSERT_PULL_AND_SEND";
  }
  if (allowPull) {
    return "UI_UPSERT_PULL_ONLY";
  }
  return allowSend ? "UI_UPSERT_SEND_ONLY" : "UI_UPSERT_NONE";
}

function executeLifecycleMutationActions(
  actions: readonly ContactLifecycleAction[],
  deps: ContactManagerDeps,
  policy: AllowlistPolicy,
  targetJid: CanonicalIndividualJid,
  safeLid: CanonicalLidJid | undefined,
): AllowlistPolicy {
  let saved: AllowlistPolicy | null = null;
  for (const action of actions) {
    switch (action) {
      case "SAVE_ALLOWLIST":
        saved = saveAllowlist(policy, deps.overrideDataDir);
        if (safeLid) {
          deps.recordLidMapping(targetJid, safeLid, {
            persistAllowlist: false,
            authoritative: true,
          });
        }
        break;
      case "REFRESH_IGNORE_CACHE":
        deps.refreshAllowlistCache(true);
        break;
      case "PURGE_CONTACT_EVENTS":
        deps.purgeContactEvents(targetJid);
        break;
      case "DROP_PRE_DECRYPT":
      case "STORE_EVENT_WITH_14D_TTL":
      case "DROP_MESSAGE":
      case "COMPACT_EXPIRED_FROM_DISK_AND_MEMORY":
      case "CLEAR_PERSISTED_LID":
      case "SERVE_PRUNED_EVENTS":
      case "REQUIRE_FORCE_ASK_APPROVAL":
        break;
      default:
        return assertNever(action, "Unhandled ContactLifecycleAction");
    }
  }
  return saved ?? saveAllowlist(policy, deps.overrideDataDir);
}

function commitUpsertSync(
  deps: ContactManagerDeps,
  input: UpsertContactInput,
  resolved: CanonicalWhatsAppResolution,
  networkLid: CanonicalLidJid | undefined,
): UpsertContactResult {
  const loaded = loadAllowlist(deps.overrideDataDir);
  if (!loaded.ok) {
    return { ok: false, error: loaded.error };
  }

  const policy = loaded.policy;
  const existingIdx = policy.contacts.findIndex((c) => c.jid === resolved.jid);
  const existing = existingIdx >= 0 ? policy.contacts[existingIdx] : undefined;
  const safeLid = pickSafeContactLid(
    policy,
    resolved.jid,
    input.lid,
    existing?.lid,
    networkLid,
    deps.getMappedLid(resolved.jid),
  );
  const entry = buildUpsertEntry(
    deps.nowFn(),
    resolved,
    existing,
    input,
    safeLid,
    deps.getDiscoveredLabel(resolved.jid),
  );

  if (existingIdx >= 0) {
    policy.contacts[existingIdx] = entry;
  } else {
    policy.contacts.push(entry);
  }

  const currentState = deriveContactLifecycleState(
    existing,
    deps.hasActiveEventsForContact(resolved.jid),
  );
  const step = stepFsm(
    CONTACT_LIFECYCLE_FSM,
    currentState,
    selectUpsertEvent(entry.allowPull, entry.allowSend),
  );
  const saved = executeLifecycleMutationActions(
    step.actions,
    deps,
    policy,
    entry.jid,
    safeLid,
  );

  if (entry.allowPull && !existing?.allowPull) {
    deps.onContactPullEnabled?.(entry.jid);
  } else if (!entry.allowPull && existing?.allowPull) {
    deps.onContactPullRevoked?.(entry.jid);
  }

  deps.recordAudit({
    source: "ui",
    action: "allowlist_upsert",
    decision: "updated",
    target: `${entry.label} (${entry.phone})`,
    allowPull: entry.allowPull,
    allowSend: entry.allowSend,
    ...(resolved.resolvedFrom ? { resolvedFrom: resolved.resolvedFrom } : {}),
  });
  return {
    ok: true,
    contact: entry,
    policy: saved,
    resolvedFrom: resolved.resolvedFrom,
    verifiedOnWhatsApp: resolved.verifiedOnWhatsApp,
  };
}

// Performs ALL async network lookups BEFORE the synchronous load->mutate->save section
// so concurrent removeContact()/upsertContact() calls can never be clobbered by a stale snapshot.
async function upsertContactImpl(
  deps: ContactManagerDeps,
  input: UpsertContactInput,
): Promise<UpsertContactResult> {
  const parsed = normalizePhoneToJid(String(input.jid || input.phone || ""));
  if (!parsed.ok) {
    stepFsm(CONTACT_LIFECYCLE_FSM, "UNLISTED", "TARGET_GROUP_OR_INVALID");
    return { ok: false, error: parsed.error };
  }
  const preCheck = loadAllowlist(deps.overrideDataDir);
  if (!preCheck.ok) {
    return { ok: false, error: preCheck.error };
  }

  const resolveCanonical = input.resolveCanonical !== false;
  const resolved = resolveCanonical
    ? await resolveCanonicalWhatsAppJid(deps.queryOnWhatsApp, parsed)
    : {
        jid: parsed.jid,
        phone: parsed.phone,
        resolvedFrom: null,
        verifiedOnWhatsApp: null,
      };
  const hasExplicitLid = toCanonicalLidJid(input.lid) !== null;
  const networkLid =
    !hasExplicitLid && resolveCanonical
      ? await deps.resolveLidForPn(resolved.jid)
      : undefined;

  return commitUpsertSync(deps, input, resolved, networkLid);
}

function removeContactImpl(
  deps: ContactManagerDeps,
  input: RemoveContactInput,
): RemoveContactResult {
  const parsed = normalizePhoneToJid(String(input.jid || input.phone || ""));
  if (!parsed.ok) {
    stepFsm(CONTACT_LIFECYCLE_FSM, "UNLISTED", "TARGET_GROUP_OR_INVALID");
    return { ok: false, error: parsed.error };
  }
  const loaded = loadAllowlist(deps.overrideDataDir);
  if (!loaded.ok) {
    return { ok: false, error: loaded.error };
  }

  const before = loaded.policy.contacts.length;
  const removed = loaded.policy.contacts.find((c) => c.jid === parsed.jid);
  loaded.policy.contacts = loaded.policy.contacts.filter(
    (c) => c.jid !== parsed.jid,
  );

  let saved: AllowlistPolicy;
  if (removed) {
    const state = deriveContactLifecycleState(
      removed,
      deps.hasActiveEventsForContact(parsed.jid),
    );
    const step = stepFsm(CONTACT_LIFECYCLE_FSM, state, "UI_REMOVE_CONTACT");
    saved = executeLifecycleMutationActions(
      step.actions,
      deps,
      loaded.policy,
      parsed.jid,
      undefined,
    );
  } else {
    saved = saveAllowlist(loaded.policy, deps.overrideDataDir);
    deps.refreshAllowlistCache(true);
    deps.purgeContactEvents(parsed.jid);
  }
  deps.onContactPullRevoked?.(parsed.jid);

  if (saved.contacts.length !== before && removed) {
    deps.recordAudit({
      source: "ui",
      action: "allowlist_remove",
      decision: "removed",
      target: `${removed.label} (${removed.phone})`,
    });
  }
  return { ok: true, policy: saved };
}

function listAllowedContactsImpl(
  deps: ContactManagerDeps,
): ListAllowedContactsResult {
  const loaded = loadAllowlist(deps.overrideDataDir);
  if (!loaded.ok) {
    return { ok: false, error: loaded.error };
  }
  return {
    ok: true,
    mode: loaded.policy.mode,
    updatedAt: loaded.policy.updatedAt,
    contacts: loaded.policy.contacts.map((c) => ({
      jid: c.jid,
      phone: c.phone,
      label: c.label,
      allowPull: c.allowPull,
      allowSend: c.allowSend,
    })),
  };
}

export function createContactManager(deps: ContactManagerDeps): ContactManager {
  return {
    loadSnapshot: () => loadAllowlist(deps.overrideDataDir),
    listAllowedContacts: () => listAllowedContactsImpl(deps),
    upsertContact: (input) => upsertContactImpl(deps, input),
    removeContact: (input) => removeContactImpl(deps, input),
  };
}
