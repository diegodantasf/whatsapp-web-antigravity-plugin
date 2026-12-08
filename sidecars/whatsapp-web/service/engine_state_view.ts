import { randomBytes } from "node:crypto";
import type {
  CapturedEvent,
  DiscoveredContact,
  LoadAllowlistResult,
  PublicConnectionStatus,
} from "../../../shared/types.ts";
import type {
  SidecarEngine,
  StatusSummary,
  UiState,
} from "../contracts/engine_types.ts";
import type { BackfillSummary } from "../contracts/history_types.ts";
import type { AccountMeInfo } from "../contracts/socket_types.ts";
import {
  createBridgeServer,
  type BridgeServerController,
} from "../infra/bridge_server.ts";

const MAX_UI_EVENTS_PER_CONTACT = 40;
const MAX_UI_EVENTS_TOTAL = 200;

function selectRecentUiEvents(
  allEvents: readonly CapturedEvent[],
  pullAllowedJids: ReadonlySet<string>,
): CapturedEvent[] {
  const byContact = new Map<string, CapturedEvent[]>();
  for (const ev of allEvents) {
    if (!pullAllowedJids.has(ev.contactJid)) continue;
    let bucket = byContact.get(ev.contactJid);
    if (!bucket) {
      bucket = [];
      byContact.set(ev.contactJid, bucket);
    }
    bucket.push(ev);
  }
  const groups = Array.from(byContact.values()).sort((a, b) => {
    const aLast = a[a.length - 1]?.unixTs ?? 0;
    const bLast = b[b.length - 1]?.unixTs ?? 0;
    return bLast - aLast;
  });
  const selected: CapturedEvent[] = [];
  if (groups.length === 0) return selected;
  const fairCap = Math.max(
    1,
    Math.min(
      MAX_UI_EVENTS_PER_CONTACT,
      Math.floor(MAX_UI_EVENTS_TOTAL / groups.length),
    ),
  );
  const leftovers: CapturedEvent[] = [];
  for (const group of groups) {
    const capped = group.slice(-MAX_UI_EVENTS_PER_CONTACT);
    const guaranteed = capped.slice(-fairCap);
    selected.push(...guaranteed);
    const extra = capped.slice(0, capped.length - guaranteed.length);
    leftovers.push(...extra);
  }
  const remaining = MAX_UI_EVENTS_TOTAL - selected.length;
  if (remaining > 0 && leftovers.length > 0) {
    leftovers.sort((a, b) => b.unixTs - a.unixTs);
    selected.push(...leftovers.slice(0, remaining));
  }
  selected.sort((a, b) => b.unixTs - a.unixTs);
  return selected;
}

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
  getBackfillSummary?: () => BackfillSummary;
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
  readonly getBackfillSummary?: () => BackfillSummary;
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
    getBackfillSummary: src.getBackfillSummary,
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
    ...(deps.getBackfillSummary ? { backfill: deps.getBackfillSummary() } : {}),
  };
}

function sessionStatus(deps: EngineStateViewDeps): PublicConnectionStatus {
  return deps.getPublicStatus();
}

function buildUiState(deps: EngineStateViewDeps): UiState {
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
  const recentEvents = selectRecentUiEvents(
    deps.getAllEvents(),
    pullAllowedJids,
  );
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

export interface EngineFacadeParts {
  paths: SidecarEngine["paths"];
  session: Pick<
    SidecarEngine,
    "connect" | "disconnect" | "logout" | "shouldSyncHistoryMessage"
  >;
  ingestMessage: SidecarEngine["ingestMessage"];
  backfill: {
    handleHistorySyncPayload: SidecarEngine["ingestHistorySync"];
    backfillContacts: SidecarEngine["backfillHistory"];
    close: () => void;
  };
  messageService: Pick<SidecarEngine, "pullEvents" | "sendMessage">;
  getEventMedia: SidecarEngine["getEventMedia"];
  searchEvents: SidecarEngine["searchEvents"];
  eventStore: {
    pruneExpired: SidecarEngine["pruneExpiredEvents"];
    purgeContact: SidecarEngine["purgeContactEvents"];
    clearAllWithAudit: SidecarEngine["clearEvents"];
  };
  lidRegistry: Pick<SidecarEngine, "recordLidMapping" | "shouldIgnoreJid">;
  contacts: Pick<
    SidecarEngine,
    "listAllowedContacts" | "upsertContact" | "removeContact"
  >;
  discoveredStore: { close: () => void };
  sqliteStore: { close: () => void };
  viewDeps: EngineStateViewDeps;
  getStatusSummary: () => StatusSummary;
  clearPruneTimer: () => void;
}

export function buildSidecarEngineFacade(
  parts: EngineFacadeParts,
): SidecarEngine {
  const bridge: BridgeServerController = createBridgeServer({
    bridgePath: parts.paths.bridgePath,
    bridgeToken: randomBytes(32).toString("hex"),
    handlers: {
      getStatusSummary: parts.getStatusSummary,
      listAllowedContacts: parts.contacts.listAllowedContacts,
      pullEvents: parts.messageService.pullEvents,
      getEventMedia: parts.getEventMedia,
      sendMessage: parts.messageService.sendMessage,
    },
  });
  return {
    paths: parts.paths,
    connect: parts.session.connect,
    disconnect: parts.session.disconnect,
    logout: parts.session.logout,
    ingestMessage: parts.ingestMessage,
    ingestHistorySync: parts.backfill.handleHistorySyncPayload,
    backfillHistory: parts.backfill.backfillContacts,
    pullEvents: parts.messageService.pullEvents,
    getEventMedia: parts.getEventMedia,
    searchEvents: parts.searchEvents,
    sendMessage: parts.messageService.sendMessage,
    pruneExpiredEvents: parts.eventStore.pruneExpired,
    purgeContactEvents: parts.eventStore.purgeContact,
    recordLidMapping: parts.lidRegistry.recordLidMapping,
    shouldIgnoreJid: parts.lidRegistry.shouldIgnoreJid,
    shouldSyncHistoryMessage: parts.session.shouldSyncHistoryMessage,
    listAllowedContacts: parts.contacts.listAllowedContacts,
    getStatusSummary: parts.getStatusSummary,
    getUiState: () => buildUiState(parts.viewDeps),
    upsertContact: parts.contacts.upsertContact,
    removeContact: parts.contacts.removeContact,
    clearEvents: parts.eventStore.clearAllWithAudit,
    startBridgeServer: bridge.start,
    close: async () => {
      parts.clearPruneTimer();
      parts.backfill.close();
      parts.discoveredStore.close();
      parts.sqliteStore.close();
      parts.session.disconnect();
      await bridge.close();
    },
    getBridgeInfo: bridge.getInfo,
  };
}

function startPruneInterval(
  runSync: () => void,
  intervalMs: number,
): () => void {
  let timer: ReturnType<typeof setInterval> | null = setInterval(
    runSync,
    intervalMs,
  );
  if (typeof timer.unref === "function") timer.unref();
  return () => {
    if (timer) clearInterval(timer);
    timer = null;
  };
}

export interface EngineBootDeps {
  loadAllowlistSnapshot: () => LoadAllowlistResult;
  createEmptyAllowlist: () => void;
  seedLids: () => void;
  loadDiscovered: () => void;
  runFullSync: () => void;
  refreshAllowlistCache: (force: boolean) => void;
  pruneIntervalMs: number;
}

export function initializeEngineRuntime(deps: EngineBootDeps): () => void {
  const initialAllowlist = deps.loadAllowlistSnapshot();
  if (initialAllowlist.ok && !initialAllowlist.exists) {
    deps.createEmptyAllowlist();
  }
  deps.seedLids();
  deps.loadDiscovered();
  deps.runFullSync();
  deps.refreshAllowlistCache(true);
  return startPruneInterval(deps.runFullSync, deps.pruneIntervalMs);
}
