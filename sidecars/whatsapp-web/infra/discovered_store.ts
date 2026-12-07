import { readTextFileOrNull } from "../../../shared/fs_read.ts";
import {
  atomicWriteText,
  removeFileIfExists,
} from "../../../shared/fs_write.ts";
import {
  isGroupOrSpecialJid,
  isLidJid,
  jidToPhone,
  normalizeJid,
  sanitizeLabel,
  toCanonicalIndividualJid,
  toCanonicalLidJid,
} from "../../../shared/jid.ts";
import {
  isPlainObject,
  ownProp,
  parseJsonUnknown,
} from "../../../shared/json.ts";
import { isTimestampExpired } from "../../../shared/ttl.ts";
import type {
  CanonicalIndividualJid,
  CanonicalLidJid,
  DiscoveredContact,
} from "../../../shared/types.ts";
import type { EncryptedSqliteStore } from "../contracts/storage_types.ts";
import type { AtRestCipher } from "./dpapi_key_store.ts";

const MAX_DISCOVERED_CONTACTS = 500;
const DISCOVERED_PERSIST_DEBOUNCE_MS = 2000;

export interface RecordDiscoveredInput {
  jid?: string | null;
  lid?: string | null;
  name?: string | null;
  pushName?: string | null;
  persist?: boolean;
}

export interface DiscoveredStoreDeps {
  filePath: string;
  eventTtlMs: number;
  nowFn: () => number;
  cipher?: AtRestCipher;
  sqliteStore?: EncryptedSqliteStore;
  getMappedPn: (lid: CanonicalLidJid) => CanonicalIndividualJid | undefined;
  getMappedLid: (pn: CanonicalIndividualJid) => CanonicalLidJid | undefined;
  onObserveLidMapping: (
    pn: CanonicalIndividualJid,
    lid: CanonicalLidJid,
  ) => void;
}

export interface DiscoveredStore {
  loadFromDisk(): void;
  pruneExpired(nowMs?: number): number;
  record(input: RecordDiscoveredInput): void;
  schedulePersist(): void;
  flush(): boolean;
  clear(): void;
  getByJid(jid: CanonicalIndividualJid): DiscoveredContact | undefined;
  listUnselected(
    allowedJids: ReadonlySet<string>,
    limit?: number,
  ): DiscoveredContact[];
  close(): void;
}

interface DiscoveredStoreState {
  readonly deps: DiscoveredStoreDeps;
  readonly contacts: Map<CanonicalIndividualJid, DiscoveredContact>;
  persistTimer: ReturnType<typeof setTimeout> | null;
  dirty: boolean;
}

function flushImpl(state: DiscoveredStoreState): boolean {
  if (state.persistTimer) {
    clearTimeout(state.persistTimer);
    state.persistTimer = null;
  }
  state.dirty = false;
  try {
    const list = Array.from(state.contacts.values())
      .sort((a, b) => (b.lastSeenAt || "").localeCompare(a.lastSeenAt || ""))
      .slice(0, MAX_DISCOVERED_CONTACTS);
    if (state.deps.sqliteStore) {
      state.deps.sqliteStore.replaceDiscovered(list);
      return true;
    }
    const payload = state.deps.cipher
      ? state.deps.cipher.encryptDiscovered(list)
      : list;
    atomicWriteText(
      state.deps.filePath,
      `${JSON.stringify(payload, null, 2)}\n`,
    );
    return true;
  } catch {
    return false;
  }
}

function schedulePersistImpl(state: DiscoveredStoreState): void {
  state.dirty = true;
  if (state.persistTimer) {
    return;
  }
  state.persistTimer = setTimeout(() => {
    state.persistTimer = null;
    if (state.dirty) {
      flushImpl(state);
    }
  }, DISCOVERED_PERSIST_DEBOUNCE_MS);
  if (typeof state.persistTimer.unref === "function") {
    state.persistTimer.unref();
  }
}

function parseDiscoveredEntry(
  item: unknown,
  nowMs: number,
  eventTtlMs: number,
): DiscoveredContact | null {
  if (!isPlainObject(item)) {
    return null;
  }
  const jid = toCanonicalIndividualJid(ownProp(item, "jid"));
  const rawLastSeen = ownProp(item, "lastSeenAt");
  const tsMs =
    typeof rawLastSeen === "string" ? Date.parse(rawLastSeen) : Number.NaN;
  if (
    !jid ||
    typeof rawLastSeen !== "string" ||
    isTimestampExpired(tsMs, nowMs, eventTtlMs)
  ) {
    return null;
  }
  const lid = toCanonicalLidJid(ownProp(item, "lid")) ?? undefined;
  const rawName = ownProp(item, "name");
  const rawPush = ownProp(item, "pushName");
  return {
    jid,
    phone: jidToPhone(jid),
    lid,
    name: sanitizeLabel(typeof rawName === "string" ? rawName : ""),
    pushName: sanitizeLabel(typeof rawPush === "string" ? rawPush : ""),
    lastSeenAt: rawLastSeen,
  };
}

function loadFromDiskImpl(state: DiscoveredStoreState): void {
  const nowMs = state.deps.nowFn();
  if (state.deps.sqliteStore) {
    const stored = state.deps.sqliteStore.listDiscovered();
    let droppedFromDb = 0;
    for (const item of stored) {
      const clean = parseDiscoveredEntry(item, nowMs, state.deps.eventTtlMs);
      if (clean) state.contacts.set(clean.jid, clean);
      else droppedFromDb += 1;
    }
    if (droppedFromDb > 0) flushImpl(state);
  }
  const raw = readTextFileOrNull(state.deps.filePath);
  if (raw === null) {
    return;
  }
  const parsed = parseJsonUnknown(raw);
  if (!parsed.ok) {
    return;
  }
  let rawList: unknown = parsed.value;
  let migratedPlaintext = false;
  if (state.deps.cipher) {
    const dec = state.deps.cipher.decryptDiscoveredOrLegacy(parsed.value);
    if (!dec) return;
    rawList = dec.value;
    migratedPlaintext = dec.wasPlaintext;
  }
  if (!Array.isArray(rawList)) {
    return;
  }
  let dropped = 0;
  for (const item of rawList) {
    const clean = parseDiscoveredEntry(item, nowMs, state.deps.eventTtlMs);
    if (clean) {
      state.contacts.set(clean.jid, clean);
    } else {
      dropped += 1;
    }
  }
  if (state.deps.sqliteStore) {
    flushImpl(state);
    removeFileIfExists(state.deps.filePath);
    return;
  }
  if (dropped > 0 || migratedPlaintext) {
    flushImpl(state);
  }
}

function pruneExpiredImpl(state: DiscoveredStoreState, nowMs: number): number {
  let removed = 0;
  for (const [jid, contact] of state.contacts.entries()) {
    const tsMs = Date.parse(contact.lastSeenAt);
    if (isTimestampExpired(tsMs, nowMs, state.deps.eventTtlMs)) {
      state.contacts.delete(jid);
      removed += 1;
    }
  }
  if (removed > 0) {
    flushImpl(state);
  }
  return removed;
}

function resolveDiscoveredPair(
  state: DiscoveredStoreState,
  input: RecordDiscoveredInput,
): {
  pnJid: CanonicalIndividualJid;
  normLid: CanonicalLidJid | undefined;
} | null {
  if (!input.jid || isGroupOrSpecialJid(input.jid)) return null;
  let normLid = toCanonicalLidJid(input.lid) ?? undefined;
  let pnJid = toCanonicalIndividualJid(input.jid);

  if (!pnJid && isLidJid(input.jid)) {
    const canonicalLid = toCanonicalLidJid(input.jid);
    if (!canonicalLid) return null;
    normLid = canonicalLid;
    const mappedPn = state.deps.getMappedPn(canonicalLid);
    if (!mappedPn) return null;
    pnJid = mappedPn;
  }
  return pnJid ? { pnJid, normLid } : null;
}

function recordImpl(
  state: DiscoveredStoreState,
  input: RecordDiscoveredInput,
): void {
  const pair = resolveDiscoveredPair(state, input);
  if (!pair) return;
  const { pnJid, normLid } = pair;

  // Never persist into allowlist.json from discovered contact traffic.
  if (normLid) {
    state.deps.onObserveLidMapping(pnJid, normLid);
  }

  const existing = state.contacts.get(pnJid);
  const cleanName = sanitizeLabel(
    typeof input.name === "string" ? input.name : "",
  );
  const cleanPush = sanitizeLabel(
    typeof input.pushName === "string" ? input.pushName : "",
  );
  state.contacts.set(pnJid, {
    jid: pnJid,
    phone: jidToPhone(pnJid),
    lid: normLid ?? existing?.lid ?? state.deps.getMappedLid(pnJid),
    name: cleanName || existing?.name || "",
    pushName: cleanPush || existing?.pushName || "",
    lastSeenAt: new Date(state.deps.nowFn()).toISOString(),
  });
  if (input.persist !== false) {
    schedulePersistImpl(state);
  }
}

export function createDiscoveredStore(
  deps: DiscoveredStoreDeps,
): DiscoveredStore {
  const state: DiscoveredStoreState = {
    deps,
    contacts: new Map<CanonicalIndividualJid, DiscoveredContact>(),
    persistTimer: null,
    dirty: false,
  };

  return {
    loadFromDisk: () => loadFromDiskImpl(state),
    pruneExpired: (nowMs = deps.nowFn()) => pruneExpiredImpl(state, nowMs),
    record: (input) => recordImpl(state, input),
    schedulePersist: () => schedulePersistImpl(state),
    flush: () => flushImpl(state),
    clear: () => {
      state.contacts.clear();
      flushImpl(state);
    },
    getByJid: (jid) => state.contacts.get(jid),
    listUnselected: (allowedJids, limit = 100) =>
      Array.from(state.contacts.values())
        .filter((c) => !allowedJids.has(normalizeJid(c.jid)))
        .sort((a, b) => (b.lastSeenAt || "").localeCompare(a.lastSeenAt || ""))
        .slice(0, limit),
    close: () => {
      if (state.dirty) {
        flushImpl(state);
      } else if (state.persistTimer) {
        clearTimeout(state.persistTimer);
        state.persistTimer = null;
      }
    },
  };
}
