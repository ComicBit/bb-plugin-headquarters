import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { readdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { readGardenerLedger, type GardenerLedger } from "./gardening-ledger.js";

/**
 * `gardening-report/1`, written by the project-gardener and machine-gardener Hermes bots to
 * `~/.hermes/profiles/<bot>/gardening/report.json`. Unknown fields are stripped, so later producer versions still parse;
 * free-form words (kind, verdict, host status) stay strings for the same reason.
 * Reviews are the bot's own judgment, written back after the deterministic scan. They are optional: older reports
 * have none, and a malformed review is dropped rather than failing the whole report.
 */
export const reviewRecommendations = ["resume", "finish", "salvage", "discard", "reclaim", "keep", "decide", "investigate"] as const;
export type ReviewRecommendation = typeof reviewRecommendations[number];
const findingReviewSchema = z.object({
  summary: z.string().trim().min(1),
  recommendation: z.enum(reviewRecommendations),
  reason: z.string().trim().nullable().default(null),
  reviewedAt: z.string().nullable().default(null),
});
const reportReviewSchema = z.object({ summary: z.string().trim().min(1), reviewedAt: z.string().nullable().default(null) });
export const gardeningFindingSchema = z.object({
  id: z.string(),
  kind: z.string(),
  verdict: z.string(),
  severity: z.enum(["attention", "reclaim", "info"]),
  title: z.string(),
  detail: z.string().nullable().default(null),
  machine: z.string().nullable().default(null),
  hostId: z.string().nullable().default(null),
  projectId: z.string().nullable().default(null),
  projectName: z.string().nullable().default(null),
  threadId: z.string().nullable().default(null),
  ageDays: z.number().nullable().default(null),
  /** Storage findings: size in bytes. */
  bytes: z.number().nonnegative().nullable().default(null).catch(null),
  review: findingReviewSchema.nullable().default(null).catch(null),
  /** The gardener's identity for this finding's material state: a change re-surfaces it (ledger `seen` delta changed). */
  fingerprint: z.string().nullable().default(null).catch(null),
  /** The operator's standing decision (keep / snooze / ignore) the gardener applied; null when undecided. */
  decision: z.object({ kind: z.string() }).nullable().default(null).catch(null),
});
export const gardeningReportSchema = z.object({
  schema: z.literal("gardening-report/1"),
  gardener: z.string(),
  bot: z.string(),
  generatedAt: z.iso.datetime({ offset: true }),
  hosts: z.array(z.object({ id: z.string(), name: z.string(), status: z.string(), error: z.string().nullable().default(null) })),
  summary: z.object({ attention: z.number().int().nonnegative(), reclaim: z.number().int().nonnegative(), info: z.number().int().nonnegative() }),
  findings: z.array(gardeningFindingSchema),
  /** The bot's overall take for the operator. */
  review: reportReviewSchema.nullable().default(null).catch(null),
});
export type GardeningFinding = z.infer<typeof gardeningFindingSchema>;
export type GardeningReport = z.infer<typeof gardeningReportSchema>;
/**
 * One discovered report: parsed, or the reason it could not be. `ledger` is the gardener's `ledger.jsonl` tail next to
 * it (null: none). `seenMarker` is Headquarters' seen marker for the profile and `chatThreadId` the gardener bot's BB
 * chat when Hermes Chats knows it (see `withGardenerChats`); absent or null otherwise.
 */
export type GardeningReading = ({ profile: string; report: GardeningReport; error: null } | { profile: string; report: null; error: string }) & { ledger?: GardenerLedger | null; seenMarker?: string | null; chatThreadId?: string | null };

/** Every `<profiles>/*\/gardening/report.json` with its ledger, sorted by profile; profiles without a report are skipped. */
export async function readGardeningReports(profilesDir = join(homedir(), ".hermes", "profiles")): Promise<GardeningReading[]> {
  let profiles: string[];
  try { profiles = (await readdir(profilesDir, { withFileTypes: true })).filter(entry => entry.isDirectory()).map(entry => entry.name).sort(); }
  catch (cause) { if ((cause as NodeJS.ErrnoException).code === "ENOENT") return []; throw cause; }
  const readings: GardeningReading[] = [];
  for (const profile of profiles) {
    let text: string;
    try { text = await readFile(join(profilesDir, profile, "gardening", "report.json"), "utf8"); }
    catch (cause) {
      if ((cause as NodeJS.ErrnoException).code === "ENOENT") continue;
      readings.push({ profile, report: null, error: `Report unreadable: ${cause instanceof Error ? cause.message : String(cause)}` });
      continue;
    }
    readings.push({ ...parseGardeningReport(profile, text), ledger: await readGardenerLedger(join(profilesDir, profile, "gardening", "ledger.jsonl")) });
  }
  return readings;
}

export function parseGardeningReport(profile: string, text: string): GardeningReading {
  let json: unknown;
  try { json = JSON.parse(text); } catch { return { profile, report: null, error: "Report is not valid JSON" }; }
  const parsed = gardeningReportSchema.safeParse(json);
  if (parsed.success) return { profile, report: parsed.data, error: null };
  const issue = parsed.error.issues[0];
  return { profile, report: null, error: `Report does not match gardening-report/1${issue ? ` (${issue.path.join(".") || "root"}: ${issue.message})` : ""}` };
}

/** The parts of Hermes Chats' `state` RPC result this card needs; other fields are stripped. */
const hermesChatsStateSchema = z.object({
  machines: z.array(z.object({ id: z.string(), isServer: z.boolean() })),
  bots: z.array(z.object({ hostId: z.string(), profile: z.string(), threadId: z.string().nullable() })),
});

/**
 * Each readable report's gardener-bot chat, from Hermes Chats' cached `state` (never `openThread`, which creates threads).
 * Reports are read from this BB server's Hermes profiles, so only the server machine's bot with the report's `bot`
 * profile counts. Hermes Chats missing, disabled, failing or not knowing the thread leaves `chatThreadId` null.
 */
export async function withGardenerChats(bb: BbPluginApi, readings: GardeningReading[], signal?: AbortSignal): Promise<GardeningReading[]> {
  if (!readings.some(reading => reading.report)) return readings;
  let state: z.infer<typeof hermesChatsStateSchema>;
  try { state = await bb.sdk.plugins.callRpc({ pluginId: "hermes-chats", method: "state", input: null, outputSchema: hermesChatsStateSchema, signal }); }
  catch { return readings.map(reading => ({ ...reading, chatThreadId: null })); }
  const server = state.machines.find(machine => machine.isServer)?.id;
  return readings.map(reading => ({ ...reading, chatThreadId: reading.report && server !== undefined ? state.bots.find(bot => bot.hostId === server && bot.profile === reading.report!.bot)?.threadId ?? null : null }));
}
