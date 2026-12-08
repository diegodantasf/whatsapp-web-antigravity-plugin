import assert from "node:assert/strict";
import { appendFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  startSidecarBrowserSession,
  waitForBrowserCondition,
  type BrowserCdpPage,
} from "./browser_cdp_harness.ts";
import {
  buildMultiContactSpecs,
  buildStarvationSpecs,
  makeEventRecord,
  readClusterMetrics,
  seedContactsAndEvents,
} from "./captured_events_fixtures.ts";
import { withTempDataDirAsync } from "./test_helpers.ts";

async function verifyLayoutAndScrolling(page: BrowserCdpPage): Promise<void> {
  await waitForBrowserCondition(
    page,
    'document.querySelectorAll("#events-list .contact-cluster").length === 3',
  );
  const metrics = await readClusterMetrics(page);
  assert.equal(page.consoleErrors.length, 0);
  assert.equal(page.pageErrors.length, 0);
  assert.equal(metrics.clusters.length, 3);
  assert.ok(
    metrics.eventsListScrollHeight > metrics.eventsListClientHeight,
    `Expected #events-list to be scrollable, got scrollHeight=${metrics.eventsListScrollHeight} clientHeight=${metrics.eventsListClientHeight}`,
  );
  for (const c of metrics.clusters) {
    assert.equal(
      c.clippedByClusterBox,
      false,
      `Cluster "${c.name}" clipped (outerHeight=${c.outerHeight}, outerScrollHeight=${c.outerScrollHeight})`,
    );
    assert.equal(
      c.canReachFirstAndLastRow,
      true,
      `Cluster "${c.name}" cannot scroll to both first and last rows`,
    );
  }
  await page.setViewport(380, 850);
  await new Promise((r) => setTimeout(r, 150));
  const narrow = await readClusterMetrics(page);
  assert.ok(
    narrow.eventsListScrollWidth <= narrow.eventsListClientWidth + 2,
    `Horizontal overflow at 380px: scrollWidth=${narrow.eventsListScrollWidth} > clientWidth=${narrow.eventsListClientWidth}`,
  );
}

async function verifyFairContactQuota(page: BrowserCdpPage): Promise<void> {
  await waitForBrowserCondition(
    page,
    'document.querySelectorAll("#events-list .contact-cluster").length >= 1',
  );
  const names = await page.evaluate<string[]>(
    'Array.from(document.querySelectorAll("#events-list .cluster-name")).map((n) => n.textContent || "")',
  );
  assert.ok(names.includes("Alice Silva"));
  assert.ok(
    names.includes("Bob Santos"),
    `Expected Bob Santos not to be starved by Alice's 60 messages, got ${JSON.stringify(names)}`,
  );
  const cardText = await page.evaluate<string>(
    'document.getElementById("events-list").closest(".card").textContent || ""',
  );
  assert.match(cardText, /\b65\b/);
}

async function verifyPollPreservesUiState(
  page: BrowserCdpPage,
  dataDir: string,
): Promise<void> {
  await waitForBrowserCondition(
    page,
    'document.querySelectorAll("#events-list .contact-cluster").length === 3',
  );
  await page.evaluate(`(() => {
    const clusters = Array.from(document.querySelectorAll("#events-list .contact-cluster"));
    const bob = clusters.find((c) => c.querySelector(".cluster-name")?.textContent === "Bob Santos");
    bob.querySelector(".cluster-summary").click();
  })()`);
  await waitForBrowserCondition(
    page,
    'Array.from(document.querySelectorAll("#events-list .contact-cluster")).find((c) => c.querySelector(".cluster-name")?.textContent === "Bob Santos")?.open === false',
  );
  const targetScroll = await page.evaluate<number>(`(() => {
    const list = document.getElementById("events-list");
    const aliceMsgs = list.querySelector(".contact-cluster .cluster-messages");
    if (aliceMsgs && aliceMsgs.scrollHeight > aliceMsgs.clientHeight + 60) {
      aliceMsgs.scrollTop = 90;
      return aliceMsgs.scrollTop;
    }
    list.scrollTop = 90;
    return list.scrollTop;
  })()`);
  assert.ok(targetScroll >= 50);

  const newLine = makeEventRecord(
    {
      id: "ev_alice_live_poll_new",
      contactIndex: 0,
      offsetSec: 0,
      direction: "incoming",
      text: "Brand new live arrival during poll!",
    },
    Math.floor(Date.now() / 1000),
  );
  appendFileSync(join(dataDir, "events.jsonl"), `${newLine}\n`, "utf-8");

  await waitForBrowserCondition(
    page,
    '(document.getElementById("events-list").textContent || "").includes("Brand new live arrival during poll!")',
    8000,
  );
  const after = await page.evaluate<{
    bobOpen: boolean;
    preservedScroll: number;
  }>(`(() => {
    const list = document.getElementById("events-list");
    const clusters = Array.from(list.querySelectorAll(".contact-cluster"));
    const bob = clusters.find((c) => c.querySelector(".cluster-name")?.textContent === "Bob Santos");
    const aliceMsgs = clusters[0]?.querySelector(".cluster-messages");
    return {
      bobOpen: Boolean(bob?.open),
      preservedScroll: Math.max(list.scrollTop, aliceMsgs ? aliceMsgs.scrollTop : 0),
    };
  })()`);
  assert.equal(after.bobOpen, false);
  assert.ok(after.preservedScroll >= 40);
}

async function verifyFilterAndToolbar(page: BrowserCdpPage): Promise<void> {
  const res = await page.evaluate<{
    filteredCount: number;
    allClosedAfterToggle: boolean;
  }>(`(() => {
    const filter = document.getElementById("events-filter");
    const toggleBtn = document.getElementById("btn-toggle-clusters");
    filter.value = "Sunday brunch";
    filter.dispatchEvent(new Event("input", { bubbles: true }));
    const filteredCount = document.querySelectorAll("#events-list .contact-cluster").length;
    filter.value = "";
    filter.dispatchEvent(new Event("input", { bubbles: true }));
    toggleBtn.click();
    const allClosedAfterToggle = Array.from(
      document.querySelectorAll("#events-list .contact-cluster"),
    ).every((d) => !d.open);
    return { filteredCount, allClosedAfterToggle };
  })()`);
  assert.equal(res.filteredCount, 1);
  assert.equal(res.allClosedAfterToggle, true);
}

async function verifySyncFeedbackAndClear(
  page: BrowserCdpPage,
  dataDir: string,
): Promise<void> {
  await page.evaluate('document.getElementById("btn-sync-history").click()');
  await waitForBrowserCondition(
    page,
    '(() => { const fb = document.getElementById("events-feedback"); return fb && !fb.classList.contains("hidden") && (fb.textContent || "").trim().length > 0; })()',
    5000,
  );
  await new Promise((r) => setTimeout(r, 3400));
  const afterPoll = await page.evaluate<{ visible: boolean; text: string }>(
    '(() => { const fb = document.getElementById("events-feedback"); return { visible: Boolean(fb && !fb.classList.contains("hidden")), text: fb ? (fb.textContent || "").trim() : "" }; })()',
  );
  assert.equal(afterPoll.visible, true);
  assert.ok(afterPoll.text.length > 0);

  await page.evaluate('document.getElementById("btn-clear-events").click()');
  await waitForBrowserCondition(
    page,
    '(document.getElementById("events-list").textContent || "").includes("No captured events yet")',
    5000,
  );
  const clearDisabled = await page.evaluate<boolean>(
    'Boolean(document.getElementById("btn-clear-events").disabled)',
  );
  assert.equal(clearDisabled, true);
  assert.equal(existsSync(join(dataDir, "events.jsonl")), false);
  assert.equal(existsSync(join(dataDir, "whatsapp.db.enc")), true);
}

describe("Captured Events UI — Real Chromium E2E Tests", () => {
  it("renders all contact clusters without flex squashing/clipping and supports full scrolling at standard and narrow widths", async () => {
    await withTempDataDirAsync(async (dataDir) => {
      seedContactsAndEvents(dataDir, buildMultiContactSpecs());
      const session = await startSidecarBrowserSession(dataDir);
      try {
        await verifyLayoutAndScrolling(session.page);
      } finally {
        await session.close();
      }
    });
  });

  it("does not starve earlier contacts when one contact has >50 events and displays total captured count", async () => {
    await withTempDataDirAsync(async (dataDir) => {
      seedContactsAndEvents(dataDir, buildStarvationSpecs());
      const session = await startSidecarBrowserSession(dataDir);
      try {
        await verifyFairContactQuota(session.page);
      } finally {
        await session.close();
      }
    });
  });

  it("preserves collapsed cluster state and scroll position when a live poll appends a new event", async () => {
    await withTempDataDirAsync(async (dataDir) => {
      seedContactsAndEvents(dataDir, buildMultiContactSpecs());
      const session = await startSidecarBrowserSession(dataDir);
      try {
        await verifyPollPreservesUiState(session.page, dataDir);
      } finally {
        await session.close();
      }
    });
  });

  it("supports event filtering, expand/collapse all, persistent inline sync error feedback, and clear flow", async () => {
    await withTempDataDirAsync(async (dataDir) => {
      seedContactsAndEvents(dataDir, buildMultiContactSpecs());
      const session = await startSidecarBrowserSession(dataDir);
      try {
        await waitForBrowserCondition(
          session.page,
          'document.querySelectorAll("#events-list .contact-cluster").length === 3',
        );
        await verifyFilterAndToolbar(session.page);
        await verifySyncFeedbackAndClear(session.page, dataDir);
      } finally {
        await session.close();
      }
    });
  });
});
