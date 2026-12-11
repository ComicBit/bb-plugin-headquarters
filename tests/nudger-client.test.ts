import assert from "node:assert/strict";
import test from "node:test";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { createNudgerClient } from "../src/nudger-client.js";
import { blockerSchema, historyRequestSchema, pauseSchema, type NudgerSnapshot } from "bb-plugin-nudger/contract";

function record(id: string, action: NudgerSnapshot["records"][number]["action"] = "nudged"): NudgerSnapshot["records"][number] {
  return { id, threadId: `thread-${id}`, projectId: "project", runId: `run-${id}`, messageId: `message-${id}`, messageRevision: 0, observedAt: 1000, classification: "continue", action, reason: "Classified current ending", detector: "fixture", judgment: null };
}
function fixture() {
  const state = { installed: true, enabled: true, malformed: false, looping: false, changing: false, revision: "one", pages: [[record("old")], [record("new")]] };
  const calls: string[] = [];
  const snapshot = (): NudgerSnapshot => ({ version: 1, historyVersion: state.revision, status: { enabled: false, observing: true, classifying: false, paused: false, detectorId: null, gates: [], startedAt: 0, lastObservedAt: null, threads: [], projects: [], watchedCount: 0, error: null }, records: state.pages.at(-1)!, jevUsage: { days: {}, since: null }, blockers: [] });
  const host = createFakePluginHost({ pluginId: "orchestrator", sdk: { plugins: {
    async list() { return { plugins: state.installed ? [{ id: "nudger", enabled: state.enabled, status: state.enabled ? "running" : "disabled" }] : [] }; },
    async callRpc({ method, input, outputSchema }) {
      calls.push(method);
      if (state.malformed) return outputSchema.parse({ version: 99 });
      if (method === "nudger_snapshot_v1") return outputSchema.parse(snapshot());
      if (method === "nudger_history_v1") {
        const cursor = historyRequestSchema.parse(input).cursor;
        const index = cursor === null ? 0 : Number(cursor);
        if (state.changing) state.revision += "changed";
        return outputSchema.parse({ version: 1, records: state.pages[index] ?? [], nextCursor: state.looping ? "loop" : index + 1 < state.pages.length ? String(index + 1) : null });
      }
      if (method === "nudger_pause_v1") return outputSchema.parse(pauseSchema.parse(input));
      throw new Error("Unexpected protocol method");
    },
  } } });
  const controller = new AbortController();
  const client = createNudgerClient({ bb: host.bb, signal: controller.signal, onChange() {} });
  return { state, calls, client, controller, async dispose() { controller.abort(); await client.dispose(); await host.harness.lifecycle.dispose(); } };
}

test("missing, disabled and incompatible Nudger never supply stale facts to Headquarters", async () => {
  const f = fixture();
  try {
    assert.equal((await f.client.read()).available, true);
    f.state.enabled = false;
    assert.deepEqual(await f.client.read(), { available: false, error: null, snapshot: null });
    f.state.installed = false;
    assert.deepEqual(await f.client.read(), { available: false, error: null, snapshot: null });
    f.state.installed = true; f.state.enabled = true; f.state.malformed = true;
    const invalid = await f.client.read();
    assert.equal(invalid.available, false); assert.equal(invalid.snapshot, null);
    assert.match(invalid.error!, /version/);
  } finally { await f.dispose(); }
});

test("paged retained history preserves older nudges; unchanged revisions need no history calls", async () => {
  const f = fixture();
  try {
    const first = await f.client.read();
    assert.deepEqual(first.snapshot!.records.map(row => row.id), ["old", "new"]);
    const historyCalls = f.calls.filter(method => method === "nudger_history_v1").length;
    await f.client.read();
    assert.equal(f.calls.filter(method => method === "nudger_history_v1").length, historyCalls);
    // The producer changed the action of an existing record, not its ID or timestamp.
    f.state.pages[0] = [record("old", "discarded")];
    f.state.revision = "two";
    const changed = await f.client.read();
    assert.equal(changed.snapshot!.records[0].action, "discarded");
    assert.equal(changed.snapshot!.records[1].action, "nudged");
  } finally { await f.dispose(); }
});

test("repeated history cursors and changed paging revisions fail closed rather than publish partial totals", async () => {
  const f = fixture();
  try {
    f.state.looping = true;
    const looping = await f.client.read();
    assert.equal(looping.available, false); assert.equal(looping.snapshot, null);
    assert.match(looping.error!, /repeated/);
    f.state.looping = false; f.state.changing = true;
    const racing = await f.client.read();
    assert.equal(racing.available, false); assert.equal(racing.snapshot, null);
    assert.match(racing.error!, /changed while reading/);
    f.state.changing = false;
    assert.equal((await f.client.read()).available, true);
  } finally { await f.dispose(); }
});

test("overlapping readers share one history load and shutdown releases retained integration data", async () => {
  const f = fixture();
  try {
    const [a, b] = await Promise.all([f.client.read(), f.client.read()]);
    assert.equal(a.snapshot, b.snapshot);
    assert.equal(f.calls.filter(method => method === "nudger_history_v1").length, 2);
    f.controller.abort();
    await f.client.dispose();
    assert.deepEqual(await f.client.read(), { available: false, error: null, snapshot: null });
  } finally { await f.dispose(); }
});

test("blocker consequence and operator request are optional additions: older blockers still parse, unknown values do not", () => {
  const base = { recordId: "r", threadId: "t", projectId: "p", runId: "run", messageId: "m", messageRevision: 1, kind: "uncertainty", finalAssistantMessage: "Which policy?", observedAt: 1 };
  assert.deepEqual(blockerSchema.parse(base), base);
  assert.deepEqual(blockerSchema.parse({ ...base, consequence: "priority-product", operatorRequest: true }), { ...base, consequence: "priority-product", operatorRequest: true });
  assert.equal(blockerSchema.safeParse({ ...base, consequence: "reputation" }).success, false);
});
