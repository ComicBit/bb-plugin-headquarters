import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { createHash } from "node:crypto";
import { z } from "zod";

export interface ForwardedStop {
  id: string;
  stopId: string;
  forwardedAt: string;
  sourceThreadId: string;
  projectId: string;
  kind: string;
  caseGeneration: number | null;
  outcome: "pending" | "unblocked" | "closed";
  outcomeAt: string | null;
}

export interface ForwardingHistory {
  /** Exact collection coverage, established on deployment; older outcomes are not reconstructed. */
  since: string;
  stops: ForwardedStop[];
}

export interface ForwardedStopStore {
  initialize(): Promise<void>;
  /** Records an accepted delivery once; retries preserve its original time, project, kind and generation. */
  record(input: Pick<ForwardedStop, "stopId" | "sourceThreadId" | "projectId" | "kind" | "caseGeneration"> & { forwardedAt?: string }): Promise<boolean>;
  /** Applies the earliest observed transition strictly after each matching stop's delivery. */
  settle(sourceThreadId: string, outcome: "unblocked" | "closed", at: string): Promise<boolean>;
  /** Reads durable coverage and every retained stop, ordered by delivery time and then stable id. */
  snapshot(): Promise<ForwardingHistory>;
  /** Mutation-free live pages; ordering is opaque cursor order, not forwarding time. */
  readPage(input: ForwardedStopsRequest): Promise<ForwardedStopsPage>;
}

type Kv = Pick<BbPluginApi["storage"]["kv"], "get" | "set" | "list">;
const coverageKey = "forwarded-stops/coverage-v1";
const stopPrefix = "forwarded-stops/stop-v1/";
const timestampSchema = z.string().refine(value => Number.isFinite(Date.parse(value)), "Expected a valid timestamp");
const coverageSchema = z.object({ since: timestampSchema }).strict();
const stopSchema: z.ZodType<ForwardedStop> = z.object({
  id: z.string().regex(/^[a-f0-9]{64}$/),
  stopId: z.string().min(1),
  forwardedAt: timestampSchema,
  sourceThreadId: z.string().min(1),
  projectId: z.string().min(1),
  kind: z.string().min(1),
  caseGeneration: z.number().nullable(),
  outcome: z.enum(["pending", "unblocked", "closed"]),
  outcomeAt: timestampSchema.nullable(),
}).strict().refine(stop => stop.outcome === "pending"
  ? stop.outcomeAt === null
  : stop.outcomeAt !== null && Date.parse(stop.outcomeAt) > Date.parse(stop.forwardedAt), "Outcome must follow forwarding");

export const forwardedStopsPageBytes = 192 * 1024;
const cursorSchema = z.string().regex(/^[a-f0-9]{64}\/[a-f0-9]{64}$/);
export const forwardedStopsRequestSchema = z.object({
  version: z.literal(1),
  cursor: cursorSchema.nullable().default(null),
  limit: z.number().int().min(1).max(100).default(100),
}).strict();
export const forwardedStopsPageSchema = z.object({
  version: z.literal(1),
  observedAt: z.iso.datetime(),
  since: z.iso.datetime().nullable(),
  stops: z.array(stopSchema).max(100),
  nextCursor: cursorSchema.nullable(),
}).strict();
export type ForwardedStopsRequest = z.input<typeof forwardedStopsRequestSchema>;
export type ForwardedStopsPage = z.infer<typeof forwardedStopsPageSchema>;

// Owners sharing this module and KV handle serialize mutations; durable values, not cached arrays, are authoritative.
const mutations = new WeakMap<Kv, Promise<unknown>>();

export function createForwardedStopStore(kv: Kv, { now = Date.now }: { now?: () => number } = {}): ForwardedStopStore {
  function serial<T>(operation: () => Promise<T>): Promise<T> {
    const result = (mutations.get(kv) ?? Promise.resolve()).catch(() => undefined).then(operation);
    mutations.set(kv, result);
    return result;
  }
  async function coverage(): Promise<{ since: string }> {
    const raw = await kv.get<unknown>(coverageKey);
    if (raw != null) return coverageSchema.parse(raw);
    const initial = { since: new Date(now()).toISOString() };
    await kv.set(coverageKey, initial);
    return initial;
  }
  // A thread prefix permits lifecycle events to read only that source's stops, without an ever-growing index value.
  function sourcePrefix(sourceThreadId: string): string {
    return stopPrefix + createHash("sha256").update(sourceThreadId).digest("hex") + "/";
  }
  async function readStops(prefix: string): Promise<Array<{ key: string; stop: ForwardedStop }>> {
    const result: Array<{ key: string; stop: ForwardedStop }> = [];
    for (const key of await kv.list(prefix)) {
      const raw = await kv.get<unknown>(key);
      if (raw != null) result.push({ key, stop: stopSchema.parse(raw) });
    }
    return result;
  }
  return {
    initialize: () => serial(async () => { await coverage(); }),
    record: input => serial(async () => {
      await coverage();
      const id = createHash("sha256").update(JSON.stringify([input.sourceThreadId, input.stopId])).digest("hex");
      const key = sourcePrefix(input.sourceThreadId) + id;
      const saved = await kv.get<unknown>(key);
      if (saved != null) {
        stopSchema.parse(saved);
        return false;
      }
      const stop = stopSchema.parse({ ...input, id, forwardedAt: input.forwardedAt ?? new Date(now()).toISOString(), outcome: "pending", outcomeAt: null });
      await kv.set(key, stop);
      return true;
    }),
    settle: (sourceThreadId, outcome, at) => serial(async () => {
      timestampSchema.parse(at);
      await coverage();
      const eventTime = Date.parse(at);
      let changed = false;
      for (const { key, stop } of await readStops(sourcePrefix(sourceThreadId))) {
        if (eventTime <= Date.parse(stop.forwardedAt)) continue;
        if (stop.outcomeAt !== null) {
          const previousTime = Date.parse(stop.outcomeAt);
          // Evidence of resuming wins a timestamp tie: that source did not close without resuming.
          if (eventTime > previousTime || (eventTime === previousTime && (stop.outcome === outcome || outcome === "closed"))) continue;
        }
        await kv.set(key, { ...stop, outcome, outcomeAt: at });
        changed = true;
      }
      return changed;
    }),
    snapshot: () => serial(async () => {
      const { since } = await coverage();
      const stops = (await readStops(stopPrefix)).map(entry => entry.stop);
      stops.sort((a, b) => Date.parse(a.forwardedAt) - Date.parse(b.forwardedAt) || a.id.localeCompare(b.id));
      return { since, stops };
    }),
    readPage: input => serial(async () => {
      const { cursor, limit } = forwardedStopsRequestSchema.parse(input);
      const raw = await kv.get<unknown>(coverageKey);
      const page: ForwardedStopsPage = {
        version: 1, observedAt: new Date(now()).toISOString(),
        since: raw == null ? null : new Date(coverageSchema.parse(raw).since).toISOString(),
        stops: [], nextCursor: null,
      };
      // KV has no paged list operation. Enumerate keys, but bound record reads and response bytes.
      const keys = (await kv.list(stopPrefix)).filter(key => cursor === null || key > stopPrefix + cursor).sort();
      let consumed = 0;
      let bytes = Buffer.byteLength(JSON.stringify({ ...page, nextCursor: "0".repeat(129) }));
      while (consumed < keys.length && consumed < limit) {
        const value = await kv.get<unknown>(keys[consumed]!);
        if (value != null) {
          const stop = stopSchema.parse(value);
          const size = Buffer.byteLength(JSON.stringify(stop)) + 1;
          if (bytes + size > forwardedStopsPageBytes) {
            if (page.stops.length === 0) throw new Error("Forwarded stop exceeds the read-page byte limit");
            break;
          }
          bytes += size;
          page.stops.push(stop);
        }
        consumed++;
      }
      if (consumed < keys.length) page.nextCursor = keys[consumed - 1]!.slice(stopPrefix.length);
      return page;
    }),
  };
}
