import { saveAllowlist } from "../../../shared/allowlist_write.ts";
import { ensureDataDirs } from "../../../shared/fs_write.ts";
import type {
  SidecarEngine,
  SidecarEngineOptions,
  StatusSummary,
} from "../contracts/engine_types.ts";
import { findOldestAnchorEvent } from "../domain/history_cursor.ts";
import {
  createBaileysSocket,
  extractDisconnectStatusCode,
  isAllowedHistorySync,
  isLoggedOutDisconnect,
  sendSocketTextMessage,
} from "../infra/baileys_socket.ts";
import { createAtRestKeyStore } from "../infra/dpapi_key_store.ts";
import { createDiscoveredStore } from "../infra/discovered_store.ts";
import { createEventStore } from "../infra/event_store.ts";
import { createEncryptedSqliteStore } from "../infra/sqlite_store.ts";
import {
  createContactManager,
  type ContactManager,
} from "./contact_manager.ts";
import {
  buildSidecarEngineFacade,
  buildStatusSummary,
  createStateViewDeps,
  initializeEngineRuntime,
} from "./engine_state_view.ts";
import {
  createHistoryBackfillService,
  type HistoryBackfillService,
} from "./history_backfill.ts";
import { createLidRegistry } from "./lid_registry.ts";
import { createEventQueryHelpers } from "./event_query_service.ts";
import { ingestIncomingMessage } from "./message_ingest.ts";
import {
  createMessageService,
  type MessageService,
} from "./message_service.ts";
import type { SessionLifecycle } from "./session_events.ts";
import { createSessionLifecycle } from "./session_lifecycle.ts";

const PRUNE_INTERVAL_MS = 60 * 60 * 1000;
const FULL_SYNC_OPTS = {
  checkDisk: true,
  pruneAudit: true,
  enforceAllowlist: true,
} as const;

type IngestFn = SidecarEngine["ingestMessage"];

interface EngineStores {
  sqliteStore: ReturnType<typeof createEncryptedSqliteStore>;
  lidRegistry: ReturnType<typeof createLidRegistry>;
  eventStore: ReturnType<typeof createEventStore>;
  discoveredStore: ReturnType<typeof createDiscoveredStore>;
  session: SessionLifecycle;
  setIngestFn: (fn: IngestFn) => void;
  setBackfill: (svc: HistoryBackfillService) => void;
}

function wireSession(
  paths: SidecarEngine["paths"],
  options: SidecarEngineOptions,
  stores: Omit<EngineStores, "session" | "setIngestFn" | "setBackfill">,
  getIngest: () => IngestFn | null,
  getBackfill: () => HistoryBackfillService | null,
  rotateAtRestKeys: () => void,
): SessionLifecycle {
  const { lidRegistry: lr, eventStore: es, discoveredStore: ds } = stores;
  return createSessionLifecycle({
    authDir: paths.authDir,
    overrideDataDir: options.dataDir,
    disableAutoReconnect: Boolean(options.disableAutoReconnect),
    createSocket: createBaileysSocket,
    isAllowedHistorySync,
    isLoggedOutDisconnect,
    extractDisconnectStatusCode,
    sendSocketText: sendSocketTextMessage,
    shouldIgnoreJid: lr.shouldIgnoreJid,
    syncOwnAccountJids: lr.syncOwnAccountJids,
    refreshAllowlistCache: lr.refreshPullAllowlistCache,
    prefetchAllowlistLids: lr.prefetchAllowlistLids,
    recordLidMapping: lr.recordLidMapping,
    recordDiscoveredContact: ds.record,
    schedulePersistDiscovered: ds.schedulePersist,
    clearLidSessionState: lr.clearSessionState,
    clearDiscovered: ds.clear,
    clearEventsBestEffort: es.clearAllBestEffort,
    rotateAtRestKeys,
    ingestMessage: async (msg, opts) => await getIngest()?.(msg, opts),
    onHistorySyncPayload: async (payload) =>
      await getBackfill()?.handleHistorySyncPayload(payload),
    onConnectionReady: () => getBackfill()?.scheduleAutoBackfill(),
    onSessionReset: () => getBackfill()?.resetSession(),
  });
}

function wireStoresAndSession(
  paths: SidecarEngine["paths"],
  options: SidecarEngineOptions,
  nowFn: () => number,
): EngineStores {
  let sessionRef: SessionLifecycle | null = null;
  let ingestRef: IngestFn | null = null;
  let backfillRef: HistoryBackfillService | null = null;
  let discoveredRef: ReturnType<typeof createDiscoveredStore> | null = null;
  const cipher = createAtRestKeyStore({
    storeKeyPath: paths.storeKeyPath,
    auditPubKeyPath: paths.auditPubKeyPath,
    protector: options.dpapiProtector,
  });
  const sqliteStore = createEncryptedSqliteStore({
    dbPath: paths.dbPath,
    cipher,
    maxEvents: options.maxEvents,
  });
  const lidRegistry = createLidRegistry({
    overrideDataDir: options.dataDir,
    initialOwnJids: options.ownJids,
    nowFn,
    lookupLidForPn: async (pnJid) =>
      options.getLidForPnFn
        ? await options.getLidForPnFn(pnJid)
        : ((await sessionRef?.lookupLidForPn(pnJid)) ?? null),
    lookupPnForLid: async (lidJid) =>
      (await sessionRef?.lookupPnForLid(lidJid)) ?? null,
    getConnectEpoch: () => sessionRef?.getConnectEpoch() ?? 0,
  });
  const eventStore = createEventStore({
    paths,
    sqliteStore,
    overrideDataDir: options.dataDir,
    eventTtlMs: options.eventTtlMs,
    maxEvents: options.maxEvents,
    nowFn,
    cipher,
    onPruneDiscovered: (nowMs) => discoveredRef?.pruneExpired(nowMs),
  });
  const discoveredStore = createDiscoveredStore({
    filePath: paths.discoveredContactsPath,
    eventTtlMs: eventStore.eventTtlMs,
    nowFn,
    cipher,
    sqliteStore,
    getMappedPn: lidRegistry.getMappedPn,
    getMappedLid: lidRegistry.getMappedLid,
    onObserveLidMapping: (pn, lid) =>
      lidRegistry.recordLidMapping(pn, lid, { persistAllowlist: false }),
  });
  discoveredRef = discoveredStore;
  const base = { sqliteStore, lidRegistry, eventStore, discoveredStore };
  const session = wireSession(
    paths,
    options,
    base,
    () => ingestRef,
    () => backfillRef,
    () => {
      cipher.rotateKeys();
      sqliteStore.resetEncryptedDb();
    },
  );
  sessionRef = session;
  return {
    ...base,
    session,
    setIngestFn: (fn) => void (ingestRef = fn),
    setBackfill: (svc) => void (backfillRef = svc),
  };
}

function wireContacts(
  stores: EngineStores,
  options: SidecarEngineOptions,
  nowFn: () => number,
  getBackfill: () => HistoryBackfillService | null,
): ContactManager {
  const { lidRegistry, eventStore, discoveredStore, session } = stores;
  return createContactManager({
    overrideDataDir: options.dataDir,
    nowFn,
    queryOnWhatsApp: (...nums) =>
      options.onWhatsAppFn
        ? options.onWhatsAppFn(...nums)
        : session.queryOnWhatsApp(...nums),
    resolveLidForPn: lidRegistry.resolveLidForPn,
    getMappedLid: lidRegistry.getMappedLid,
    recordLidMapping: lidRegistry.recordLidMapping,
    refreshAllowlistCache: lidRegistry.refreshPullAllowlistCache,
    purgeContactEvents: eventStore.purgeContact,
    hasActiveEventsForContact: eventStore.hasActiveEventsForContact,
    getDiscoveredLabel: (jid) => {
      const hit = discoveredStore.getByJid(jid);
      return hit?.name || hit?.pushName || "";
    },
    recordAudit: eventStore.recordAudit,
    onContactPullEnabled: (jid) => getBackfill()?.scheduleAutoBackfill(jid),
    onContactPullRevoked: (jid) => getBackfill()?.clearContactStatus(jid),
  });
}

function wireIngestAndBackfill(
  stores: EngineStores,
  contacts: ContactManager,
  options: SidecarEngineOptions,
  nowFn: () => number,
  pruneMemoryEvents: () => void,
): { ingestMessage: IngestFn; backfill: HistoryBackfillService } {
  const { lidRegistry, eventStore, discoveredStore, session } = stores;
  let backfillRef: HistoryBackfillService | null = null;
  const ingestMessage: IngestFn = (waMsg, opts) =>
    ingestIncomingMessage(
      {
        eventTtlMs: eventStore.eventTtlMs,
        nowFn,
        loadAllowlist: contacts.loadSnapshot,
        getAccountMe: session.getAccountMe,
        resolveCandidatesForMessage: lidRegistry.resolveCandidatesForMessage,
        recordDiscoveredContact: discoveredStore.record,
        pruneMemoryEvents,
        hasEventId: eventStore.hasId,
        hasEventMedia: eventStore.hasEventMedia,
        hasActiveEventsForContact: eventStore.hasActiveEventsForContact,
        appendEvent: eventStore.appendEvent,
        downloadMedia: options.downloadMediaFn,
        onAnchorAvailable: (jid) => backfillRef?.notifyAnchorAvailable(jid),
      },
      waMsg,
      opts,
    );
  stores.setIngestFn(ingestMessage);
  const backfill = createHistoryBackfillService({
    eventTtlMs: eventStore.eventTtlMs,
    nowFn,
    pageDelayMs: options.backfillPageDelayMs,
    pageTimeoutMs: options.backfillPageTimeoutMs,
    disableAutoBackfill: options.disableAutoBackfill,
    loadAllowlist: contacts.loadSnapshot,
    isConnected: () => Boolean(options.fetchHistoryFn) || session.isConnected(),
    getConnectEpoch: session.getConnectEpoch,
    getMappedLid: lidRegistry.getMappedLid,
    getMappedPn: lidRegistry.getMappedPn,
    getOldestAnchorEvent: (jid) =>
      findOldestAnchorEvent(
        eventStore.queryEvents({ allowedJids: new Set([jid]), order: "asc" }),
        jid,
      ),
    ingestMessage,
    fetchMessageHistory: (count, key, tsSec) =>
      options.fetchHistoryFn
        ? options.fetchHistoryFn(count, key, tsSec)
        : session.fetchMessageHistory(count, key, tsSec),
    recordAudit: eventStore.recordAudit,
  });
  backfillRef = backfill;
  stores.setBackfill(backfill);
  return { ingestMessage, backfill };
}

function wireMessaging(
  stores: EngineStores,
  contacts: ContactManager,
  options: SidecarEngineOptions,
  nowFn: () => number,
) {
  const { eventStore, session } = stores;
  const pruneMemoryEvents = () => eventStore.pruneExpired({ checkDisk: false });
  const syncForPull = () => eventStore.syncDiskAndMemory(FULL_SYNC_OPTS);
  const { ingestMessage, backfill } = wireIngestAndBackfill(
    stores,
    contacts,
    options,
    nowFn,
    () => void pruneMemoryEvents(),
  );
  const messageService: MessageService = createMessageService({
    overrideDataDir: options.dataDir,
    eventTtlMs: eventStore.eventTtlMs,
    eventTtlDays: eventStore.eventTtlDays,
    nowFn,
    getAccountMe: session.getAccountMe,
    getPublicStatus: session.getPublicStatus,
    canSendNow: () => Boolean(options.sendFn) || session.isConnected(),
    sendText: (jid, text) =>
      options.sendFn ? options.sendFn(jid, text) : session.sendText(jid, text),
    syncEventsForPull: () => void syncForPull(),
    pruneMemoryEvents: () => void pruneMemoryEvents(),
    hasEventId: eventStore.hasId,
    hasActiveEventsForContact: eventStore.hasActiveEventsForContact,
    appendEvent: eventStore.appendEvent,
    queryEvents: eventStore.queryEvents,
    recordAudit: eventStore.recordAudit,
    onAnchorAvailable: (jid) => backfill.notifyAnchorAvailable(jid),
  });
  const queries = createEventQueryHelpers({
    overrideDataDir: options.dataDir,
    syncEventsForPull: () => void syncForPull(),
    queryEvents: eventStore.queryEvents,
    getEventMedia: eventStore.getEventMedia,
    recordAudit: eventStore.recordAudit,
  });
  return { messageService, ingestMessage, backfill, ...queries };
}

export function createSidecarEngine(
  options: SidecarEngineOptions = {},
): SidecarEngine {
  const paths = ensureDataDirs(options.dataDir);
  const nowFn = typeof options.nowFn === "function" ? options.nowFn : Date.now;
  const stores = wireStoresAndSession(paths, options, nowFn);
  const { lidRegistry, eventStore, discoveredStore, session } = stores;
  let backfillRef: HistoryBackfillService | null = null;
  const contacts = wireContacts(stores, options, nowFn, () => backfillRef);
  const msg = wireMessaging(stores, contacts, options, nowFn);
  backfillRef = msg.backfill;
  const viewDeps = createStateViewDeps({
    eventStore,
    discoveredStore,
    session,
    loadAllowlistSnapshot: contacts.loadSnapshot,
    hasCustomSendFn: Boolean(options.sendFn),
    getBackfillSummary: msg.backfill.getSummary,
  });
  const getStatusSummary = (): StatusSummary => buildStatusSummary(viewDeps);
  const clearPruneTimer = initializeEngineRuntime({
    loadAllowlistSnapshot: contacts.loadSnapshot,
    createEmptyAllowlist: () =>
      saveAllowlist({ contacts: [] }, options.dataDir),
    seedLids: lidRegistry.seedFromAllowlist,
    loadDiscovered: discoveredStore.loadFromDisk,
    runFullSync: () => eventStore.syncDiskAndMemory(FULL_SYNC_OPTS),
    refreshAllowlistCache: lidRegistry.refreshPullAllowlistCache,
    pruneIntervalMs: PRUNE_INTERVAL_MS,
  });
  return buildSidecarEngineFacade({
    ...msg,
    paths,
    session,
    eventStore,
    lidRegistry,
    contacts,
    discoveredStore,
    sqliteStore: stores.sqliteStore,
    viewDeps,
    getStatusSummary,
    clearPruneTimer,
  });
}
