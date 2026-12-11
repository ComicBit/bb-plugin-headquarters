import assert from "node:assert/strict";
import test from "node:test";
import { dashboardCacheKeys, dashboardCacheMaxAgeMs, dashboardCacheWriteDelayMs, describeAge, holdsChange, knownVersions, mergeDashboardSync, persistDashboardCache, readDashboardCache, saveDashboardCache, type CachedDashboard, type DashboardCacheStorage } from "../src/dashboard-cache.js";
import { widgetIds, type DashboardCard, type DashboardHeader, type DashboardSync, type WidgetId } from "../src/dashboard-contract.js";

const header: DashboardHeader = { bots: [], selectedBotId: null, nudgerAvailable: false, connectionError: null, panorama: { url: null, error: null, custom: false }, recovery: { enabled: false, observing: false, classifying: false, paused: false, watchedCount: 0, gates: [], detectorId: null } };
const card = (id: WidgetId, message: string | null = null): DashboardCard => ({ id, state: "empty", source: "test", observedAt: null, reviewedAt: null, message, rows: [], series: null });
const fullSync: DashboardSync = { versions: { cards: Object.fromEntries(widgetIds.map(id => [id, `${id}-1`])), header: "header-1" }, cards: widgetIds.map(id => card(id)), header };

function memoryStorage(initial: Record<string, string> = {}): DashboardCacheStorage & { items: Map<string, string>; writes: string[] } {
  const items = new Map(Object.entries(initial));
  const writes: string[] = [];
  return {
    items, writes,
    getItem: key => items.get(key) ?? null,
    setItem: (key, value) => { items.set(key, value); writes.push(key); },
    removeItem: key => { items.delete(key); },
  };
}

test("a sync merge replaces only changed cards and keeps every unchanged card's identity", () => {
  const first = mergeDashboardSync(null, fullSync, 1_000);
  const next = mergeDashboardSync(first, { versions: { cards: { ...fullSync.versions.cards, working: "working-2" }, header: "header-1" }, cards: [card("working", "changed")], header: null }, 2_000);
  assert.equal(next.cards.working?.version, "working-2");
  assert.equal(next.cards.working?.value.message, "changed");
  for (const id of widgetIds) if (id !== "working") assert.equal(next.cards[id], first.cards[id], id);
  assert.equal(next.header, first.header);
  assert.equal(next.syncedAt, 2_000);
  // Nothing new: even the card map keeps its identity.
  const quiet = mergeDashboardSync(next, { versions: { cards: { ...fullSync.versions.cards, working: "working-2" }, header: "header-1" }, cards: [], header: null }, 3_000);
  assert.equal(quiet.cards, next.cards);
});

test("a header change alone replaces only the header", () => {
  const first = mergeDashboardSync(null, fullSync, 1_000);
  const next = mergeDashboardSync(first, { versions: { ...fullSync.versions, header: "header-2" }, cards: [], header: { ...header, selectedBotId: "bot" } }, 2_000);
  assert.deepEqual(next.header, { version: "header-2", value: { ...header, selectedBotId: "bot" } });
  assert.equal(next.cards, first.cards);
});

test("known versions are what the client holds, and an announcement of held versions needs no sync", () => {
  const held = mergeDashboardSync(null, fullSync, 1_000);
  assert.deepEqual(knownVersions(held), fullSync.versions);
  assert.deepEqual(knownVersions(null), { cards: {}, header: null });
  assert.equal(holdsChange(held, { cards: { working: "working-1" }, header: null }), true);
  assert.equal(holdsChange(held, { cards: { working: "working-2" }, header: null }), false);
  assert.equal(holdsChange(held, { cards: {}, header: "header-2" }), false);
  assert.equal(holdsChange(null, { cards: { machines: "machines-1" }, header: null }), false);
});

test("a saved dashboard is read back from memory without touching storage", () => {
  const storage = memoryStorage();
  const entry = mergeDashboardSync(null, fullSync, 1_000);
  saveDashboardCache("memory-plugin", entry, storage);
  persistDashboardCache("memory-plugin");
  storage.items.clear();
  assert.equal(readDashboardCache("memory-plugin", storage, 2_000), entry);
});

test("storage writes only the entries whose version changed, plus the sync time with them", () => {
  const storage = memoryStorage();
  const keys = dashboardCacheKeys("delta-plugin");
  const first = mergeDashboardSync(null, fullSync, 1_000);
  saveDashboardCache("delta-plugin", first, storage);
  assert.equal(persistDashboardCache("delta-plugin"), widgetIds.length + 2);
  storage.writes.length = 0;
  const changed = mergeDashboardSync(first, { versions: { cards: { ...fullSync.versions.cards, machines: "machines-2" }, header: "header-1" }, cards: [card("machines", "busy")], header: null }, 2_000);
  saveDashboardCache("delta-plugin", changed, storage);
  persistDashboardCache("delta-plugin");
  assert.deepEqual(storage.writes, [keys.card("machines"), keys.synced]);
  storage.writes.length = 0;
  // Unchanged syncs write nothing until the stored sync time is an hour old.
  saveDashboardCache("delta-plugin", mergeDashboardSync(changed, { versions: knownVersions(changed), cards: [], header: null }, 60_000), storage);
  assert.equal(persistDashboardCache("delta-plugin"), 0);
  saveDashboardCache("delta-plugin", mergeDashboardSync(changed, { versions: knownVersions(changed), cards: [], header: null }, 2_000 + 60 * 60_000), storage);
  persistDashboardCache("delta-plugin");
  assert.deepEqual(storage.writes, [keys.synced]);
});

test("saves within the write delay reach storage once, with the latest content", t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const storage = memoryStorage();
  const first = mergeDashboardSync(null, fullSync, 1_000);
  saveDashboardCache("debounce-plugin", first, storage);
  const next = mergeDashboardSync(first, { versions: { cards: { ...fullSync.versions.cards, usage: "usage-2" }, header: "header-1" }, cards: [card("usage", "pooled")], header: null }, 1_500);
  saveDashboardCache("debounce-plugin", next, storage);
  t.mock.timers.tick(dashboardCacheWriteDelayMs - 1);
  assert.equal(storage.writes.length, 0);
  t.mock.timers.tick(1);
  assert.equal(storage.writes.length, widgetIds.length + 2);
  assert.equal(JSON.parse(storage.items.get(dashboardCacheKeys("debounce-plugin").card("usage"))!).version, "usage-2");
});

test("a cold start restores the stored entries and discards the replaced whole-snapshot cache", () => {
  const keys = dashboardCacheKeys("cold-plugin");
  const storage = memoryStorage({
    [keys.synced]: "5000", [keys.header]: JSON.stringify({ version: "h", value: header }),
    [keys.card("working")]: JSON.stringify({ version: "w", value: card("working") }),
    "cold-plugin:dashboard-snapshot-v1": "{}",
  });
  assert.deepEqual(readDashboardCache("cold-plugin", storage, 6_000), { syncedAt: 5_000, header: { version: "h", value: header }, cards: { working: { version: "w", value: card("working") } } });
  assert.equal(storage.items.has("cold-plugin:dashboard-snapshot-v1"), false);
  // What was read counts as stored: nothing is rewritten until it changes.
  storage.writes.length = 0;
  saveDashboardCache("cold-plugin", readDashboardCache("cold-plugin", storage, 6_000)!, storage);
  assert.equal(persistDashboardCache("cold-plugin"), 0);
});

test("stored entries older than seven days are discarded", () => {
  const keys = dashboardCacheKeys("old-plugin");
  const storage = memoryStorage({ [keys.synced]: "0", [keys.card("working")]: JSON.stringify({ version: "w", value: card("working") }) });
  assert.equal(readDashboardCache("old-plugin", storage, dashboardCacheMaxAgeMs + 1), null);
  assert.equal(storage.items.size, 0);
});

test("corrupt or mismatched entries are dropped one by one; without a sync time nothing is restored", () => {
  const keys = dashboardCacheKeys("corrupt-plugin");
  const storage = memoryStorage({
    [keys.synced]: "1", [keys.header]: "{not json",
    [keys.card("working")]: JSON.stringify({ version: "w", value: card("roster") }),
    [keys.card("roster")]: JSON.stringify({ version: "r", value: card("roster") }),
    [keys.card("usage")]: JSON.stringify({ version: 3, value: card("usage") }),
  });
  const entry = readDashboardCache("corrupt-plugin", storage, 2);
  assert.deepEqual(entry, { syncedAt: 1, header: null, cards: { roster: { version: "r", value: card("roster") } } });
  assert.equal(storage.items.has(keys.header), false);
  assert.equal(storage.items.has(keys.card("usage")), false);
  const orphaned = dashboardCacheKeys("orphan-plugin");
  const orphans = memoryStorage({ [orphaned.card("working")]: JSON.stringify({ version: "w", value: card("working") }) });
  assert.equal(readDashboardCache("orphan-plugin", orphans, 2), null);
  assert.equal(orphans.items.size, 0);
});

test("storage failures never break reading or writing", () => {
  const failing: DashboardCacheStorage = {
    getItem: () => { throw new Error("denied"); },
    setItem: () => { throw new Error("quota"); },
    removeItem: () => { throw new Error("denied"); },
  };
  assert.equal(readDashboardCache("failing-plugin", failing, 1), null);
  const entry: CachedDashboard = mergeDashboardSync(null, fullSync, 1);
  saveDashboardCache("failing-plugin", entry, failing);
  assert.equal(persistDashboardCache("failing-plugin"), 0);
  assert.equal(readDashboardCache("failing-plugin", failing, 2), entry);
});

test("ages read as plain relative time", () => {
  assert.equal(describeAge(20_000, "en"), "20 seconds ago");
  assert.equal(describeAge(3 * 60_000, "en"), "3 minutes ago");
  assert.equal(describeAge(2 * 3_600_000, "en"), "2 hours ago");
  assert.equal(describeAge(26 * 3_600_000, "en"), "yesterday");
});
