import { z } from "zod";
import { botOnboardingStatusSchema } from "./bot-contract.js";
import { projectOnboardingPageSchema } from "./project-onboarding-contract.js";

export const widgetIds = ["attention", "commits", "slaps", "working", "activity", "milestones", "boundaries", "machines", "newProjects", "projects", "usage", "costs", "scheduled", "memory", "briefing", "pulls", "roster", "deliveries", "gardening", "forwarded"] as const;
export type WidgetId = typeof widgetIds[number];
export const targetSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("thread"), id: z.string() }).strict(),
  z.object({ kind: z.literal("project"), id: z.string() }).strict(),
  z.object({ kind: z.literal("url"), url: z.string().url() }).strict(),
  z.object({ kind: z.literal("route"), path: z.string().regex(/^\/(?!\/)/) }).strict(),
]);
export const rowSchema = z.object({
  id: z.string(), title: z.string(), detail: z.string().nullable(),
  status: z.string().nullable(), tone: z.enum(["neutral", "success", "attention", "active"]),
  target: targetSchema.nullable(),
  measurements: z.array(z.object({
    label: z.string(), value: z.string(), fraction: z.number().min(0).max(1).nullable(),
    /** Quota warning from the source; omitted for measurements without a limit state. */
    severity: z.enum(["normal", "warning", "danger"]).optional(),
  }).strict()),
  /** Secondary line and source time for rows that need them (attention items). */
  context: z.string().nullable().optional(),
  observedAt: z.string().nullable().optional(),
  /** Row this one is nested under (a workflow step under the thread that owns it). */
  parentId: z.string().nullable().optional(),
  /** Heading the row is listed under when a card groups its rows (a working thread's project). */
  group: z.string().nullable().optional(),
  /** Attention rows: the fingerprint the operator can dismiss until the thread produces a different ending. */
  dismissal: z.string().optional(),
}).strict();
/**
 * Measurement labels on a gardening card's gardener row, numbers in `value`: proposed batches awaiting approval,
 * findings new or changed since the operator last saw them, and everything else the gardener keeps to itself.
 */
export const gardeningCounts = { batches: "To approve", attention: "Need you", quiet: "Quiet" } as const;
export const forwardedOutcomesSchema = z.object({
  unblocked: z.number().int().nonnegative(),
  closed: z.number().int().nonnegative(),
  pending: z.number().int().nonnegative(),
}).strict();
export const seriesPointSchema = z.object({
  label: z.string(), value: z.number().nonnegative(),
  /** First UTC day of the period (YYYY-MM-DD). */
  start: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  /** Detector calls behind a cost point; the value is the estimate derived from them. */
  usage: z.object({ requests: z.number().int().nonnegative(), errors: z.number().int().nonnegative(), inputTokens: z.number().int().nonnegative() }).strict().optional(),
  /** Forwarded stops by current outcome, attributed to the original forwarding period. */
  outcomes: forwardedOutcomesSchema.optional(),
}).strict().refine(point => !point.outcomes || point.value === point.outcomes.unblocked + point.outcomes.closed + point.outcomes.pending, "Outcome counts must sum to the point total");
export const seriesRanges = ["day", "week", "month"] as const;
export type SeriesRange = typeof seriesRanges[number];
export const seriesSchema = z.object({
  day: z.array(seriesPointSchema), week: z.array(seriesPointSchema), month: z.array(seriesPointSchema),
  /** First UTC day the source covers; periods ending earlier are omitted, not shown as zero. Null when the source has no known start. */
  coverageStart: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable(),
}).strict();
export const cardSchema = z.object({
  id: z.enum(widgetIds), state: z.enum(["ready", "empty", "unavailable"]),
  source: z.string(), observedAt: z.string().nullable(), reviewedAt: z.string().nullable(),
  message: z.string().nullable(), rows: z.array(rowSchema),
  /** Graph cards only. */
  series: seriesSchema.nullable(),
  /** New-project onboarding keeps the exact selection revision used by its operator actions. */
  projectOnboarding: projectOnboardingPageSchema.nullable().optional(),
}).strict();
/** Everything above the cards: the bot and its onboarding, the picture, and the recovery summary. */
export const headerSchema = z.object({
  bots: z.array(z.object({ id: z.string(), name: z.string(), kind: z.enum(["native", "hermes-profile", "hermes-bot"]).default("hermes-profile"), hostName: z.string(), threadId: z.string(), homePath: z.string(), runtimeStatus: z.string().nullable(), onboarding: botOnboardingStatusSchema.nullable() }).strict()),
  selectedBotId: z.string().nullable(),
  /** `custom`: an uploaded picture replaces the packaged lighthouse. */
  panorama: z.object({ url: z.string().nullable(), error: z.string().nullable(), custom: z.boolean().default(false) }).strict(),
  nudgerAvailable: z.boolean().default(false),
  connectionError: z.string().nullable().default(null),
  recovery: z.object({ enabled: z.boolean(), observing: z.boolean(), classifying: z.boolean(), paused: z.boolean(), watchedCount: z.number().int().nonnegative(), gates: z.array(z.string()), detectorId: z.string().nullable() }).strict(),
}).strict();
export const dashboardSchema = headerSchema.extend({
  cards: z.array(cardSchema).length(widgetIds.length).refine(cards => new Set(cards.map(card => card.id)).size === widgetIds.length, "Every curated widget must appear exactly once"),
}).strict();
/**
 * Content versions: a card's (or the header's) version changes exactly when what it shows does.
 * A card is absent, and the header null, until the server has composed it from its sources.
 */
export const versionsSchema = z.object({ cards: z.partialRecord(z.enum(widgetIds), z.string()), header: z.string().nullable() }).strict();
export const dashboardSyncInputSchema = z.object({
  /** Versions the client already holds; only what differs comes back. */
  known: versionsSchema,
  /** Re-read every source first (the explicit Refresh / Try again). */
  refresh: z.boolean().default(false),
}).strict();
export const dashboardSyncSchema = z.object({
  versions: versionsSchema,
  /** Cards whose version differs from the known one. */
  cards: z.array(cardSchema),
  /** Null when the known header is current (or none is composed yet). */
  header: headerSchema.nullable(),
}).strict();
/** Realtime `dashboard-changed` payload: new versions of only what changed; `header` is null when it did not. */
export const dashboardChangeSchema = versionsSchema;
export type DashboardRow = z.infer<typeof rowSchema>;
export type DashboardCard = z.infer<typeof cardSchema>;
export type SeriesPoint = z.infer<typeof seriesPointSchema>;
export type DashboardSeries = z.infer<typeof seriesSchema>;
export type ForwardedOutcomes = z.infer<typeof forwardedOutcomesSchema>;
export type DashboardHeader = z.infer<typeof headerSchema>;
export type DashboardSnapshot = z.infer<typeof dashboardSchema>;
export type DashboardVersions = z.infer<typeof versionsSchema>;
export type DashboardSync = z.infer<typeof dashboardSyncSchema>;
