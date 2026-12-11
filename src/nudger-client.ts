import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { historySchema, pauseSchema, snapshotSchema, type NudgerHistory, type NudgerSnapshot } from "bb-plugin-nudger/contract";

export interface NudgerReading {
  available: boolean;
  error: string | null;
  snapshot: NudgerSnapshot | null;
}

export interface NudgerClient {
  read(): Promise<NudgerReading>;
  pause(paused: boolean): Promise<void>;
  dispose(): Promise<void>;
}

export interface NudgerClientOptions {
  bb: BbPluginApi;
  signal: AbortSignal;
  onChange(): void;
}

/** Headquarters consumes facts only. The independent producer owns detectors, settings and dispatch. */
export function createNudgerClient({ bb, signal, onChange }: NudgerClientOptions): NudgerClient {
  let disposed = false;
  let pending: Promise<NudgerReading> | null = null;
  let heldVersion: string | null = null;
  let heldRecords: NudgerSnapshot["records"] = [];
  let fingerprint: string | null = null;
  async function load(): Promise<NudgerReading> {
    if (disposed || signal.aborted) return { available: false, error: null, snapshot: null };
    let reading: NudgerReading;
    try {
      const { plugins } = await bb.sdk.plugins.list();
      const installed = plugins.find(plugin => plugin.id === "nudger");
      signal.throwIfAborted();
      if (!installed?.enabled || (installed.status !== "running" && installed.status !== "degraded")) {
        heldVersion = null;
        heldRecords = [];
        reading = { available: false, error: null, snapshot: null };
      } else {
        const snapshot = await bb.sdk.plugins.callRpc({ pluginId: "nudger", method: "nudger_snapshot_v1", input: { version: 1 }, outputSchema: snapshotSchema });
        signal.throwIfAborted();
        if (snapshot.historyVersion !== heldVersion) {
          const records: NudgerSnapshot["records"] = [];
          const cursors = new Set<string>();
          let cursor: string | null = null;
          do {
            const page: NudgerHistory = await bb.sdk.plugins.callRpc({ pluginId: "nudger", method: "nudger_history_v1", input: { version: 1, cursor }, outputSchema: historySchema });
            signal.throwIfAborted();
            records.push(...page.records);
            cursor = page.nextCursor;
            if (cursor !== null) {
              if (cursors.has(cursor)) throw new Error("Nudger repeated a history cursor.");
              cursors.add(cursor);
            }
            if (records.length > 100_000) throw new Error("Nudger history exceeds the supported retained-record limit.");
          } while (cursor !== null);
          // A revision change while paging is retried on the next source refresh, never cached as a complete history.
          const after = await bb.sdk.plugins.callRpc({ pluginId: "nudger", method: "nudger_snapshot_v1", input: { version: 1 }, outputSchema: snapshotSchema });
          signal.throwIfAborted();
          if (after.historyVersion !== snapshot.historyVersion) throw new Error("Nudger history changed while reading; retrying on the next refresh.");
          heldRecords = records;
          heldVersion = snapshot.historyVersion;
        }
        reading = { available: true, error: null, snapshot: { ...snapshot, records: heldRecords } };
      }
    } catch (cause) {
      if (disposed || signal.aborted) return { available: false, error: null, snapshot: null };
      heldVersion = null;
      heldRecords = [];
      // Incompatible, missing, malformed or failed integrations cannot take down Headquarters.
      reading = { available: false, error: cause instanceof Error ? cause.message : String(cause), snapshot: null };
    }
    const next = JSON.stringify([reading.available, reading.error, reading.snapshot?.historyVersion, reading.snapshot?.status, reading.snapshot?.jevUsage, reading.snapshot?.blockers]);
    if (fingerprint !== next) { fingerprint = next; onChange(); }
    return reading;
  }
  return {
    read(): Promise<NudgerReading> {
      pending ??= load().finally(() => { pending = null; });
      return pending;
    },
    async pause(paused: boolean): Promise<void> {
      if (disposed) throw new Error("Headquarters integration has stopped.");
      signal.throwIfAborted();
      await bb.sdk.plugins.callRpc({ pluginId: "nudger", method: "nudger_pause_v1", input: { version: 1, paused }, outputSchema: pauseSchema });
      signal.throwIfAborted();
      onChange();
    },
    async dispose(): Promise<void> { disposed = true; await pending; heldRecords = []; heldVersion = null; },
  };
}
