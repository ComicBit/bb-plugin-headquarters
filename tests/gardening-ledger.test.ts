import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { gardeningFindingSchema, type GardeningFinding } from "../src/gardening-contract.js";
import { GARDENING_SEEN_KEY, gardenerQueue, markGardenerSeen, parseLedgerLines, readGardenerLedger, type GardenerLedger } from "../src/gardening-ledger.js";

const now = Date.parse("2026-10-14T12:00:00Z");
const finding = (id: string, fingerprint: string, extra: Partial<GardeningFinding> = {}): GardeningFinding =>
  gardeningFindingSchema.parse({ id, kind: "worktree", verdict: "half-done", severity: "attention", title: id, machine: "Build host", fingerprint, ...extra });
const ledger = (...events: object[]): GardenerLedger => ({ events: parseLedgerLines(events.map(event => JSON.stringify(event))), truncated: false, error: null });
const seen = (id: string, fingerprint: string, at: string, delta = "new") => ({ at, event: "seen", id, fingerprint, delta, kind: "worktree", verdict: "half-done", severity: "attention", machine: "Build host", suite: "nightly" });
const proposed = (batchId: string, at: string, expiresAt: string, ...ids: string[]) => ({ at, event: "proposed", batchId, proposedAt: at, expiresAt, items: ids.map((id, index) => ({ k: index + 1, n: 1, id, kind: "storage", verdict: "regenerable-cache", action: "cache-prune", params: {} })) });

test("an open proposed batch is waiting; approved, applied, declined and expired ones are not", () => {
  const open = proposed("B-1014-1", "2026-10-14T01:00:00Z", "2026-10-21T01:00:00Z", "storage:a");
  const queue = (...events: object[]) => gardenerQueue([], ledger(open, ...events), null, now).openBatches.map(batch => batch.id);
  assert.deepEqual(queue(), ["B-1014-1"]);
  assert.deepEqual(gardenerQueue([], ledger(open), null, now).openBatches[0]!.items, [{ id: "storage:a", kind: "storage", verdict: "regenerable-cache", action: "cache-prune" }]);
  assert.deepEqual(queue({ at: "2026-10-14T02:00:00Z", event: "approved", batchId: "B-1014-1", messageId: "m1", except: [] }), []);
  assert.deepEqual(queue({ at: "2026-10-14T02:00:00Z", event: "applied", batchId: "B-1014-1", k: 1, action: "cache-prune" }), []);
  assert.deepEqual(queue({ at: "2026-10-14T02:00:00Z", event: "declined", batchId: "B-1014-1" }), []);
  assert.deepEqual(queue({ at: "2026-10-14T02:00:00Z", event: "expired", batchId: "B-1014-1" }), []);
  assert.deepEqual(gardenerQueue([], ledger(proposed("B-1001-1", "2026-10-01T00:00:00Z", "2026-10-08T00:00:00Z")), null, now).openBatches, [], "past its expiresAt without an expired event");
  // An undo approval or a verify-stage failure belongs to an applied batch, not to an open one.
  assert.deepEqual(queue({ at: "2026-10-14T02:00:00Z", event: "approved", batchId: "B-1014-1", undo: true }, { at: "2026-10-14T02:00:00Z", event: "failed", batchId: "B-1014-1", k: 1, stage: "verify" }), ["B-1014-1"]);
});

test("findings held by a pending batch are counted with the batch, not as needing the operator", () => {
  const held = finding("storage:a", "fp", { kind: "storage", verdict: "large-hot-disk" });
  const queue = gardenerQueue([held], ledger(seen("storage:a", "fp", "2026-10-14T00:00:00Z"), proposed("B-1014-1", "2026-10-14T01:00:00Z", "2026-10-21T01:00:00Z", "storage:a")), null, now);
  assert.deepEqual([queue.openBatches.length, queue.needsYou.length, queue.quiet], [1, 0, 0]);
});

test("resolved, declined and decided findings are not counted; info and reclaim findings stay quiet", () => {
  const [a, b, c, d] = ["a", "b", "c", "d"].map(id => finding(`worktree:${id}`, `fp-${id}`));
  const events = [a, b, c, d].map(item => seen(item!.id, item!.fingerprint!, "2026-10-13T00:00:00Z"));
  const quiet = [finding("info", "fp-i", { severity: "info" }), finding("reclaim", "fp-r", { severity: "reclaim" })];
  const base = gardenerQueue([a!, b!, c!, d!, ...quiet], ledger(...events, ...quiet.map(item => seen(item.id, item.fingerprint!, "2026-10-13T00:00:00Z"))), null, now);
  assert.deepEqual([base.needsYou.map(entry => entry.finding.id), base.quiet], [["worktree:a", "worktree:b", "worktree:c", "worktree:d"], 2]);
  const closed = gardenerQueue([a!, b!, c!, d!], ledger(...events,
    { at: "2026-10-13T01:00:00Z", event: "resolved", id: a!.id, fingerprint: "fp-a" },
    { at: "2026-10-13T01:00:00Z", event: "declined", id: b!.id },
    // Decided before this scan surfaced c (by id, so it still applies): that act of the operator's precedes every surfacing.
    { at: "2026-10-12T00:00:00Z", event: "decided", decisionId: "D-1", id: c!.id, fingerprint: "fp-old", decision: { kind: "keep", scope: "id", until: null } }), null, now);
  assert.deepEqual([closed.needsYou.map(entry => entry.finding.id), closed.quiet, closed.seenAt], [["worktree:d"], 3, "2026-10-12T00:00:00Z"]);
  // A decision the gardener already applied to the report hides the finding even when the ledger tail lost it.
  assert.deepEqual(gardenerQueue([{ ...d!, decision: { kind: "snooze" } }], ledger(...events), null, now).needsYou, []);
});

test("standing decisions account for scope, lifts and expiry", () => {
  const item = finding("worktree:a", "fp-1");
  const surfaced = seen("worktree:a", "fp-1", "2026-10-14T00:00:00Z", "changed");
  const decided = (decision: object, extra: object = {}) => ({ at: "2026-10-13T00:00:00Z", event: "decided", decisionId: "D-1", id: "worktree:a", fingerprint: "fp-0", class: { kind: "worktree", verdict: "half-done", machine: "Build host" }, decision, ...extra });
  const counted = (...events: object[]) => gardenerQueue([item], ledger(...events, surfaced), null, now).needsYou.length;
  assert.equal(counted(decided({ kind: "ignore", scope: "fingerprint" })), 1, "a fingerprint decision lapses when the fingerprint changes");
  assert.equal(counted(decided({ kind: "ignore", scope: "id" })), 0);
  assert.equal(counted(decided({ kind: "ignore", scope: "class" })), 0);
  assert.equal(counted(decided({ kind: "snooze", scope: "id", until: "2026-10-14T06:00:00Z" })), 1, "a snooze past its until");
  assert.equal(counted(decided({ kind: "ignore", scope: "id" }), { at: "2026-10-13T00:30:00Z", event: "undecided", decisionId: "D-1" }), 1, "unignored");
});

test("a new finding counts once: not after the operator marks it seen or acts in the chat, and again when its fingerprint changes", () => {
  const first = finding("worktree:a", "fp-1");
  const scan1 = seen("worktree:a", "fp-1", "2026-10-13T00:00:00Z");
  const fresh = gardenerQueue([first], ledger(scan1), null, now);
  assert.deepEqual(fresh.needsYou.map(entry => [entry.finding.id, entry.delta, entry.surfacedAt]), [["worktree:a", "new", "2026-10-13T00:00:00Z"]]);
  assert.equal(fresh.seenAt, null);
  // Seen through the Headquarters marker…
  const marked = gardenerQueue([first], ledger(scan1), "2026-10-13T00:00:00Z", now);
  assert.deepEqual([marked.needsYou, marked.quiet], [[], 1]);
  // …or through the operator's own later act in the gardener's chat: an approval of any batch, or the onboarding briefing.
  const approved = gardenerQueue([first], ledger(scan1, proposed("B-1013-1", "2026-10-13T00:00:00Z", "2026-10-20T00:00:00Z"), { at: "2026-10-13T09:00:00Z", event: "approved", batchId: "B-1013-1", messageAt: "2026-10-13T08:59:00Z" }), null, now);
  assert.deepEqual([approved.needsYou, approved.seenAt], [[], "2026-10-13T08:59:00Z"]);
  const briefed = gardenerQueue([first], ledger(scan1, { at: "2026-10-13T00:00:10Z", event: "onboarding-complete", attempt: "x", walked: 3, skipped: [] }), null, now);
  assert.deepEqual([briefed.needsYou, briefed.seenAt], [[], "2026-10-13T00:00:10Z"]);
  // A later scan that only sees it again writes no surfacing event; a material change does, and it counts again.
  const changed = { ...first, fingerprint: "fp-2" };
  const again = gardenerQueue([changed], ledger(scan1, seen("worktree:a", "fp-2", "2026-10-14T00:00:00Z", "changed")), "2026-10-13T00:00:00Z", now);
  assert.deepEqual(again.needsYou.map(entry => [entry.delta, entry.finding.fingerprint]), [["changed", "fp-2"]]);
  // Resolved and back again surfaces as came-back.
  const back = gardenerQueue([first], ledger(scan1, { at: "2026-10-13T06:00:00Z", event: "resolved", id: "worktree:a" }, seen("worktree:a", "fp-1", "2026-10-14T00:00:00Z", "came-back")), "2026-10-13T00:00:00Z", now);
  assert.deepEqual(back.needsYou.map(entry => entry.delta), ["came-back"]);
});

test("without a readable ledger every undecided attention finding counts, so nothing is hidden", () => {
  const items = [finding("worktree:a", "fp"), finding("worktree:b", "fp", { decision: { kind: "keep" } }), finding("info", "fp", { severity: "info" })];
  for (const missing of [null, { events: null, truncated: false, error: "Ledger unreadable: EACCES" } as const]) {
    const queue = gardenerQueue(items, missing, null, now);
    assert.deepEqual([queue.needsYou.map(entry => [entry.finding.id, entry.delta]), queue.quiet, queue.openBatches], [[["worktree:a", null]], 2, []]);
  }
});

test("the ledger is read from its tail, skipping a cut first line, malformed lines and unused events", async () => {
  const dir = await mkdtemp(join(tmpdir(), "gardening-ledger-"));
  try {
    const path = join(dir, "ledger.jsonl");
    const lines = [
      JSON.stringify(seen("worktree:old", "fp", "2026-10-01T00:00:00Z")),
      JSON.stringify({ at: "2026-10-13T00:00:00Z", event: "reviewed", id: "worktree:a", recommendation: "finish" }),
      "not json",
      JSON.stringify(seen("worktree:a", "fp", "2026-10-13T00:00:00Z")),
    ];
    await writeFile(path, `${lines.join("\n")}\n`);
    const whole = await readGardenerLedger(path);
    assert.deepEqual([whole?.events?.map(event => event.id), whole?.truncated], [["worktree:old", "worktree:a"], false]);
    const tail = await readGardenerLedger(path, Buffer.byteLength(`${lines.slice(1).join("\n")}\n`) + 5);
    assert.deepEqual([tail?.events?.map(event => event.id), tail?.truncated], [["worktree:a"], true]);
    assert.equal(await readGardenerLedger(join(dir, "missing.jsonl")), null);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("marking seen stores the newest surfaced time shown, per gardener, and leaves others alone", async () => {
  const store = new Map<string, unknown>([[GARDENING_SEEN_KEY, { "machine-gardener": "2026-10-01T00:00:00Z" }]]);
  const kv = { async get<T>(key: string) { return store.get(key) as T | undefined; }, async set(key: string, value: unknown) { store.set(key, value); } };
  const report = { schema: "gardening-report/1" as const, gardener: "project", bot: "project-gardener", generatedAt: "2026-10-14T00:00:00Z", hosts: [], summary: { attention: 2, reclaim: 0, info: 0 }, findings: [finding("worktree:a", "fp"), finding("worktree:b", "fp")], review: null };
  const reading = { profile: "project-gardener", report, error: null, ledger: ledger(seen("worktree:a", "fp", "2026-10-13T00:00:00Z"), seen("worktree:b", "fp", "2026-10-14T00:00:00Z")), seenMarker: null };
  assert.equal(await markGardenerSeen(kv, reading, now), "2026-10-14T00:00:00Z");
  assert.deepEqual(store.get(GARDENING_SEEN_KEY), { "machine-gardener": "2026-10-01T00:00:00Z", "project-gardener": "2026-10-14T00:00:00Z" });
  // Nothing waiting: nothing written.
  assert.equal(await markGardenerSeen(kv, { ...reading, seenMarker: "2026-10-14T00:00:00Z" }, now), "2026-10-14T00:00:00Z");
});
