import {
  errorMessage,
  type CanonicalIndividualJid,
  type ContactEntry,
} from "../../../shared/types.ts";
import type { MessagingHistorySetEvent } from "../contracts/socket_types.ts";
import type {
  BackfillContactState,
  BackfillContactStatus,
  BackfillRunResult,
  BackfillSummary,
  HistorySyncBatchStats,
} from "../contracts/history_types.ts";
import {
  buildInitialAnchorPlan,
  didCursorAdvanceOlder,
  ON_DEMAND_PAGE_SIZE,
  selectPullBackfillTargets,
  type ContactBatchProgress,
  type HistoryCursor,
} from "../domain/history_cursor.ts";
import {
  buildBackfillSummary,
  clearBackfillContactState,
  handleHistorySyncPayloadImpl,
  resetBackfillRuntime,
  settlePendingWaiter,
  upsertBackfillStatus,
  type BackfillRuntimeState,
  type HistoryBackfillDeps,
  type PendingOnDemandWaiter,
} from "./history_sync_ingest.ts";

const DEFAULT_PAGE_DELAY_MS = 350;
const DEFAULT_PAGE_TIMEOUT_MS = 12_000;
const AUTO_BACKFILL_DEBOUNCE_MS = 1_500;
const MAX_PAGES_PER_CONTACT = 40;

export interface HistoryBackfillService {
  handleHistorySyncPayload(
    payload: MessagingHistorySetEvent,
  ): Promise<HistorySyncBatchStats>;
  backfillContacts(targetJid?: string): Promise<BackfillRunResult>;
  notifyAnchorAvailable(contactJid: CanonicalIndividualJid): void;
  scheduleAutoBackfill(
    targetJid?: CanonicalIndividualJid,
    delayMs?: number,
  ): void;
  clearContactStatus(jid: string): void;
  getSummary(): BackfillSummary;
  resetSession(): void;
  close(): void;
}

interface PageLoopContext {
  cursor: HistoryCursor;
  altRemote: string | null;
  ingestedTotal: number;
  pagesFetched: number;
}

function sleepUnref(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolvePromise) => {
    const timer = setTimeout(resolvePromise, ms);
    if (typeof timer.unref === "function") timer.unref();
  });
}

async function fetchSingleOnDemandPage(
  state: BackfillRuntimeState,
  contactJid: CanonicalIndividualJid,
  cursor: HistoryCursor,
): Promise<
  | { ok: true; batch: ContactBatchProgress | null }
  | { ok: false; error: string }
> {
  let resolveBatch!: (batch: ContactBatchProgress | null) => void;
  const waitPromise = new Promise<ContactBatchProgress | null>((res) => {
    resolveBatch = res;
  });
  const waiter: PendingOnDemandWaiter = {
    contactJid,
    requestId: null,
    settled: false,
    timer: null,
    resolve: resolveBatch,
  };
  state.pendingWaiter = waiter;
  try {
    const reqId = await state.deps.fetchMessageHistory(
      ON_DEMAND_PAGE_SIZE,
      { id: cursor.id, remoteJid: cursor.remoteJid, fromMe: cursor.fromMe },
      cursor.timestampSec,
    );
    if (!waiter.settled) {
      waiter.requestId = reqId || null;
      waiter.timer = setTimeout(() => {
        if (state.pendingWaiter === waiter) settlePendingWaiter(state, null);
      }, state.pageTimeoutMs);
      if (typeof waiter.timer.unref === "function") waiter.timer.unref();
    }
    return { ok: true, batch: await waitPromise };
  } catch (err) {
    if (state.pendingWaiter === waiter) settlePendingWaiter(state, null);
    return { ok: false, error: errorMessage(err) };
  }
}

function finishContactBackfill(
  state: BackfillRuntimeState,
  contact: ContactEntry,
  finalState: BackfillContactState,
  ctx: Pick<PageLoopContext, "ingestedTotal" | "pagesFetched">,
  note: string,
): { status: BackfillContactStatus; ingestedCount: number } {
  const prev = state.statuses.get(contact.jid);
  const status = upsertBackfillStatus(state, contact, {
    state: finalState,
    ingestedCount: (prev?.ingestedCount ?? 0) + ctx.ingestedTotal,
    pagesFetched: (prev?.pagesFetched ?? 0) + ctx.pagesFetched,
    lastSyncedAt: new Date(state.deps.nowFn()).toISOString(),
    note,
  });
  return { status, ingestedCount: ctx.ingestedTotal };
}

function canContinueBackfill(
  state: BackfillRuntimeState,
  jid: CanonicalIndividualJid,
  epoch: number,
): boolean {
  if (
    state.closed ||
    !state.deps.isConnected() ||
    state.deps.getConnectEpoch() !== epoch
  ) {
    return false;
  }
  const loaded = state.deps.loadAllowlist();
  return (
    loaded.ok &&
    loaded.policy.contacts.some((c) => c.jid === jid && c.allowPull === true)
  );
}

async function stepBackfillPage(
  state: BackfillRuntimeState,
  contact: ContactEntry,
  ctx: PageLoopContext,
  page: number,
): Promise<{ done: boolean; state?: BackfillContactState; note?: string }> {
  const res = await fetchSingleOnDemandPage(state, contact.jid, ctx.cursor);
  if (!res.ok) return { done: true, state: "error", note: res.error };
  if (res.batch === null) {
    if (page === 0 && ctx.altRemote) {
      ctx.cursor = { ...ctx.cursor, remoteJid: ctx.altRemote };
      ctx.altRemote = null;
      return { done: false };
    }
    return { done: true, state: "timed_out", note: "No response from phone." };
  }
  ctx.pagesFetched += 1;
  ctx.ingestedTotal += res.batch.ingestedCount;
  if (res.batch.reachedTtlBoundary) {
    return { done: true, state: "complete", note: "Reached 14-day TTL." };
  }
  if (
    res.batch.rawCount === 0 ||
    !didCursorAdvanceOlder(ctx.cursor, res.batch.oldestCursor)
  ) {
    return { done: true, state: "complete", note: "Reached start of chat." };
  }
  ctx.cursor = res.batch.oldestCursor;
  await sleepUnref(state.pageDelayMs);
  return { done: false };
}

async function backfillSingleContact(
  state: BackfillRuntimeState,
  contact: ContactEntry,
  epoch: number,
): Promise<{ status: BackfillContactStatus; ingestedCount: number }> {
  const anchor = state.deps.getOldestAnchorEvent(contact.jid);
  const zero = { ingestedTotal: 0, pagesFetched: 0 };
  if (!anchor) {
    const status = upsertBackfillStatus(state, contact, {
      state: "needs_anchor",
      note: "Needs 1 message or Reset & Re-Pair to seed initial anchor.",
    });
    return { status, ingestedCount: 0 };
  }
  if (state.deps.nowFn() - anchor.unixTs * 1000 >= state.deps.eventTtlMs) {
    return finishContactBackfill(
      state,
      contact,
      "complete",
      zero,
      "Oldest message already reaches 14-day TTL boundary.",
    );
  }
  const plan = buildInitialAnchorPlan(
    anchor,
    contact,
    state.deps.getMappedLid(contact.jid),
  );
  const ctx: PageLoopContext = {
    cursor: plan.cursor,
    altRemote: plan.alternateRemoteJid,
    ingestedTotal: 0,
    pagesFetched: 0,
  };
  upsertBackfillStatus(state, contact, {
    state: "syncing",
    note: "Syncing...",
  });
  for (let page = 0; page < MAX_PAGES_PER_CONTACT; page += 1) {
    if (!canContinueBackfill(state, contact.jid, epoch)) {
      return finishContactBackfill(state, contact, "idle", ctx, "Stopped.");
    }
    const step = await stepBackfillPage(state, contact, ctx, page);
    if (step.done) {
      return finishContactBackfill(
        state,
        contact,
        step.state ?? "complete",
        ctx,
        step.note ?? "",
      );
    }
  }
  return finishContactBackfill(
    state,
    contact,
    "complete",
    ctx,
    "Reached per-run page cap; run Sync again for older messages.",
  );
}

async function runBackfillBatch(
  state: BackfillRuntimeState,
  targetJid: string | undefined,
): Promise<BackfillRunResult> {
  if (!state.deps.isConnected()) {
    return {
      ok: false,
      ingestedCount: 0,
      contacts: Array.from(state.statuses.values()),
      error: "WhatsApp Web is not connected.",
    };
  }
  const loaded = state.deps.loadAllowlist();
  const selected = loaded.ok
    ? selectPullBackfillTargets(loaded.policy.contacts, targetJid)
    : { ok: false as const, error: loaded.error };
  if (!selected.ok) {
    return {
      ok: false,
      ingestedCount: 0,
      contacts: Array.from(state.statuses.values()),
      error: selected.error,
    };
  }
  const epoch = state.deps.getConnectEpoch();
  const results: BackfillContactStatus[] = [];
  let totalIngested = 0;
  for (const contact of selected.targets) {
    const step = await backfillSingleContact(state, contact, epoch);
    results.push(step.status);
    totalIngested += step.ingestedCount;
  }
  state.lastRunAt = new Date(state.deps.nowFn()).toISOString();
  state.deps.recordAudit({
    source: "sidecar",
    action: "history_backfill",
    decision: "completed",
    target: selected.targets.map((c) => `${c.label} (${c.phone})`),
    count: totalIngested,
  });
  return { ok: true, ingestedCount: totalIngested, contacts: results };
}

function backfillContactsImpl(
  state: BackfillRuntimeState,
  targetJid?: string,
): Promise<BackfillRunResult> {
  if (state.activeRun) return state.activeRun;
  const promise = runBackfillBatch(state, targetJid).finally(() => {
    if (state.activeRun === promise) state.activeRun = null;
  });
  state.activeRun = promise;
  return promise;
}

function scheduleAutoBackfillImpl(
  state: BackfillRuntimeState,
  targetJid: CanonicalIndividualJid | undefined,
  delayMs: number,
): void {
  if (state.closed || state.disableAutoBackfill) return;
  if (state.autoTimer) clearTimeout(state.autoTimer);
  state.autoTimer = setTimeout(() => {
    state.autoTimer = null;
    if (state.closed || !state.deps.isConnected()) return;
    void backfillContactsImpl(state, targetJid).catch(() => false);
  }, delayMs);
  if (typeof state.autoTimer.unref === "function") state.autoTimer.unref();
}

export function createHistoryBackfillService(
  deps: HistoryBackfillDeps,
): HistoryBackfillService {
  const state: BackfillRuntimeState = {
    deps,
    pageDelayMs: deps.pageDelayMs ?? DEFAULT_PAGE_DELAY_MS,
    pageTimeoutMs: deps.pageTimeoutMs ?? DEFAULT_PAGE_TIMEOUT_MS,
    disableAutoBackfill: Boolean(deps.disableAutoBackfill),
    statuses: new Map(),
    pendingWaiter: null,
    activeRun: null,
    autoTimer: null,
    lastRunAt: null,
    totalHistoryIngested: 0,
    closed: false,
  };
  return {
    handleHistorySyncPayload: (payload) =>
      handleHistorySyncPayloadImpl(state, payload, () =>
        scheduleAutoBackfillImpl(state, undefined, AUTO_BACKFILL_DEBOUNCE_MS),
      ),
    backfillContacts: (targetJid) => backfillContactsImpl(state, targetJid),
    notifyAnchorAvailable: (contactJid) => {
      const cur = state.statuses.get(contactJid);
      if (!cur || cur.state === "idle" || cur.state === "needs_anchor") {
        scheduleAutoBackfillImpl(state, contactJid, AUTO_BACKFILL_DEBOUNCE_MS);
      }
    },
    scheduleAutoBackfill: (targetJid, delayMs = AUTO_BACKFILL_DEBOUNCE_MS) =>
      scheduleAutoBackfillImpl(state, targetJid, delayMs),
    clearContactStatus: (jid) => clearBackfillContactState(state, jid),
    getSummary: () => buildBackfillSummary(state),
    resetSession: () => resetBackfillRuntime(state, false),
    close: () => resetBackfillRuntime(state, true),
  };
}
