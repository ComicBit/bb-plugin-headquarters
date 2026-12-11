import assert from "node:assert/strict";
import test from "node:test";
import { createForwardedStopStore, forwardedStopsPageBytes, forwardedStopsPageSchema, type ForwardedStop } from "../src/forwarded-stops.js";

const deployment = Date.parse("2026-10-22T00:00:00.000Z");
const firstForward = "2026-10-22T00:05:00.000Z";
const input = (extra: Partial<Pick<ForwardedStop, "stopId" | "sourceThreadId" | "projectId" | "kind" | "caseGeneration" | "forwardedAt">> = {}) => ({
  stopId: "stop-1", sourceThreadId: "thread-1", projectId: "project-1", kind: "interaction", caseGeneration: 2,
  forwardedAt: firstForward, ...extra,
});

function memoryKv() {
  const values = new Map<string, unknown>();
  let writes = 0;
  return {
    values,
    get writes() { return writes; },
    async get<T>(key: string): Promise<T | undefined> {
      return structuredClone(values.get(key)) as T | undefined;
    },
    async set(key: string, value: unknown): Promise<void> {
      assert.ok(Buffer.byteLength(JSON.stringify(value)) <= 256 * 1024, "each durable value must fit plugin KV");
      values.set(key, structuredClone(value));
      writes++;
    },
    async list(prefix = ""): Promise<string[]> {
      return [...values.keys()].filter(key => key.startsWith(prefix));
    },
  };
}

test("read pages do not initialize missing coverage or change durable lifecycle facts", async () => {
  const kv = memoryKv();
  const store = createForwardedStopStore(kv, { now: () => deployment });
  const empty = await store.readPage({ version: 1, cursor: null, limit: 100 });
  assert.equal(empty.since, null, "absence of deployment coverage must remain unknown");
  assert.deepEqual(empty.stops, []);
  assert.equal(kv.writes, 0);
  await store.record(input({ caseGeneration: null }));
  const writes = kv.writes;
  const page = forwardedStopsPageSchema.parse(await store.readPage({ version: 1, cursor: null, limit: 100 }));
  assert.equal(page.since, new Date(deployment).toISOString());
  assert.deepEqual(page.stops.map(stop => [stop.forwardedAt, stop.sourceThreadId, stop.caseGeneration, stop.outcome, stop.outcomeAt]), [[firstForward, "thread-1", null, "pending", null]]);
  assert.equal(kv.writes, writes);
});

test("opaque pages enumerate each retained stop and a new scan observes settled lifecycle", async () => {
  const kv = memoryKv();
  const store = createForwardedStopStore(kv, { now: () => deployment });
  for (let index = 0; index < 107; index++) await store.record(input({ stopId: `stop-${index}`, sourceThreadId: `thread-${index % 3}`, caseGeneration: index + 1 }));
  const writes = kv.writes;
  const stops: ForwardedStop[] = [];
  let cursor: string | null = null;
  do {
    const page = await store.readPage({ version: 1, cursor, limit: 7 });
    assert.ok(page.stops.length <= 7);
    stops.push(...page.stops);
    if (page.nextCursor !== null) assert.notEqual(page.nextCursor, cursor, "each nonterminal cursor must advance");
    cursor = page.nextCursor;
  } while (cursor !== null);
  assert.deepEqual(stops.map(stop => stop.id).sort(), (await store.snapshot()).stops.map(stop => stop.id).sort());
  assert.equal(new Set(stops.map(stop => stop.id)).size, 107);
  assert.equal(kv.writes, writes);
  await store.settle("thread-0", "unblocked", "2026-10-22T00:06:00.000Z");
  const updated: ForwardedStop[] = [];
  do {
    const page = await store.readPage({ version: 1, cursor, limit: 100 });
    updated.push(...page.stops);
    cursor = page.nextCursor;
  } while (cursor !== null);
  assert.ok(updated.filter(stop => stop.sourceThreadId === "thread-0").every(stop => stop.outcome === "unblocked" && stop.outcomeAt === "2026-10-22T00:06:00.000Z"));
  assert.ok(updated.filter(stop => stop.sourceThreadId !== "thread-0").every(stop => stop.outcome === "pending" && stop.outcomeAt === null));
});

test("read pages enforce encoded byte bounds without skipping the next large row", async () => {
  const store = createForwardedStopStore(memoryKv(), { now: () => deployment });
  for (let index = 0; index < 7; index++) await store.record(input({ stopId: `large-${index}`, kind: "é".repeat(30_000) }));
  const first = await store.readPage({ version: 1, cursor: null, limit: 100 });
  assert.ok(Buffer.byteLength(JSON.stringify(first)) <= forwardedStopsPageBytes);
  assert.ok(first.nextCursor);
  const second = await store.readPage({ version: 1, cursor: first.nextCursor, limit: 100 });
  const third = await store.readPage({ version: 1, cursor: second.nextCursor, limit: 100 });
  assert.equal(new Set([...first.stops, ...second.stops, ...third.stops].map(stop => stop.id)).size, 7);
  const oversized = createForwardedStopStore(memoryKv(), { now: () => deployment });
  await oversized.record(input({ kind: "x".repeat(forwardedStopsPageBytes) }));
  await assert.rejects(oversized.readPage({ version: 1, cursor: null, limit: 100 }), /byte limit/);
});

test("read pages reject invalid versions, cursor paths, extra fields and unbounded limits", async () => {
  const kv = memoryKv();
  const store = createForwardedStopStore(kv);
  for (const input of [
    { version: 2, cursor: null, limit: 1 }, { version: 1, cursor: "../private", limit: 1 },
    { version: 1, cursor: null, limit: 0 }, { version: 1, cursor: null, limit: 101 },
    { version: 1, cursor: null, limit: 1, refresh: true },
  ]) await assert.rejects(store.readPage(input as Parameters<typeof store.readPage>[0]));
  assert.equal(kv.writes, 0);
});

test("a delivered stop is durable, deduplicated by source and stop, and preserves its first delivery facts", async () => {
  const kv = memoryKv();
  const store = createForwardedStopStore(kv, { now: () => deployment });
  await store.initialize();
  assert.equal(await store.record(input()), true);
  const first = (await store.snapshot()).stops[0]!;
  assert.match(first.id, /^[a-f0-9]{64}$/);
  assert.deepEqual(first, { id: first.id, ...input(), outcome: "pending", outcomeAt: null });

  assert.equal(await store.record(input({ forwardedAt: "2026-10-22T00:06:00.000Z", kind: "failure", projectId: "moved-project", caseGeneration: 3 })), false);
  assert.equal(kv.writes, 2, "a duplicate does not rewrite either coverage or the stop");
  const reloaded = createForwardedStopStore(kv, { now: () => deployment + 86_400_000 });
  await reloaded.initialize();
  await reloaded.initialize();
  assert.deepEqual(await reloaded.snapshot(), { since: "2026-10-22T00:00:00.000Z", stops: [first] });
  assert.equal(await reloaded.record(input()), false);
  assert.equal(kv.writes, 2);
});

test("deployment coverage initializes once without fabricating historical stops, including implicit initialization", async () => {
  const kv = memoryKv();
  let clock = deployment;
  const store = createForwardedStopStore(kv, { now: () => clock });
  await Promise.all([store.initialize(), store.initialize(), store.initialize()]);
  assert.deepEqual(await store.snapshot(), { since: "2026-10-22T00:00:00.000Z", stops: [] });
  assert.equal(kv.writes, 1);

  clock += 60_000;
  assert.equal(await store.record({ stopId: "live", sourceThreadId: "source", projectId: "project", kind: "failure", caseGeneration: null }), true);
  assert.equal((await store.snapshot()).stops[0]!.forwardedAt, "2026-10-22T00:01:00.000Z");
  assert.equal((await store.snapshot()).since, "2026-10-22T00:00:00.000Z");

  const empty = createForwardedStopStore(memoryKv(), { now: () => deployment });
  assert.equal(await empty.settle("not-forwarded", "closed", firstForward), false);
  assert.deepEqual(await empty.snapshot(), { since: "2026-10-22T00:00:00.000Z", stops: [] });
});

test("only lifecycle timestamps strictly after forwarding can settle a stop", async () => {
  const kv = memoryKv();
  const store = createForwardedStopStore(kv, { now: () => deployment });
  await store.record(input());
  assert.equal(await store.settle("thread-1", "unblocked", "2026-10-22T00:04:59.999Z"), false);
  assert.equal(await store.settle("thread-1", "closed", firstForward), false);
  assert.equal(await store.settle("thread-1", "unblocked", "2026-10-22T02:05:00.000+02:00"), false, "offset timestamps compare by instant");
  assert.equal((await store.snapshot()).stops[0]!.outcome, "pending");
  assert.equal(await store.settle("thread-1", "unblocked", "2026-10-22T00:05:00.001Z"), true);
  assert.deepEqual((await store.snapshot()).stops.map(stop => [stop.outcome, stop.outcomeAt]), [["unblocked", "2026-10-22T00:05:00.001Z"]]);
});

test("out-of-order lifecycle replay preserves the first post-forward transition across restarts", async () => {
  for (const earlierOutcome of ["unblocked", "closed"] as const) {
    const kv = memoryKv();
    const store = createForwardedStopStore(kv, { now: () => deployment });
    await store.record(input());
    const laterOutcome = earlierOutcome === "unblocked" ? "closed" : "unblocked";
    assert.equal(await store.settle("thread-1", laterOutcome, "2026-10-22T00:20:00.000Z"), true);
    const restarted = createForwardedStopStore(kv, { now: () => deployment + 86_400_000 });
    assert.equal(await restarted.settle("thread-1", earlierOutcome, "2026-10-22T00:10:00.000Z"), true);
    assert.equal(await restarted.settle("thread-1", laterOutcome, "2026-10-22T00:04:00.000Z"), false);
    assert.equal(await restarted.settle("thread-1", laterOutcome, "2026-10-22T00:20:00.000Z"), false);
    assert.equal(await restarted.settle("thread-1", earlierOutcome, "2026-10-22T00:10:00.000Z"), false);
    assert.deepEqual((await store.snapshot()).stops.map(stop => [stop.outcome, stop.outcomeAt]), [[earlierOutcome, "2026-10-22T00:10:00.000Z"]]);
  }
});

test("resume evidence wins simultaneous lifecycle timestamps regardless of arrival order", async () => {
  for (const sequence of [["closed", "unblocked"], ["unblocked", "closed"]] as const) {
    const store = createForwardedStopStore(memoryKv(), { now: () => deployment });
    await store.record(input());
    for (const outcome of sequence) await store.settle("thread-1", outcome, "2026-10-22T00:10:00.000Z");
    assert.equal((await store.snapshot()).stops[0]!.outcome, "unblocked");
  }
});

test("one source event settles its eligible stops only, not later stops or other sources", async () => {
  const store = createForwardedStopStore(memoryKv(), { now: () => deployment });
  await store.record(input({ stopId: "early" }));
  await store.record(input({ stopId: "later", forwardedAt: "2026-10-22T00:07:00.000Z", caseGeneration: 3 }));
  await store.record(input({ sourceThreadId: "thread-2", forwardedAt: "2026-10-22T00:06:00.000Z", projectId: "project-2", caseGeneration: null }));
  assert.equal(await store.settle("thread-1", "unblocked", "2026-10-22T00:06:00.000Z"), true);
  assert.deepEqual((await store.snapshot()).stops.map(stop => [stop.sourceThreadId, stop.stopId, stop.outcome]), [
    ["thread-1", "early", "unblocked"], ["thread-2", "stop-1", "pending"], ["thread-1", "later", "pending"],
  ]);
  assert.equal(await store.settle("thread-1", "closed", "2026-10-22T00:08:00.000Z"), true);
  assert.equal(await store.settle("thread-2", "closed", "2026-10-22T00:09:00.000Z"), true);
  assert.deepEqual((await store.snapshot()).stops.map(stop => [stop.stopId, stop.outcome, stop.outcomeAt]), [
    ["early", "unblocked", "2026-10-22T00:06:00.000Z"],
    ["stop-1", "closed", "2026-10-22T00:09:00.000Z"],
    ["later", "closed", "2026-10-22T00:08:00.000Z"],
  ]);
  assert.equal(await store.record(input({ stopId: "later", caseGeneration: 4 })), false, "a new generation does not recount the same source stop");
  assert.equal(await store.record(input({ stopId: "new-generation-stop", forwardedAt: "2026-10-22T00:10:00.000Z", caseGeneration: 4 })), true);
  assert.equal((await store.snapshot()).stops.at(-1)!.outcome, "pending");
});

test("stable stop identities include the complete source and stop pair without delimiter ambiguity", async () => {
  const store = createForwardedStopStore(memoryKv(), { now: () => deployment });
  const deliveries = [
    input({ sourceThreadId: "a:b", stopId: "c" }),
    input({ sourceThreadId: "a", stopId: "b:c" }),
    input({ sourceThreadId: "a", stopId: "c" }),
  ];
  for (const delivery of deliveries) assert.equal(await store.record(delivery), true);
  const first = await store.snapshot();
  assert.equal(new Set(first.stops.map(stop => stop.id)).size, 3);
  const independent = createForwardedStopStore(memoryKv(), { now: () => deployment });
  for (const delivery of deliveries.toReversed()) await independent.record(delivery);
  assert.deepEqual(await independent.snapshot(), first, "identity and equal-time snapshot ordering do not depend on insertion order");
});

test("concurrent initialization, duplicate deliveries and lifecycle events cannot lose a first stop", async () => {
  const kv = memoryKv();
  const store = createForwardedStopStore(kv, { now: () => deployment });
  const [initialized, recorded, duplicate, settled, history] = await Promise.all([
    store.initialize(),
    store.record(input()),
    store.record(input({ kind: "failure", caseGeneration: 5 })),
    store.settle("thread-1", "unblocked", "2026-10-22T00:06:00.000Z"),
    store.snapshot(),
  ]);
  assert.deepEqual([initialized, recorded, duplicate, settled], [undefined, true, false, true]);
  assert.deepEqual(history.stops.map(stop => [stop.kind, stop.caseGeneration, stop.outcome]), [["interaction", 2, "unblocked"]]);
  assert.equal(kv.writes, 3);
});

test("overlapping store owners share serialization and snapshots always read durable state", async () => {
  const kv = memoryKv();
  const first = createForwardedStopStore(kv, { now: () => deployment });
  const second = createForwardedStopStore(kv, { now: () => deployment + 86_400_000 });
  const [recorded, duplicate, settled] = await Promise.all([
    first.record(input()),
    second.record(input({ forwardedAt: "2026-10-23T00:05:00.000Z" })),
    second.settle("thread-1", "closed", "2026-10-22T00:06:00.000Z"),
  ]);
  assert.deepEqual([recorded, duplicate, settled], [true, false, true]);
  const view = await first.snapshot();
  assert.equal(view.since, "2026-10-22T00:00:00.000Z");
  assert.equal(view.stops[0]!.outcome, "closed");
  view.since = "2000-01-01T00:00:00.000Z";
  view.stops[0]!.outcome = "pending";
  view.stops.pop();
  assert.deepEqual(await first.snapshot(), await second.snapshot());
  assert.equal((await first.snapshot()).stops[0]!.outcome, "closed", "consumer mutations cannot change durable facts");
});

test("concurrent distinct source stops survive together with their own earliest outcomes", async () => {
  const kv = memoryKv();
  const store = createForwardedStopStore(kv, { now: () => deployment });
  const operations: Array<Promise<unknown>> = [];
  for (let index = 0; index < 40; index++) {
    const sourceThreadId = `thread-${index}`;
    operations.push(
      store.record(input({ sourceThreadId })),
      store.settle(sourceThreadId, "closed", "2026-10-22T00:09:00.000Z"),
      store.settle(sourceThreadId, "unblocked", "2026-10-22T00:06:00.000Z"),
    );
  }
  await Promise.all(operations);
  const reloaded = createForwardedStopStore(kv, { now: () => deployment + 86_400_000 });
  const history = await reloaded.snapshot();
  assert.equal(history.stops.length, 40);
  assert.ok(history.stops.every(stop => stop.outcome === "unblocked" && stop.outcomeAt === "2026-10-22T00:06:00.000Z"));
});

test("per-stop durable entries retain pending and settled graph history beyond a single KV value and across years", async () => {
  const kv = memoryKv();
  const store = createForwardedStopStore(kv, { now: () => deployment });
  for (let index = 0; index < 800; index++) {
    await store.record(input({
      stopId: `stop-${index}`,
      sourceThreadId: index % 2 === 0 ? "resolved" : "pending",
      forwardedAt: new Date(deployment + index * 60_000).toISOString(),
      kind: `interaction-${"x".repeat(256)}`,
    }));
  }
  await store.settle("resolved", "closed", "2026-10-23T00:00:00.000Z");
  const expected = await store.snapshot();
  assert.equal(expected.stops.length, 800);
  assert.equal(expected.stops.filter(stop => stop.outcome === "pending").length, 400);
  assert.ok([...kv.values.values()].reduce<number>((total, value) => total + Buffer.byteLength(JSON.stringify(value)), 0) > 256 * 1024);
  assert.equal(kv.values.size, 801, "coverage plus one durable value per stop, not a growing array or index");
  const reloaded = createForwardedStopStore(kv, { now: () => deployment + 365 * 86_400_000 });
  await reloaded.initialize();
  assert.deepEqual(await reloaded.snapshot(), expected);
});

test("failed durable writes reject without publishing phantom stops or outcomes and do not poison later mutations", async () => {
  const durable = memoryKv();
  let failNext = false;
  const kv = {
    get: durable.get,
    list: durable.list,
    async set(key: string, value: unknown) {
      if (failNext) { failNext = false; throw new Error("storage unavailable"); }
      await durable.set(key, value);
    },
  };
  const store = createForwardedStopStore(kv, { now: () => deployment });
  failNext = true;
  await assert.rejects(store.initialize(), /storage unavailable/);
  await store.initialize();
  failNext = true;
  await assert.rejects(store.record(input()), /storage unavailable/);
  assert.deepEqual((await store.snapshot()).stops, []);
  assert.equal(await store.record(input()), true);
  failNext = true;
  await assert.rejects(store.settle("thread-1", "closed", "2026-10-22T00:06:00.000Z"), /storage unavailable/);
  assert.equal((await store.snapshot()).stops[0]!.outcome, "pending");
  assert.equal(await store.settle("thread-1", "closed", "2026-10-22T00:06:00.000Z"), true);
  assert.equal((await store.snapshot()).stops[0]!.outcome, "closed");
});

test("invalid timestamps never settle or durably introduce uncountable stops", async () => {
  const store = createForwardedStopStore(memoryKv(), { now: () => deployment });
  await assert.rejects(store.record(input({ forwardedAt: "not-a-date" })), /valid timestamp/);
  assert.deepEqual((await store.snapshot()).stops, []);
  await store.record(input());
  await assert.rejects(store.settle("thread-1", "closed", "not-a-date"), /valid timestamp/);
  assert.equal((await store.snapshot()).stops[0]!.outcome, "pending");
});
