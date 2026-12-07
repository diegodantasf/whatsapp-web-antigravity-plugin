import { loadAllowlist } from "../../../shared/allowlist_read.ts";
import { saveAllowlist } from "../../../shared/allowlist_write.ts";
import {
  normalizeJid,
  toCanonicalIndividualJid,
  toCanonicalLidJid,
} from "../../../shared/jid.ts";
import type {
  CanonicalIndividualJid,
  CanonicalLidJid,
  ContactEntry,
} from "../../../shared/types.ts";
import type {
  BaileysIncomingMessage,
  RecordLidMappingOptions,
  SocketUserInfo,
} from "../contracts/engine_types.ts";
import {
  resolveMessageCandidates,
  type MessageCandidateResolution,
} from "./message_candidates.ts";
import {
  createPredecryptCache,
  type PredecryptCache,
} from "./predecrypt_cache.ts";

const LID_LOOKUP_TIMEOUT_MS = 4000;

export interface LidRegistryDeps {
  overrideDataDir?: string;
  initialOwnJids?: readonly string[];
  nowFn: () => number;
  lookupLidForPn: (pnJid: string) => Promise<string | null | undefined>;
  lookupPnForLid: (lidJid: string) => Promise<string | null | undefined>;
  getConnectEpoch: () => number;
}

export interface LidRegistry {
  seedFromAllowlist(): void;
  syncOwnAccountJids(meObj: SocketUserInfo | null | undefined): void;
  refreshPullAllowlistCache(force?: boolean): void;
  shouldIgnoreJid(rawJid: unknown): boolean;
  getMappedLid(pnJid: CanonicalIndividualJid): CanonicalLidJid | undefined;
  getMappedPn(lidJid: CanonicalLidJid): CanonicalIndividualJid | undefined;
  resolveLidForPn(
    pnJid: CanonicalIndividualJid,
  ): Promise<CanonicalLidJid | undefined>;
  prefetchAllowlistLids(expectedEpoch?: number): Promise<void>;
  recordLidMapping(
    pnRaw: string,
    lidRaw: string,
    opts?: RecordLidMappingOptions,
  ): boolean;
  resolveCandidatesForMessage(
    waMsg: BaileysIncomingMessage,
  ): Promise<MessageCandidateResolution>;
  clearSessionState(): void;
}

interface LidRegistryState {
  readonly deps: LidRegistryDeps;
  readonly predecrypt: PredecryptCache;
  readonly lidToPn: Map<CanonicalLidJid, CanonicalIndividualJid>;
  readonly pnToLid: Map<CanonicalIndividualJid, CanonicalLidJid>;
}

async function raceWithTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_res, rej) => {
        timer = setTimeout(
          () => rej(new Error("lid lookup timeout")),
          timeoutMs,
        );
        if (typeof timer.unref === "function") {
          timer.unref();
        }
      }),
    ]);
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
  }
}

function hasLidHijackConflict(
  contacts: readonly ContactEntry[],
  state: LidRegistryState,
  pn: CanonicalIndividualJid,
  lid: CanonicalLidJid,
  authoritative: boolean,
): boolean {
  const otherBound = contacts.find(
    (c) =>
      Boolean(c.lid) &&
      normalizeJid(c.lid) === lid &&
      normalizeJid(c.jid) !== pn,
  );
  if (otherBound) {
    return true;
  }
  const existingPnForLid = state.lidToPn.get(lid);
  if (!authoritative && existingPnForLid && existingPnForLid !== pn) {
    return true;
  }
  const allowEntry = contacts.find((c) => normalizeJid(c.jid) === pn);
  return (
    !authoritative &&
    Boolean(allowEntry?.lid) &&
    normalizeJid(allowEntry?.lid) !== lid
  );
}

function recordLidMappingImpl(
  state: LidRegistryState,
  pnRaw: string,
  lidRaw: string,
  opts: RecordLidMappingOptions = {},
): boolean {
  const persistAllowlist = opts.persistAllowlist ?? true;
  const authoritative = opts.authoritative ?? false;
  const pn = toCanonicalIndividualJid(pnRaw);
  const lid = toCanonicalLidJid(lidRaw);
  if (!pn || !lid) {
    return false;
  }

  const loaded = loadAllowlist(state.deps.overrideDataDir);
  if (
    !loaded.ok ||
    hasLidHijackConflict(loaded.policy.contacts, state, pn, lid, authoritative)
  ) {
    return false;
  }
  // Evict stale reverse entries so rotated/old LIDs never remain authorized.
  const prevLid = state.pnToLid.get(pn);
  if (prevLid && prevLid !== lid) {
    state.lidToPn.delete(prevLid);
  }
  const prevPn = state.lidToPn.get(lid);
  if (prevPn && prevPn !== pn) {
    state.pnToLid.delete(prevPn);
  }

  state.lidToPn.set(lid, pn);
  state.pnToLid.set(pn, lid);

  const allowEntry = loaded.policy.contacts.find(
    (c) => normalizeJid(c.jid) === pn,
  );
  if (persistAllowlist && allowEntry && allowEntry.lid !== lid) {
    allowEntry.lid = lid;
    allowEntry.updatedAt = new Date(state.deps.nowFn()).toISOString();
    saveAllowlist(loaded.policy, state.deps.overrideDataDir);
  }
  state.predecrypt.refresh(true);
  return true;
}

async function resolveLidForPnImpl(
  state: LidRegistryState,
  pnJid: CanonicalIndividualJid,
): Promise<CanonicalLidJid | undefined> {
  const cached = state.pnToLid.get(pnJid);
  if (cached) {
    return cached;
  }
  try {
    const raw = await raceWithTimeout(
      state.deps.lookupLidForPn(pnJid),
      LID_LOOKUP_TIMEOUT_MS,
    );
    return toCanonicalLidJid(raw) ?? undefined;
  } catch {
    return undefined;
  }
}

function mergePrefetchedLidsIntoAllowlist(
  state: LidRegistryState,
  foundMap: ReadonlyMap<CanonicalIndividualJid, CanonicalLidJid>,
): void {
  const fresh = loadAllowlist(state.deps.overrideDataDir);
  if (!fresh.ok) {
    return;
  }
  let changed = false;
  for (const [pnJid, foundLid] of foundMap.entries()) {
    const entry = fresh.policy.contacts.find(
      (c) => normalizeJid(c.jid) === pnJid,
    );
    if (!entry || entry.lid) {
      continue;
    }
    const otherAllow = fresh.policy.contacts.find(
      (c) =>
        Boolean(c.lid) &&
        normalizeJid(c.lid) === foundLid &&
        normalizeJid(c.jid) !== pnJid,
    );
    const existingPn = state.lidToPn.get(foundLid);
    if (otherAllow || (existingPn && existingPn !== pnJid)) {
      continue;
    }
    entry.lid = foundLid;
    entry.updatedAt = new Date(state.deps.nowFn()).toISOString();
    state.lidToPn.set(foundLid, pnJid);
    state.pnToLid.set(pnJid, foundLid);
    changed = true;
  }
  if (changed) {
    saveAllowlist(fresh.policy, state.deps.overrideDataDir);
  }
  state.predecrypt.refresh(true);
}

async function prefetchAllowlistLidsImpl(
  state: LidRegistryState,
  expectedEpoch?: number,
): Promise<void> {
  const initial = loadAllowlist(state.deps.overrideDataDir);
  if (!initial.ok) {
    return;
  }
  const toLookup: CanonicalIndividualJid[] = [];
  for (const c of initial.policy.contacts) {
    if (c.lid) {
      recordLidMappingImpl(state, c.jid, c.lid, {
        persistAllowlist: false,
        authoritative: true,
      });
    } else {
      toLookup.push(c.jid);
    }
  }
  const foundMap = new Map<CanonicalIndividualJid, CanonicalLidJid>();
  for (const pnJid of toLookup) {
    if (
      expectedEpoch !== undefined &&
      expectedEpoch !== state.deps.getConnectEpoch()
    ) {
      return;
    }
    const foundLid = await resolveLidForPnImpl(state, pnJid);
    if (foundLid) {
      foundMap.set(pnJid, foundLid);
    }
  }
  if (
    expectedEpoch !== undefined &&
    expectedEpoch !== state.deps.getConnectEpoch()
  ) {
    return;
  }
  if (foundMap.size === 0) {
    state.predecrypt.refresh(true);
    return;
  }
  mergePrefetchedLidsIntoAllowlist(state, foundMap);
}

function seedFromAllowlistImpl(state: LidRegistryState): void {
  const loaded = loadAllowlist(state.deps.overrideDataDir);
  if (!loaded.ok) {
    return;
  }
  for (const c of loaded.policy.contacts) {
    if (c.lid) {
      recordLidMappingImpl(state, c.jid, c.lid, {
        persistAllowlist: false,
        authoritative: true,
      });
    }
  }
}

export function createLidRegistry(deps: LidRegistryDeps): LidRegistry {
  const state: LidRegistryState = {
    deps,
    predecrypt: createPredecryptCache(
      deps.overrideDataDir,
      deps.initialOwnJids,
    ),
    lidToPn: new Map(),
    pnToLid: new Map(),
  };
  return {
    seedFromAllowlist: () => seedFromAllowlistImpl(state),
    syncOwnAccountJids: state.predecrypt.syncOwnAccountJids,
    refreshPullAllowlistCache: state.predecrypt.refresh,
    shouldIgnoreJid: state.predecrypt.shouldIgnoreJid,
    getMappedLid: (pnJid) => state.pnToLid.get(pnJid),
    getMappedPn: (lidJid) => state.lidToPn.get(lidJid),
    resolveLidForPn: (pnJid) => resolveLidForPnImpl(state, pnJid),
    prefetchAllowlistLids: (expectedEpoch) =>
      prefetchAllowlistLidsImpl(state, expectedEpoch),
    recordLidMapping: (pnRaw, lidRaw, opts) =>
      recordLidMappingImpl(state, pnRaw, lidRaw, opts),
    resolveCandidatesForMessage: (waMsg) =>
      resolveMessageCandidates(waMsg, {
        getMappedPn: (lid) => state.lidToPn.get(lid),
        getMappedLid: (pn) => state.pnToLid.get(pn),
        lookupRemotePnForLid: deps.lookupPnForLid,
        recordInMemoryMapping: (pn, lid) =>
          recordLidMappingImpl(state, pn, lid, { persistAllowlist: false }),
      }),
    clearSessionState: () => {
      state.predecrypt.clearOwnAccountJids();
      state.lidToPn.clear();
      state.pnToLid.clear();
    },
  };
}
