import assert from "node:assert/strict";
import test from "node:test";
import { createSourceSchedule, type ScheduleClock } from "../src/source-schedule.js";

/** Timers that fire only when the test advances time. */
function manualClock() {
  let now = 0;
  let next = 0;
  const timers = new Map<number, { at: number; run: () => void }>();
  const clock: ScheduleClock = {
    now: () => now,
    setTimeout(run, delayMs) { const id = next++; timers.set(id, { at: now + delayMs, run }); return id; },
    clearTimeout(handle) { timers.delete(handle as number); },
  };
  // Lets reads and their completion handlers settle; they chain a few promise turns.
  const settle = async () => { for (let turn = 0; turn < 8; turn++) await Promise.resolve(); };
  async function advance(ms: number) {
    const end = now + ms;
    await settle();
    for (;;) {
      const due = [...timers].filter(([, timer]) => timer.at <= end).sort(([, a], [, b]) => a.at - b.at)[0];
      if (!due) break;
      timers.delete(due[0]);
      now = due[1].at;
      due[1].run();
      await settle();
    }
    now = end;
  }
  return { clock, advance, pending: () => timers.size };
}

function setup(idleAfterMs = 300_000) {
  const time = manualClock();
  const controller = new AbortController();
  const errors: string[] = [];
  const schedule = createSourceSchedule({ signal: controller.signal, idleAfterMs, clock: time.clock, onError: (name, cause) => errors.push(`${name}: ${String(cause)}`) });
  return { ...time, schedule, controller, errors };
}

test("a timed source runs while a dashboard is active, pauses once idle, and resumes on the next sync", async () => {
  const { schedule, advance, pending } = setup(300_000);
  let reads = 0;
  schedule.source("machines", { everyMs: 30_000, async run() { reads++; } });
  // No dashboard has synced: nothing polls.
  await advance(120_000);
  assert.equal(reads, 0);
  schedule.touch();
  await advance(0);
  assert.equal(reads, 1);
  await advance(90_000);
  assert.equal(reads, 4);
  // Past the idle window the cadence stops and no timer stays armed.
  await advance(600_000);
  const paused = reads;
  await advance(600_000);
  assert.equal(reads, paused);
  assert.equal(pending(), 0);
  // The next sync resumes it at once, since a read is overdue.
  schedule.touch();
  await advance(0);
  assert.equal(reads, paused + 1);
  await advance(30_000);
  assert.equal(reads, paused + 2);
});

test("a source read while idle resumes from that read: it waits out the rest of its period", async () => {
  const { schedule, advance } = setup();
  let reads = 0;
  const source = schedule.source("github", { everyMs: 180_000, async run() { reads++; } });
  // A forced read (Refresh, or the CLI) with no dashboard open arms no cadence.
  await source.refresh();
  await advance(100_000);
  assert.equal(reads, 1);
  schedule.touch();
  await advance(79_999);
  assert.equal(reads, 1);
  await advance(1);
  assert.equal(reads, 2);
});

test("requests while idle are remembered and run on the next sync; always-on sources keep their cadence", async () => {
  const { schedule, advance } = setup();
  let inventoryReads = 0; let maintenance = 0;
  const inventory = schedule.source("inventory", { everyMs: null, async run() { inventoryReads++; } });
  const runtime = schedule.source("runtime", { everyMs: 120_000, always: true, async run() { maintenance++; } });
  inventory.request(500);
  inventory.request(500);
  runtime.request(0);
  await advance(360_000);
  assert.equal(inventoryReads, 0);
  assert.equal(maintenance, 4);
  schedule.touch();
  await advance(0);
  assert.equal(inventoryReads, 1);
});

test("a burst of requests reads once per delay, and a request during a read runs one more read after it", async () => {
  const { schedule, advance } = setup();
  schedule.touch();
  let reads = 0;
  let release: (() => void) | null = null;
  const source = schedule.source("inventory", { everyMs: null, run: () => { reads++; const read = Promise.withResolvers<void>(); release = read.resolve; return read.promise; } });
  for (let index = 0; index < 10; index++) { source.request(2_000); await advance(100); }
  await advance(1_000);
  assert.equal(reads, 1);
  source.request(0); source.request(0);
  release!();
  await advance(0);
  assert.equal(reads, 2);
  release!();
  await advance(10_000);
  assert.equal(reads, 2);
});

test("refresh reads now even while idle and waits for a read that started after it", async () => {
  const { schedule, errors } = setup();
  const order: string[] = [];
  let fail = true;
  const source = schedule.source("usage", { everyMs: 60_000, async run() { order.push("read"); if (fail) { fail = false; throw new Error("offline"); } } });
  await source.refresh();
  await source.refresh();
  assert.deepEqual(order, ["read", "read"]);
  assert.deepEqual(errors, ["usage: Error: offline"]);
});

test("stopping clears every timer and drains running reads", async () => {
  const { schedule, controller, advance, pending } = setup();
  schedule.touch();
  let finish: () => void = () => undefined;
  const source = schedule.source("machines", { everyMs: 30_000, run: () => { const read = Promise.withResolvers<void>(); finish = read.resolve; return read.promise; } });
  source.request(0);
  await advance(0);
  controller.abort();
  const drained = schedule.drain();
  finish();
  await drained;
  assert.equal(pending(), 0);
  source.request(0);
  assert.equal(pending(), 0);
});
