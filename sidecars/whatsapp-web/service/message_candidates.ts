import {
  isGroupOrSpecialJid,
  toCanonicalIndividualJid,
  toCanonicalLidJid,
} from "../../../shared/jid.ts";
import type {
  CanonicalIndividualJid,
  CanonicalLidJid,
} from "../../../shared/types.ts";
import type { BaileysIncomingMessage } from "../contracts/engine_types.ts";

export interface MessageCandidateResolution {
  blocked: boolean;
  reason: string | null;
  pnJid: CanonicalIndividualJid | null;
  lidJid: CanonicalLidJid | null;
  candidates: string[];
}

export interface MessageCandidateResolverDeps {
  getMappedPn: (lid: CanonicalLidJid) => CanonicalIndividualJid | undefined;
  getMappedLid: (pn: CanonicalIndividualJid) => CanonicalLidJid | undefined;
  lookupRemotePnForLid: (lidJid: string) => Promise<string | null | undefined>;
  recordInMemoryMapping: (
    pn: CanonicalIndividualJid,
    lid: CanonicalLidJid,
  ) => boolean;
}

function blockedResolution(reason: string): MessageCandidateResolution {
  return { blocked: true, reason, pnJid: null, lidJid: null, candidates: [] };
}

function extractKeyCandidates(
  waMsg: BaileysIncomingMessage,
): { ok: true; rawCandidates: string[] } | { ok: false; reason: string } {
  const key = waMsg.key;
  if (!key) {
    return { ok: false, reason: "missing_key" };
  }
  if (key.participant || key.participantAlt) {
    return { ok: false, reason: "group_or_special_blocked" };
  }
  if (typeof key.remoteJid !== "string" || !key.remoteJid) {
    return { ok: false, reason: "missing_key" };
  }
  const rawCandidates = [key.remoteJid];
  if (typeof key.remoteJidAlt === "string" && key.remoteJidAlt) {
    rawCandidates.push(key.remoteJidAlt);
  }
  return { ok: true, rawCandidates };
}

function classifyRawJidCandidates(rawCandidates: readonly string[]):
  | {
      ok: true;
      pnJid: CanonicalIndividualJid | null;
      lidJid: CanonicalLidJid | null;
    }
  | { ok: false; reason: string } {
  const pnSet = new Set<CanonicalIndividualJid>();
  const lidSet = new Set<CanonicalLidJid>();
  for (const raw of rawCandidates) {
    if (isGroupOrSpecialJid(raw)) {
      return { ok: false, reason: "group_or_special_blocked" };
    }
    const pn = toCanonicalIndividualJid(raw);
    if (pn) {
      pnSet.add(pn);
      continue;
    }
    const lid = toCanonicalLidJid(raw);
    if (lid) {
      lidSet.add(lid);
      continue;
    }
    return { ok: false, reason: "unsupported_jid_domain" };
  }
  if (pnSet.size > 1 || lidSet.size > 1) {
    return { ok: false, reason: "conflicting_jid_candidates" };
  }
  return {
    ok: true,
    pnJid: pnSet.size === 1 ? Array.from(pnSet)[0] : null,
    lidJid: lidSet.size === 1 ? Array.from(lidSet)[0] : null,
  };
}

async function resolvePnFromLidMapping(
  deps: MessageCandidateResolverDeps,
  pnJid: CanonicalIndividualJid | null,
  lidJid: CanonicalLidJid,
): Promise<
  | { ok: true; pnJid: CanonicalIndividualJid | null }
  | { ok: false; reason: string }
> {
  const knownMappedPn = deps.getMappedPn(lidJid) ?? null;
  if (knownMappedPn) {
    return pnJid && pnJid !== knownMappedPn
      ? { ok: false, reason: "lid_pn_conflict" }
      : { ok: true, pnJid: knownMappedPn };
  }
  if (pnJid) {
    return { ok: true, pnJid };
  }
  try {
    const resolved = await deps.lookupRemotePnForLid(lidJid);
    return { ok: true, pnJid: toCanonicalIndividualJid(resolved) };
  } catch {
    return { ok: true, pnJid: null };
  }
}

function reconcilePnLidPair(
  deps: MessageCandidateResolverDeps,
  pnJid: CanonicalIndividualJid,
  lidJid: CanonicalLidJid,
): boolean {
  const existingLid = deps.getMappedLid(pnJid);
  const existingPn = deps.getMappedPn(lidJid);
  if (
    (existingLid && existingLid !== lidJid) ||
    (existingPn && existingPn !== pnJid)
  ) {
    return false;
  }
  if (!existingLid && !existingPn) {
    deps.recordInMemoryMapping(pnJid, lidJid);
  }
  return true;
}

export async function resolveMessageCandidates(
  waMsg: BaileysIncomingMessage,
  deps: MessageCandidateResolverDeps,
): Promise<MessageCandidateResolution> {
  const extracted = extractKeyCandidates(waMsg);
  if (!extracted.ok) {
    return blockedResolution(extracted.reason);
  }
  const classified = classifyRawJidCandidates(extracted.rawCandidates);
  if (!classified.ok) {
    return blockedResolution(classified.reason);
  }

  let pnJid = classified.pnJid;
  const lidJid = classified.lidJid;
  if (lidJid) {
    const lidCheck = await resolvePnFromLidMapping(deps, pnJid, lidJid);
    if (!lidCheck.ok) {
      return blockedResolution(lidCheck.reason);
    }
    pnJid = lidCheck.pnJid;
  }
  if (pnJid && lidJid && !reconcilePnLidPair(deps, pnJid, lidJid)) {
    return blockedResolution("lid_pn_conflict");
  }

  const candidates = [pnJid, lidJid].filter(
    (v): v is CanonicalIndividualJid | CanonicalLidJid => v !== null,
  );
  return { blocked: false, reason: null, pnJid, lidJid, candidates };
}
