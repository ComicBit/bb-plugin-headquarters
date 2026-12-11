import assert from "node:assert/strict";
import test from "node:test";
import { composeDashboard, describeCron, describeSchedule, humanTime, providerState, sentenceCase } from "../src/dashboard.js";
import { dashboardSchema } from "../src/dashboard-contract.js";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { parseGardeningReport, withGardenerChats, type GardeningReading } from "../src/gardening-contract.js";
import { parseLedgerLines } from "../src/gardening-ledger.js";
import type { AgentObservation, Freshness, TelemetrySnapshot } from "../src/telemetry-contract.js";
import { WAITING_FOR_WORKFLOW } from "../src/telemetry.js";

test("common crons read as plain words; others stay as written", () => {
  assert.equal(describeCron("*/15 * * * *"), "Every 15 min");
  assert.equal(describeCron("* * * * *"), "Every minute");
  assert.equal(describeCron("5 * * * *"), "Hourly at :05");
  assert.equal(describeCron("0 * * * *"), "Hourly");
  assert.equal(describeCron("0 */2 * * *"), "Every 2 hours");
  assert.equal(describeCron("0 6 * * *"), "Daily at 06:00");
  assert.equal(describeCron("30 9 * * 1-5"), "Weekdays at 09:30");
  assert.equal(describeCron("0 18 * * 5"), "Weekly on Fri at 18:00");
  assert.equal(describeCron("0 18 * * SUN"), "Weekly on Sun at 18:00");
  assert.equal(describeCron("0 0 1 * *"), null);
  assert.equal(describeCron("0 6 * * *", "Pacific/Fiji"), "Daily at 06:00 Pacific/Fiji");
});

test("automation triggers never surface as JSON", () => {
  assert.deepEqual(describeSchedule(JSON.stringify({ triggerType: "schedule", cron: "*/15 * * * *", timezone: "UTC" })), { text: "Every 15 min", once: false });
  const once = describeSchedule(JSON.stringify({ triggerType: "once", runAt: "1790361259950" }));
  assert.equal(once.once, true);
  assert.match(once.text!, /^Once · [A-Z][a-z]{2} \d{1,2}, \d{2}:\d{2}$/);
  assert.deepEqual(describeSchedule("0 0 1 * *"), { text: "`0 0 1 * *`", once: false });
  assert.deepEqual(describeSchedule(null), { text: null, once: false });
});

test("times are short and local; unparseable input passes through", () => {
  const now = Date.parse("2026-10-08T12:00:00Z");
  assert.match(humanTime("2026-10-10T03:29:08.000Z", now), /^[A-Z][a-z]{2} \d{2}:\d{2}$/);
  assert.match(humanTime("2026-10-24T03:29:08.000Z", now, "date"), /^Oct \d{1,2}$/);
  assert.equal(humanTime("soon", now), "soon");
});

test("provider states and enums read as words", () => {
  assert.deepEqual(providerState("unavailable", "Provider reports expired"), { status: "Sign-in expired", tone: "attention", reason: null });
  assert.deepEqual(providerState("unavailable", "Provider reports not_installed"), { status: "Not installed", tone: "neutral", reason: null });
  assert.deepEqual(providerState("unavailable", "Provider reports rate_limited"), { status: "Rate limited", tone: "attention", reason: null });
  assert.deepEqual(providerState("available", null), { status: "Available", tone: "neutral", reason: null });
  assert.equal(sentenceCase("REVIEW_REQUIRED"), "Review required");
  assert.equal(sentenceCase("Already words"), "Already words");
});

const observedAt = "2026-10-09T12:00:00.000Z";
const freshness = (source: string): Freshness => ({ source, status: "available", attemptedAt: observedAt, lastSuccessfulAt: observedAt, reason: null });
function agent(threadId: string, changes: Partial<AgentObservation> = {}): AgentObservation {
  return { threadId, projectId: "proj", projectName: "Studio", title: threadId, hostId: "host", hostName: "Build host", providerId: "codex", displayStatus: "idle", visibility: "visible", parentThreadId: null, originPluginId: null, lifecycleOwnerThreadId: null, queuedWork: "none", hasPendingInteraction: false, activity: { activeBackgroundAgentCount: 0, activeBackgroundCommandCount: 0, activeGoalCount: 0, activePlanModeCount: 0, activeWorkflowCount: 0 }, updatedAt: observedAt, working: false, control: false, target: { kind: "thread", threadId, projectId: "proj" }, ...changes };
}
function step(threadId: string, owner: string, title: string, running: boolean, updatedAt: string): AgentObservation {
  return agent(threadId, { title, visibility: "hidden", originPluginId: "workflows", lifecycleOwnerThreadId: owner, displayStatus: running ? "active" : "idle", working: running, updatedAt });
}
function compose(agents: AgentObservation[], workingAgents: AgentObservation[], gardening: GardeningReading[] | null = null) {
  const unavailable = { data: null, freshness: { ...freshness("none"), status: "unavailable" as const, lastSuccessfulAt: null, reason: "fixture" } };
  const telemetry: TelemetrySnapshot = { observedAt, period: { since: observedAt, until: observedAt, timeZone: "UTC", basis: "remote-branch-commit-timestamps" }, repositories: [], inventory: { data: { projects: [{ id: "proj", name: "Studio" }], agents, workingAgents }, freshness: freshness("bb:inventory") }, machines: unavailable, pushedCommits: unavailable, gitActivity: unavailable, milestones: unavailable, scheduledWork: unavailable, budgetUsage: unavailable, recentDeliveries: unavailable, githubSources: [], costPolicy: "fixture" };
  const snapshot = composeDashboard({ now: observedAt, bots: [], botOnboardingStatuses: new Map(), selectedBotId: null, knowledge: null, knowledgeError: null, telemetry, recovery: { enabled: false, observing: false, classifying: false, paused: false, detectorId: null, gates: [], startedAt: null, lastObservedAt: null, threads: [], projects: [], watchedCount: 0, error: null }, records: [], jevUsage: null, panorama: { url: null, error: null, custom: false }, poolUsage: null, gardening });
  dashboardSchema.parse(snapshot);
  const card = (id: string) => snapshot.cards.find(entry => entry.id === id)!.rows.map(({ id, title, detail, status, tone, target, parentId, group }) => ({ id, title, detail, status, tone, target, parentId, ...(group === undefined ? {} : { group }) }));
  return { working: card("working"), roster: card("roster"), gardening: snapshot.cards.find(entry => entry.id === "gardening")! };
}

test("workflow steps read as part of the thread that owns them", () => {
  const owner = agent("owner", { title: "Continue Studio issue #404", displayStatus: WAITING_FOR_WORKFLOW, working: true });
  const plain = agent("plain", { title: "Plain thread" });
  const agents = [
    step("step-a", "owner", "Plan the change", false, "2026-10-09T11:00:00.000Z"),
    owner,
    step("step-b", "owner", "Implement it", false, "2026-10-09T11:20:00.000Z"),
    plain,
    step("step-c", "owner", "Prove Mac and iPhone generation", true, "2026-10-09T11:10:00.000Z"),
    step("orphan", "gone", "Orphaned step", false, "2026-10-09T11:30:00.000Z"),
    step("step-d", "owner", "Review it", false, "2026-10-09T11:40:00.000Z"),
  ];
  const { working, roster } = compose(agents, [owner]);
  assert.deepEqual(working, [{ id: "owner", title: "Continue Studio issue #404", detail: "Build host · Running: Prove Mac and iPhone generation", status: WAITING_FOR_WORKFLOW, tone: "active", target: { kind: "thread", id: "owner" }, parentId: undefined, group: "Studio" }]);
  const stepRow = (id: string, title: string, running: boolean, parentId: string | null) => ({ id, title, detail: "Workflow step · Studio · Build host", status: running ? "Active" : "Idle", tone: running ? "active" : "neutral", target: { kind: "thread", id }, parentId });
  assert.deepEqual(roster, [
    { id: "owner", title: "Continue Studio issue #404", detail: "Studio · Build host · workflow: 1 step running", status: WAITING_FOR_WORKFLOW, tone: "active", target: { kind: "thread", id: "owner" }, parentId: undefined },
    stepRow("step-c", "Prove Mac and iPhone generation", true, "owner"),
    stepRow("step-d", "Review it", false, "owner"),
    stepRow("step-b", "Implement it", false, "owner"),
    stepRow("step-a", "Plan the change", false, "owner"),
    { id: "plain", title: "Plain thread", detail: "Studio · Build host", status: "Idle", tone: "neutral", target: { kind: "thread", id: "plain" }, parentId: undefined },
    stepRow("orphan", "Orphaned step", false, null),
  ]);
});

test("a thread without workflow steps keeps its rows unchanged", () => {
  const busy = agent("busy", { displayStatus: "active", working: true });
  const { working, roster } = compose([busy], [busy]);
  assert.deepEqual(working, [{ id: "busy", title: "busy", detail: "Build host", status: "Active", tone: "active", target: { kind: "thread", id: "busy" }, parentId: undefined, group: "Studio" }]);
  assert.deepEqual(roster, [{ id: "busy", title: "busy", detail: "Studio · Build host", status: "Active", tone: "active", target: { kind: "thread", id: "busy" }, parentId: undefined }]);
});

const sampleReport = {
  schema: "gardening-report/1", gardener: "project", bot: "project-gardener", generatedAt: "2026-10-09T03:00:00Z", durationMs: 1200, staleDays: 7,
  hosts: [{ id: "host_a", name: "Build host", status: "ok", error: null }, { id: "host_b", name: "Travel laptop", status: "unreachable", error: "timeout" }],
  summary: { attention: 2, reclaim: 21, info: 1 },
  futureField: { anything: true },
  findings: [
    { id: "worktree:Build host:/a", kind: "worktree", verdict: "half-done", severity: "attention", title: "Studio · bb/lane-1 — 108 unique commits, no PR", detail: "1 dirty file", machine: "Build host", hostId: "host_a", projectId: "proj", projectName: "Studio", threadId: "thr_1", path: "/a", branch: "bb/lane-1", pr: null, ageDays: 17.6, bytes: null, firstSeenAt: "2026-10-08T03:00:00Z", action: "Decide", command: null, newKind: 1 },
    { id: "thread:x", kind: "thread", verdict: "stalled", severity: "attention", title: "Old thread", detail: null, machine: null, hostId: null, projectId: "proj", projectName: "Studio", threadId: null, path: null, branch: null, pr: null, ageDays: 3, bytes: null, firstSeenAt: "2026-10-08T03:00:00Z", action: null, command: null },
    { id: "worktree:Build host:/b", kind: "worktree", verdict: "merged", severity: "reclaim", title: "Merged worktree", detail: null, machine: "Build host", hostId: "host_a", projectId: null, projectName: null, threadId: null, path: "/b", branch: null, pr: null, ageDays: 9, bytes: null, firstSeenAt: "2026-10-08T03:00:00Z", action: null, command: "git worktree remove /b" },
  ],
};

test("gardening reports parse tolerantly: unknown fields are dropped, a bad report names its problem", () => {
  const ok = parseGardeningReport("project-gardener", JSON.stringify(sampleReport));
  assert.equal(ok.error, null);
  assert.equal(ok.report?.findings.length, 3);
  assert.equal("futureField" in ok.report!, false);
  assert.equal("newKind" in ok.report!.findings[0]!, false);
  assert.match(parseGardeningReport("x", "{").error ?? "", /not valid JSON/);
  assert.match(parseGardeningReport("x", JSON.stringify({ ...sampleReport, schema: "gardening-report/2" })).error ?? "", /schema/);
});

test("reports from before bot reviews still parse, and a malformed review is dropped rather than failing the report", () => {
  const old = parseGardeningReport("project-gardener", JSON.stringify(sampleReport)).report!;
  assert.equal(old.review, null);
  assert.deepEqual(old.findings.map(finding => finding.review), [null, null, null]);
  const [first, second, third] = sampleReport.findings;
  const reviewed = parseGardeningReport("project-gardener", JSON.stringify({ ...sampleReport,
    review: { summary: "Two lanes need you.", reviewedAt: "2026-10-09T04:00:00Z" },
    findings: [{ ...first, review: { summary: "Lane stopped after REC01 tests", recommendation: "resume", reason: "close to done", reviewedAt: "2026-10-09T04:00:00Z", basis: "abc" } }, { ...second, review: { summary: "s", recommendation: "nuke", reason: "" } }, { ...third, bytes: "lots" }] })).report!;
  assert.deepEqual(reviewed.review, { summary: "Two lanes need you.", reviewedAt: "2026-10-09T04:00:00Z" });
  assert.deepEqual(reviewed.findings[0]!.review, { summary: "Lane stopped after REC01 tests", recommendation: "resume", reason: "close to done", reviewedAt: "2026-10-09T04:00:00Z" });
  assert.equal(reviewed.findings[1]!.review, null);
  assert.equal(reviewed.findings[2]!.bytes, null);
});

test("the gardening card is unavailable until a gardener writes a report, and when no report can be read", () => {
  const { gardening } = compose([], [], []);
  assert.equal(gardening.state, "unavailable");
  assert.match(gardening.message ?? "", /^No gardener reports yet/);
  assert.deepEqual(gardening.rows, []);
  const unreadable = compose([], [], [parseGardeningReport("machine-gardener", "not json")]).gardening;
  assert.deepEqual([unreadable.state, unreadable.message, unreadable.rows], ["unavailable", "No gardener report could be read.\nmachine-gardener: Report is not valid JSON", []]);
});

test("a valid and an invalid report both show; without a ledger every undecided attention finding shows with its own facts", () => {
  const { gardening } = compose([], [], [parseGardeningReport("project-gardener", JSON.stringify(sampleReport)), parseGardeningReport("machine-gardener", "not json")]);
  assert.equal(gardening.state, "ready");
  assert.equal(gardening.observedAt, "2026-10-09T03:00:00Z");
  assert.equal(gardening.reviewedAt, null);
  const [gardener, worktree, thread, broken] = gardening.rows;
  assert.deepEqual([gardener!.title, gardener!.status, gardener!.tone, gardener!.parentId, gardener!.detail, gardener!.context, gardener!.target], ["Project gardener", null, "attention", undefined, null, "Travel laptop unreachable", null]);
  assert.deepEqual(gardener!.measurements, [{ label: "To approve", value: "0", fraction: null }, { label: "Need you", value: "2", fraction: null }, { label: "Quiet", value: "1", fraction: null }]);
  assert.deepEqual([worktree!.id, worktree!.title, worktree!.target, worktree!.status, worktree!.context, worktree!.detail, worktree!.parentId], [`${gardener!.id}:finding:worktree:Build host:/a`, "bb/lane-1 — 108 unique commits, no PR", { kind: "thread", id: "thr_1" }, null, "Half-done worktree · Build host · Studio · 18 d old", "1 dirty file", gardener!.id]);
  assert.deepEqual([thread!.title, thread!.target, thread!.context, thread!.detail], ["Old thread", { kind: "project", id: "proj" }, "Thread · stalled · Studio · 3 d old", null]);
  assert.deepEqual([broken!.title, broken!.status, broken!.detail, broken!.measurements], ["machine-gardener", "Unavailable", "Report is not valid JSON", []]);
  assert.equal(gardening.rows.length, 4);
});

test("with its ledger a gardener lists only open batches and findings new or changed since Leo last saw them", () => {
  const [worktree, thread, merged] = sampleReport.findings;
  const report = { ...sampleReport, findings: [{ ...worktree, fingerprint: "wt-2" }, { ...thread, fingerprint: "th-1" }, { ...merged, fingerprint: "m-1" }] };
  const lines = [
    { at: "2026-10-08T03:00:00Z", event: "seen", id: worktree!.id, fingerprint: "wt-1", delta: "new" },
    { at: "2026-10-08T03:00:00Z", event: "seen", id: thread!.id, fingerprint: "th-1", delta: "new" },
    { at: "2026-10-08T03:00:00Z", event: "seen", id: merged!.id, fingerprint: "m-1", delta: "new" },
    { at: "2026-10-08T04:00:00Z", event: "reviewed", id: thread!.id, fingerprint: "th-1", recommendation: "resume" },
    { at: "2026-10-09T03:00:00Z", event: "seen", id: worktree!.id, fingerprint: "wt-2", delta: "changed" },
    { at: "2026-10-09T03:00:00Z", event: "proposed", batchId: "B-1009-1", proposedAt: "2026-10-09T03:00:00Z", expiresAt: "2026-10-16T03:00:00Z", items: [{ k: 1, n: 1, id: merged!.id, kind: "worktree", verdict: "merged", action: "worktree-remove" }] },
  ];
  const reading = { ...parseGardeningReport("project-gardener", JSON.stringify(report)), chatThreadId: "thr_chat", seenMarker: "2026-10-08T03:00:00Z", ledger: { events: parseLedgerLines(lines.map(line => JSON.stringify(line))), truncated: false, error: null } };
  const { gardening } = compose([], [], [reading]);
  const [gardener, batch, changed] = gardening.rows;
  assert.equal(gardening.rows.length, 3);
  assert.deepEqual(gardener!.measurements.map(measurement => measurement.value), ["1", "1", "1"]);
  assert.deepEqual([batch!.id, batch!.title, batch!.detail, batch!.status, batch!.target, batch!.parentId], ["gardener:project-gardener:batch:B-1009-1", "B-1009-1", "1 merged worktree", "Approve", { kind: "thread", id: "thr_chat" }, gardener!.id]);
  assert.match(batch!.context ?? "", /^Proposed .* · expires /);
  assert.deepEqual([changed!.id, changed!.context], ["gardener:project-gardener:finding:worktree:Build host:/a", "Changed · Half-done worktree · Build host · Studio · 18 d old"]);
  // Marked seen through the change: only the batch still waits.
  const quiet = compose([], [], [{ ...reading, seenMarker: "2026-10-09T03:00:00Z" }]).gardening;
  assert.deepEqual([quiet.rows.map(row => row.id), quiet.rows[0]!.measurements.map(measurement => measurement.value)], [["gardener:project-gardener", "gardener:project-gardener:batch:B-1009-1"], ["1", "0", "2"]]);
});

test("near-identical findings gather under a counted group whose members keep their own words, review, place and link", () => {
  const base = { severity: "attention", detail: "path is gone · 1 unarchived thread still references it", hostId: "host_a", threadId: null, path: null, branch: null, pr: null, bytes: null, firstSeenAt: "2026-10-08T03:00:00Z", action: null, command: null };
  const environment = (id: string, project: string, ageDays: number) => ({ ...base, id: `environment:${id}`, kind: "environment", verdict: "stale-record", title: `Build host · BB environment ${id} points to a missing path`, machine: "Build host", projectId: `proj_${project}`, projectName: project, ageDays });
  const review = (summary: string, recommendation: string) => ({ summary, recommendation, reason: `because ${summary}`, reviewedAt: "2026-10-09T05:00:00Z", basis: "x" });
  const storage = (id: string, bytes: number, severity = "attention") => ({ ...base, severity, id: `storage:${id}`, kind: "storage", verdict: severity === "attention" ? "large-hot-disk" : "large", title: `Travel laptop · ${id}`, detail: null, machine: "Travel laptop", projectId: null, projectName: null, ageDays: null, bytes });
  const report = { ...sampleReport, gardener: "machine", bot: "machine-gardener", hosts: [{ id: "host_a", name: "Build host", status: "ok", error: null }],
    summary: { attention: 7, reclaim: 2, info: 0 },
    review: { summary: "Mostly leftovers from the website rework; the disk on Travel laptop is the real problem.", reviewedAt: "2026-10-09T06:00:00Z" },
    findings: [
      environment("a", "sample-website", 20.5), environment("b", "sample-website", 12), environment("c", "Studio", 4),
      { ...storage("caches", 2 * 1024 ** 3), review: review("Xcode caches", "reclaim") }, { ...storage("derived", 3 * 1024 ** 3), review: review("Old simulators", "reclaim") },
      { ...storage("photos", 1024 ** 3), review: review("Photo library", "keep") },
      { ...environment("d", "Studio", 2), review: review("Website preview env", "discard") },
      { ...storage("old", 512 * 1024 ** 2, "reclaim"), command: "rm -rf old" }, { ...environment("e", "Studio", 1), severity: "reclaim", command: "bb environment delete e" },
    ] };
  const { gardening } = compose([], [], [{ ...parseGardeningReport("machine-gardener", JSON.stringify(report)), chatThreadId: "thr_gardener_chat" }]);
  const [gardener, environments, envA, envB, envC, reclaimStorage, caches, derived, keep, discard] = gardening.rows;
  assert.equal(gardening.rows.length, 10);
  assert.equal(gardener!.detail, "Mostly leftovers from the website rework; the disk on Travel laptop is the real problem.");
  assert.deepEqual(gardener!.target, { kind: "thread", id: "thr_gardener_chat" });
  assert.deepEqual(gardener!.measurements.map(measurement => measurement.value), ["0", "7", "2"]);
  assert.equal(gardening.reviewedAt, "2026-10-09T06:00:00Z");
  assert.deepEqual([environments!.title, environments!.context, environments!.status, environments!.detail, environments!.target, environments!.parentId], ["3 stale BB environments still used by threads", "Build host · sample-website, Studio · oldest 21 d", null, null, null, gardener!.id]);
  assert.deepEqual([envA, envB, envC].map(member => [member!.title, member!.context, member!.target, member!.detail, member!.parentId]), [
    ["BB environment a points to a missing path", "sample-website · 21 d old", { kind: "project", id: "proj_sample-website" }, base.detail, environments!.id],
    ["BB environment b points to a missing path", "sample-website · 12 d old", { kind: "project", id: "proj_sample-website" }, base.detail, environments!.id],
    ["BB environment c points to a missing path", "Studio · 4 d old", { kind: "project", id: "proj_Studio" }, base.detail, environments!.id],
  ]);
  assert.deepEqual([reclaimStorage!.title, reclaimStorage!.status, reclaimStorage!.tone, reclaimStorage!.context, reclaimStorage!.detail], ["2 large folders on a nearly full disk", "Reclaim", "neutral", "Travel laptop · 5 GB", null]);
  assert.deepEqual([caches, derived].map(member => [member!.title, member!.status, member!.context, member!.detail, member!.parentId]), [
    ["caches", "Reclaim", "2 GB", "Xcode caches\nbecause Xcode caches", reclaimStorage!.id],
    ["derived", "Reclaim", "3 GB", "Old simulators\nbecause Old simulators", reclaimStorage!.id],
  ]);
  assert.deepEqual([keep!.title, keep!.status, keep!.tone, keep!.context], ["photos", "Keep", "success", "Large folder on a nearly full disk · Travel laptop · 1 GB"]);
  assert.deepEqual([discard!.title, discard!.status, discard!.target, discard!.detail, discard!.context], ["BB environment d points to a missing path", "Discard", { kind: "project", id: "proj_Studio" }, "Website preview env\nbecause Website preview env", "Stale BB environment still used by a thread · Build host · Studio · 2 d old"]);
});

test("a gardener's chat is this server's bot thread from Hermes Chats' state, and stays unresolved when Hermes Chats fails", async () => {
  const readings = [parseGardeningReport("machine-gardener", JSON.stringify({ ...sampleReport, bot: "machine-gardener" })), parseGardeningReport("broken", "{")];
  const calls: string[] = [];
  const peer = (result: () => unknown) => ({ sdk: { plugins: { async callRpc({ pluginId, method, outputSchema }: { pluginId: string; method: string; outputSchema: { parse(value: unknown): unknown } }) {
    calls.push(`${pluginId}.${method}`);
    return outputSchema.parse(result());
  } } } }) as unknown as BbPluginApi;
  const state = { machines: [{ id: "server", isServer: true, name: "Travel laptop" }, { id: "other", isServer: false, name: "Build host" }], bots: [{ hostId: "other", profile: "machine-gardener", threadId: "thr_other" }, { hostId: "server", profile: "machine-gardener", threadId: "thr_chat", pinned: true }] };
  assert.deepEqual((await withGardenerChats(peer(() => state), readings)).map(reading => reading.chatThreadId), ["thr_chat", null]);
  assert.deepEqual((await withGardenerChats(peer(() => { throw new Error("Plugin hermes-chats is not running"); }), readings)).map(reading => reading.chatThreadId), [null, null]);
  assert.deepEqual(calls, ["hermes-chats.state", "hermes-chats.state"]);
});

test("a report older than 36 hours is marked stale", () => {
  const { gardening } = compose([], [], [parseGardeningReport("project-gardener", JSON.stringify({ ...sampleReport, generatedAt: "2026-10-07T03:00:00Z", hosts: [] }))]);
  assert.match(gardening.rows[0]!.context ?? "", /^Stale: last report /);
});
