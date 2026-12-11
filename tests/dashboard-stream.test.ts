import assert from "node:assert/strict";
import test from "node:test";
import { widgetIds, dashboardSchema, type DashboardVersions, type WidgetId } from "../src/dashboard-contract.js";
import { composeCard, composeHeader, type DashboardComposition } from "../src/dashboard.js";
import { cardSources, contentVersion, createDashboardStream, headerSources, type DashboardFacts, type DashboardSource } from "../src/dashboard-stream.js";
import type { Observation } from "../src/telemetry-contract.js";
import { knownVersions, mergeDashboardSync } from "../src/dashboard-cache.js";
import type { ForwardingHistory } from "../src/forwarded-stops.js";

const at = "2026-10-09T12:00:00.000Z";
const observed = <T>(source: string, data: T, when = at): Observation<T> => ({ data, freshness: { source, status: "available", attemptedAt: when, lastSuccessfulAt: when, reason: null } });
const notRead: Observation<never> = { data: null, freshness: { source: "not-read", status: "unavailable", attemptedAt: at, lastSuccessfulAt: null, reason: "Not read yet" } };
const recovery = { enabled: false, observing: true, classifying: false, paused: false, detectorId: null, gates: [], startedAt: null, lastObservedAt: null, threads: [], projects: [], watchedCount: 0, error: null };
const initial: DashboardComposition = { now: at, bots: [], botOnboardingStatuses: new Map(), selectedBotId: null, knowledge: null, knowledgeError: null,
  telemetry: { repositories: [], inventory: notRead, machines: notRead, pushedCommits: notRead, gitActivity: notRead, milestones: notRead, scheduledWork: notRead, budgetUsage: notRead, recentDeliveries: notRead, costPolicy: "fixture" },
  recovery, records: [], jevUsage: null, panorama: { url: null, error: null, custom: false }, poolUsage: null, gardening: null };
const inventory = (when = at, title = "Busy thread") => observed("bb:inventory", { projects: [{ id: "proj", name: "Studio" }], agents: [], workingAgents: [{ threadId: "t1", projectId: "proj", projectName: "Studio", title, hostId: "h", hostName: "Build host", providerId: "codex", displayStatus: "active", visibility: "visible" as const, parentThreadId: null, originPluginId: null, lifecycleOwnerThreadId: null, queuedWork: "none", hasPendingInteraction: false, activity: { activeBackgroundAgentCount: 0, activeBackgroundCommandCount: 0, activeGoalCount: 0, activePlanModeCount: 0, activeWorkflowCount: 0 }, updatedAt: when, working: true, control: false, target: { kind: "thread" as const, threadId: "t1", projectId: "proj" } }] }, when);
const machines = (cpu: number) => observed("bb:machines", [{ hostId: "h", name: "Build host", connection: "connected", lastSeenAt: at, metrics: observed("host:h:metrics", { observedAt: at, platform: "darwin", cpuCount: observed("cpu", 8), cpuUtilizationPercent: observed("cpu%", cpu), ramTotalBytes: observed("ram", 16 * 1024 ** 3), ramAvailableBytes: observed("ram-free", 8 * 1024 ** 3), storage: { path: "/", totalBytes: observed("disk", 1e12), availableBytes: observed("disk-free", 5e11) } }) }]);
const everySource: Array<[DashboardSource, DashboardFacts]> = [
  ["bots", { bots: [], selectedBotId: null }],
  ["inventory", { telemetry: { inventory: inventory() } }],
  ["machines", { telemetry: { machines: machines(20) } }],
  ["usage", { telemetry: { budgetUsage: observed("usage", []) } }],
  ["scheduled", { telemetry: { scheduledWork: observed("scheduled", []) } }],
  ["github", { telemetry: { repositories: [], pushedCommits: observed("commits", []), gitActivity: observed("activity", []), milestones: observed("milestones", []), recentDeliveries: observed("deliveries", []) } }],
  ["knowledge", { knowledge: null, knowledgeError: "Not connected" }],
  ["blockers", { nativeBlockers: [] }],
  ["recovery", { recovery, records: [], jevUsage: { days: {}, since: null } }],
  ["panorama", { panorama: { url: "/picture?v=1", error: null, custom: false } }],
  ["gardening", { gardening: [] }],
  ["forwarding", { forwarding: { since: at, stops: [] } }],
  ["projectOnboarding", { projectOnboarding: null }],
];

function harness() {
  const changes: DashboardVersions[] = [];
  const composed: Array<WidgetId | "header"> = [];
  let clock = Date.parse(at);
  const stream = createDashboardStream({
    initial, onChange: change => changes.push(change), now: () => clock += 1_000,
    compose: { card: (id, input) => { composed.push(id); return composeCard(id, input); }, header: input => { composed.push("header"); return composeHeader(input); } },
  });
  for (const [source, facts] of everySource) stream.update([source], facts);
  changes.length = 0; composed.length = 0;
  return { stream, changes, composed };
}

test("equal content always has the same version; different content a different one", () => {
  assert.equal(contentVersion({ id: "working", rows: [1, 2] }), contentVersion({ id: "working", rows: [1, 2] }));
  assert.notEqual(contentVersion({ id: "working", rows: [1, 2] }), contentVersion({ id: "working", rows: [2, 1] }));
  const one = harness(); const two = harness();
  assert.deepEqual(one.stream.sync({ cards: {}, header: null }).versions, two.stream.sync({ cards: {}, header: null }).versions);
});

test("a fresher observation time alone is not new content: nothing is announced or resent", () => {
  const { stream, changes } = harness();
  const known = stream.sync({ cards: {}, header: null }).versions;
  stream.update(["inventory"], { telemetry: { inventory: inventory("2026-10-09T12:05:00.000Z") } });
  stream.update(["recovery"], { recovery, records: [], jevUsage: { days: {}, since: null } });
  assert.deepEqual(changes, []);
  assert.deepEqual(stream.sync(known), { versions: known, cards: [], header: null });
  // A later full read still gets the newest observation time.
  assert.equal(stream.snapshot()!.cards.find(card => card.id === "working")!.observedAt, "2026-10-09T12:05:00.000Z");
});

test("a sync returns only the cards whose version differs from the known one", () => {
  const { stream, changes } = harness();
  const known = stream.sync({ cards: {}, header: null }).versions;
  assert.equal(Object.keys(known.cards).length, widgetIds.length);
  stream.update(["machines"], { telemetry: { machines: machines(85) } });
  assert.equal(changes.length, 1);
  assert.deepEqual(Object.keys(changes[0]!.cards), ["machines"]);
  assert.equal(changes[0]!.header, null);
  const sync = stream.sync(known);
  assert.deepEqual(sync.cards.map(card => card.id), ["machines"]);
  assert.equal(sync.header, null);
  assert.equal(sync.versions.cards.machines, changes[0]!.cards.machines);
  assert.deepEqual(stream.sync(sync.versions).cards, []);
});

test("a header change alone resends only the header", () => {
  const { stream, changes } = harness();
  const known = stream.sync({ cards: {}, header: null }).versions;
  stream.update(["panorama"], { panorama: { url: "/picture?v=2", error: null, custom: false } });
  assert.deepEqual(changes, [{ cards: {}, header: changes[0]!.header }]);
  assert.notEqual(changes[0]!.header, known.header);
  const sync = stream.sync(known);
  assert.deepEqual(sync.cards, []);
  assert.equal(sync.header?.panorama.url, "/picture?v=2");
});

test("a source refresh recomposes only the cards (and header) that read it", () => {
  const { stream, composed } = harness();
  stream.update(["github"], { telemetry: { pushedCommits: observed("commits", []) } });
  assert.deepEqual(composed.sort(), widgetIds.filter(id => cardSources[id].includes("github")).sort());
  composed.length = 0;
  stream.update(["inventory"], { telemetry: { inventory: inventory(at, "Renamed") } });
  assert.deepEqual(composed.sort(), [...widgetIds.filter(id => cardSources[id].includes("inventory")), ...(headerSources.includes("inventory") ? ["header" as const] : [])].sort());
});

test("a card is composed only once every source it reads has reported", () => {
  const changes: DashboardVersions[] = [];
  const stream = createDashboardStream({ initial, onChange: change => changes.push(change) });
  stream.update(["inventory"], { telemetry: { inventory: inventory() } });
  assert.deepEqual(Object.keys(stream.sync({ cards: {}, header: null }).versions.cards), ["working"]);
  assert.equal(stream.sync({ cards: {}, header: null }).header, null);
  assert.equal(stream.snapshot(), null);
  for (const [source, facts] of everySource) stream.update([source], facts);
  dashboardSchema.parse(stream.snapshot());
});

test("Nudger discovery adds its cards and removal drops its facts without affecting native inventory", () => {
  const { stream } = harness();
  const before = stream.snapshot()!;
  assert.equal(before.nudgerAvailable, false);
  assert.equal(before.cards.find(card => card.id === "slaps")!.state, "unavailable");
  assert.equal(before.cards.find(card => card.id === "costs")!.series, null);
  assert.deepEqual(before.cards.find(card => card.id === "boundaries")!.rows.map(row => row.id), ["work", "scopes"]);
  stream.update(["blockers"], { nativeBlockers: [{ id: "t2:recovery", threadId: "t2", projectId: "proj", revision: "old-run:old-ending:0", text: "permission: A retained obsolete obstacle", source: "bb:thread:t2:message:old-ending", observedAt: at }] });
  assert.deepEqual(stream.snapshot()!.cards.find(card => card.id === "attention")!.rows, []);
  const workingVersion = stream.sync({ cards: {}, header: null }).versions.cards.working;
  stream.update(["recovery"], { nudgerAvailable: true, recovery,
    records: [{ id: "nudge", threadId: "t1", projectId: "proj", runId: "run", messageId: "message", messageRevision: 0, observedAt: Date.parse(at), classification: "continue", action: "nudged", reason: "Admitted unchanged ending", detector: "fixture", judgment: null }],
    jevUsage: { days: { "2026-10-09": { requests: 7, errors: 1, inputTokens: 1000, outputTokens: 0 } }, since: "2026-10-09" },
    nudgerBlockers: [{ recordId: "blocked", threadId: "t2", projectId: "proj", runId: "run2", messageId: "ending", messageRevision: 0, observedAt: Date.parse(at), kind: "permission", finalAssistantMessage: "I need your permission to continue." }],
  });
  const together = stream.snapshot()!;
  assert.equal(together.nudgerAvailable, true);
  assert.equal(together.cards.find(card => card.id === "slaps")!.rows[0].id, "nudge");
  assert.equal(together.cards.find(card => card.id === "costs")!.series!.day.at(-1)!.usage!.requests, 7);
  assert.deepEqual(together.cards.find(card => card.id === "boundaries")!.rows.map(row => row.id), ["work", "scopes", "watch", "recovery"]);
  assert.equal(together.cards.find(card => card.id === "attention")!.rows[0].id, "nudger:blocked");
  const native = inventory();
  assert.ok(native.data);
  stream.update(["inventory"], { telemetry: { inventory: { ...native, data: { ...native.data, agents: [{ ...native.data.workingAgents[0], threadId: "t2", title: "Native question", hasPendingInteraction: true, working: false }] } } } });
  assert.equal(stream.snapshot()!.cards.find(card => card.id === "attention")!.rows[0].id, "native:t2");
  assert.equal(stream.snapshot()!.cards.find(card => card.id === "attention")!.rows[0].status, "Needs input");
  stream.update(["recovery"], { nudgerAvailable: false, recovery, records: [], jevUsage: null });
  const alone = stream.snapshot()!;
  assert.equal(alone.nudgerAvailable, false);
  assert.equal(alone.cards.find(card => card.id === "slaps")!.rows.length, 0);
  assert.equal(alone.cards.find(card => card.id === "costs")!.series, null);
  assert.equal(alone.cards.find(card => card.id === "attention")!.rows[0].id, "native:t2");
  assert.equal(stream.sync({ cards: {}, header: null }).versions.cards.working, workingVersion);
});

test("native blockers show without assistant knowledge; newest wins within a rank and control threads are excluded", () => {
  const { stream } = harness();
  const older = "2026-10-09T11:00:00.000Z";
  stream.update(["blockers"], { nativeBlockers: [
    { id: "native-interaction:old", threadId: "t2", projectId: "proj", revision: "r1", text: "Native user input needed.\nWhich branch should I use?", source: "bb:thread:t2:interaction:old", observedAt: older },
    { id: "native-interaction:new", threadId: "t2", projectId: "proj", revision: "r2", text: "Native user input needed.\nWhich release should ship?", source: "bb:thread:t2:interaction:new", observedAt: at },
    { id: "t3:native-failure", threadId: "t3", projectId: "proj", revision: "r3", text: "Command turn.submit failed", source: "bb:thread:t3:failure", observedAt: older },
  ] });
  const card = stream.snapshot()!.cards.find(card => card.id === "attention")!;
  assert.equal(card.state, "ready");
  assert.deepEqual(card.rows.map(row => row.id), ["native-interaction:new", "t3:native-failure"]);
  const native = inventory();
  assert.ok(native.data);
  const agent = { ...native.data.workingAgents[0], working: false, hasPendingInteraction: true, updatedAt: at };
  stream.update(["inventory"], { telemetry: { inventory: { ...native, data: { ...native.data, agents: [{ ...agent, threadId: "control", title: "Headquarters", control: true }, { ...agent, threadId: "t3", title: "Waiting thread" }] } } } });
  // A control conversation never surfaces; pending input outranks an older recorded failure in the same thread.
  assert.deepEqual(stream.snapshot()!.cards.find(card => card.id === "attention")!.rows.map(row => row.id), ["native-interaction:new", "native:t3"]);
});

test("forwarding reports independently and an outcome update recomposes only its cached card", () => {
  const { stream, changes, composed } = harness();
  const history: ForwardingHistory = { since: "2026-10-08T00:00:00.000Z", stops: [{
    id: "stop", stopId: "ending", sourceThreadId: "source", projectId: "proj", kind: "blocked",
    caseGeneration: 1, forwardedAt: "2026-10-08T23:59:59.999Z", outcome: "pending", outcomeAt: null,
  }] };
  stream.update(["forwarding"], { forwarding: history });
  assert.deepEqual(composed, ["forwarded"]);
  const cached = mergeDashboardSync(null, stream.sync({ cards: {}, header: null }), Date.parse(at));
  const known = knownVersions(cached);
  changes.length = 0; composed.length = 0;
  stream.update(["forwarding"], { forwarding: { ...history, stops: [{ ...history.stops[0]!, outcome: "unblocked", outcomeAt: at }] } });
  assert.deepEqual(composed, ["forwarded"]);
  assert.deepEqual(Object.keys(changes[0]!.cards), ["forwarded"]);
  assert.equal(changes[0]!.header, null);
  const sync = stream.sync(known);
  assert.deepEqual(sync.cards.map(card => card.id), ["forwarded"]);
  const updated = mergeDashboardSync(cached, sync, Date.parse(at) + 1_000);
  const before = cached.cards.forwarded!;
  const after = updated.cards.forwarded!;
  assert.notEqual(after.version, before.version);
  assert.equal(before.value.series!.day[0]!.value, after.value.series!.day[0]!.value);
  assert.deepEqual(before.value.series!.day[0]!.outcomes, { unblocked: 0, closed: 0, pending: 1 });
  assert.deepEqual(after.value.series!.day[0]!.outcomes, { unblocked: 1, closed: 0, pending: 0 });
  assert.equal(after.value.series!.day.at(-1)!.value, 0);
  for (const id of widgetIds) if (id !== "forwarded") assert.equal(updated.cards[id], cached.cards[id]);
  assert.equal(updated.header, cached.header);
  composed.length = 0; changes.length = 0;
  stream.update(["forwarding"], { forwarding: stream.facts("forwarded")!.forwarding });
  assert.deepEqual(changes, []);
  assert.deepEqual(stream.sync(knownVersions(updated)).cards, []);
});

test("a paused project exposes its reason without hiding a healthy project's mapping or briefing", () => {
  const knowledge: NonNullable<DashboardComposition["knowledge"]> = {
    botId: "bot", observedAt: at, projects: [], threads: [], sources: [], work: [], memories: [], proposals: [], blockers: [], changes: { entries: [], omitted: 0 },
    mappings: [{ projectId: "healthy", scopes: [{ kind: "repository", repository: "owner/healthy", milestone: null, labels: [] }], include: [], exclude: [], shared: [], evidence: ["Operator"] }],
    projectFailures: [{ projectId: "paused", reason: "repository:owner/paused: HTTP 404" }],
    curated: [{ projectId: "healthy", kind: "briefing", title: "Healthy release", text: "Release review remains available.", evidence: [{ source: "repository:owner/healthy", version: "current" }], reviewedAt: at, callerThreadId: "assistant" }],
  };
  const input: DashboardComposition = { ...initial, knowledge, knowledgeError: null, telemetry: { ...initial.telemetry, inventory: observed("bb:inventory", { projects: [{ id: "healthy", name: "Healthy" }, { id: "paused", name: "Paused" }], agents: [], workingAgents: [] }) } };
  const rows = composeCard("projects", input).rows;
  assert.equal(rows.find(row => row.id === "healthy")?.status, "Confirmed");
  assert.equal(rows.find(row => row.id === "paused")?.status, "Paused");
  assert.equal(rows.find(row => row.id === "paused")?.detail, knowledge.projectFailures[0].reason);
  assert.equal(composeCard("briefing", input).rows[0]?.title, "Healthy release");
  const { stream } = harness();
  stream.update(["knowledge", "inventory"], { knowledge, knowledgeError: null, telemetry: { inventory: input.telemetry.inventory } });
  const known = stream.sync({ cards: {}, header: null }).versions;
  stream.update(["knowledge"], { knowledge: { ...knowledge, projectFailures: [] } });
  assert.ok(stream.sync(known).cards.some(card => card.id === "projects"));
  assert.equal(stream.snapshot()!.cards.find(card => card.id === "briefing")!.rows[0]?.title, "Healthy release");
});
