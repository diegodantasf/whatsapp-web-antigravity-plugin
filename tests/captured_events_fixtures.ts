import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { saveAllowlist } from "../shared/allowlist_write.ts";
import type { BrowserCdpPage } from "./browser_cdp_harness.ts";

export interface SeedEventSpec {
  id: string;
  contactIndex: number;
  offsetSec: number;
  direction: "incoming" | "outgoing";
  text: string;
  source?: string;
}

export interface ClusterLayoutMetrics {
  name: string;
  open: boolean;
  outerHeight: number;
  outerScrollHeight: number;
  summaryHeight: number;
  messagesClientHeight: number;
  messagesScrollHeight: number;
  totalRows: number;
  clippedByClusterBox: boolean;
  canReachFirstAndLastRow: boolean;
}

export interface EventsLayoutSnapshot {
  eventsListClientHeight: number;
  eventsListScrollHeight: number;
  eventsListClientWidth: number;
  eventsListScrollWidth: number;
  clusters: ClusterLayoutMetrics[];
}

const SAMPLE_CONTACTS = [
  {
    jid: "5511999991111@s.whatsapp.net",
    phone: "+5511999991111",
    label: "Alice Silva",
    allowPull: true,
    allowSend: true,
  },
  {
    jid: "5511999992222@s.whatsapp.net",
    phone: "+5511999992222",
    label: "Bob Santos",
    allowPull: true,
    allowSend: false,
  },
  {
    jid: "5511999993333@s.whatsapp.net",
    phone: "+5511999993333",
    label: "Carol Oliveira",
    allowPull: true,
    allowSend: false,
  },
] as const;

export function makeEventRecord(spec: SeedEventSpec, nowSec: number): string {
  const contact = SAMPLE_CONTACTS[spec.contactIndex];
  const ts = nowSec - spec.offsetSec;
  return JSON.stringify({
    id: spec.id,
    timestamp: new Date(ts * 1000).toISOString(),
    unixTs: ts,
    contactJid: contact.jid,
    contactPhone: contact.phone,
    contactLabel: contact.label,
    direction: spec.direction,
    type: "text",
    text: spec.text,
    pushName: contact.label.split(" ")[0],
    source: spec.source ?? "live",
  });
}

export function seedContactsAndEvents(
  dataDir: string,
  specs: readonly SeedEventSpec[],
): void {
  saveAllowlist({ contacts: SAMPLE_CONTACTS.map((c) => ({ ...c })) }, dataDir);
  const nowSec = Math.floor(Date.now() / 1000);
  const lines = specs.map((s) => makeEventRecord(s, nowSec));
  writeFileSync(
    join(dataDir, "events.jsonl"),
    `${lines.join("\n")}\n`,
    "utf-8",
  );
}

export function buildMultiContactSpecs(): SeedEventSpec[] {
  const specs: SeedEventSpec[] = [];
  for (let i = 0; i < 12; i++) {
    specs.push({
      id: `ev_alice_${i + 1}`,
      contactIndex: 0,
      offsetSec: (30 - i) * 60,
      direction: i % 2 === 0 ? "incoming" : "outgoing",
      text: `Alice message #${i + 1}: Checking flight details and hotel booking confirmation.`,
      source: i < 4 ? "history" : "live",
    });
  }
  for (let i = 0; i < 8; i++) {
    specs.push({
      id: `ev_bob_${i + 1}`,
      contactIndex: 1,
      offsetSec: (60 - i) * 60,
      direction: i % 2 === 0 ? "incoming" : "outgoing",
      text: `Bob message #${i + 1}: Send the dinner restaurant address please.`,
      source: "live",
    });
  }
  for (let i = 0; i < 6; i++) {
    specs.push({
      id: `ev_carol_${i + 1}`,
      contactIndex: 2,
      offsetSec: (90 - i) * 60,
      direction: "incoming",
      text: `Carol message #${i + 1}: Confirmed for Sunday brunch!`,
      source: "history",
    });
  }
  return specs;
}

export function buildStarvationSpecs(): SeedEventSpec[] {
  const specs: SeedEventSpec[] = [];
  for (let i = 0; i < 60; i++) {
    specs.push({
      id: `ev_alice_bulk_${i + 1}`,
      contactIndex: 0,
      offsetSec: (70 - i) * 30,
      direction: "incoming",
      text: `Alice bulk message #${i + 1}`,
    });
  }
  for (let i = 0; i < 5; i++) {
    specs.push({
      id: `ev_bob_earlier_${i + 1}`,
      contactIndex: 1,
      offsetSec: 5000 + (5 - i) * 60,
      direction: "incoming",
      text: `Bob earlier message #${i + 1}`,
    });
  }
  return specs;
}

export async function readClusterMetrics(
  page: BrowserCdpPage,
): Promise<EventsLayoutSnapshot> {
  return page.evaluate(`(() => {
    const list = document.getElementById("events-list");
    const clusters = Array.from(list.querySelectorAll(".contact-cluster")).map((d) => {
      const rect = d.getBoundingClientRect();
      const summary = d.querySelector(".cluster-summary");
      const summaryRect = summary ? summary.getBoundingClientRect() : { height: 0 };
      const msgs = d.querySelector(".cluster-messages");
      const msgRect = msgs ? msgs.getBoundingClientRect() : { height: 0 };
      const rows = Array.from(d.querySelectorAll(".event-row"));
      let canReachFirstAndLastRow = false;
      if (d.open && rows.length > 0 && msgs) {
        const scroller = msgs.scrollHeight > msgs.clientHeight + 2 ? msgs : list;
        const first = rows[0];
        const last = rows[rows.length - 1];
        scroller.scrollTop = 0;
        const fRect = first.getBoundingClientRect();
        const cRectTop = scroller.getBoundingClientRect();
        const firstVisible = fRect.top >= cRectTop.top - 2 && fRect.bottom <= cRectTop.bottom + 2;
        scroller.scrollTop = scroller.scrollHeight;
        const lRect = last.getBoundingClientRect();
        const cRectBot = scroller.getBoundingClientRect();
        const lastVisible = lRect.top >= cRectBot.top - 2 && lRect.bottom <= cRectBot.bottom + 2;
        scroller.scrollTop = 0;
        canReachFirstAndLastRow = firstVisible && lastVisible;
      }
      return {
        name: d.querySelector(".cluster-name")?.textContent ?? "",
        open: d.open,
        outerHeight: Math.round(rect.height),
        outerScrollHeight: d.scrollHeight,
        summaryHeight: Math.round(summaryRect.height),
        messagesClientHeight: Math.round(msgRect.height),
        messagesScrollHeight: msgs ? msgs.scrollHeight : 0,
        totalRows: rows.length,
        clippedByClusterBox: d.scrollHeight > rect.height + 2,
        canReachFirstAndLastRow,
      };
    });
    return {
      eventsListClientHeight: list.clientHeight,
      eventsListScrollHeight: list.scrollHeight,
      eventsListClientWidth: list.clientWidth,
      eventsListScrollWidth: list.scrollWidth,
      clusters,
    };
  })()`);
}
