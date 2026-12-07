import {
  getAllowlistStatSig,
  loadAllowlist,
} from "../../../shared/allowlist_read.ts";
import {
  isGroupOrSpecialJid,
  isIndividualJid,
  isLidJid,
  normalizeJid,
} from "../../../shared/jid.ts";
import type { SocketUserInfo } from "../contracts/engine_types.ts";

export interface PredecryptCache {
  syncOwnAccountJids(meObj: SocketUserInfo | null | undefined): void;
  refresh(force?: boolean): void;
  shouldIgnoreJid(rawJid: unknown): boolean;
  clearOwnAccountJids(): void;
}

interface PredecryptCacheState {
  readonly overrideDataDir: string | undefined;
  readonly ownAccountJids: Set<string>;
  pullAllowedSet: Set<string>;
  allowlistCachedSig: string;
}

function refreshCacheImpl(state: PredecryptCacheState, force: boolean): void {
  const sig = getAllowlistStatSig(state.overrideDataDir);
  if (!force && sig === state.allowlistCachedSig) {
    return;
  }
  state.allowlistCachedSig = sig;
  const next = new Set<string>();
  const loaded = loadAllowlist(state.overrideDataDir);
  if (loaded.ok) {
    for (const contact of loaded.policy.contacts) {
      if (isIndividualJid(contact.jid) && contact.allowPull === true) {
        next.add(normalizeJid(contact.jid));
        // Only trust LIDs explicitly persisted on the allowlisted contact itself.
        if (contact.lid && isLidJid(contact.lid)) {
          next.add(normalizeJid(contact.lid));
        }
      }
    }
  }
  state.pullAllowedSet = next;
}

function shouldIgnoreJidImpl(
  state: PredecryptCacheState,
  rawJid: unknown,
): boolean {
  if (typeof rawJid !== "string" || !rawJid.trim()) {
    return true;
  }
  const norm = normalizeJid(rawJid);
  if (isGroupOrSpecialJid(norm)) {
    return true;
  }
  if (state.ownAccountJids.has(norm)) {
    return false;
  }
  refreshCacheImpl(state, false);
  return isIndividualJid(norm) || isLidJid(norm)
    ? !state.pullAllowedSet.has(norm)
    : true;
}

function syncOwnAccountJidsImpl(
  state: PredecryptCacheState,
  meObj: SocketUserInfo | null | undefined,
): void {
  if (!meObj) {
    return;
  }
  for (const raw of [meObj.id, meObj.lid]) {
    const norm = typeof raw === "string" ? normalizeJid(raw) : "";
    if (norm) {
      state.ownAccountJids.add(norm);
    }
  }
}

export function createPredecryptCache(
  overrideDataDir: string | undefined,
  initialOwnJids?: readonly string[],
): PredecryptCache {
  const ownAccountJids = new Set<string>();
  for (const raw of initialOwnJids ?? []) {
    const norm = normalizeJid(raw);
    if (norm) {
      ownAccountJids.add(norm);
    }
  }
  const state: PredecryptCacheState = {
    overrideDataDir,
    ownAccountJids,
    pullAllowedSet: new Set<string>(),
    allowlistCachedSig: "",
  };
  return {
    syncOwnAccountJids: (meObj) => syncOwnAccountJidsImpl(state, meObj),
    refresh: (force = false) => refreshCacheImpl(state, force),
    shouldIgnoreJid: (rawJid) => shouldIgnoreJidImpl(state, rawJid),
    clearOwnAccountJids: () => {
      state.ownAccountJids.clear();
    },
  };
}
