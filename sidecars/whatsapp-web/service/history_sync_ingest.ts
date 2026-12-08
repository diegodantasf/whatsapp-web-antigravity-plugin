import { normalizeJid } from "../../../shared/jid.ts";
import { isTimestampExpired } from "../../../shared/ttl.ts";
import type {
  AuditRecordInput,
  CanonicalIndividualJid,
  CanonicalLidJid,
  CapturedEvent,
  ContactEntry,
  LoadAllowlistResult,
} from "../../../shared/types.ts";
import type { IngestMessageResult } from "../contracts/engine_types.ts";
import type {
  BackfillContactStatus,
  BackfillRunResult,
  BackfillSummary,
  HistorySyncBatchStats,
} from "../contracts/history_types.ts";
import type {
  BaileysIncomingMessage,
  HistoryAnchorKey,
  IngestMessageOptions,
  MessagingHistorySetEvent,
} from "../contracts/socket_types.ts";
import {
  buildPullAllowlistLookup,
  extractHistoryMessageCursor,
  HISTORY_SYNC_TYPE_INITIAL_BOOTSTRAP,
  HISTORY_SYNC_TYPE_ON_DEMAND,
  HISTORY_SYNC_TYPE_RECENT,
  matchHistoryMessageToPullContact,
  pickOlderCursor,
  type ContactBatchProgress,
} from "../domain/history_cursor.ts";

export interface HistoryBackfillDeps {
  eventTtlMs: number;
  nowFn: () => number;
  pageDelayMs?: number;
  pageTimeoutMs?: number;
  disableAutoBackfill?: boolean;
  loadAllowlist: () => LoadAllowlistResult;
  isConnected: () => boolean;
  getConnectEpoch: () => number;
  getMappedLid: (pn: CanonicalIndividualJid) => CanonicalLidJid | undefined;
  getMappedPn: (lid: CanonicalLidJid) => CanonicalIndividualJid | undefined;
  getOldestAnchorEvent: (jid: string) => CapturedEvent | null;
  ingestMessage: (
    waMsg: BaileysIncomingMessage,
    opts?: IngestMessageOptions,
  ) => Promise<IngestMessageResult>;
  fetchMessageHistory: (
    count: number,
    oldestMsgKey: HistoryAnchorKey,
    oldestMsgTimestampSec: number,
  ) => Promise<string>;
  recordAudit: (entry: AuditRecordInput) => boolean;
}

export interface PendingOnDemandWaiter {
  readonly contactJid: CanonicalIndividualJid;
  requestId: string | null;
  settled: boolean;
  timer: ReturnType<typeof setTimeout> | null;
  resolve: (batch: ContactBatchProgress | null) => void;
}

export interface BackfillRuntimeState {
  readonly deps: HistoryBackfillDeps;
  readonly pageDelayMs: number;
  readonly pageTimeoutMs: number;
  readonly disableAutoBackfill: boolean;
  readonly statuses: Map<CanonicalIndividualJid, BackfillContactStatus>;
  pendingWaiter: PendingOnDemandWaiter | null;
  activeRun: Promise<BackfillRunResult> | null;
  autoTimer: ReturnType<typeof setTimeout> | null;
  lastRunAt: string | null;
  totalHistoryIngested: number;
  closed: boolean;
}

function emptyBatchProgress(): ContactBatchProgress {
  return {
    rawCount: 0,
    ingestedCount: 0,
    skippedExpiredCount: 0,
    reachedTtlBoundary: false,
    oldestCursor: null,
  };
}

export function upsertBackfillStatus(
  state: BackfillRuntimeState,
  contact: Pick<ContactEntry, "jid" | "label">,
  patch: Partial<
    Pick<
      BackfillContactStatus,
      "state" | "ingestedCount" | "pagesFetched" | "lastSyncedAt" | "note"
    >
  >,
): BackfillContactStatus {
  const prev = state.statuses.get(contact.jid);
  const next: BackfillContactStatus = {
    jid: contact.jid,
    label: contact.label,
    state: patch.state ?? prev?.state ?? "idle",
    ingestedCount: patch.ingestedCount ?? prev?.ingestedCount ?? 0,
    pagesFetched: patch.pagesFetched ?? prev?.pagesFetched ?? 0,
    lastSyncedAt:
      patch.lastSyncedAt !== undefined
        ? patch.lastSyncedAt
        : (prev?.lastSyncedAt ?? null),
    note: patch.note !== undefined ? patch.note : (prev?.note ?? null),
  };
  state.statuses.set(contact.jid, next);
  return next;
}

export function settlePendingWaiter(
  state: BackfillRuntimeState,
  result: ContactBatchProgress | null,
): void {
  const waiter = state.pendingWaiter;
  if (!waiter || waiter.settled) return;
  waiter.settled = true;
  state.pendingWaiter = null;
  if (waiter.timer) {
    clearTimeout(waiter.timer);
    waiter.timer = null;
  }
  waiter.resolve(result);
}

function waiterMatchesPayload(
  waiter: PendingOnDemandWaiter,
  payload: MessagingHistorySetEvent,
): boolean {
  const reqId = payload.peerDataRequestSessionId ?? null;
  if (waiter.requestId && reqId) {
    return reqId === waiter.requestId;
  }
  return payload.syncType === HISTORY_SYNC_TYPE_ON_DEMAND;
}

async function processHistoryMessagesBatch(
  state: BackfillRuntimeState,
  payload: MessagingHistorySetEvent,
  pullContacts: readonly ContactEntry[],
): Promise<{
  stats: HistorySyncBatchStats;
  byContact: Map<CanonicalIndividualJid, ContactBatchProgress>;
}> {
  const lookup = buildPullAllowlistLookup(
    pullContacts,
    state.deps.getMappedLid,
  );
  const byContact = new Map<CanonicalIndividualJid, ContactBatchProgress>();
  const stats: HistorySyncBatchStats = {
    rawMatchedCount: 0,
    ingestedCount: 0,
    skippedExpiredCount: 0,
  };
  const nowMs = state.deps.nowFn();
  for (const msg of payload.messages ?? []) {
    const contact = matchHistoryMessageToPullContact(
      msg,
      lookup,
      state.deps.getMappedPn,
    );
    if (!contact) continue;
    stats.rawMatchedCount += 1;
    let progress = byContact.get(contact.jid);
    if (!progress) {
      progress = emptyBatchProgress();
      byContact.set(contact.jid, progress);
    }
    progress.rawCount += 1;
    const extracted = extractHistoryMessageCursor(msg, nowMs, contact.jid);
    if (extracted) {
      progress.oldestCursor = pickOlderCursor(
        progress.oldestCursor,
        extracted.cursor,
      );
      if (
        isTimestampExpired(extracted.tsMs, nowMs, state.deps.eventTtlMs) &&
        extracted.tsMs < nowMs
      ) {
        progress.skippedExpiredCount += 1;
        progress.reachedTtlBoundary = true;
        stats.skippedExpiredCount += 1;
        continue;
      }
    }
    const res = await state.deps.ingestMessage(msg, { source: "history" });
    if (res.ingested) {
      progress.ingestedCount += 1;
      stats.ingestedCount += 1;
      state.totalHistoryIngested += 1;
    }
  }
  return { stats, byContact };
}

function recordInitialSyncProgress(
  state: BackfillRuntimeState,
  pullContacts: readonly ContactEntry[],
  byContact: ReadonlyMap<CanonicalIndividualJid, ContactBatchProgress>,
  syncType: number | null | undefined,
  onNeedFollowUp: () => void,
): void {
  const isInitialPhase =
    syncType === HISTORY_SYNC_TYPE_INITIAL_BOOTSTRAP ||
    syncType === HISTORY_SYNC_TYPE_RECENT;
  if (!isInitialPhase) return;
  let needsFollowUp = false;
  const nowIso = new Date(state.deps.nowFn()).toISOString();
  for (const contact of pullContacts) {
    const progress = byContact.get(contact.jid);
    if (!progress) continue;
    const prev = state.statuses.get(contact.jid);
    const totalIngested = (prev?.ingestedCount ?? 0) + progress.ingestedCount;
    if (progress.reachedTtlBoundary) {
      upsertBackfillStatus(state, contact, {
        state: "complete",
        ingestedCount: totalIngested,
        lastSyncedAt: nowIso,
        note: "Reached 14-day TTL boundary via initial sync.",
      });
    } else if (progress.rawCount > 0) {
      upsertBackfillStatus(state, contact, {
        state: prev?.state === "complete" ? "complete" : "idle",
        ingestedCount: totalIngested,
        lastSyncedAt: nowIso,
      });
      needsFollowUp = true;
    }
  }
  if (needsFollowUp && !state.disableAutoBackfill) {
    onNeedFollowUp();
  }
}

export async function handleHistorySyncPayloadImpl(
  state: BackfillRuntimeState,
  payload: MessagingHistorySetEvent,
  onNeedFollowUp: () => void,
): Promise<HistorySyncBatchStats> {
  const loaded = state.deps.loadAllowlist();
  const pullContacts = loaded.ok
    ? loaded.policy.contacts.filter((c) => c.allowPull === true)
    : [];
  const { stats, byContact } = await processHistoryMessagesBatch(
    state,
    payload,
    pullContacts,
  );
  if (stats.ingestedCount > 0) {
    state.deps.recordAudit({
      source: "sidecar",
      action: "history_sync",
      decision: "ingested",
      count: stats.ingestedCount,
    });
  }
  if (
    state.pendingWaiter &&
    waiterMatchesPayload(state.pendingWaiter, payload)
  ) {
    const batch =
      byContact.get(state.pendingWaiter.contactJid) ?? emptyBatchProgress();
    settlePendingWaiter(state, batch);
  }
  recordInitialSyncProgress(
    state,
    pullContacts,
    byContact,
    payload.syncType,
    onNeedFollowUp,
  );
  return stats;
}

export function buildBackfillSummary(
  state: BackfillRuntimeState,
): BackfillSummary {
  const loaded = state.deps.loadAllowlist();
  const pullContacts = loaded.ok
    ? loaded.policy.contacts.filter((c) => c.allowPull === true)
    : [];
  const contacts: BackfillContactStatus[] = pullContacts.map((c) => {
    const existing = state.statuses.get(c.jid);
    return existing
      ? { ...existing, label: c.label }
      : {
          jid: c.jid,
          label: c.label,
          state: "idle",
          ingestedCount: 0,
          pagesFetched: 0,
          lastSyncedAt: null,
          note: null,
        };
  });
  return {
    running: state.activeRun !== null,
    lastRunAt: state.lastRunAt,
    totalHistoryIngested: state.totalHistoryIngested,
    contacts,
  };
}

export function clearBackfillContactState(
  state: BackfillRuntimeState,
  jid: string,
): void {
  const norm = normalizeJid(jid);
  for (const key of Array.from(state.statuses.keys())) {
    if (normalizeJid(key) === norm) state.statuses.delete(key);
  }
  if (
    state.pendingWaiter &&
    normalizeJid(state.pendingWaiter.contactJid) === norm
  ) {
    settlePendingWaiter(state, null);
  }
}

export function resetBackfillRuntime(
  state: BackfillRuntimeState,
  markClosed: boolean,
): void {
  if (markClosed) state.closed = true;
  if (state.autoTimer) clearTimeout(state.autoTimer);
  state.autoTimer = null;
  settlePendingWaiter(state, null);
  if (!markClosed) state.statuses.clear();
}
