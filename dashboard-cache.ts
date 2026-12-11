import { z } from "zod";
import { cardSchema, headerSchema, widgetIds, type DashboardCard, type DashboardHeader, type DashboardSync, type DashboardVersions, type WidgetId } from "./dashboard-contract.js";

/** A composed value and its content version. */
export interface Versioned<T> { version: string; value: T }
/** The dashboard on screen: the header and each card with its version, and when a sync last confirmed them. */
export interface CachedDashboard {
  syncedAt: number;
  header: Versioned<DashboardHeader> | null;
  cards: Partial<Record<WidgetId, Versioned<DashboardCard>>>;
}
export type DashboardCacheStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;

export const dashboardCacheMaxAgeMs = 7 * 24 * 60 * 60 * 1000;
/** Changes reach storage this long after the first of them, so a burst lands as one write per changed entry. */
export const dashboardCacheWriteDelayMs = 2_000;
// With nothing new, the stored sync time is still refreshed this often, so the age shown after a failed sync stays honest.
const SYNCED_AT_REFRESH_MS = 60 * 60_000;
/** One storage entry per card and one for the header, so a change rewrites only what changed. */
export function dashboardCacheKeys(pluginId: string) {
  const prefix = `${pluginId}:dashboard-v2:`;
  return { synced: `${prefix}synced`, header: `${prefix}header`, card: (id: WidgetId) => `${prefix}card:${id}` };
}
const headerEntrySchema = z.object({ version: z.string(), value: headerSchema }).strict();
const cardEntrySchema = z.object({ version: z.string(), value: cardSchema }).strict();

interface Persisted { syncedAt: number; header: string | null; cards: Partial<Record<WidgetId, string>> }
interface Held { entry: CachedDashboard; persisted: Persisted; storage: DashboardCacheStorage | null; cancel: (() => void) | null }
// Survives in-app navigation: the bundle stays loaded while the dashboard unmounts.
const memory = new Map<string, Held>();

function defaultStorage(): DashboardCacheStorage | null {
  try { return globalThis.localStorage ?? null; } catch { return null; }
}

/** The versions a sync sends as known: only what differs comes back. */
export function knownVersions(entry: CachedDashboard | null): DashboardVersions {
  const cards: DashboardVersions["cards"] = {};
  for (const id of widgetIds) {
    const version = entry?.cards[id]?.version;
    if (version !== undefined) cards[id] = version;
  }
  return { cards, header: entry?.header?.version ?? null };
}

/** Whether `entry` already holds every version a `dashboard-changed` announcement lists; then no sync is needed. */
export function holdsChange(entry: CachedDashboard | null, change: DashboardVersions): boolean {
  if (change.header !== null && change.header !== entry?.header?.version) return false;
  return widgetIds.every(id => change.cards[id] === undefined || change.cards[id] === entry?.cards[id]?.version);
}

/** Applies a sync: changed entries are replaced, every unchanged one keeps its identity so its card does not re-render. */
export function mergeDashboardSync(held: CachedDashboard | null, sync: DashboardSync, now: number): CachedDashboard {
  let cards = held?.cards ?? {};
  for (const card of sync.cards) {
    const version = sync.versions.cards[card.id];
    if (version === undefined || cards[card.id]?.version === version) continue;
    if (cards === held?.cards) cards = { ...cards };
    cards[card.id] = { version, value: card };
  }
  const header = sync.header && sync.versions.header !== null && sync.versions.header !== held?.header?.version ? { version: sync.versions.header, value: sync.header } : held?.header ?? null;
  return { syncedAt: now, header, cards };
}

function readStored(pluginId: string, storage: DashboardCacheStorage): CachedDashboard | null {
  const keys = dashboardCacheKeys(pluginId);
  const parse = <T>(key: string, schema: z.ZodType<T>): T | null => {
    try {
      const raw = storage.getItem(key);
      if (raw === null) return null;
      const parsed = schema.safeParse(JSON.parse(raw));
      if (parsed.success) return parsed.data;
    } catch { /* Unreadable or corrupt entry: discarded below. */ }
    try { storage.removeItem(key); } catch { /* Storage unavailable; nothing to discard. */ }
    return null;
  };
  const syncedAt = parse(keys.synced, z.number().finite());
  if (syncedAt === null) return null;
  const cards: CachedDashboard["cards"] = {};
  for (const id of widgetIds) {
    const card = parse(keys.card(id), cardEntrySchema);
    if (card?.value.id === id) cards[id] = card;
  }
  return { syncedAt, header: parse(keys.header, headerEntrySchema), cards };
}

function discard(pluginId: string, storage: DashboardCacheStorage | null) {
  memory.get(pluginId)?.cancel?.();
  memory.delete(pluginId);
  const keys = dashboardCacheKeys(pluginId);
  try { for (const key of [keys.synced, keys.header, ...widgetIds.map(keys.card)]) storage?.removeItem(key); } catch { /* Storage unavailable; nothing to discard. */ }
}

export function readDashboardCache(pluginId: string, storage = defaultStorage(), now = Date.now()): CachedDashboard | null {
  const held = memory.get(pluginId);
  if (held !== undefined) {
    if (now - held.entry.syncedAt <= dashboardCacheMaxAgeMs) return held.entry;
    discard(pluginId, storage);
    return null;
  }
  if (storage === null) return null;
  // The whole-snapshot cache this per-card one replaced.
  try { storage.removeItem(`${pluginId}:dashboard-snapshot-v1`); } catch { /* Storage unavailable. */ }
  const entry = readStored(pluginId, storage);
  if (entry === null || now - entry.syncedAt > dashboardCacheMaxAgeMs) { discard(pluginId, storage); return null; }
  memory.set(pluginId, { entry, persisted: { syncedAt: entry.syncedAt, header: entry.header?.version ?? null, cards: knownVersions(entry).cards }, storage, cancel: null });
  return entry;
}

/** Keeps `entry` in memory at once and writes what changed to storage shortly after. */
export function saveDashboardCache(pluginId: string, entry: CachedDashboard, storage = defaultStorage()): void {
  const held: Held = memory.get(pluginId) ?? { entry, persisted: { syncedAt: -Infinity, header: null, cards: {} }, storage, cancel: null };
  held.entry = entry; held.storage = storage;
  memory.set(pluginId, held);
  if (held.cancel !== null || storage === null) return;
  const timer = setTimeout(() => persistDashboardCache(pluginId), dashboardCacheWriteDelayMs);
  held.cancel = () => clearTimeout(timer);
}

/** Writes the entries whose version changed since the last write (and the sync time with them); returns how many keys were written. */
export function persistDashboardCache(pluginId: string): number {
  const held = memory.get(pluginId);
  if (held === undefined) return 0;
  held.cancel?.();
  held.cancel = null;
  const { entry, persisted, storage } = held;
  if (storage === null) return 0;
  const keys = dashboardCacheKeys(pluginId);
  let written = 0;
  // Quota or privacy-mode failures only cost the next cold start its instant render.
  const write = (key: string, value: unknown) => { try { storage.setItem(key, JSON.stringify(value)); written++; return true; } catch { return false; } };
  if (entry.header && entry.header.version !== persisted.header && write(keys.header, entry.header)) persisted.header = entry.header.version;
  for (const id of widgetIds) {
    const card = entry.cards[id];
    if (card && card.version !== persisted.cards[id] && write(keys.card(id), card)) persisted.cards[id] = card.version;
  }
  if ((written > 0 || entry.syncedAt - persisted.syncedAt >= SYNCED_AT_REFRESH_MS) && write(keys.synced, entry.syncedAt)) persisted.syncedAt = entry.syncedAt;
  return written;
}

/** "3 minutes ago", "yesterday": how old the data on screen is. */
export function describeAge(ageMs: number, locale?: string): string {
  const format = new Intl.RelativeTimeFormat(locale, { numeric: "auto" });
  const seconds = Math.max(1, Math.round(ageMs / 1000));
  if (seconds < 60) return format.format(-seconds, "second");
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return format.format(-minutes, "minute");
  const hours = Math.round(minutes / 60);
  if (hours < 24) return format.format(-hours, "hour");
  return format.format(-Math.round(hours / 24), "day");
}
