import { createHash } from "node:crypto";
import { widgetIds, type DashboardCard, type DashboardHeader, type DashboardSnapshot, type DashboardSync, type DashboardVersions, type WidgetId } from "./dashboard-contract.js";
import { composeCard, composeHeader, type DashboardComposition, type DashboardTelemetry } from "./dashboard.js";

export type DashboardSource = "bots" | "inventory" | "machines" | "usage" | "scheduled" | "github" | "knowledge" | "blockers" | "recovery" | "panorama" | "gardening" | "forwarding" | "projectOnboarding";
/** The sources each card reads: a card is composed once all of them have reported, and recomposed only when one does. */
export const cardSources: Record<WidgetId, readonly DashboardSource[]> = {
  working: ["inventory"], roster: ["inventory", "bots"], projects: ["inventory", "bots", "knowledge"], attention: ["inventory", "knowledge", "blockers", "recovery"],
  commits: ["github"], activity: ["github"], milestones: ["github"], deliveries: ["github"],
  machines: ["machines"], usage: ["usage"], scheduled: ["scheduled"],
  briefing: ["knowledge"], memory: ["knowledge", "inventory"], pulls: ["knowledge"],
  boundaries: ["recovery"], slaps: ["recovery"], costs: ["recovery"],
  gardening: ["gardening"],
  forwarded: ["forwarding"],
  newProjects: ["projectOnboarding"],
};
export const headerSources: readonly DashboardSource[] = ["bots", "inventory", "panorama", "recovery"];

/** Stable content version: equal content always gives the same version. */
export function contentVersion(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("base64url").slice(0, 16);
}

/** Facts one source reports; telemetry parts merge into the telemetry already held. */
export type DashboardFacts = Partial<Omit<DashboardComposition, "now" | "telemetry">> & { telemetry?: Partial<DashboardTelemetry> };
export interface DashboardStream {
  /** Merges fresh facts from `sources`, recomposes only the cards (and header) that read them, and announces real changes. */
  update(sources: readonly DashboardSource[], facts: DashboardFacts): void;
  /** Current versions, and only the cards and header that differ from `known`. */
  sync(known: DashboardVersions): DashboardSync;
  /** Every card and the header, or null while a source has not reported yet. */
  snapshot(): DashboardSnapshot | null;
  /** The facts behind the card's current composition (the latest ones: a card is recomposed whenever a source it reads reports); null until it is composed. */
  facts(id: WidgetId): DashboardComposition | null;
}

export interface DashboardStreamOptions {
  /** Placeholder facts for sources that have not reported; nothing is composed from them. */
  initial: DashboardComposition;
  /** New versions of only what changed; `header` is null when the header did not. */
  onChange(change: DashboardVersions): void;
  now?: () => number;
  compose?: { card: typeof composeCard; header: typeof composeHeader };
}

interface Held<T> { version: string; value: T }

export function createDashboardStream(options: DashboardStreamOptions): DashboardStream {
  const now = options.now ?? Date.now;
  const compose = options.compose ?? { card: composeCard, header: composeHeader };
  let input = options.initial;
  const reported = new Set<DashboardSource>();
  const cards = new Map<WidgetId, Held<DashboardCard>>();
  let header: Held<DashboardHeader> | null = null;
  return {
    update(sources, { telemetry, ...facts }) {
      input = { ...input, ...facts, telemetry: { ...input.telemetry, ...telemetry }, now: new Date(now()).toISOString() };
      for (const source of sources) reported.add(source);
      const touched = (reads: readonly DashboardSource[]) => reads.some(source => sources.includes(source)) && reads.every(source => reported.has(source));
      const change: DashboardVersions = { cards: {}, header: null };
      for (const id of widgetIds) {
        if (!touched(cardSources[id])) continue;
        const card = compose.card(id, input);
        // A newer observation time alone is not new content: it is kept for later readers but announces nothing.
        const { observedAt: _observedAt, ...content } = card;
        const version = contentVersion(card.projectOnboarding ? { ...content, projectOnboarding: { ...card.projectOnboarding, observedAt: undefined } } : content);
        if (cards.get(id)?.version !== version) change.cards[id] = version;
        cards.set(id, { version, value: card });
      }
      if (touched(headerSources)) {
        const value = compose.header(input);
        const version = contentVersion(value);
        if (header?.version !== version) { change.header = version; header = { version, value }; }
      }
      if (Object.keys(change.cards).length || change.header !== null) options.onChange(change);
    },
    sync(known) {
      return {
        versions: { cards: Object.fromEntries([...cards].map(([id, held]) => [id, held.version])), header: header?.version ?? null },
        cards: [...cards].filter(([id, held]) => known.cards[id] !== held.version).map(([, held]) => held.value),
        header: header && header.version !== known.header ? header.value : null,
      };
    },
    snapshot() {
      if (!header || cards.size < widgetIds.length) return null;
      return { ...header.value, cards: widgetIds.map(id => cards.get(id)!.value) };
    },
    facts: id => cards.has(id) ? input : null,
  };
}
