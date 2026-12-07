import { jidToPhone, toCanonicalIndividualJid } from "../../../shared/jid.ts";
import type { CanonicalIndividualJid } from "../../../shared/types.ts";
import type { OnWhatsAppResultItem } from "../contracts/engine_types.ts";

export interface ParsedPhoneTarget {
  digits: string;
  phone: string;
  jid: CanonicalIndividualJid;
}

export interface CanonicalWhatsAppResolution {
  jid: CanonicalIndividualJid;
  phone: string;
  resolvedFrom: string | null;
  verifiedOnWhatsApp: boolean | null;
}

const BR_WITH_NINTH_DIGIT_RE = /^55(\d{2})9([6-9]\d{7})$/;
const BR_WITHOUT_NINTH_DIGIT_RE = /^55(\d{2})([6-9]\d{7})$/;

export function buildPhoneLookupCandidates(digits: string): string[] {
  const candidates = [digits];
  const brWith9 = BR_WITH_NINTH_DIGIT_RE.exec(digits);
  if (brWith9) {
    candidates.push(`55${brWith9[1]}${brWith9[2]}`);
    return candidates;
  }
  const brWithout9 = BR_WITHOUT_NINTH_DIGIT_RE.exec(digits);
  if (brWithout9) {
    candidates.push(`55${brWithout9[1]}9${brWithout9[2]}`);
  }
  return candidates;
}

export function selectCanonicalWhatsAppHit(
  parsed: ParsedPhoneTarget,
  candidates: readonly string[],
  results: readonly OnWhatsAppResultItem[],
): CanonicalWhatsAppResolution {
  const allowedCandidateJids = new Set(
    candidates.map((digits) => `${digits}@s.whatsapp.net`),
  );
  const validHits: CanonicalIndividualJid[] = [];

  for (const item of results) {
    if (!item || item.exists !== true) {
      continue;
    }
    const canonical = toCanonicalIndividualJid(item.jid);
    if (canonical && allowedCandidateJids.has(canonical)) {
      validHits.push(canonical);
    }
  }

  const chosen = validHits.includes(parsed.jid) ? parsed.jid : validHits[0];
  if (chosen) {
    return {
      jid: chosen,
      phone: jidToPhone(chosen),
      resolvedFrom: chosen !== parsed.jid ? parsed.phone : null,
      verifiedOnWhatsApp: true,
    };
  }

  return {
    jid: parsed.jid,
    phone: parsed.phone,
    resolvedFrom: null,
    verifiedOnWhatsApp: false,
  };
}
