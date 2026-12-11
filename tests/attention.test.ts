import assert from "node:assert/strict";
import test from "node:test";
import { attentionKind, effectiveConsequence, priorityProjectIds, summarizeAttention } from "../src/attention.js";
import { attentionFingerprint, type AttentionDismissal } from "../src/attention-state.js";
import { composeCard, type DashboardComposition } from "../src/dashboard.js";
import type { NudgerBlocker } from "bb-plugin-nudger/contract";
import type { Observation } from "../src/telemetry-contract.js";
import type { KnowledgeSnapshot } from "../src/knowledge-contract.js";

test("attention kinds follow the signal source and classifier label", () => {
  assert.equal(attentionKind({ id: "t:native-failure", text: "Provider crashed" }), "failure");
  assert.equal(attentionKind({ id: "native-interaction:1", text: "Native permission or approval needed.\nwrite_file" }), "permission");
  assert.equal(attentionKind({ id: "native-interaction:2", text: "Native user input needed.\n[]" }), "input");
  assert.equal(attentionKind({ id: "t:recovery", text: "uncertainty: Should I keep going?" }), "decision");
  assert.equal(attentionKind({ id: "t:recovery", text: "permission: Access denied" }), "permission");
  assert.equal(attentionKind({ id: "t:recovery", text: "blocker: The phone is offline." }), "blocker");
});

test("summaries turn a Markdown agent report into one readable line", () => {
  const report = "uncertainty: I stopped because I confused **blockers to issue closure** with blockers to implementation. That was wrong.\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\nSee [#412](https://github.com/x/y/issues/412).";
  assert.equal(summarizeAttention(report), "I stopped because I confused blockers to issue closure with blockers to implementation.");
  const long = `blocker: ${"word ".repeat(80)}`;
  const summary = summarizeAttention(long);
  assert.ok(summary.length <= 181 && summary.endsWith("…"));
  assert.equal(summarizeAttention("permission: Need `gh` auth."), "Need gh auth.");
});

const at = "2026-10-14T12:00:00.000Z";
const observed = <T>(data: T): Observation<T> => ({ data, freshness: { source: "fixture", status: "available", attemptedAt: at, lastSuccessfulAt: at, reason: null } });
const projects = [{ id: "aurora", name: "aurora-website" }, { id: "gta", name: "GTA iOS Port" }, { id: "side", name: "Human Viewer" }];
const agent = (threadId: string, projectId: string, overrides: { hasPendingInteraction?: boolean; displayStatus?: string } = {}) => ({ threadId, projectId, projectName: null, title: `Title ${threadId}`, hostId: null, hostName: null, providerId: "codex", displayStatus: overrides.displayStatus ?? "idle", visibility: "visible" as const, parentThreadId: null, originPluginId: null, lifecycleOwnerThreadId: null, queuedWork: "none", hasPendingInteraction: overrides.hasPendingInteraction ?? false, activity: { activeBackgroundAgentCount: 0, activeBackgroundCommandCount: 0, activeGoalCount: 0, activePlanModeCount: 0, activeWorkflowCount: 0 }, updatedAt: at, working: false, control: false, target: { kind: "thread" as const, threadId, projectId } });
const blocker = (threadId: string, minutesAgo: number, fields: Partial<NudgerBlocker> = {}): NudgerBlocker => ({ recordId: `${threadId}-record`, threadId, projectId: "side", runId: "run", messageId: `${threadId}-message`, messageRevision: 1, kind: "blocker", finalAssistantMessage: `Ending of ${threadId}.`, observedAt: Date.parse(at) - minutesAgo * 60_000, ...fields });
function composition(blockers: NudgerBlocker[], options: { dismissals?: AttentionDismissal[]; agents?: ReturnType<typeof agent>[]; agreement?: string } = {}): DashboardComposition {
  const knowledge = options.agreement === undefined ? null : { curated: [], agreement: options.agreement } as unknown as KnowledgeSnapshot;
  return { now: at, bots: [], botOnboardingStatuses: new Map(), selectedBotId: null, knowledge, knowledgeError: null,
    telemetry: { repositories: [], inventory: observed({ projects, agents: options.agents ?? [], workingAgents: [] }), machines: observed([]), pushedCommits: observed([]), gitActivity: observed([]), milestones: observed([]), scheduledWork: observed([]), budgetUsage: observed([]), recentDeliveries: observed([]), costPolicy: "fixture" },
    recovery: { enabled: true, observing: true, classifying: true, paused: false, detectorId: null, gates: [], startedAt: null, lastObservedAt: null, threads: [], projects: [], watchedCount: 0, error: null },
    records: [], jevUsage: null, panorama: { url: null, error: null, custom: false }, poolUsage: null, gardening: null,
    nudgerAvailable: true, nudgerBlockers: blockers, nativeBlockers: [], attentionDismissals: options.dismissals ?? [] };
}
const rows = (input: DashboardComposition) => composeCard("attention", input).rows;
const dismissal = (row: { dismissal?: string; target: unknown }, threadId: string, dismissedAt = at): AttentionDismissal => ({ fingerprint: row.dismissal!, threadId, dismissedAt, resolvedAt: null });

test("a dismissed ending stays hidden, also when rebuilt from the same source after a reload", () => {
  const ending = blocker("t1", 5);
  const [row] = rows(composition([ending]));
  assert.equal(row!.dismissal, attentionFingerprint("t1", "blocker", "nudger:t1-message:1"));
  const dismissed = [dismissal(row!, "t1")];
  assert.deepEqual(rows(composition([ending], { dismissals: dismissed })), []);
  // Nudger rebuilds retained blockers after a restart under a new record id; the ending itself is the same.
  assert.deepEqual(rows(composition([{ ...ending, recordId: "rebuilt", observedAt: ending.observedAt }], { dismissals: dismissed })), []);
});

test("a different later ending in a dismissed thread shows again, marked as changed", () => {
  const first = blocker("t1", 30);
  const dismissed = [dismissal(rows(composition([first]))[0]!, "t1", new Date(Date.parse(at) - 20 * 60_000).toISOString())];
  const [row] = rows(composition([blocker("t1", 1, { messageId: "newer", messageRevision: 9 })], { dismissals: dismissed }));
  assert.equal(row!.id, "nudger:t1-record");
  assert.match(row!.context ?? "", /Changed since you dismissed it$/);
  assert.doesNotMatch(rows(composition([blocker("t2", 1)], { dismissals: dismissed }))[0]!.context ?? "", /Changed/);
});

test("native permission and input requests cannot be dismissed; failures can", () => {
  const listed = rows(composition([], { agents: [agent("ask", "side", { hasPendingInteraction: true }), agent("broke", "side", { displayStatus: "error" })] }));
  assert.deepEqual(listed.map(row => [row.id, row.dismissal]), [["native:ask", undefined], ["native:broke", attentionFingerprint("broke", "failure", `inventory:${at}`)]]);
});

test("an open question that risks nothing and asks the operator nothing is not a decision", () => {
  const question = (threadId: string, fields: Partial<NudgerBlocker>) => blocker(threadId, 1, { kind: "uncertainty", ...fields });
  const shown = rows(composition([
    question("report", { consequence: "none", operatorRequest: false }),
    question("asks", { consequence: "none", operatorRequest: true }),
    question("risky", { consequence: "data", operatorRequest: false }),
    question("legacy", {}),
    // A report on a priority product still asks nothing: ranking raises it, but it is not a decision.
    question("priority-report", { projectId: "gta", consequence: "none", operatorRequest: false }),
  ], { agreement: "Priority areas: GTA iOS Port." }));
  assert.deepEqual(shown.map(row => row.id).sort(), ["nudger:asks-record", "nudger:legacy-record", "nudger:risky-record"]);
  assert.ok(shown.every(row => row.status === "Decision needed"));
});

test("rows rank by what is at stake, then recency; the agreement decides which projects are priorities", () => {
  const agreement = "Relationship: partner. Priority areas: (1) Aurora ecosystem: app, website; (2) GTA iOS Port. Cadence: daily.";
  const ordered = rows(composition([
    blocker("old-none", 50, { consequence: "none" }),
    blocker("new-none", 1, { consequence: "none" }),
    blocker("unjudged", 40),
    blocker("money", 60, { consequence: "money" }),
    blocker("irreversible", 2, { consequence: "irreversible" }),
    blocker("priority", 70, { projectId: "gta", consequence: "none" }),
    blocker("claimed", 3, { consequence: "priority-product" }),
    blocker("production", 80, { consequence: "production" }),
    blocker("data", 90, { consequence: "data" }),
  ], { agreement }));
  assert.deepEqual(ordered.map(row => row.id.replace(/^nudger:|-record$/g, "")), ["money", "data", "production", "priority", "irreversible", "unjudged", "new-none", "claimed", "old-none"]);
  assert.equal(ordered[0]!.context, "Human Viewer · Money at stake");
  assert.equal(ordered[3]!.context, "GTA iOS Port · Priority product");
});

test("priority projects match by whole name or first and last name parts within priority sentences", () => {
  const agreement = "Priority areas: (1) Aurora ecosystem—app, aurora-operator, website, and diagnostic dashboard; (2) GTA iOS Port; (3) BB and genui. Cadence: Human Viewer weekly.";
  const names = ["Aurora", "aurora-operator", "aurora-website", "aurora-diagnostic-dashboard", "GTA iOS Port", "bb-plugin-genui", "bb-plugin-lanes", "Human Viewer", "Personal"];
  const matched = priorityProjectIds(agreement, names.map(name => ({ id: name, name })));
  assert.deepEqual([...matched!].sort(), ["Aurora", "GTA iOS Port", "aurora-diagnostic-dashboard", "aurora-operator", "aurora-website", "bb-plugin-genui"].sort());
  assert.equal(priorityProjectIds("Short and direct.", names.map(name => ({ id: name, name }))), null);
  // Without a priority list, Jev's own reading stands.
  assert.equal(effectiveConsequence("priority-product", "x", null), "priority-product");
  assert.equal(effectiveConsequence(undefined, "x", null), "unknown");
});
