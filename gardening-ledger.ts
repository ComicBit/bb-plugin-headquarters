import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { open } from "node:fs/promises";
import { z } from "zod";
import type { GardeningFinding, GardeningReading } from "./gardening-contract.js";

/**
 * A gardener's `ledger.jsonl` (append-only, one event per line), next to its report, read to tell
 * what is actually waiting on the operator. Headquarters only reads it; it never writes gardener files.
 *
 * Producer events used:
 * - finding: `seen` (`id`, `fingerprint`, `delta` new | came-back | changed: the scan that surfaced it), `resolved`,
 *   `decided` (`decisionId`, `id`, `fingerprint`, `class`, `decision` {kind, scope, until, decidedAt}), `undecided`
 *   (`decisionId`); a finding-level `declined` closes it like `resolved`.
 * - batch (`batchId` on each): `proposed` (`expiresAt`, `items` [{id, kind, verdict, action}]), `approved` (`messageAt`;
 *   `undo: true` approves an undo), per item `applied | skipped | failed` (`stage: verify | undo` outside apply),
 *   `expired`; a batch-level `declined` closes it too.
 * - `onboarding-complete`: written after the gardener's first briefing on items needing the operator's attention.
 * Other events (reviewed — the bot's own judgment, other onboarding-*, staged, verified, undone, standing-*) are dropped.
 */
const EVENTS = ["seen", "resolved", "declined", "decided", "undecided", "proposed", "approved", "applied", "skipped", "failed", "expired", "onboarding-complete"] as const;
const text = z.string().optional().catch(undefined);
const ledgerEventSchema = z.object({
  at: z.string(),
  event: z.enum(EVENTS),
  id: text, fingerprint: text, delta: text, batchId: text, expiresAt: text, messageAt: text, stage: text, decisionId: text,
  undo: z.boolean().optional().catch(undefined),
  items: z.array(z.object({ id: text, kind: text, verdict: text, action: text })).optional().catch(undefined),
  decision: z.object({ kind: text, scope: text, until: z.string().nullable().optional().catch(undefined), decidedAt: text }).optional().catch(undefined),
  class: z.object({ kind: z.string().nullable().optional(), verdict: z.string().nullable().optional(), machine: z.string().nullable().optional() }).optional().catch(undefined),
});
export type LedgerEvent = z.infer<typeof ledgerEventSchema>;
/** Parsed ledger events in file order; `truncated` when only the tail was read. Null `events`: unreadable (`error`). */
export type GardenerLedger = { events: LedgerEvent[]; truncated: boolean; error: null } | { events: null; truncated: false; error: string };

/**
 * Ledger bytes read, from the end. Gardener ledgers grow by tens of KB a night; 2 MB holds weeks of events. A cut-off
 * `seen` only makes an old finding quiet, a cut-off `proposed` belongs to a batch long past its 7-day expiry, and the
 * report's own `decision` field still covers a cut-off `decided`.
 */
export const LEDGER_TAIL_BYTES = 2 * 1024 * 1024;

/** The last `maxBytes` of `path`, parsed; null when there is no ledger. Malformed and unused lines are skipped. */
export async function readGardenerLedger(path: string, maxBytes = LEDGER_TAIL_BYTES): Promise<GardenerLedger | null> {
  let handle;
  try { handle = await open(path, "r"); }
  catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === "ENOENT") return null;
    return { events: null, truncated: false, error: `Ledger unreadable: ${cause instanceof Error ? cause.message : String(cause)}` };
  }
  try {
    const { size } = await handle.stat();
    const start = Math.max(0, size - maxBytes);
    const buffer = Buffer.alloc(size - start);
    await handle.read(buffer, 0, buffer.length, start);
    const lines = buffer.toString("utf8").split("\n");
    // Reading from the middle of the file starts mid-line: that first fragment is not an event.
    if (start > 0) lines.shift();
    return { events: parseLedgerLines(lines), truncated: start > 0, error: null };
  } catch (cause) {
    return { events: null, truncated: false, error: `Ledger unreadable: ${cause instanceof Error ? cause.message : String(cause)}` };
  } finally { await handle.close(); }
}

export function parseLedgerLines(lines: Iterable<string>): LedgerEvent[] {
  const events: LedgerEvent[] = [];
  for (const line of lines) {
    if (!line.trim()) continue;
    let json: unknown;
    try { json = JSON.parse(line); } catch { continue; }
    const parsed = ledgerEventSchema.safeParse(json);
    if (parsed.success) events.push(parsed.data);
  }
  return events;
}

export interface OpenBatch { id: string; proposedAt: string; expiresAt: string | null; items: Array<{ id: string | null; kind: string | null; verdict: string | null; action: string | null }> }
export interface NewFinding { finding: GardeningFinding; /** The ledger's delta for the scan that surfaced it; null when the ledger is unreadable. */ delta: "new" | "came-back" | "changed" | null; surfacedAt: string | null }
export interface GardenerQueue {
  /** Proposed batches still awaiting `approve B-…`: not approved, applied, declined or expired. */
  openBatches: OpenBatch[];
  /** Undecided attention findings, outside any pending batch, new or materially changed since `seenAt`; report order. */
  needsYou: NewFinding[];
  /** Every other report finding: report-only, decided, already seen, or held by a pending batch. */
  quiet: number;
  /**
   * When the operator last saw this gardener's findings: the later of their last action in the ledger — the onboarding
   * briefing, a batch approval, a decision or its lifting, each in the gardener's chat, which carried the surfaced
   * findings — and the Headquarters marker they set from the card. Null: never.
   */
  seenAt: string | null;
}

const SURFACING: Record<string, true> = { new: true, "came-back": true, changed: true };
const time = (iso: string | null | undefined) => iso ? Date.parse(iso) : Number.NaN;
const later = (a: string | null, b: string | null) => a === null ? b : b === null ? a : time(b) > time(a) ? b : a;

/**
 * What of one gardener's report is waiting on the operator (see `GardenerQueue`). `marker` is the Headquarters seen marker;
 * `ledger` null or unreadable: no batches are known and every undecided attention finding counts, so nothing is hidden.
 */
export function gardenerQueue(findings: GardeningFinding[], ledger: GardenerLedger | null, marker: string | null, now: number): GardenerQueue {
  const events = ledger?.events;
  if (!events) {
    const needsYou = findings.filter(finding => finding.severity === "attention" && !finding.decision).map(finding => ({ finding, delta: null, surfacedAt: null }));
    return { openBatches: [], needsYou, quiet: findings.length - needsYou.length, seenAt: marker };
  }
  // Batches stay open until approved, applied, expired or declined.
  const batches = new Map<string, { proposed: LedgerEvent; approved: boolean; closed: boolean }>();
  // Standing decisions by decisionId; the latest surfacing or closing event per finding.
  const decisions = new Map<string, LedgerEvent>();
  const latest = new Map<string, LedgerEvent>();
  let seenAt = marker;
  for (const event of events) {
    if (event.batchId) {
      if (event.event === "proposed") batches.set(event.batchId, { proposed: event, approved: false, closed: false });
      const batch = batches.get(event.batchId);
      if (event.event === "approved" && !event.undo) {
        seenAt = later(seenAt, event.messageAt ?? event.at);
        if (batch) batch.approved = true;
      }
      if (batch && (event.event === "expired" || event.event === "declined" || (["applied", "skipped", "failed"].includes(event.event) && event.stage !== "verify" && event.stage !== "undo"))) batch.closed = true;
      continue;
    }
    if (event.event === "decided" && event.decisionId && event.decision) {
      decisions.set(event.decisionId, event);
      seenAt = later(seenAt, event.decision.decidedAt ?? event.at);
    } else if (event.event === "undecided" && event.decisionId) {
      decisions.delete(event.decisionId);
      seenAt = later(seenAt, event.at);
    } else if (event.event === "onboarding-complete") {
      seenAt = later(seenAt, event.at);
    } else if (event.id && (event.event === "resolved" || event.event === "declined" || (event.event === "seen" && SURFACING[event.delta ?? ""]))) {
      latest.set(event.id, event);
    }
  }
  const openBatches: OpenBatch[] = [];
  const pending = new Set<string>();
  for (const [id, batch] of batches) {
    if (batch.closed) continue;
    const expiresAt = batch.proposed.expiresAt ?? null;
    if (!batch.approved && time(expiresAt) <= now) continue;
    const items = (batch.proposed.items ?? []).map(item => ({ id: item.id ?? null, kind: item.kind ?? null, verdict: item.verdict ?? null, action: item.action ?? null }));
    for (const item of items) if (item.id) pending.add(item.id);
    if (!batch.approved) openBatches.push({ id, proposedAt: batch.proposed.at, expiresAt, items });
  }
  const standing = [...decisions.values()].filter(record => !record.decision!.until || time(record.decision!.until) > now);
  const decided = (finding: GardeningFinding) => !!finding.decision || standing.some(({ id, fingerprint, decision, class: scope }) =>
    decision!.scope === "fingerprint" ? id === finding.id && !!fingerprint && fingerprint === finding.fingerprint
      : decision!.scope === "id" ? id === finding.id
        : decision!.scope === "class" && !!scope && (scope.kind ?? null) === finding.kind && (scope.verdict ?? null) === finding.verdict && (scope.machine ?? null) === finding.machine);
  const needsYou: NewFinding[] = [];
  for (const finding of findings) {
    if (finding.severity !== "attention" || pending.has(finding.id) || decided(finding)) continue;
    const surfaced = latest.get(finding.id);
    if (surfaced?.event !== "seen" || (seenAt !== null && time(surfaced.at) <= time(seenAt))) continue;
    needsYou.push({ finding, delta: surfaced.delta as NewFinding["delta"], surfacedAt: surfaced.at });
  }
  return { openBatches, needsYou, quiet: findings.filter(finding => !pending.has(finding.id)).length - needsYou.length, seenAt };
}

/**
 * Headquarters' per-gardener seen markers (`profile` -> ledger time of the newest surfaced finding the operator marked seen).
 * Gardener files stay read-only; this is the only place a "seen" is written.
 */
export const GARDENING_SEEN_KEY = "gardening/seen-v1";
const seenMarkersSchema = z.record(z.string(), z.string());
export async function readGardeningSeen(kv: Pick<BbPluginApi["storage"]["kv"], "get">): Promise<Record<string, string>> {
  const parsed = seenMarkersSchema.safeParse(await kv.get<unknown>(GARDENING_SEEN_KEY) ?? {});
  return parsed.success ? parsed.data : {};
}

/**
 * Stores `reading`'s marker through the newest surfaced finding its card shows waiting (a later ledger line stays
 * new, whatever the clock when the operator clicks). Returns the marker in effect; unchanged when nothing waits.
 */
export async function markGardenerSeen(kv: Pick<BbPluginApi["storage"]["kv"], "get" | "set">, reading: GardeningReading, now: number): Promise<string | null> {
  if (!reading.report) return reading.seenMarker ?? null;
  const queue = gardenerQueue(reading.report.findings, reading.ledger ?? null, reading.seenMarker ?? null, now);
  const through = queue.needsYou.reduce<string | null>((newest, entry) => later(newest, entry.surfacedAt), null);
  if (through === null) return reading.seenMarker ?? null;
  const markers = await readGardeningSeen(kv);
  const marker = later(markers[reading.profile] ?? null, through)!;
  await kv.set(GARDENING_SEEN_KEY, { ...markers, [reading.profile]: marker });
  return marker;
}
