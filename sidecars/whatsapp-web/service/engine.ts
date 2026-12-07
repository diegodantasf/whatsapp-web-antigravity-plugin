import { randomBytes } from "node:crypto";
import { saveAllowlist } from "../../../shared/allowlist_write.ts";
import { ensureDataDirs } from "../../../shared/fs_write.ts";
import type {
  BaileysIncomingMessage,
  IngestMessageOptions,
  IngestMessageResult,
  SidecarEngine,
  SidecarEngineOptions,
  StatusSummary,
} from "../contracts/engine_types.ts";
import {
  createBaileysSocket,
  extractDisconnectStatusCode,
  isLoggedOutDisconnect,
  isPushNameHistorySync,
  sendSocketTextMessage,
} from "../infra/baileys_socket.ts";
import { createBridgeServer } from "../infra/bridge_server.ts";
import { createAtRestKeyStore } from "../infra/dpapi_key_store.ts";
import { createDiscoveredStore } from "../infra/discovered_store.ts";
import { createEventStore } from "../infra/event_store.ts";
import { createEncryptedSqliteStore } from "../infra/sqlite_store.ts";
import {
  createContactManager,
  type ContactManager,
} from "./contact_manager.ts";
import {
  buildStatusSummary,
  buildUiState,
  createStateViewDeps,
} from "./engine_state_view.ts";
import { createLidRegistry } from "./lid_registry.ts";
import { createEventQueryHelpers } from "./event_query_service.ts";
import { ingestIncomingMessage } from "./message_ingest.ts";
import { createMessageService } from "./message_service.ts";
import type { SessionLifecycle } from "./session_events.ts";
import { createSessionLifecycle } from "./session_lifecycle.ts";

const PRUNE_INTERVAL_MS = 60 * 60 * 1000;
const FULL_SYNC_OPTS = {
  checkDisk: true,
  pruneAudit: true,
  enforceAllowlist: true,
} as const;

type IngestFn = (
  waMsg: BaileysIncomingMessage | null | undefined,
  options?: IngestMessageOptions,
) => Promise<IngestMessageResult>;

interface EngineStores {
  sqliteStore: ReturnType<typeof createEncryptedSqliteStore>;
  lidRegistry: ReturnType<typeof createLidRegistry>;
  eventStore: ReturnType<typeof createEventStore>;
  discoveredStore: ReturnType<typeof createDiscoveredStore>;
  session: SessionLifecycle;
  setIngestFn: (fn: IngestFn) => void;
}

function wireSession(
  paths: SidecarEngine["paths"],
  options: SidecarEngineOptions,
  stores: Omit<EngineStores, "session" | "setIngestFn">,
  getIngest: () => IngestFn | null,
  rotateAtRestKeys: () => void,
): SessionLifecycle {
  const { lidRegistry: lr, eventStore: es, discoveredStore: ds } = stores;
  return createSessionLifecycle({
    authDir: paths.authDir,
    overrideDataDir: options.dataDir,
    disableAutoReconnect: Boolean(options.disableAutoReconnect),
    createSocket: createBaileysSocket,
    isPushNameHistorySync,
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
    ingestMessage: async (msg, opts) => {
      const ingest = getIngest();
      return ingest ? await ingest(msg, opts) : undefined;
    },
  });
}

function wireStoresAndSession(
  paths: SidecarEngine["paths"],
  options: SidecarEngineOptions,
  nowFn: () => number,
): EngineStores {
  const overrideDataDir = options.dataDir;
  let sessionRef: SessionLifecycle | null = null;
  let ingestRef: IngestFn | null = null;
  let discoveredRef: ReturnType<typeof createDiscoveredStore> | null = null;
  const cipher = createAtRestKeyStore({
    storeKeyPath: paths.storeKeyPath,
    auditPubKeyPath: paths.auditPubKeyPath,
    protector: options.dpapiProtector,
  });
  const sqliteStore = createEncryptedSqliteStore({
    dbPath: paths.dbPath,
    cipher,
  });

  const lidRegistry = createLidRegistry({
    overrideDataDir,
    initialOwnJids: options.ownJids,
    nowFn,
    lookupLidForPn: async (pnJid) =>
      options.getLidForPnFn
        ? await options.getLidForPnFn(pnJid)
        : sessionRef
          ? await sessionRef.lookupLidForPn(pnJid)
          : null,
    lookupPnForLid: async (lidJid) =>
      sessionRef ? await sessionRef.lookupPnForLid(lidJid) : null,
    getConnectEpoch: () => sessionRef?.getConnectEpoch() ?? 0,
  });

  const eventStore = createEventStore({
    paths,
    sqliteStore,
    overrideDataDir,
    eventTtlMs: options.eventTtlMs,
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
    () => {
      cipher.rotateKeys();
      sqliteStore.resetEncryptedDb();
    },
  );
  sessionRef = session;
  return { ...base, session, setIngestFn: (fn) => void (ingestRef = fn) };
}

function wireContacts(
  stores: EngineStores,
  options: SidecarEngineOptions,
  nowFn: () => number,
): ContactManager {
  const { lidRegistry, eventStore, discoveredStore, session } = stores;
  const customOnWhatsAppFn = options.onWhatsAppFn ?? null;
  return createContactManager({
    overrideDataDir: options.dataDir,
    nowFn,
    queryOnWhatsApp: (...nums) =>
      customOnWhatsAppFn
        ? customOnWhatsAppFn(...nums)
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
  });
}

function wireMessaging(
  stores: EngineStores,
  contacts: ContactManager,
  options: SidecarEngineOptions,
  nowFn: () => number,
) {
  const { lidRegistry, eventStore, discoveredStore, session } = stores;
  const customSendFn = options.sendFn ?? null;
  const pruneMemoryEvents = (): void => {
    eventStore.pruneExpired({ checkDisk: false });
  };
  const syncForPull = (): void => {
    eventStore.syncDiskAndMemory(FULL_SYNC_OPTS);
  };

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
        hasActiveEventsForContact: eventStore.hasActiveEventsForContact,
        appendEvent: eventStore.appendEvent,
        downloadMedia: options.downloadMediaFn,
      },
      waMsg,
      opts,
    );
  stores.setIngestFn(ingestMessage);

  const messageService = createMessageService({
    overrideDataDir: options.dataDir,
    eventTtlMs: eventStore.eventTtlMs,
    eventTtlDays: eventStore.eventTtlDays,
    nowFn,
    getAccountMe: session.getAccountMe,
    getPublicStatus: session.getPublicStatus,
    canSendNow: () => Boolean(customSendFn) || session.isConnected(),
    sendText: (jid, text) =>
      customSendFn ? customSendFn(jid, text) : session.sendText(jid, text),
    syncEventsForPull: syncForPull,
    pruneMemoryEvents,
    hasEventId: eventStore.hasId,
    hasActiveEventsForContact: eventStore.hasActiveEventsForContact,
    appendEvent: eventStore.appendEvent,
    queryEvents: eventStore.queryEvents,
    recordAudit: eventStore.recordAudit,
  });
  const queries = createEventQueryHelpers({
    overrideDataDir: options.dataDir,
    syncEventsForPull: syncForPull,
    queryEvents: eventStore.queryEvents,
    getEventMedia: eventStore.getEventMedia,
    recordAudit: eventStore.recordAudit,
  });
  return { messageService, ingestMessage, ...queries };
}

function initializeEngineState(
  stores: EngineStores,
  contacts: ContactManager,
  overrideDataDir: string | undefined,
): ReturnType<typeof setInterval> {
  const initialAllowlist = contacts.loadSnapshot();
  if (initialAllowlist.ok && !initialAllowlist.exists) {
    saveAllowlist({ contacts: [] }, overrideDataDir);
  }
  stores.lidRegistry.seedFromAllowlist();
  stores.discoveredStore.loadFromDisk();
  stores.eventStore.syncDiskAndMemory(FULL_SYNC_OPTS);
  stores.lidRegistry.refreshPullAllowlistCache(true);

  const pruneTimer = setInterval(
    () => stores.eventStore.syncDiskAndMemory(FULL_SYNC_OPTS),
    PRUNE_INTERVAL_MS,
  );
  if (typeof pruneTimer.unref === "function") pruneTimer.unref();
  return pruneTimer;
}

export function createSidecarEngine(
  options: SidecarEngineOptions = {},
): SidecarEngine {
  const overrideDataDir = options.dataDir;
  const paths = ensureDataDirs(overrideDataDir);
  const nowFn = typeof options.nowFn === "function" ? options.nowFn : Date.now;
  const stores = wireStoresAndSession(paths, options, nowFn);
  const { lidRegistry, eventStore, discoveredStore, session } = stores;
  const contacts = wireContacts(stores, options, nowFn);
  const { messageService, ingestMessage, searchEvents, getEventMedia } =
    wireMessaging(stores, contacts, options, nowFn);
  const viewDeps = createStateViewDeps({
    eventStore,
    discoveredStore,
    session,
    loadAllowlistSnapshot: contacts.loadSnapshot,
    hasCustomSendFn: Boolean(options.sendFn),
  });
  const getStatusSummary = (): StatusSummary => buildStatusSummary(viewDeps);
  const bridge = createBridgeServer({
    bridgePath: paths.bridgePath,
    bridgeToken: randomBytes(32).toString("hex"),
    handlers: {
      getStatusSummary,
      listAllowedContacts: contacts.listAllowedContacts,
      pullEvents: messageService.pullEvents,
      getEventMedia,
      sendMessage: messageService.sendMessage,
    },
  });
  let pruneTimer: ReturnType<typeof setInterval> | null = initializeEngineState(
    stores,
    contacts,
    overrideDataDir,
  );
  const close = async (): Promise<void> => {
    if (pruneTimer) clearInterval(pruneTimer);
    pruneTimer = null;
    discoveredStore.close();
    stores.sqliteStore.close();
    session.disconnect();
    await bridge.close();
  };

  return {
    paths,
    connect: session.connect,
    disconnect: session.disconnect,
    logout: session.logout,
    ingestMessage,
    pullEvents: messageService.pullEvents,
    getEventMedia,
    searchEvents,
    sendMessage: messageService.sendMessage,
    pruneExpiredEvents: eventStore.pruneExpired,
    purgeContactEvents: eventStore.purgeContact,
    recordLidMapping: lidRegistry.recordLidMapping,
    shouldIgnoreJid: lidRegistry.shouldIgnoreJid,
    shouldSyncHistoryMessage: session.shouldSyncHistoryMessage,
    listAllowedContacts: contacts.listAllowedContacts,
    getStatusSummary,
    getUiState: () => buildUiState(viewDeps),
    upsertContact: contacts.upsertContact,
    removeContact: contacts.removeContact,
    clearEvents: eventStore.clearAllWithAudit,
    startBridgeServer: bridge.start,
    close,
    getBridgeInfo: bridge.getInfo,
  };
}
