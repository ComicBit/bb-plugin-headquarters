import type { DashboardCard, DashboardHeader, DashboardRow, DashboardSnapshot, SeriesRange, WidgetId } from "./dashboard-contract.js";
import { gardeningCounts, widgetIds } from "./dashboard-contract.js";
import type { BotOnboardingStatus, BotProfile } from "./bot-contract.js";
import type { BlockerSignal, KnowledgeSnapshot } from "./knowledge-contract.js";
import type { AgentObservation, Observation, NavigationTarget, TelemetrySnapshot } from "./telemetry-contract.js";
import { workflowOwner } from "./workflow-steps.js";
import type { NudgerRecord, NudgerStatus, NudgerSnapshot, NudgerUsageHistory } from "bb-plugin-nudger/contract";
import { attentionKind, attentionLabels, consequenceLabels, consequenceRank, effectiveConsequence, priorityProjectIds, summarizeAttention, type AttentionConsequence, type AttentionKind } from "./attention.js";
import { attentionFingerprint, type AttentionDismissal } from "./attention-state.js";
import { NUDGER_POLICY, isNoCreditsError, nudgerSummary } from "./nudger-display.js";
import { DAILY_HISTORY_DAYS, forwardedSeries, rangeSeries } from "./dashboard-series.js";
import { jevCostUsd } from "./jev-pricing.js";
import { NEAR_LIMIT_PERCENT, type PoolProviderUsage, type PoolUsage } from "./pool-usage.js";
import type { GardeningFinding, GardeningReading, ReviewRecommendation } from "./gardening-contract.js";
import { gardenerQueue, type NewFinding, type OpenBatch } from "./gardening-ledger.js";
import type { ForwardingHistory } from "./forwarded-stops.js";
import type { ProjectOnboardingPage } from "./project-onboarding-contract.js";

function row(id: string, title: string, detail: string | null, target: DashboardRow["target"] = null, status: string | null = null, tone: DashboardRow["tone"] = "neutral"): DashboardRow {
  return { id, title, detail, target, status, tone, measurements: [] };
}
function target(value: NavigationTarget): DashboardRow["target"] {
  if (value.kind === "thread") return { kind: "thread", id: value.threadId };
  if (value.kind === "external") return { kind: "url", url: value.url };
  return { kind: "route", path: value.path };
}
function observedCard<T>(id: WidgetId, observation: Observation<T>, rows: DashboardRow[], empty: string): DashboardCard {
  return { id, state: observation.data === null ? "unavailable" : rows.length ? "ready" : "empty", source: observation.freshness.source, observedAt: observation.freshness.lastSuccessfulAt, reviewedAt: null, message: observation.freshness.reason ?? (rows.length ? null : empty), rows, series: null };
}
/** GiB values with a plain "GB" unit: one decimal below 10, whole numbers above. */
function gigabytes(value: number): string {
  const amount = value / 1024 ** 3;
  return amount < 10 ? (Math.round(amount * 10) / 10).toString() : Math.round(amount).toString();
}

const NOT_CONNECTED = "Not connected yet";
const DAY_MS = 86_400_000;
// Server-local time; the plugin server runs on the operator's machine.
const weekdayClock = new Intl.DateTimeFormat("en-US", { weekday: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
const dateClock = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
const dateOnly = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric" });
const localZone = new Intl.DateTimeFormat().resolvedOptions().timeZone;

/**
 * Local time: "Wed 05:29" within six days of `now`, else "Oct 14, 05:29" ("Oct 14" with `far: "date"`).
 * Unparseable input is returned unchanged.
 */
export function humanTime(value: string, now: number, far: "date" | "date-time" = "date-time"): string {
  const time = Date.parse(value);
  if (Number.isNaN(time)) return value;
  if (Math.abs(time - now) <= 6 * DAY_MS) return weekdayClock.format(time);
  return (far === "date" ? dateOnly : dateClock).format(time);
}

/** snake_case / SCREAMING_CASE / kebab-case enums become sentence-case words; other text is left alone. */
export function sentenceCase(value: string): string {
  if (!/^[A-Za-z]+(?:[_-][A-Za-z]+)*$/.test(value)) return value;
  const words = value.replace(/[_-]/g, " ").toLowerCase();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

const cronDays: Record<string, number> = { SUN: 0, MON: 1, TUE: 2, WED: 3, THU: 4, FRI: 5, SAT: 6 };
const dayNames = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const pad = (value: number) => value.toString().padStart(2, "0");

/** Plain words for common five-field crons; null when the expression needs to be shown as written. */
export function describeCron(cron: string, timeZone: string | null = null): string | null {
  const fields = cron.trim().split(/\s+/);
  if (fields.length !== 5) return null;
  const [minute, hour, dayOfMonth, month, dayOfWeek] = fields as [string, string, string, string, string];
  if (dayOfMonth !== "*" || month !== "*") return null;
  const whole = (value: string, max: number) => /^\d+$/.test(value) && Number(value) <= max ? Number(value) : null;
  const every = (value: string) => { const step = /^\*\/(\d+)$/.exec(value)?.[1]; return step === undefined ? null : Number(step); };
  const zone = timeZone && timeZone !== localZone ? ` ${timeZone}` : "";
  const m = whole(minute, 59);
  if (hour === "*" && dayOfWeek === "*") {
    const step = minute === "*" ? 1 : every(minute);
    if (step !== null) return step <= 1 ? "Every minute" : `Every ${step} min`;
    return m === null ? null : m === 0 ? "Hourly" : `Hourly at :${pad(m)}`;
  }
  if (m === null) return null;
  const hourStep = every(hour);
  if (hourStep !== null && dayOfWeek === "*") return `Every ${hourStep === 1 ? "hour" : `${hourStep} hours`}${m ? ` at :${pad(m)}` : ""}`;
  const h = whole(hour, 23);
  if (h === null) return null;
  const at = `${pad(h)}:${pad(m)}${zone}`;
  if (dayOfWeek === "*") return `Daily at ${at}`;
  if (dayOfWeek === "1-5" || dayOfWeek.toUpperCase() === "MON-FRI") return `Weekdays at ${at}`;
  const day = whole(dayOfWeek, 7) ?? cronDays[dayOfWeek.toUpperCase()];
  return day === undefined ? null : `Weekly on ${dayNames[day % 7]} at ${at}`;
}

/** BB automation triggers arrive as JSON, plugin schedules as cron. Unrecognized crons are wrapped in backticks for monospace display. */
export function describeSchedule(schedule: string | null): { text: string | null; once: boolean } {
  if (!schedule) return { text: null, once: false };
  let trigger: { triggerType?: unknown; cron?: unknown; timezone?: unknown; runAt?: unknown } | null = null;
  if (schedule.trimStart().startsWith("{")) {
    try { trigger = JSON.parse(schedule); } catch { trigger = null; }
  }
  const cron = trigger ? typeof trigger.cron === "string" ? trigger.cron : null : schedule;
  if (trigger?.triggerType === "once") {
    const runAt = typeof trigger.runAt === "number" ? trigger.runAt : typeof trigger.runAt === "string" ? /^\d+$/.test(trigger.runAt) ? Number(trigger.runAt) : Date.parse(trigger.runAt) : NaN;
    return { text: Number.isNaN(runAt) ? "Once" : `Once · ${dateClock.format(runAt)}`, once: true };
  }
  if (cron) return { text: describeCron(cron, typeof trigger?.timezone === "string" ? trigger.timezone : null) ?? `\`${cron}\``, once: false };
  return { text: typeof trigger?.triggerType === "string" ? sentenceCase(trigger.triggerType) : null, once: false };
}

const providerStates: Record<string, { status: string; tone: DashboardRow["tone"] }> = {
  expired: { status: "Sign-in expired", tone: "attention" },
  not_installed: { status: "Not installed", tone: "neutral" },
};
/** Provider usage status as a short pill; the raw reason survives only when it adds information. */
export function providerState(status: "available" | "partial" | "unavailable", reason: string | null): { status: string; tone: DashboardRow["tone"]; reason: string | null } {
  if (reason === "Provider reports no usage windows") return { status: "No usage windows", tone: "neutral", reason: null };
  const reported = reason ? /^Provider reports (\S+)$/.exec(reason)?.[1] : undefined;
  if (reported !== undefined) return { ...providerStates[reported] ?? { status: sentenceCase(reported), tone: "attention" }, reason: null };
  return { status: sentenceCase(status), tone: status === "available" ? "neutral" : "attention", reason };
}

/** Jev history regardless of the selected detector; dollars are estimated from stored tokens at display time. */
export function costsCard(usage: NudgerUsageHistory | null, now: string, outOfCredits = false): DashboardCard {
  const source = "Nudger's Jev call ledger · UTC · estimated from input tokens at TypeSafe list price";
  if (!usage) return { id: "costs", state: "unavailable", source, observedAt: null, reviewedAt: null, message: "The Jev usage ledger could not be read.", rows: [], series: null };
  const metric = (pick: (bucket: NudgerUsageHistory["days"][string]) => number) => rangeSeries(Object.fromEntries(Object.entries(usage.days).map(([day, bucket]) => [day, pick(bucket)])), now, usage.since);
  const requests = metric(bucket => bucket.requests);
  const errors = metric(bucket => bucket.errors);
  const tokens = metric(bucket => bucket.inputTokens);
  const priced = (range: SeriesRange) => tokens[range].map((point, index) => ({ ...point, value: jevCostUsd(point.value), usage: { requests: requests[range][index]!.value, errors: errors[range][index]!.value, inputTokens: point.value } }));
  const series = { day: priced("day"), week: priced("week"), month: priced("month"), coverageStart: usage.since };
  // Six calendar months contain every shorter range.
  const checked = series.month.some(point => point.usage.requests > 0);
  // A ready card shows no message, so the billing failure is a row.
  const warning = outOfCredits ? [row("no-credits", "Out of TypeSafe credits", "Replies aren't being checked, so no thread is nudged. Add credits at console.typesafe.ai.", { kind: "url", url: "https://console.typesafe.ai/settings/billing" }, "Action needed", "attention")] : [];
  return { id: "costs", state: checked || outOfCredits ? "ready" : "empty", source, observedAt: now, reviewedAt: null, message: checked ? null : "No Jev checks yet", rows: warning, series };
}

/** Accepted forwarded stops only, never inferred from packets or reconstructed thread history. */
export function forwardedCard(history: ForwardingHistory | null | undefined, now: string): DashboardCard {
  const source = "Headquarters forwarding ledger · original forwarding day in UTC · unblocked: a new source turn · closed: finished or archived without resuming";
  if (!history) return { id: "forwarded", state: "unavailable", source, observedAt: null, reviewedAt: null, message: "The forwarding ledger has not been read yet.", rows: [], series: null };
  const since = new Date(history.since).toISOString();
  return {
    id: "forwarded", state: "ready", source, observedAt: now, reviewedAt: null, rows: [],
    message: `Exact counting began at deployment (${since.slice(0, 10)}, ${since.slice(11, 16)} UTC). Earlier history was not reconstructed. Each stop counts once on its forwarding day; later outcomes update that day.`,
    series: forwardedSeries(history, now),
  };
}

/** The telemetry facts cards read; each part is refreshed by its own source. */
export type DashboardTelemetry = Pick<TelemetrySnapshot, "repositories" | "inventory" | "machines" | "pushedCommits" | "gitActivity" | "milestones" | "scheduledWork" | "budgetUsage" | "recentDeliveries" | "costPolicy">;
export interface DashboardComposition {
  /** Composition time: relative times and ranged series are computed against it. */
  now: string;
  bots: BotProfile[];
  botOnboardingStatuses: ReadonlyMap<string, BotOnboardingStatus>;
  selectedBotId: string | null;
  /** Optional independent Nudger was detected and its public snapshot validated. */
  nudgerAvailable?: boolean;
  nudgerBlockers?: NudgerSnapshot["blockers"];
  /** Active native blockers from the routing outbox; independent of any assistant's knowledge. */
  nativeBlockers?: BlockerSignal[];
  /** The operator's stored attention dismissals; read with the native blockers. */
  attentionDismissals?: readonly AttentionDismissal[];
  connectionError?: string | null;
  knowledge: KnowledgeSnapshot | null;
  knowledgeError: string | null;
  telemetry: DashboardTelemetry;
  recovery: NudgerStatus;
  records: NudgerRecord[];
  /** Null when the detector usage ledger cannot be read. */
  jevUsage: NudgerUsageHistory | null;
  /** Account Pooler usage per provider; null when there is no readable pool. */
  poolUsage: PoolUsage | null;
  panorama: DashboardHeader["panorama"];
  /** Gardener reports found on this host; null until they have been read. */
  gardening: GardeningReading[] | null;
  /** Exact accepted stop history since deployment; null or omitted until independently read. */
  forwarding?: ForwardingHistory | null;
  /** New projects for the selected assistant; null until available. */
  projectOnboarding?: ProjectOnboardingPage | null;
}
type CardComposer = (input: DashboardComposition) => DashboardCard;

// With no confirmed repositories, GitHub cards are a setup step, not a failure.
const githubNotConnected = `${NOT_CONNECTED}\nAsk your assistant to set up GitHub sources for your projects.`;
const githubCard = (input: DashboardComposition, card: DashboardCard): DashboardCard => input.telemetry.repositories.length ? card : { ...card, state: "empty", message: githubNotConnected, rows: [], series: null };
const knowledgeUnavailable = (input: DashboardComposition) => input.knowledgeError ?? "Choose a Headquarters conversation in plugin settings to read its project knowledge.";

/** Hidden workflow steps read as part of the thread that owns them: running first, then newest. */
function workflowSteps(agents: AgentObservation[]) {
  const listed = new Set(agents.map(agent => agent.threadId));
  const stepsByOwner = new Map<string, AgentObservation[]>();
  const orphanSteps: AgentObservation[] = [];
  for (const agent of agents) {
    const owner = workflowOwner(agent);
    if (owner === null) continue;
    if (!listed.has(owner)) { orphanSteps.push(agent); continue; }
    const steps = stepsByOwner.get(owner);
    if (steps) steps.push(agent);
    else stepsByOwner.set(owner, [agent]);
  }
  const stepOrder = (a: AgentObservation, b: AgentObservation) => Number(b.working) - Number(a.working) || b.updatedAt.localeCompare(a.updatedAt);
  for (const steps of stepsByOwner.values()) steps.sort(stepOrder);
  orphanSteps.sort(stepOrder);
  return { stepsByOwner, orphanSteps };
}

const working: CardComposer = input => {
  const inventory = input.telemetry.inventory.data;
  const { stepsByOwner } = workflowSteps(inventory?.agents ?? []);
  // Every working thread is listed; the card groups them by project when there are many.
  const rows = (inventory?.workingAgents ?? []).map(agent => {
    const running = (stepsByOwner.get(agent.threadId) ?? []).filter(step => step.working).map(step => step.title ?? step.threadId);
    const host = agent.hostName ?? "Host not reported";
    const detail = workflowOwner(agent) !== null ? `Workflow step · ${host}` : `${host}${running.length ? ` · Running: ${running.join(", ")}` : ""}`;
    return { ...row(agent.threadId, agent.title ?? agent.threadId, detail, target(agent.target), sentenceCase(agent.displayStatus), "active"), group: agent.projectName ?? agent.projectId };
  }).sort((a, b) => a.group.localeCompare(b.group) || a.title.localeCompare(b.title));
  return observedCard("working", input.telemetry.inventory, rows, "No project executions are currently working.");
};

const roster: CardComposer = input => {
  const agents = input.telemetry.inventory.data?.agents ?? [];
  const { stepsByOwner, orphanSteps } = workflowSteps(agents);
  const bot = input.bots.find(bot => bot.id === input.selectedBotId);
  const place = (agent: AgentObservation) => `${agent.projectName ?? agent.projectId} · ${agent.hostName ?? "Host not reported"}`;
  const rosterTone = (agent: AgentObservation): DashboardRow["tone"] => agent.working ? "active" : agent.hasPendingInteraction ? "attention" : "neutral";
  const stepRow = (agent: AgentObservation, parentId: string | null): DashboardRow => ({ ...row(agent.threadId, agent.title ?? agent.threadId, `Workflow step · ${place(agent)}`, target(agent.target), sentenceCase(agent.displayStatus), rosterTone(agent)), parentId });
  const rows: DashboardRow[] = [];
  for (const agent of agents) {
    if (workflowOwner(agent) !== null) continue;
    const steps = stepsByOwner.get(agent.threadId) ?? [];
    const running = steps.filter(step => step.working).length;
    // Finished steps are archived by the workflows plugin, so only running steps can be counted honestly.
    const workflow = running ? ` · workflow: ${running} ${running === 1 ? "step" : "steps"} running` : "";
    const group = [row(agent.threadId, agent.threadId === bot?.threadId ? bot.name : agent.title ?? agent.threadId, `${place(agent)}${agent.control ? " · coordinator" : ""}${agent.visibility === "hidden" ? " · hidden" : ""}${agent.parentThreadId ? " · child" : ""}${workflow}`, target(agent.target), sentenceCase(agent.displayStatus), rosterTone(agent)), ...steps.map(step => stepRow(step, agent.threadId))];
    if (agent.threadId === bot?.threadId) rows.unshift(...group);
    else rows.push(...group);
  }
  rows.push(...orphanSteps.map(step => stepRow(step, null)));
  return observedCard("roster", input.telemetry.inventory, rows, "No unarchived execution threads.");
};

const commits: CardComposer = input => {
  const nowMs = Date.parse(input.now);
  const { pushedCommits } = input.telemetry;
  return githubCard(input, observedCard("commits", pushedCommits, (pushedCommits.data ?? []).map(commit => row(`${commit.repository}:${commit.sha}`, commit.title, `${commit.repository} · ${commit.sha.slice(0, 7)} · committed ${humanTime(commit.committedAt, nowMs)}`, target(commit.target), commit.authorLogin ?? commit.authorName)), "No pushed commits in the last 7 days."));
};

const activity: CardComposer = input => {
  const { gitActivity } = input.telemetry;
  const card = observedCard("activity", gitActivity, [], "No commits in the last 7 days.");
  const commitDays = (gitActivity.data ?? []).filter(point => point.commits !== null);
  if (commitDays.length) {
    // The source covers only its seven-day window; longer ranges start there instead of implying zeros.
    card.series = rangeSeries(Object.fromEntries(commitDays.map(point => [point.day, point.commits!])), input.now, commitDays.map(point => point.day).sort()[0]!);
    card.state = "ready";
    card.message = gitActivity.freshness.reason ?? "Commit times on remote branches, counted per UTC day; not push events.";
  }
  return githubCard(input, card);
};

const milestones: CardComposer = input => {
  const nowMs = Date.parse(input.now);
  const { milestones: source } = input.telemetry;
  return githubCard(input, observedCard("milestones", source, (source.data ?? []).map(milestone => row(`${milestone.repository}:${milestone.number}`, milestone.title, `${milestone.repository} · due ${humanTime(milestone.dueAt, nowMs, "date")} · ${milestone.openIssues} open / ${milestone.closedIssues} closed issues`, target(milestone.target))), "No upcoming milestones with due dates."));
};

const deliveryFacts = { "issue-closed": "Issue closed", "pull-merged": "Merged", "pull-closed-unmerged": "Closed unmerged" } as const;
const deliveries: CardComposer = input => {
  const nowMs = Date.parse(input.now);
  const { recentDeliveries } = input.telemetry;
  return githubCard(input, observedCard("deliveries", recentDeliveries, (recentDeliveries.data ?? []).map(delivery => row(`${delivery.repository}:${delivery.number}`, delivery.title, `${delivery.repository} #${delivery.number} · ${humanTime(delivery.occurredAt, nowMs)}`, target(delivery.target), deliveryFacts[delivery.fact], delivery.fact === "pull-closed-unmerged" ? "neutral" : "success")), "No deliveries in the last 7 days."));
};

const scheduled: CardComposer = input => {
  const nowMs = Date.parse(input.now);
  const { scheduledWork } = input.telemetry;
  return observedCard("scheduled", scheduledWork, (scheduledWork.data ?? []).map(work => {
    const schedule = describeSchedule(work.schedule);
    const nextRun = work.nextRunAt && !schedule.once ? `${work.source === "scheduled-message" ? "sends" : "next run"} ${humanTime(work.nextRunAt, nowMs)}` : null;
    const detail = [work.projectName ?? "Global", schedule.text, nextRun, work.reason].filter(Boolean).join(" · ");
    return row(work.id, work.name, detail, target(work.target), work.enabled === null ? work.lastStatus ? sentenceCase(work.lastStatus) : null : work.enabled ? "Enabled" : "Disabled", work.enabled === false ? "neutral" : "active");
  }), "No automations, plugin schedules or scheduled messages.");
};

const machines: CardComposer = input => observedCard("machines", input.telemetry.machines, (input.telemetry.machines.data ?? []).map(machine => {
  const value = row(machine.hostId, machine.name, machine.metrics.freshness.reason ?? machine.metrics.data?.platform ?? "Machine metrics unavailable", null, machine.connection, machine.connection === "connected" ? "success" : "attention");
  const metrics = machine.metrics.data;
  if (metrics) {
    const cpu = metrics.cpuUtilizationPercent.data;
    const ramTotal = metrics.ramTotalBytes.data;
    const ramFree = metrics.ramAvailableBytes.data;
    const diskTotal = metrics.storage.totalBytes.data;
    const diskFree = metrics.storage.availableBytes.data;
    value.measurements = [
      { label: "CPU", value: cpu === null ? "Unavailable" : `${Math.round(cpu)}%${metrics.cpuCount.data === null ? "" : ` · ${metrics.cpuCount.data} cores`}`, fraction: cpu === null ? null : Math.min(1, cpu / 100) },
      { label: "RAM available", value: ramFree === null || ramTotal === null ? "Unavailable" : `${gigabytes(ramFree)} / ${gigabytes(ramTotal)} GB`, fraction: ramTotal !== null && ramTotal > 0 && ramFree !== null ? Math.min(1, Math.max(0, 1 - ramFree / ramTotal)) : null },
      { label: `Storage · ${metrics.storage.path}`, value: diskFree === null || diskTotal === null ? "Unavailable" : `${gigabytes(diskFree)} of ${gigabytes(diskTotal)} GB free`, fraction: diskTotal !== null && diskTotal > 0 && diskFree !== null ? Math.min(1, Math.max(0, 1 - diskFree / diskTotal)) : null },
    ];
  }
  return value;
}), "No execution machines are configured.");

const providerNames: Record<string, string> = { "claude-code": "Claude", codex: "Codex" };
/** A used percentage (overage included) as a meter fill. */
const share = (value: number) => Math.min(1, Math.max(0, value / 100));
/** One row per pooled provider (averaged across its enabled accounts), each account nested under it. */
function poolRows(pool: PoolProviderUsage, nowMs: number): DashboardRow[] {
  const id = `pool:${pool.providerId}`;
  const name = providerNames[pool.providerId] ?? pool.providerId;
  const failed = pool.accounts.filter(account => account.state === "failed");
  const status = pool.counted === 0 ? "No readable accounts" : pool.atLimit === pool.counted ? "All at limit" : pool.atLimit ? `${pool.atLimit} at limit` : pool.nearLimit ? `${pool.nearLimit} near limit` : "Available";
  const notes = [
    pool.atLimit && pool.soonestReset ? `First account back ${humanTime(pool.soonestReset, nowMs)}` : null,
    pool.atLimit && pool.nearLimit ? `${pool.nearLimit} near limit` : null,
    failed.length ? `Not in the average: ${failed.map(account => `${account.label} (${account.reason})`).join("; ")}` : null,
    pool.disabled ? `${pool.disabled} disabled ${pool.disabled === 1 ? "account" : "accounts"} not counted` : null,
    pool.routed === false ? `${name} threads use each machine's own login, not this pool` : null,
  ].filter(note => note !== null);
  const parent = row(id, `${name} · ${pool.accounts.length} ${pool.accounts.length === 1 ? "account" : "accounts"}`, notes.join("\n") || null, null, status, failed.length || pool.atLimit === pool.counted ? "attention" : "neutral");
  parent.measurements = pool.windows.map(window => ({ label: window.accounts < pool.counted ? `${window.label} · ${window.accounts} of ${pool.counted} accounts` : window.label, value: `${Math.round(window.usedPercent)}%`, fraction: share(window.usedPercent) }));
  return [parent, ...pool.accounts.map(account => {
    const child = row(`${id}:${account.id}`, account.label, account.reason, null, account.state === "at-limit" ? "At limit" : account.state === "near-limit" ? "Near limit" : account.state === "failed" ? "Not counted" : null, account.state === "ok" ? "neutral" : "attention");
    child.parentId = id;
    const peak = Math.max(0, ...account.windows.map(window => window.usedPercent));
    // Only the exhausted window is red; unaffected windows keep their own limit state.
    child.measurements = account.windows.map(window => ({
      label: window.label,
      value: `${Math.round(window.usedPercent)}%${window.resetsAt && Date.parse(window.resetsAt) > nowMs ? ` · resets ${humanTime(window.resetsAt, nowMs, "date")}` : ""}`,
      fraction: share(window.usedPercent),
      severity: window.usedPercent >= 100 || (account.state === "at-limit" && window.usedPercent === peak) ? "danger" : window.usedPercent >= NEAR_LIMIT_PERCENT ? "warning" : "normal",
    }));
    return child;
  })];
}

export const usageCard: CardComposer = input => {
  const nowMs = Date.parse(input.now);
  const { budgetUsage } = input.telemetry;
  const pooled = new Map(input.poolUsage?.providers.map(provider => [provider.providerId, provider]));
  // Only readable usage belongs here; a routed pool replaces its machine logins to avoid double counting.
  const readings = new Map<string, NonNullable<typeof budgetUsage.data>[number]>();
  for (const budget of budgetUsage.data ?? []) {
    if (budget.freshness.status === "unavailable" || pooled.get(budget.providerId)?.routed === true) continue;
    // Codex uses one shared quota across these devices, not one quota per installation.
    const id = budget.providerId === "codex" ? "provider:codex" : `${budget.hostId}:${budget.providerId}`;
    const prior = readings.get(id);
    if (prior) {
      const available = budget.freshness.status === "available";
      const priorAvailable = prior.freshness.status === "available";
      if (!available && priorAvailable) continue;
      if (available === priorAvailable && Date.parse(budget.freshness.lastSuccessfulAt ?? budget.freshness.attemptedAt) <= Date.parse(prior.freshness.lastSuccessfulAt ?? prior.freshness.attemptedAt)) continue;
    }
    readings.set(id, budget);
  }
  const hosts = [...readings].map(([id, budget]) => {
    const state = providerState(budget.freshness.status, budget.freshness.reason);
    const title = budget.providerId === "codex" ? "Codex" : `${budget.hostName} · ${budget.providerId}${pooled.has(budget.providerId) ? " · this machine's login" : ""}`;
    const value = row(id, title, state.reason ?? budget.planLabel, null, state.status, state.tone);
    // Costs appear only when the provider reports them; nothing is estimated.
    value.measurements = budget.windows.map(window => ({ label: `${window.label}${window.resetsAt ? ` · resets ${humanTime(window.resetsAt, nowMs, "date")}` : ""}`, value: `${window.usedPercent}%${window.usedUsdCents === null ? "" : ` · $${(window.usedUsdCents / 100).toFixed(2)}${window.limitUsdCents === null ? "" : ` / $${(window.limitUsdCents / 100).toFixed(2)}`}`}`, fraction: share(window.usedPercent) }));
    return value;
  });
  const card = observedCard("usage", budgetUsage, hosts, input.telemetry.costPolicy);
  if (!pooled.size) return card;
  const pool = input.poolUsage!;
  return { ...card, state: "ready", source: `${pool.label} (provider-usage.v1) + ${card.source}`, observedAt: pool.observedAt ?? card.observedAt, message: hosts.length ? card.message : null, rows: [...[...pooled.values()].flatMap(provider => poolRows(provider, nowMs)), ...hosts] };
};

const projects: CardComposer = input => {
  const { knowledge } = input;
  const bot = input.bots.find(bot => bot.id === input.selectedBotId);
  const onboarding = bot ? input.botOnboardingStatuses.get(bot.id) : null;
  return observedCard("projects", input.telemetry.inventory, (input.telemetry.inventory.data?.projects ?? []).map(project => {
    const failure = knowledge?.projectFailures.find(failure => failure.projectId === project.id);
    if (failure) return row(project.id, project.name, failure.reason, { kind: "project", id: project.id }, "Paused", "attention");
    const mapping = knowledge?.mappings.find(mapping => mapping.projectId === project.id);
    if (mapping) {
      const exceptions = mapping.include.length + mapping.exclude.length;
      return row(project.id, project.name, `${mapping.scopes.length} GitHub ${mapping.scopes.length === 1 ? "source" : "sources"}${exceptions ? ` · ${exceptions} ${exceptions === 1 ? "exception" : "exceptions"}` : ""}`, { kind: "project", id: project.id }, "Confirmed", "success");
    }
    const setup = knowledge ? bot?.kind === "native" || onboarding?.state === "ready" || onboarding?.state === "setup" ? "Ask your assistant to set up this project's GitHub sources." : "Finish assistant setup, then ask it to set up this project's GitHub sources." : input.knowledgeError ?? "Choose an assistant to see this project's setup.";
    return row(project.id, project.name, setup, { kind: "project", id: project.id }, "Needs setup", "neutral");
  }).sort((a, b) => Number(b.tone === "attention") - Number(a.tone === "attention")), "No BB projects were returned by the source.");
};

// Lower rank wins. A generic inventory state ranks just below the specific native fact of the same kind, so the
// specific detail is kept, yet pending input still outranks an older recorded failure.
const attentionPriority: Record<AttentionKind, number> = { permission: 0, input: 0, failure: 1, decision: 2, blocker: 2 };
const genericInputRank = 0.5;
const genericFailureRank = 1.5;
/** One current reason a thread might need the operator, before dismissals and the one-row-per-thread choice. */
export interface AttentionCandidate {
  threadId: string;
  /** Source rank within a thread; lower wins. */
  rank: number;
  /** Null for native permission and input requests: they end when answered, not when dismissed. */
  fingerprint: string | null;
  consequence: AttentionConsequence | "unknown";
  /** Jev read an open question that risks nothing and asks the operator nothing (even on a priority project): not shown. */
  settled: boolean;
  row: DashboardRow;
}
/** Every current attention reason. The card and dismissal validation both read it, so a row's fingerprint is one fact. */
export function attentionCandidates(input: DashboardComposition): AttentionCandidate[] {
  const inventory = input.telemetry.inventory.data;
  const projectNames: Record<string, string> = Object.fromEntries((inventory?.projects ?? []).map(project => [project.id, project.name]));
  const priority = priorityProjectIds(input.knowledge?.agreement, inventory?.projects ?? []);
  const agentsById = new Map((inventory?.agents ?? []).map(agent => [agent.threadId, agent]));
  const candidates: AttentionCandidate[] = [];
  const offer = (rank: number, threadId: string, projectId: string, kind: AttentionKind, id: string, summary: string, observedAt: string | null, source: string | null, jev?: { consequence?: AttentionConsequence; operatorRequest?: boolean }) => {
    const agent = agentsById.get(threadId);
    const consequence = effectiveConsequence(jev?.consequence, projectId, priority);
    const fingerprint = source === null ? null : attentionFingerprint(threadId, kind, source);
    const value: DashboardRow = { ...row(id, agent?.title ?? threadId, summary, { kind: "thread", id: threadId }, attentionLabels[kind], "attention"), context: [projectNames[projectId] ?? agent?.projectName ?? projectId, consequenceLabels[consequence]].filter(Boolean).join(" · "), observedAt };
    if (fingerprint) value.dismissal = fingerprint;
    candidates.push({ threadId, rank, fingerprint, consequence, settled: kind === "decision" && jev?.operatorRequest !== true && (jev?.consequence === "none" || consequence === "none"), row: value });
  };
  for (const blocker of input.nativeBlockers ?? []) {
    if (blocker.id === `${blocker.threadId}:recovery`) continue;
    const kind = attentionKind(blocker);
    offer(attentionPriority[kind], blocker.threadId, blocker.projectId, kind, blocker.id, summarizeAttention(blocker.text), blocker.observedAt, kind === "failure" ? `native:${blocker.id}:${blocker.revision}` : null);
  }
  for (const blocker of input.nudgerAvailable ? input.nudgerBlockers ?? [] : []) {
    const kind: AttentionKind = blocker.kind === "uncertainty" ? "decision" : blocker.kind;
    offer(2, blocker.threadId, blocker.projectId, kind, `nudger:${blocker.recordId}`, summarizeAttention(blocker.finalAssistantMessage), new Date(blocker.observedAt).toISOString(), `nudger:${blocker.messageId}:${blocker.messageRevision}`, blocker);
  }
  for (const agent of inventory?.agents ?? []) {
    // Headquarters' own control conversations are excluded, as blocker routing excludes them.
    if (agent.control) continue;
    if (agent.hasPendingInteraction) offer(genericInputRank, agent.threadId, agent.projectId, "input", `native:${agent.threadId}`, "Waiting for your answer in this thread.", agent.updatedAt, null);
    else if (agent.displayStatus === "error") offer(genericFailureRank, agent.threadId, agent.projectId, "failure", `native:${agent.threadId}`, "The last run failed. Open the thread for the error.", agent.updatedAt, `inventory:${agent.updatedAt}`);
  }
  return candidates;
}
const attention: CardComposer = input => {
  const { knowledge } = input;
  const inventory = input.telemetry.inventory.data;
  const projectNames: Record<string, string> = Object.fromEntries((inventory?.projects ?? []).map(project => [project.id, project.name]));
  const unavailable = knowledgeUnavailable(input);
  const attentionReviews = knowledge?.curated.filter(entry => entry.kind === "attention") ?? [];
  const reviewed = attentionReviews.map(entry => entry.reviewedAt).sort().at(-1) ?? null;
  const dismissed = new Set<string>();
  const lastDismissed = new Map<string, string>();
  for (const entry of input.attentionDismissals ?? []) {
    dismissed.add(entry.fingerprint);
    if (entry.dismissedAt > (lastDismissed.get(entry.threadId) ?? "")) lastDismissed.set(entry.threadId, entry.dismissedAt);
  }
  // One row per thread. Dismissed and settled reasons drop out first, so another current reason can still surface.
  // A specific native request outranks a generic native state, which outranks an obstacle read from the last final
  // message; within a rank the newest wins.
  const byThread = new Map<string, AttentionCandidate>();
  for (const candidate of attentionCandidates(input)) {
    if (candidate.settled || candidate.fingerprint !== null && dismissed.has(candidate.fingerprint)) continue;
    const current = byThread.get(candidate.threadId);
    if (!current || candidate.rank < current.rank || candidate.rank === current.rank && (candidate.row.observedAt ?? "") > (current.row.observedAt ?? "")) byThread.set(candidate.threadId, candidate);
  }
  const chosen = [...byThread.values()].sort((a, b) => consequenceRank[a.consequence] - consequenceRank[b.consequence] || (b.row.observedAt ?? "").localeCompare(a.row.observedAt ?? ""));
  const rows = chosen.map(({ threadId, row: value }) => {
    // An ending newer than the operator's last dismissal in this thread is a material change, not a repeat.
    const since = lastDismissed.get(threadId);
    return since !== undefined && (value.observedAt ?? "") > since ? { ...value, context: [value.context, "Changed since you dismissed it"].filter(Boolean).join(" · ") } : value;
  });
  for (const entry of attentionReviews) rows.push({ ...row(`curated:${entry.projectId}`, entry.title, summarizeAttention(entry.text), { kind: "project", id: entry.projectId }, "Assistant review", "attention"), context: projectNames[entry.projectId] ?? entry.projectId, observedAt: entry.reviewedAt });
  return { id: "attention", state: rows.length ? "ready" : inventory || knowledge ? "empty" : "unavailable", source: "Native input/error facts + optional Nudger execution signals, ranked by what is at stake, minus what you dismissed + separately reviewed assistant explanations", observedAt: input.telemetry.inventory.freshness.lastSuccessfulAt, reviewedAt: reviewed, message: rows.length ? null : inventory ? knowledge ? "No native requests or changed blockers are currently recorded." : `No native requests are currently observed. ${unavailable}` : unavailable, rows, series: null };
};

const briefing: CardComposer = input => {
  const { knowledge } = input;
  const nowMs = Date.parse(input.now);
  const briefings = knowledge?.curated.filter(entry => entry.kind === "briefing" || entry.kind === "joint-plan") ?? [];
  return { id: "briefing", state: knowledge ? briefings.length ? "ready" : "empty" : "unavailable", source: "Assistant curated content · not a live source fact", observedAt: null, reviewedAt: briefings.map(entry => entry.reviewedAt).sort().at(-1) ?? null, message: knowledge ? briefings.length ? null : "Ask your assistant for a briefing or agree a plan. Ordinary source changes do not wake it." : knowledgeUnavailable(input), rows: briefings.map(entry => row(`${entry.projectId}:${entry.kind}`, entry.title, entry.text, { kind: "project", id: entry.projectId }, `${entry.kind === "joint-plan" ? "Joint plan" : "Briefing"} · ${humanTime(entry.reviewedAt, nowMs)}`)), series: null };
};

// Memory text only: checkout paths and evidence ids are bookkeeping, already linked from the project.
const memory: CardComposer = input => {
  const { knowledge } = input;
  const nowMs = Date.parse(input.now);
  const projectNames: Record<string, string> = Object.fromEntries((input.telemetry.inventory.data?.projects ?? []).map(project => [project.id, project.name]));
  return { id: "memory", state: knowledge ? knowledge.memories.length ? "ready" : "empty" : "unavailable", source: "Selected assistant · per-BB-project memory", observedAt: null, reviewedAt: knowledge?.memories.map(memory => memory.reviewedAt).sort().at(-1) ?? null, message: knowledge ? knowledge.memories.length ? null : "No project memory has been written for this assistant." : knowledgeUnavailable(input), rows: [...(knowledge?.memories ?? [])].sort((a, b) => b.reviewedAt.localeCompare(a.reviewedAt)).map(memory => row(memory.projectId, projectNames[memory.projectId] ?? memory.projectId, memory.text, { kind: "project", id: memory.projectId }, `Updated ${humanTime(memory.reviewedAt, nowMs)} · ${memory.evidence.length} ${memory.evidence.length === 1 ? "source" : "sources"}`)), series: null };
};

const pullResolutions = { assigned: null, shared: "Shared across projects", unresolved: "Project not decided" } as const;
const pulls: CardComposer = input => {
  const { knowledge } = input;
  // Open pull requests only, most recently updated first: closed and merged ones belong to Recent deliveries.
  const open = (knowledge?.work.filter(work => work.item.kind === "pull" && work.item.state === "open" && work.projectIds.length > 0) ?? [])
    .sort((a, b) => (b.item.updatedAt ?? "").localeCompare(a.item.updatedAt ?? ""));
  const errors = knowledge?.sources.filter(source => source.error).map(source => `${source.source}: ${source.error}`).join(" · ") || null;
  const synced = knowledge?.sources.some(source => source.succeededAt !== null) ?? false;
  // No mapping is a setup step (neutral); a mapped source that never synced is a failure only when it reported an error.
  const state: DashboardCard["state"] = !knowledge ? "unavailable" : !knowledge.mappings.length ? "empty" : !synced ? errors ? "unavailable" : "empty" : open.length ? "ready" : "empty";
  const message = !knowledge ? knowledgeUnavailable(input) : !knowledge.mappings.length ? githubNotConnected : !synced ? errors ?? "Waiting for the first GitHub sync." : errors ?? (open.length ? null : "No open pull requests.");
  return { id: "pulls", state, source: "Confirmed GitHub sources · checks and reviews", observedAt: knowledge?.sources.map(source => source.succeededAt).filter((value): value is string => value !== null).sort().at(-1) ?? null, reviewedAt: null, message, rows: open.map(work => {
    const checks = work.item.pull?.checks.length ?? 0;
    const detail = [`${work.item.repository ?? "Repository not available"} #${work.item.number ?? "?"}`, work.item.pull?.reviewDecision ? sentenceCase(work.item.pull.reviewDecision) : null, `${checks} ${checks === 1 ? "check" : "checks"}`, pullResolutions[work.resolution]].filter(Boolean).join(" · ");
    return row(work.item.id, work.item.title ?? "Title not available", detail, work.item.url ? { kind: "url", url: work.item.url } : null, work.item.pull?.draft ? "Draft" : work.item.state && sentenceCase(work.item.state));
  }), series: null };
};

const boundaries: CardComposer = ({ recovery, nudgerAvailable, now }) => ({ id: "boundaries", state: "ready", source: "Headquarters policy" + (nudgerAvailable ? " + Nudger live state" : ""), observedAt: now, reviewedAt: null, message: nudgerAvailable && recovery.gates.length ? recovery.gates.join(" · ") : null, rows: [
  row("work", "Project work is request-only", "Planning approval publishes the exact agreed GitHub changes. It never starts agents."),
  row("scopes", "Source boundaries require your confirmation", "Your assistant proposes scopes and exceptions. Code follows confirmed boundaries; ambiguous items stay unresolved."),
  ...(nudgerAvailable ? [
    row("watch", "Visible top-level, live endings only", `${recovery.observing ? "Inventory watcher running" : "Inventory watcher not started"} · ${recovery.watchedCount} active executions watched. ${recovery.classifying ? "Final-message classifier running." : recovery.paused ? "Classification paused." : "Final-message classification unavailable."} Hidden/child workers and Headquarters controls are excluded by Nudger.`),
    row("recovery", nudgerSummary(recovery), NUDGER_POLICY, null, recovery.enabled ? "On" : recovery.paused ? "Paused" : "Unavailable", recovery.enabled ? "success" : "attention"),
  ] : []),
], series: null });

const slaps: CardComposer = ({ recovery, records, now }) => {
  const recorded = records.filter(record => record.action === "nudged");
  const dailyCounts: Record<string, number> = {};
  const historyStart = Date.parse(now) - DAILY_HISTORY_DAYS * DAY_MS;
  for (const record of recorded) {
    if (record.observedAt < historyStart) continue;
    const day = new Date(record.observedAt).toISOString().slice(0, 10);
    dailyCounts[day] = (dailyCounts[day] ?? 0) + 1;
  }
  // Nudges exist only since this plugin began retaining recovery records.
  const firstRecordAt = records.reduce<number | null>((earliest, record) => Math.min(earliest ?? record.observedAt, record.observedAt), recovery.startedAt);
  const coverage = firstRecordAt === null ? null : new Date(firstRecordAt).toISOString().slice(0, 10);
  return { id: "slaps", state: "ready", source: "Nudger's retained accepted-dispatch records · UTC", observedAt: now, reviewedAt: null, message: "Recorded nudges only; not a reconstructed lifetime total. Distinct execution endings have no nudge ceiling.", rows: recorded.slice(-8).reverse().map(record => row(record.id, recovery.threads.find(thread => thread.id === record.threadId)?.title ?? record.threadId, record.reason, { kind: "thread", id: record.threadId }, "please continue", "active")), series: rangeSeries(dailyCounts, now, coverage) };
};

const costs: CardComposer = ({ records, jevUsage, now }) => {
  // The newest Jev ending decides: once credits return, the next successful check clears the warning.
  const latestJev = records.filter(record => record.detector?.startsWith("typesafe-jev") && (record.action === "error" || record.judgment !== null)).sort((a, b) => b.observedAt - a.observedAt)[0];
  return costsCard(jevUsage, now, latestJev?.action === "error" && isNoCreditsError(latestJev.reason));
};

const GARDENING_STALE_MS = 36 * 3_600_000;
const gardenerTitle = (gardener: string) => `${sentenceCase(gardener)} gardener`;
/** Plain names for the gardeners' finding words: [one, many], as they read after a count. Severity-specific entries win. */
const gardeningLabels: Record<string, readonly [string, string]> = {
  "worktree:half-done": ["half-done worktree", "half-done worktrees"],
  "worktree:abandoned": ["abandoned worktree with unpushed work", "abandoned worktrees with unpushed work"],
  "worktree:merged-but-dirty": ["merged worktree with leftover changes", "merged worktrees with leftover changes"],
  "worktree:merged": ["merged worktree", "merged worktrees"],
  "worktree:superseded": ["superseded worktree", "superseded worktrees"],
  "worktree:open-pr-lane": ["idle worktree with an open PR", "idle worktrees with open PRs"],
  "worktree:dirty-checkout": ["checkout with uncommitted changes", "checkouts with uncommitted changes"],
  "thread:waiting-on-you": ["thread waiting on you", "threads waiting on you"],
  "thread:half-done": ["thread with half-done work", "threads with half-done work"],
  "thread:done-archive": ["finished thread to archive", "finished threads to archive"],
  "thread:stale": ["idle thread", "idle threads"],
  "link:broken-link": ["broken document link", "broken document links"],
  "disk:full": ["disk nearly full", "disks nearly full"],
  "storage:large-hot-disk": ["large folder on a nearly full disk", "large folders on a nearly full disk"],
  "storage:large": ["large folder", "large folders"],
  "registration:stale-registration": ["stale worktree registration", "stale worktree registrations"],
  "environment:stale-record": ["stale BB environment", "stale BB environments"],
  "attention:environment:stale-record": ["stale BB environment still used by a thread", "stale BB environments still used by threads"],
  "environment:tmp-path": ["BB environment under /tmp", "BB environments under /tmp"],
  "orphan-dir:orphan": ["orphaned BB worktree folder", "orphaned BB worktree folders"],
  "orphan-dir:recent-orphan": ["recently orphaned BB worktree folder", "recently orphaned BB worktree folders"],
  "plugin:error": ["plugin failing to load", "plugins failing to load"],
  "host:unreachable": ["machine not connected", "machines not connected"],
  "host:scan-error": ["machine scan failed", "machine scans failed"],
  "host:memory-high": ["machine running high on memory", "machines running high on memory"],
  "host:gateway-down": ["Hermes gateway down", "Hermes gateways down"],
};
/** "3 stale BB environments"; a single finding reads "Half-done worktree" unless `counted` asks for "1 half-done worktree". Unknown words read as "kind · verdict". */
function gardeningLabel(severity: string, kind: string, verdict: string, count: number, counted = count !== 1): string {
  const words = `${kind.replace(/-/g, " ")} · ${verdict.replace(/-/g, " ")}`;
  const [one, many] = gardeningLabels[`${severity}:${kind}:${verdict}`] ?? gardeningLabels[`${kind}:${verdict}`] ?? [words, words];
  if (counted) return `${count} ${count === 1 ? one : many}`;
  return one.charAt(0).toUpperCase() + one.slice(1);
}
const recommendationLabels: Record<ReviewRecommendation, string> = { resume: "Resume", finish: "Finish", salvage: "Salvage", discard: "Discard", reclaim: "Reclaim", keep: "Keep", decide: "Decide", investigate: "Investigate" };
const recommendationTones: Record<ReviewRecommendation, DashboardRow["tone"]> = { resume: "active", finish: "active", salvage: "attention", decide: "attention", investigate: "attention", discard: "neutral", reclaim: "neutral", keep: "success" };
function byteSize(bytes: number): string {
  return bytes >= 1024 ** 3 ? `${gigabytes(bytes)} GB` : `${Math.max(1, Math.round(bytes / 1024 ** 2))} MB`;
}
/** The finding's own words without the machine/project prefix the metadata already shows. */
function gardeningSubject(finding: GardeningFinding): string {
  let title = finding.title;
  for (const prefix of [finding.machine, finding.projectName]) if (prefix && title.startsWith(`${prefix} · `)) title = title.slice(prefix.length + 3);
  return title;
}
const distinct = <T>(values: Array<T | null>) => [...new Set(values.filter((value): value is T => value !== null))];
const metaLine = (parts: Array<string | null>) => parts.filter(Boolean).join(" · ") || null;
/** One finding: its own words, explanation (bot summary, newline, reason; else the scan's facts), recommendation and place. */
function gardeningFindingRow(id: string, parentId: string, finding: GardeningFinding, place: Array<string | null>): DashboardRow {
  const { review } = finding;
  const target: DashboardRow["target"] = finding.threadId ? { kind: "thread", id: finding.threadId } : finding.projectId ? { kind: "project", id: finding.projectId } : null;
  const detail = review ? [review.summary, review.reason].filter(Boolean).join("\n") : finding.detail;
  return { ...row(id, gardeningSubject(finding), detail, target, review ? recommendationLabels[review.recommendation] : null, review ? recommendationTones[review.recommendation] : "attention"),
    context: metaLine([...place, finding.ageDays === null ? null : `${Math.round(finding.ageDays)} d old`, finding.bytes ? byteSize(finding.bytes) : null]), observedAt: null, parentId };
}
const deltaLabels: Record<NonNullable<NewFinding["delta"]>, string> = { new: "New", "came-back": "Came back", changed: "Changed" };
/**
 * One row per gardener report, and under it only what waits on the operator (`gardenerQueue`): its proposed batches awaiting
 * `approve B-…`, then its attention findings new or materially changed since the operator last saw them, near-identical ones
 * (same kind, verdict, machine and recommendation) gathered under a counted group row. Report-only, decided,
 * batch-held and already-seen findings are only counted as quiet; the gardener's own chat keeps them. Row encoding the
 * card renders:
 * - gardener `gardener:<profile>`: measurements `gardeningCounts` (to approve, need you, quiet), detail = the bot's
 *   overall review, context = warnings, target = the gardener bot's chat when Hermes Chats knows it. Unreadable: status
 *   "Unavailable", detail = the error, no measurements.
 * - batch `<gardener>:batch:<batch id>`: title = the batch id, detail = what it changes, status "Approve", context =
 *   when proposed and when it expires, target = the gardener's chat.
 * - finding `<gardener>:finding:<finding id>`: title = its own words, detail = review summary, then a newline and the
 *   reason (unreviewed: the scan's facts), status = recommendation only when reviewed, context = New/Changed/Came back,
 *   place, age, size; target = its thread, else its project. Parent = the gardener, or its group.
 * - group `<gardener>:group:<key>` (two or more findings): counted title, shared recommendation and machine, the
 *   members' projects, oldest age and total size; no detail or target of its own — each member carries its own.
 */
const gardening: CardComposer = input => {
  const source = "Gardener bots · ~/.hermes/profiles/*/gardening/report.json and ledger.jsonl";
  const readings = input.gardening ?? [];
  if (!readings.length) return { id: "gardening", state: "unavailable", source, observedAt: null, reviewedAt: null, message: input.gardening === null ? "Gardener reports not read yet." : "No gardener reports yet. The project-gardener and machine-gardener bots write them on their nightly routine.", rows: [], series: null };
  if (readings.every(reading => !reading.report)) return { id: "gardening", state: "unavailable", source, observedAt: null, reviewedAt: null, message: `No gardener report could be read.\n${readings.map(reading => `${reading.profile}: ${reading.error}`).join(" · ")}`, rows: [], series: null };
  const nowMs = Date.parse(input.now);
  const rows: DashboardRow[] = [];
  const reviewTimes: string[] = [];
  for (const reading of readings) {
    const id = `gardener:${reading.profile}`;
    if (!reading.report) { rows.push({ ...row(id, reading.profile, reading.error, null, "Unavailable", "attention"), context: null, observedAt: null }); continue; }
    const { report } = reading;
    const queue = gardenerQueue(report.findings, reading.ledger ?? null, reading.seenMarker ?? null, nowMs);
    const chat: DashboardRow["target"] = reading.chatThreadId ? { kind: "thread", id: reading.chatThreadId } : null;
    if (report.review?.reviewedAt) reviewTimes.push(report.review.reviewedAt);
    const unreachable = report.hosts.filter(host => host.status !== "ok").map(host => `${host.name} ${host.status}`);
    const stale = nowMs - Date.parse(report.generatedAt) > GARDENING_STALE_MS ? `Stale: last report ${humanTime(report.generatedAt, nowMs)}` : null;
    const ledgerProblem = reading.ledger?.error ? `${reading.ledger.error} — showing every undecided attention finding` : null;
    const waiting = queue.openBatches.length + queue.needsYou.length;
    const measurements = [{ label: gardeningCounts.batches, value: String(queue.openBatches.length), fraction: null }, { label: gardeningCounts.attention, value: String(queue.needsYou.length), fraction: null }, { label: gardeningCounts.quiet, value: String(queue.quiet), fraction: null }];
    rows.push({ ...row(id, gardenerTitle(report.gardener), report.review?.summary ?? null, chat, null, waiting > 0 ? "attention" : "neutral"), measurements, context: metaLine([stale, ...unreachable, ledgerProblem]), observedAt: report.generatedAt });
    for (const batch of queue.openBatches) {
      const kinds = new Map<string, OpenBatch["items"]>();
      for (const item of batch.items) { const key = `${item.kind}|${item.verdict}|${item.action}`; kinds.set(key, [...kinds.get(key) ?? [], item]); }
      const changes = [...kinds.values()].sort((a, b) => b.length - a.length).map(items => items[0]!.kind && items[0]!.verdict ? gardeningLabel("", items[0]!.kind, items[0]!.verdict, items.length, true) : `${items.length} × ${items[0]!.action ?? "change"}`);
      const context = metaLine([`Proposed ${humanTime(batch.proposedAt, nowMs)}`, batch.expiresAt ? `expires ${humanTime(batch.expiresAt, nowMs)}` : null]);
      rows.push({ ...row(`${id}:batch:${batch.id}`, batch.id, changes.join(", ") || null, chat, "Approve", "attention"), context, observedAt: batch.proposedAt, parentId: id });
    }
    const groups = new Map<string, NewFinding[]>();
    for (const entry of queue.needsYou) {
      const { finding } = entry;
      if (finding.review?.reviewedAt) reviewTimes.push(finding.review.reviewedAt);
      const key = [finding.kind, finding.verdict, finding.machine ?? "", finding.review?.recommendation ?? ""].join("|");
      groups.set(key, [...groups.get(key) ?? [], entry]);
    }
    for (const [key, members] of groups) {
      const first = members[0]!.finding;
      if (members.length === 1) {
        rows.push(gardeningFindingRow(`${id}:finding:${first.id}`, id, first, [members[0]!.delta && deltaLabels[members[0]!.delta], gardeningLabel(first.severity, first.kind, first.verdict, 1), first.machine, first.projectName]));
        continue;
      }
      const groupId = `${id}:group:${key}`;
      const names = distinct(members.map(member => member.finding.projectName));
      const ages = members.map(member => member.finding.ageDays).filter((age): age is number => age !== null);
      const bytes = members.reduce((sum, member) => sum + (member.finding.bytes ?? 0), 0);
      const context = metaLine([first.machine, names.length > 2 ? `${names.length} projects` : names.join(", ") || null, ages.length ? `oldest ${Math.round(Math.max(...ages))} d` : null, bytes > 0 ? byteSize(bytes) : null]);
      // The key includes the recommendation, so every member shares the first one's (or none).
      const recommendation = first.review?.recommendation;
      rows.push({ ...row(groupId, gardeningLabel(first.severity, first.kind, first.verdict, members.length), null, null, recommendation ? recommendationLabels[recommendation] : null, recommendation ? recommendationTones[recommendation] : "attention"), context, observedAt: null, parentId: id });
      for (const { finding, delta } of members) rows.push(gardeningFindingRow(`${id}:finding:${finding.id}`, groupId, finding, [delta && deltaLabels[delta], finding.projectName]));
    }
  }
  const observedAt = readings.map(reading => reading.report?.generatedAt).filter((value): value is string => !!value).sort().at(-1) ?? null;
  return { id: "gardening", state: "ready", source, observedAt, reviewedAt: reviewTimes.sort().at(-1) ?? null, message: null, rows, series: null };
};

const newProjects: CardComposer = input => {
  const page = input.selectedBotId ? input.projectOnboarding ?? null : null;
  const projects = page?.projects.filter(project => project.state !== "walked" && project.state !== "skipped") ?? [];
  return {
    id: "newProjects", state: page ? projects.length ? "ready" : "empty" : "unavailable",
    source: "Headquarters project onboarding · selected assistant", observedAt: page?.observedAt ?? null, reviewedAt: null,
    message: page ? projects.length ? null : "No projects waiting for onboarding." : input.selectedBotId ? "Project onboarding is unavailable. Refresh to try again." : "Choose a Headquarters bot in plugin settings to review new projects.",
    rows: [], series: null, projectOnboarding: page,
  };
};

const cardComposers: Record<WidgetId, CardComposer> = { attention, commits, slaps, working, activity, milestones, boundaries, machines, projects, newProjects, usage: usageCard, costs, scheduled, memory, briefing, pulls, roster, deliveries, gardening, forwarded: input => forwardedCard(input.forwarding, input.now) };
export function composeCard(id: WidgetId, input: DashboardComposition): DashboardCard {
  if ((id === "slaps" || id === "costs") && !input.nudgerAvailable) return { id, state: "unavailable", source: "Optional Nudger integration", observedAt: null, reviewedAt: null, message: "Nudger is not available. Install or enable it to see this card.", rows: [], series: null };
  return cardComposers[id](input);
}
/** Everything above the cards: the bot and its onboarding, the picture, and the recovery summary. */
export function composeHeader(input: DashboardComposition): DashboardHeader {
  const { recovery } = input;
  const agents = input.telemetry.inventory.data?.agents ?? [];
  return { bots: input.bots.map(({ id, name, kind, threadId, homePath, hostId }) => ({ id, name, kind: kind ?? "hermes-profile", threadId, homePath, hostName: agents.find(agent => agent.threadId === threadId)?.hostName ?? hostId, runtimeStatus: agents.find(agent => agent.threadId === threadId)?.displayStatus ?? null, onboarding: input.botOnboardingStatuses.get(id) ?? null })), selectedBotId: input.selectedBotId, panorama: input.panorama, nudgerAvailable: input.nudgerAvailable ?? false, connectionError: input.connectionError ?? null, recovery: { enabled: recovery.enabled, observing: recovery.observing, classifying: recovery.classifying, paused: recovery.paused, watchedCount: recovery.watchedCount, gates: recovery.gates, detectorId: recovery.detectorId } };
}
export function composeDashboard(input: DashboardComposition): DashboardSnapshot {
  return { ...composeHeader(input), cards: widgetIds.map(id => composeCard(id, input)) };
}
