import type { CanonicalIndividualJid } from "../../../shared/types.ts";

export type BackfillContactState =
  "idle" | "syncing" | "complete" | "needs_anchor" | "timed_out" | "error";

export interface BackfillContactStatus {
  jid: CanonicalIndividualJid;
  label: string;
  state: BackfillContactState;
  ingestedCount: number;
  pagesFetched: number;
  lastSyncedAt: string | null;
  note: string | null;
}

export interface BackfillSummary {
  running: boolean;
  lastRunAt: string | null;
  totalHistoryIngested: number;
  contacts: BackfillContactStatus[];
}

export interface BackfillRunResult {
  ok: boolean;
  ingestedCount: number;
  contacts: BackfillContactStatus[];
  error?: string;
}

export interface HistorySyncBatchStats {
  rawMatchedCount: number;
  ingestedCount: number;
  skippedExpiredCount: number;
}
