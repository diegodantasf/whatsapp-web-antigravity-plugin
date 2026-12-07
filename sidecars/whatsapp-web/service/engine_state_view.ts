import type {
  CapturedEvent,
  DiscoveredContact,
  LoadAllowlistResult,
  PublicConnectionStatus,
} from "../../../shared/types.ts";
import type { StatusSummary, UiState } from "../contracts/engine_types.ts";
import type { AccountMeInfo } from "../contracts/storage_types.ts";

const RECENT_UI_EVENTS_LIMIT = 50;

export interface EngineStateViewDeps {
  readonly eventTtlDays: number;
  readonly hasCustomSendFn: boolean;
  syncEvents: (opts: {
    checkDisk?: boolean;
    pruneAudit?: boolean;
    enforceAllowlist?: boolean;
  }) => number;
  loadAllowlistSnapshot: () => LoadAllowlistResult;
  getPublicStatus: () => PublicConnectionStatus;
  getAccountMe: () => AccountMeInfo | null;
  getLastError: () => string | null;
  getQrDataUrl: () => string | null;
  getQrUpdatedAt: () => string | null;
  getEventsCount: () => number;
  getAllEvents: () => readonly CapturedEvent[];
  readRecentAudit: () => unknown[];
  listUnselectedDiscovered: (
    allowedJids: ReadonlySet<string>,
    limit: number,
  ) => DiscoveredContact[];
}

export interface StateViewSource {
  readonly eventStore: {
    readonly eventTtlDays: number;
    syncDiskAndMemory: EngineStateViewDeps["syncEvents"];
    getCount: EngineStateViewDeps["getEventsCount"];
    getAllEvents: EngineStateViewDeps["getAllEvents"];
    readRecentAudit: EngineStateViewDeps["readRecentAudit"];
  };
  readonly discoveredStore: {
    listUnselected: EngineStateViewDeps["listUnselectedDiscovered"];
  };
  readonly session: {
    getPublicStatus: EngineStateViewDeps["getPublicStatus"];
    getAccountMe: EngineStateViewDeps["getAccountMe"];
    getLastError: EngineStateViewDeps["getLastError"];
    getQrDataUrl: EngineStateViewDeps["getQrDataUrl"];
    getQrUpdatedAt: EngineStateViewDeps["getQrUpdatedAt"];
  };
  readonly loadAllowlistSnapshot: EngineStateViewDeps["loadAllowlistSnapshot"];
  readonly hasCustomSendFn: boolean;
}

export function createStateViewDeps(src: StateViewSource): EngineStateViewDeps {
  return {
    eventTtlDays: src.eventStore.eventTtlDays,
    hasCustomSendFn: src.hasCustomSendFn,
    syncEvents: src.eventStore.syncDiskAndMemory,
    loadAllowlistSnapshot: src.loadAllowlistSnapshot,
    getPublicStatus: src.session.getPublicStatus,
    getAccountMe: src.session.getAccountMe,
    getLastError: src.session.getLastError,
    getQrDataUrl: src.session.getQrDataUrl,
    getQrUpdatedAt: src.session.getQrUpdatedAt,
    getEventsCount: src.eventStore.getCount,
    getAllEvents: src.eventStore.getAllEvents,
    readRecentAudit: src.eventStore.readRecentAudit,
    listUnselectedDiscovered: src.discoveredStore.listUnselected,
  };
}

export function buildStatusSummary(deps: EngineStateViewDeps): StatusSummary {
  deps.syncEvents({ checkDisk: true, enforceAllowlist: true });
  const loaded = deps.loadAllowlistSnapshot();
  const list = loaded.ok ? loaded.policy.contacts : [];
  const publicStatus = sessionStatus(deps);
  return {
    status: publicStatus,
    connected: publicStatus === "connected" || deps.hasCustomSendFn,
    account: deps.getAccountMe(),
    lastError: deps.getLastError(),
    policyMode: "individual_only",
    groupsBlocked: true,
    preDecryptionDrop: true,
    eventTtlDays: deps.eventTtlDays,
    selectedContactsCount: list.length,
    pullEnabledCount: list.filter((c) => c.allowPull).length,
    sendEnabledCount: list.filter((c) => c.allowSend).length,
    bufferedEventsCount: deps.getEventsCount(),
    hasQr: Boolean(deps.getQrDataUrl()),
    qrUpdatedAt: deps.getQrUpdatedAt(),
  };
}

function sessionStatus(deps: EngineStateViewDeps): PublicConnectionStatus {
  return deps.getPublicStatus();
}

export function buildUiState(deps: EngineStateViewDeps): UiState {
  deps.syncEvents({
    checkDisk: true,
    pruneAudit: true,
    enforceAllowlist: true,
  });
  const loaded = deps.loadAllowlistSnapshot();
  const allowlistContacts = loaded.ok ? loaded.policy.contacts : [];
  const allowedJids = new Set(allowlistContacts.map((c) => c.jid));
  const pullAllowedJids = new Set(
    allowlistContacts.filter((c) => c.allowPull).map((c) => c.jid),
  );
  const discovered = deps.listUnselectedDiscovered(allowedJids, 100);
  const recentEvents = deps
    .getAllEvents()
    .filter((ev) => pullAllowedJids.has(ev.contactJid))
    .slice(-RECENT_UI_EVENTS_LIMIT)
    .reverse();
  const recentAudit = deps.readRecentAudit().reverse();

  return {
    summary: buildStatusSummary(deps),
    qrDataUrl: deps.getQrDataUrl(),
    allowlist: allowlistContacts,
    discoveredContacts: discovered,
    recentEvents,
    recentAudit,
  };
}
