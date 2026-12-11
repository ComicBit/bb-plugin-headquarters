import type { BbPluginApi, ExperimentalPluginRpcHandlerContext } from "@get-bb/plugin-sdk";
import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { createDashboardStream } from "./dashboard-stream.js";
import type { DashboardVersions } from "./dashboard-contract.js";
import { attentionCandidates, type DashboardComposition } from "./dashboard.js";
import { createAttentionStateStore } from "./attention-state.js";
import { createBotRuntime, hermesAgentProviderId, type OrchestratorBotRuntime } from "./bots.js";
import { createChat, watchChat } from "./chat.js";
import type { BotOnboardingStatus, BotProfile, ThreadEventRow } from "./bot-contract.js";
import { createConversationRuntime, legacyRegistryKey, readHeadquartersControlThreadIds, type ConversationRuntime } from "./conversation-runtime.js";
import { conversationRpcContract } from "./conversation-contract.js";
import { createNudgerClient } from "./nudger-client.js";
import { createHermesChatsClient } from "./hermes-chats-client.js";
import type { NudgerBlocker, NudgerStatus } from "bb-plugin-nudger/contract";
import { createHeadquartersIntegration, headquartersIntegrationContract } from "./headquarters-integration.js";
import { z } from "zod";
import { createGhTransport } from "./github.js";
import { createKnowledgeService } from "./knowledge.js";
import type { KnowledgeService, KnowledgeSnapshot } from "./knowledge-contract.js";
import { createOperatorConfirmation } from "./confirmation.js";
import { COST_POLICY, createTelemetryService } from "./telemetry.js";
import { telemetryRpcContract, type Observation } from "./telemetry-contract.js";
import type { GitHubTelemetry } from "./telemetry.js";
import type { TelemetrySnapshot } from "./telemetry-contract.js";
import { createPanoramaStore } from "./panorama.js";
import { createPoolUsage, type PoolUsage } from "./pool-usage.js";
import { createSourceSchedule } from "./source-schedule.js";
import { readGardeningReports, withGardenerChats, type GardeningReading } from "./gardening-contract.js";
import { markGardenerSeen, readGardeningSeen } from "./gardening-ledger.js";
import { projectOnboardingRpcContract, rpcContract } from "./rpc-contract.js";
import { createMainTools, registerMainTools } from "./tools.js";
import { createRepoRemotes } from "./repo-remotes.js";
import { hostContract } from "./host-contract.js";
import { createBlockerRoutingService, readActiveBlockers, type BlockerRoutingService } from "./blocker-routing.js";
import { createForwardedStopStore } from "./forwarded-stops.js";
import { createCaseRouting } from "./case-routing.js";
import { createCofounder, type CofounderRuntime } from "./cofounder.js";
import { replySchema } from "./cofounder-contract.js";
import { cofounderRpcContract } from "./cofounder-rpc.js";
import { alignmentKeySchema, alignmentTriggerSchema } from "./alignment-routing.js";
import { createProjectFileReader } from "./project-file-read.js";
import { createProjectDescriptions } from "./project-descriptions.js";

interface Runtime { bots: ConversationRuntime; knowledge: KnowledgeService; blockers: BlockerRoutingService; cofounder: CofounderRuntime }
/** Timed dashboard sources keep refreshing this long after the last dashboard sync; an open dashboard syncs at least every two minutes. */
const DASHBOARD_IDLE_MS = 5 * 60_000;
/** GitHub work (issues/PRs Hermes reads through its tools) is re-synced this often while a dashboard is open, and when Hermes starts working on older data. */
const WORK_SYNC_MS = 180_000;
/** Placeholder for telemetry no source has reported yet; no card is composed from it. */
const notRead: Observation<never> = { data: null, freshness: { source: "not-read", status: "unavailable", attemptedAt: new Date(0).toISOString(), lastSuccessfulAt: null, reason: "Not read yet" } };
/** The packaged lighthouse, inside the plugin package, shown while no picture is uploaded. */
const DEFAULT_PANORAMA = ["dashboard-assets", "generated.jpg"] as const;
export default function plugin(bb: BbPluginApi) {
  const lifetime = new AbortController();
  const sourceSignal = lifetime.signal;
  const owners = new Set<BlockerRoutingService>();
  const caseSettlements = new Set<Promise<void>>();
  const onboardingSettlements = new Set<Promise<void>>();
  let ownerDisposal = Promise.resolve();
  sourceSignal.addEventListener("abort", () => {
    admissionBots = null;
    ownerDisposal = Promise.all([...owners].map(owner => owner.dispose()).concat(cases.dispose())).then(() => undefined);
    void ownerDisposal.catch(() => undefined);
  }, { once: true });
  async function finishShutdown() {
    await Promise.allSettled([starting, schedule.drain(), forwardingArmWrites, ...onboardingSettlements, ...caseSettlements]);
    await runtime?.cofounder.drain();
    await ownerDisposal;
    await nudger.dispose();
  }
  bb.onDispose(async () => { lifetime.abort(); await finishShutdown(); });
  const managerIds = z.string().max(4096).refine(value => value.split(/\s+/).every(id => id === "" || /^thr_[A-Za-z0-9_-]{1,124}$/.test(id)), "Use whitespace-separated BB thread IDs.");
  const integrationIds = z.string().max(2048).refine(value => value.split(/\s+/).every(id => id === "" || /^[a-z0-9][a-z0-9-]{0,127}$/.test(id)), "Use whitespace-separated BB plugin IDs.");
  const asSet = (value: string) => new Set(value.split(/\s+/).filter(Boolean));
  const settings = bb.settings.define({
    forwardNeedsYouToOrchestrator: { type: "boolean", label: "Forward agent needs you to Headquarters", description: "Send new or changed questions, permissions, failures and blockers to the selected conversation. Off keeps them on the dashboard only. Applies immediately; does not authorize project work.", default: false },
    forwardNeedsYouWaitMinutes: { type: "number", label: "Forwarding wait (minutes)", description: "Wait after a source thread stops before forwarding its obstacle. A reply or new turn cancels that stop's pending forward. Dashboard attention remains immediate.", experimental_schema: z.number().finite().nonnegative(), default: 15 },
    forwardingExcludedManagerThreadIds: { type: "string", experimental_multiline: true, label: "Excluded manager threads", description: "These BB thread IDs and their descendants report elsewhere. Headquarters leaves them out of attention and forwarding.", experimental_schema: managerIds, default: "" },
    trustedIntegrationPluginIds: { type: "string", experimental_multiline: true, label: "Trusted integration plugins", description: "These BB plugin IDs may report watcher signals, read forwarded stops, and manage scheduled alignment reviews. Leave blank for native frontend and CLI access only.", experimental_schema: integrationIds, default: "" },
    cofounderBotKey: { type: "string", label: "Signed review bridge bot", description: "Exact Hermes Chats bot key. Leave blank to disable the signed bridge. This does not enable replies to source agents.", experimental_schema: z.string().max(256).refine(value => value === value.trim()), default: "" },
  });
  const github = createGhTransport({ signal: sourceSignal });
  const registeredThreadIds = new Set<string>();
  const panoramas = createPanoramaStore(bb);
  let runtime: Runtime | null = null;
  let runtimeReady = false;
  let starting: Promise<Runtime> | null = null;
  let admissionBots: ConversationRuntime | null = null;
  /** Undefined until the first settings read; a live change during startup must not be overwritten by that read. */
  let needsYouForwarding: boolean | undefined;
  let forwardingWaitMinutes: number | undefined;
  let excludedManagerThreads: ReadonlySet<string> | undefined;
  let cofounderBotKey: string | undefined;
  let legacyBots: OrchestratorBotRuntime | null = null;
  let forwardingArmed = false;
  let nudgerBaseline: { selectionRevision: number; admitted: Map<string, { revision: number; report: string }> } | null = null;
  let forwardingArmWrites = Promise.resolve();
  let persistedArmRevision: number | null = null;
  async function setForwardingArmed(armed: boolean): Promise<void> {
    const revision = admissionBots?.revision();
    const changed = forwardingArmed !== armed;
    forwardingArmed = armed;
    if (revision === undefined || !changed && persistedArmRevision === revision) return;
    const saved = { selectionRevision: revision, armed };
    persistedArmRevision = revision;
    forwardingArmWrites = forwardingArmWrites.catch(() => undefined).then(() => bb.storage.kv.set("forwarding/admission-v1", saved));
    try { await forwardingArmWrites; } catch (cause) { if (persistedArmRevision === revision) persistedArmRevision = null; throw cause; }
  }
  const nudger = createNudgerClient({ bb, signal: sourceSignal, onChange: () => recoverySource.request(0) });
  const hermesChats = createHermesChatsClient({ bb, signal: sourceSignal });
  const cases = createCaseRouting({
    bb, hermesChats, signal: sourceSignal,
    async selection() {
      const state = await admissionBots?.state();
      return state?.valid && state.selected?.kind === "bot" ? { botKey: state.selected.botKey, hostId: state.selected.hostId, revision: state.revision } : null;
    },
    canSend: input => runtime?.blockers.canForward(input.sourceThreadId, input.stopId, input.deliveryId) ?? Promise.resolve(false),
    onChange() { if (!sourceSignal.aborted) { botsSource.request(0); recoverySource.request(0); } },
  });
  // Clients refetch on each publication, so these announcements coalesce to at most one per second (trailing).
  function coalesced(publish: () => void): () => void {
    let timer: NodeJS.Timeout | undefined;
    let lastAt = 0;
    sourceSignal.addEventListener("abort", () => { clearTimeout(timer); timer = undefined; }, { once: true });
    return () => {
      if (sourceSignal.aborted || timer) return;
      timer = setTimeout(() => {
        timer = undefined;
        lastAt = Date.now();
        if (!sourceSignal.aborted) publish();
      }, Math.max(0, 1_000 - (Date.now() - lastAt)));
      timer.unref?.();
    };
  }
  // Headquarters contributes tools only to the explicitly selected native conversation. Every other provider and conversation stays untouched.
  bb.experimental_hooks.on("message.dispatch", async context => {
    if (sourceSignal.aborted) return context.experimental_submission?.pluginId === bb.pluginId || context.origin === "plugin" && context.originPluginId === bb.pluginId || admissionBots?.isRegistered(context.thread.id) ? { action: "reject", message: "Headquarters has stopped." } : { action: "proceed" };
    const current = await startRuntime();
    const replyAdmission = await current.cofounder.admitDispatch(context);
    if (replyAdmission) return replyAdmission;
    const onboarding = z.object({ kind: z.literal("operating-contract-onboarding") }).safeParse(context.experimental_submission?.data);
    const initialLegacySpawn = legacyBots !== null && context.requestedExecution.providerId === hermesAgentProviderId && context.experimental_submission === null && context.thread.originPluginId === bb.pluginId && !(await current.bots.controlThreadIds()).includes(context.thread.id);
    if (legacyBots && context.requestedExecution.providerId === hermesAgentProviderId && (context.experimental_submission?.pluginId === bb.pluginId && onboarding.success || initialLegacySpawn)) return legacyBots.admitDispatch(context);
    if (context.originPluginId === bb.pluginId && !current.bots.isRegistered(context.thread.id)) return { action: "reject", message: "Headquarters source messages require a live, single-use reply reservation; queued retries are forbidden." };
    const decision = await current.bots.admitDispatch(context);
    if (decision.action === "proceed" && current.bots.isRegistered(context.thread.id) && context.initiator === "user" && context.origin !== "plugin" && context.senderThreadId === null && context.experimental_submission === null) await setForwardingArmed(true);
    return decision;
  });
  const isOrchestratorThread = (threadId: string) => admissionBots?.isRegistered(threadId) ?? false;
  bb.providers.experimental_contributeEnv(hermesAgentProviderId, async context => {
    if (sourceSignal.aborted) return [];
    try { const original = legacyBots ?? await getLegacyBots(); return original ? await original.hermesEnvironment(context) : []; }
    catch (cause) { if (!sourceSignal.aborted) bb.log.warn(`Headquarters HERMES_HOME withheld for ${context.threadId}: ${cause instanceof Error ? cause.message : String(cause)}`); return []; }
  });
  let configurationError: string | null = null;
  /** The latest admitted profiles; dashboard reads never wait for a host discovery. */
  let knownBots: BotProfile[] = [];
  const botOnboardingStatuses = new Map<string, BotOnboardingStatus>();
  let selectedBotId: string | null = null;
  let botsReported = false;
  /** Repositories in confirmed source scopes; null until the knowledge read has established them. */
  let confirmedRepositories: string[] | null = null;
  let poolUsage: PoolUsage | null = null;
  let budgetRead = false;
  const telemetry = createTelemetryService(bb, { github, repositories: () => confirmedRepositories ?? [], controlThreadIds: () => [...registeredThreadIds], signal: sourceSignal });
  const unconfiguredRecovery: NudgerStatus = { enabled: false, observing: false, classifying: false, paused: false, detectorId: null, gates: [], startedAt: null, lastObservedAt: null, threads: [], projects: [], watchedCount: 0, error: null };
  const panoramaUrl = `/api/v1/plugins/${encodeURIComponent(bb.pluginId)}/http/panorama`;
  // An announcement lists only the cards (and header) whose content changed, with their new versions; clients that
  // already hold those versions ignore it. Changes within a second share one announcement.
  let pendingChange: DashboardVersions = { cards: {}, header: null };
  const announce = coalesced(() => {
    const change = pendingChange;
    pendingChange = { cards: {}, header: null };
    bb.realtime.publish("dashboard-changed", change);
  });
  const initial: DashboardComposition = { now: new Date().toISOString(), bots: [], botOnboardingStatuses, selectedBotId: null, knowledge: null, knowledgeError: null,
    telemetry: { repositories: [], inventory: notRead, machines: notRead, pushedCommits: notRead, gitActivity: notRead, milestones: notRead, scheduledWork: notRead, budgetUsage: notRead, recentDeliveries: notRead, costPolicy: COST_POLICY },
    recovery: unconfiguredRecovery, records: [], jevUsage: null, nudgerAvailable: false, nudgerBlockers: [], connectionError: null, panorama: { url: null, error: null, custom: false }, poolUsage: null, gardening: null };
  const stream = createDashboardStream({ initial, onChange(change) {
    Object.assign(pendingChange.cards, change.cards);
    pendingChange.header = change.header ?? pendingChange.header;
    announce();
  } });
  // Each source refreshes on its own trigger or cadence and recomposes only the cards that read it. Dashboard-only
  // sources pause once no dashboard has synced for a while and resume on the next sync.
  const schedule = createSourceSchedule({ signal: sourceSignal, idleAfterMs: DASHBOARD_IDLE_MS,
    onError(name, cause) { bb.log.warn(`Headquarters ${name} refresh failed: ${cause instanceof Error ? cause.message : String(cause)}`); },
    onSlow(name, elapsedMs) { bb.log.warn(`Slow Headquarters ${name} refresh: ${elapsedMs}ms`); } });
  /** False while the runtime's first start is pending (starting it if needed); its settlement re-requests the runtime's sources. */
  function runtimeSettled(): boolean {
    if (runtime || configurationError !== null) return true;
    void startRuntime().catch(() => undefined);
    return false;
  }
  /** Reports the bots and their onboarding; the first report, or a different selected bot, re-reads knowledge. */
  function reportBots() {
    const selected = knownBots[0]?.id ?? null;
    const reselect = !botsReported || selected !== selectedBotId;
    selectedBotId = selected; botsReported = true;
    stream.update(["bots"], { bots: knownBots, botOnboardingStatuses, selectedBotId: selected });
    if (reselect) knowledgeSource.request(0);
  }
  const botsSource = schedule.source("bots", { everyMs: 120_000, async run() {
    if (!runtimeSettled()) return;
    const current = runtime;
    if (current) {
      const revision = current.bots.revision();
      const statuses = new Map<string, BotOnboardingStatus>();
      const bots = await current.bots.list();
      sourceSignal.throwIfAborted();
      const controlIds = await current.bots.controlThreadIds();
      for (const bot of bots) {
        if (bot.kind !== "native" && legacyBots?.isRegistered(bot.threadId)) {
          try {
            await legacyBots.finishOnboarding(bot.threadId);
            sourceSignal.throwIfAborted();
            statuses.set(bot.id, await legacyBots.onboardingStatus(bot.id));
          } catch (cause) {
            sourceSignal.throwIfAborted();
            statuses.delete(bot.id);
            bb.log.warn(`Headquarters onboarding status unavailable: ${cause instanceof Error ? cause.message : String(cause)}`);
          }
        } else {
          // A selected Hermes Chats bot reports its onboarding like the original profile; its tools move it along.
          const status = current.bots.botOnboardingStatus();
          if (status) statuses.set(bot.id, status);
        }
      }
      const selection = await current.bots.state();
      if (revision !== current.bots.revision()) { botsSource.request(0); return; }
      registeredThreadIds.clear();
      for (const id of controlIds) registeredThreadIds.add(id);
      botOnboardingStatuses.clear();
      for (const [id, status] of statuses) botOnboardingStatuses.set(id, status);
      configurationError = selection.error;
      stream.update(["bots"], { connectionError: configurationError });
      knownBots = bots;
    }
    reportBots();
  } });
  const knowledgeSource = schedule.source("knowledge", { everyMs: 120_000, async run() {
    // The selected bot decides whose knowledge the cards show; its first report requests this read again.
    if (!botsReported) return;
    const current = runtime;
    const revision = current?.bots.revision();
    let knowledge: KnowledgeSnapshot | null = null;
    let knowledgeError: string | null = null;
    let complete = current !== null;
    const repositories = new Set<string>();
    if (current) for (const bot of knownBots) {
      try {
        const snapshot = await current.knowledge.snapshot(bot.id);
        sourceSignal.throwIfAborted();
        if (bot.id === selectedBotId) knowledge = snapshot;
        for (const mapping of snapshot.mappings) {
          for (const scope of mapping.scopes) if (scope.kind === "repository") repositories.add(scope.repository);
          for (const item of mapping.include) if (item.startsWith("https://github.com/")) repositories.add(new URL(item).pathname.split("/").slice(1, 3).join("/").toLowerCase());
        }
        for (const work of snapshot.work) if (work.projectIds.length > 0 && work.item.repository) repositories.add(work.item.repository);
      } catch (cause) {
        sourceSignal.throwIfAborted();
        complete = false;
        if (bot.id === selectedBotId) knowledgeError = cause instanceof Error ? cause.message : String(cause);
      }
    }
    if (revision !== runtime?.bots.revision()) { knowledgeSource.request(0); return; }
    // A failed read keeps the scopes already known, so GitHub facts are not dropped and re-read over a transient error.
    const sorted = [...repositories].sort();
    if ((complete || confirmedRepositories === null) && sorted.join("\n") !== confirmedRepositories?.join("\n")) {
      confirmedRepositories = sorted;
      githubSource.request(0);
    }
    stream.update(["knowledge"], { knowledge, knowledgeError: knowledgeError ?? configurationError });
  } });
  let workSyncedAt = -Infinity;
  let workSyncError: string | null = null;
  const knowledgeSyncSource = schedule.source("GitHub work sync", { everyMs: WORK_SYNC_MS, async run() {
    const current = runtime;
    if (!current) return;
    const revision = current.bots.revision();
    try {
      for (const bot of knownBots) { await current.knowledge.sync(bot.id); sourceSignal.throwIfAborted(); }
      if (revision !== current.bots.revision()) return;
      workSyncedAt = Date.now();
      workSyncError = null;
    } catch (cause) {
      sourceSignal.throwIfAborted();
      if (revision !== current.bots.revision()) return;
      workSyncError = cause instanceof Error ? cause.message : String(cause);
      throw cause;
    } finally { knowledgeSource.request(0); }
  } });
  // The selected native conversation refreshes scoped GitHub work through its tools, even with the dashboard closed.
  bb.events.on("thread.active", ({ thread }) => {
    if (isOrchestratorThread(thread.id) && Date.now() - workSyncedAt > WORK_SYNC_MS) void knowledgeSyncSource.refresh().catch(cause => { if (!sourceSignal.aborted) bb.log.warn(`GitHub work sync for Headquarters failed: ${String(cause)}`); });
  });
  let liveGitHub: GitHubTelemetry | null = null;
  let liveInventory: TelemetrySnapshot["inventory"] | null = null;
  const githubSource = schedule.source("GitHub telemetry", { everyMs: 180_000, async run() {
    // The knowledge read requests this once the confirmed scopes are known.
    if (confirmedRepositories === null) return;
    const revision = runtime?.bots.revision();
    const scopes = confirmedRepositories.join("\n");
    const reading = await telemetry.github();
    if (revision !== runtime?.bots.revision() || scopes !== confirmedRepositories?.join("\n")) { githubSource.request(0); return; }
    liveGitHub = reading;
    const { repositories, pushedCommits, gitActivity, milestones, recentDeliveries } = liveGitHub;
    stream.update(["github"], { telemetry: { repositories, pushedCommits, gitActivity, milestones, recentDeliveries } });
  } });
  const inventorySource = schedule.source("inventory", { everyMs: 120_000, async run() {
    const revision = runtime?.bots.revision();
    const reading = await telemetry.inventory();
    if (revision !== runtime?.bots.revision()) { inventorySource.request(0); return; }
    liveInventory = reading;
    stream.update(["inventory"], { telemetry: { inventory: liveInventory } });
  } });
  const machinesSource = schedule.source("machines", { everyMs: 30_000, async run() {
    stream.update(["machines"], { telemetry: { machines: await telemetry.machines() } });
  } });
  // The usage card sums the Account Pooler's accounts (its own cadence; it signals only real changes) beside each host's provider usage.
  const pool = createPoolUsage({ bb, signal: sourceSignal, active: () => schedule.active() });
  const usageSource = schedule.source("usage", { everyMs: 60_000, async run() {
    const budgetUsage = await telemetry.budgetUsage();
    poolUsage = await pool.read();
    sourceSignal.throwIfAborted();
    budgetRead = true;
    stream.update(["usage"], { telemetry: { budgetUsage }, poolUsage });
  } });
  pool.subscribe(() => void pool.read().then(reading => {
    poolUsage = reading;
    if (budgetRead && !sourceSignal.aborted) stream.update(["usage"], { poolUsage });
  }));
  const scheduledSource = schedule.source("scheduled work", { everyMs: 60_000, async run() {
    stream.update(["scheduled"], { telemetry: { scheduledWork: await telemetry.scheduledWork() } });
  } });
  // Nudger is optional enrichment. Its validated public snapshot never starts a detector or sends a nudge here.
  const reconciledRecords = new Set<string>();
  const recoverySource = schedule.source("Nudger", { everyMs: 30_000, always: true, async run() {
    const requestedRevision = runtime?.bots.revision() ?? null;
    const reading = await nudger.read();
    sourceSignal.throwIfAborted();
    const snapshot = reading.snapshot;
    if (!snapshot) {
      stream.update(["recovery"], { nudgerAvailable: false, nudgerBlockers: [], recovery: unconfiguredRecovery, records: [], jevUsage: null });
      if (runtime) await runtime.blockers.clearRecoveredBlockersExcept([]);
      return;
    }
    const current = await startRuntime();
    const selectionRevision = current.bots.revision();
    // Terminal facts are applied before active blockers, and only against current public native history.
    for (const record of snapshot.records) {
      const key = `${record.id}:${record.action}`;
      if (reconciledRecords.has(key)) continue;
      await current.blockers.reportRecoveryRecord(record);
      reconciledRecords.add(key);
    }
    const admitted: NudgerBlocker[] = [];
    for (const blocker of snapshot.blockers) {
      if (snapshot.records.some(record => record.threadId === blocker.threadId && record.observedAt >= blocker.observedAt && record.action !== "reported" && record.action !== "error" && (record.runId !== blocker.runId || record.action === "finished" && record.classification === "finished"))) continue;
      if (await current.blockers.reportRecoveredBlocker(blocker)) admitted.push(blocker);
    }
    await current.blockers.clearRecoveredBlockersExcept(admitted.map(blocker => blocker.threadId));
    if (selectionRevision === current.bots.revision() && (requestedRevision === null || requestedRevision === selectionRevision)) {
      const facts = admitted.map(blocker => ({
        identity: JSON.stringify([blocker.threadId, blocker.runId, blocker.messageId]),
        revision: blocker.messageRevision,
        report: JSON.stringify([blocker.kind, blocker.finalAssistantMessage]),
      }));
      if (!nudgerBaseline || nudgerBaseline.selectionRevision !== selectionRevision) {
        // The first admitted snapshot for startup or replacement is historical, not a send trigger.
        nudgerBaseline = { selectionRevision, admitted: new Map(facts.map(fact => [fact.identity, { revision: fact.revision, report: fact.report }])) };
      } else {
        // Sequence-only metadata revisions do not change the obstacle reported to the operator.
        const baseline = nudgerBaseline.admitted;
        const changed = facts.some(fact => baseline.get(fact.identity)?.report !== fact.report);
        for (const fact of facts) baseline.set(fact.identity, { revision: fact.revision, report: fact.report });
        if (changed && needsYouForwarding === true) {
          await setForwardingArmed(true);
          await current.blockers.refresh();
        }
      }
    }
    stream.update(["recovery"], { nudgerAvailable: reading.available, nudgerBlockers: admitted, recovery: snapshot.status, records: snapshot.records, jevUsage: snapshot.jevUsage });
  } });
  const panoramaSource = schedule.source("panorama", { everyMs: null, async run() {
    const current = await currentPanorama();
    sourceSignal.throwIfAborted();
    stream.update(["panorama"], { panorama: current
      ? { url: `${panoramaUrl}?v=${current.version}`, error: null, custom: current.path === null }
      : { url: null, error: "The dashboard picture is unavailable. Choose one in Customize.", custom: false } });
  } });
  // Gardener bots rewrite their reports nightly; a minute's cadence picks up a manual run soon enough. Each bot's chat
  // comes from Hermes Chats' cached state, read-only and failure-isolated. The readings the card last showed are kept
  // for `gardening_seen`, so a click marks exactly what was on screen.
  let gardeningShown: GardeningReading[] = [];
  const gardeningSource = schedule.source("gardening", { everyMs: 60_000, async run() {
    const markers = await readGardeningSeen(bb.storage.kv);
    const readings = (await readGardeningReports()).map(reading => ({ ...reading, seenMarker: markers[reading.profile] ?? null }));
    const gardening = await withGardenerChats(bb, readings, sourceSignal);
    sourceSignal.throwIfAborted();
    gardeningShown = gardening;
    stream.update(["gardening"], { gardening });
  } });
  // Native blocker routing reconciles with inventory independently of any selected assistant or optional Nudger.
  const maintenanceSource = schedule.source("runtime", { everyMs: 120_000, always: true, async run() {
    const current = await startRuntime();
    await current.blockers.refresh();
  } });
  // Needs-your-attention native facts come straight from the routing outbox, so no selected assistant, readable
  // knowledge or started runtime is needed to show them. The operator's dismissals are read beside them.
  const attentionState = createAttentionStateStore(bb.storage.kv);
  const forwardedStops = createForwardedStopStore(bb.storage.kv);
  const forwardingSource = schedule.source("forwarding", { everyMs: 60_000, always: true, async run() {
    const history = await forwardedStops.snapshot();
    const pending = new Map<string, number>();
    for (const stop of history.stops) if (stop.outcome === "pending") pending.set(stop.sourceThreadId, Math.min(pending.get(stop.sourceThreadId) ?? Infinity, Date.parse(stop.forwardedAt)));
    for (const [threadId, earliest] of pending) {
      try {
        const thread = await bb.sdk.threads.get({ threadId });
        let beforeSeq: string | undefined;
        // Recover missed root-start events after reload using lifecycle metadata only, never transcripts.
        for (;;) {
          const page: ThreadEventRow[] = await bb.sdk.threads.events.list({ threadId, order: "desc", limit: "100", types: ["turn/started"], ...(beforeSeq ? { beforeSeq } : {}) });
          for (const event of page) if (event.type === "turn/started" && event.scope.kind === "turn" && !event.data.parentToolCallId && event.createdAt > earliest) await forwardedStops.settle(threadId, "unblocked", new Date(event.createdAt).toISOString());
          if (page.length < 100 || page.at(-1)!.createdAt <= earliest) break;
          beforeSeq = String(page.at(-1)!.seq);
        }
        const endedAt = thread.archivedAt ?? thread.deletedAt;
        if (endedAt !== null) await forwardedStops.settle(threadId, "closed", new Date(endedAt).toISOString());
      } catch (cause) {
        sourceSignal.throwIfAborted();
        bb.log.warn(`Forwarded-stop outcome deferred for ${threadId}: ${cause instanceof Error ? cause.message : String(cause)}`);
      }
    }
    sourceSignal.throwIfAborted();
    stream.update(["forwarding"], { forwarding: await forwardedStops.snapshot() });
  } });
  const blockersSource = schedule.source("native blockers", { everyMs: 120_000, async run() {
    const [nativeBlockers, attentionDismissals] = await Promise.all([readActiveBlockers(bb.storage.kv), attentionState.dismissals()]);
    sourceSignal.throwIfAborted();
    stream.update(["blockers"], { nativeBlockers, attentionDismissals });
    // Once the card is composed from every source it reads, dismissals of endings no longer current are resolved and pruned.
    const facts = stream.facts("attention");
    if (facts) await attentionState.reconcile(new Set(attentionCandidates(facts).flatMap(candidate => candidate.fingerprint === null ? [] : [candidate.fingerprint])));
  } });
  const projectOnboardingSource = schedule.source("project onboarding", { everyMs: 60_000, async run() {
    try {
      const current = await startRuntime();
      try { await current.bots.refreshProjectScopes(); }
      catch (cause) { bb.log.warn(`Project scope follow-up deferred: ${cause instanceof Error ? cause.message : String(cause)}`); }
      const projectOnboarding = await current.bots.projectOnboardingList(true);
      sourceSignal.throwIfAborted();
      stream.update(["projectOnboarding"], { projectOnboarding });
    } catch (cause) {
      if (!sourceSignal.aborted) stream.update(["projectOnboarding"], { projectOnboarding: null });
      if (!sourceSignal.aborted) bb.log.warn(`Project onboarding read unavailable: ${cause instanceof Error ? cause.message : String(cause)}`);
    }
  } });
  /** Re-reads every source (the explicit Refresh). GitHub syncs are requested rather than awaited: they can take minutes. */
  async function refreshAll() {
    if (!runtime) await startRuntime().catch(() => undefined);
    await botsSource.refresh();
    await Promise.all([knowledgeSource, blockersSource, forwardingSource, inventorySource, machinesSource, usageSource, scheduledSource, recoverySource, panoramaSource, gardeningSource, projectOnboardingSource].map(source => source.refresh()));
    knowledgeSyncSource.request(0);
    githubSource.request(0);
  }
  // Native inventory stays live without a selected conversation or optional Nudger. Lifecycle changes land within
  // half a second; streaming history (every second per running thread) refreshes it at most every two seconds.
  for (const event of ["thread.active", "thread.idle", "thread.failed", "thread.created", "thread.unarchived", "thread.archived", "thread.deleted", "experimental_thread.events", "interaction.pending"] as const) {
    bb.events.on(event, async () => {
      if (!sourceSignal.aborted && runtimeReady && needsYouForwarding === true && (event === "interaction.pending" || event === "thread.failed")) await setForwardingArmed(true);
      inventorySource.request(event === "experimental_thread.events" ? 2_000 : 500);
    });
  }
  // The dashboard chat: one coalesced announcement per conversation, since its streaming history alone announces every second.
  const chatAnnouncers = new Map<string, () => void>();
  watchChat({ bb, signal: sourceSignal, isOrchestratorThread, onChange: threadId => {
    let announce = chatAnnouncers.get(threadId);
    if (!announce) chatAnnouncers.set(threadId, announce = coalesced(() => bb.realtime.publish("chat-changed", { threadId })));
    announce();
  } });
  const chat = createChat({ bb, async isOrchestratorThread(threadId) {
    const current = await startRuntime();
    return current.bots.authorized(threadId);
  }, pluginSubmission: () => ({ pluginId: bb.pluginId, data: { kind: "headquarters-chat", selectionRevision: admissionBots?.revision() ?? -1 } }) });

  async function startRuntime(): Promise<Runtime> {
    sourceSignal.throwIfAborted();
    if (runtime) return runtime;
    if (starting) return starting;
    starting = (async () => {
      const config = await settings.get();
      needsYouForwarding ??= config.forwardNeedsYouToOrchestrator;
      forwardingWaitMinutes ??= config.forwardNeedsYouWaitMinutes;
      excludedManagerThreads ??= asSet(managerIds.parse(config.forwardingExcludedManagerThreadIds));
      cofounderBotKey ??= config.cofounderBotKey;
      sourceSignal.throwIfAborted();
      await cases.initialize();
      const bots: ConversationRuntime = createConversationRuntime({ bb, signal: sourceSignal, legacy: getLegacyBots, hermesChats, cases, onOnboardingChange() {
        bb.realtime.publish("conversation-changed", {});
        botsSource.request(0);
        projectOnboardingSource.request(0);
      }, onChange() {
        void setForwardingArmed(false).catch(cause => bb.log.warn(`Forwarding revocation was not saved: ${String(cause)}`));
        nudgerBaseline = null;
        knownBots = [];
        botOnboardingStatuses.clear();
        selectedBotId = null;
        confirmedRepositories = null;
        liveGitHub = null;
        workSyncedAt = -Infinity;
        workSyncError = null;
        chatAnnouncers.clear();
        chat.invalidate();
        registeredThreadIds.clear();
        const revision = bots.revision();
        void bots.controlThreadIds().then(ids => { if (!sourceSignal.aborted && revision === bots.revision()) for (const id of ids) registeredThreadIds.add(id); }).catch(cause => { if (!sourceSignal.aborted) bb.log.warn(`Headquarters control identity refresh failed: ${String(cause)}`); });
        stream.update(["bots", "knowledge", "github"], { bots: [], botOnboardingStatuses, selectedBotId: null, knowledge: null, knowledgeError: null, connectionError: null, telemetry: { repositories: [], pushedCommits: notRead, gitActivity: notRead, milestones: notRead, recentDeliveries: notRead } });
        bb.realtime.publish("conversation-changed", {});
        bb.realtime.publish("chat-changed", { threadId: null });
        botsSource.request(0);
        knowledgeSource.request(0);
        inventorySource.request(0);
        maintenanceSource.request(0);
        recoverySource.request(0);
      }, projectOnboarding: {
        remotes: () => repoRemotes.list(),
        describe: projectId => projectDescriptions.describe(projectId),
        async completion(projectId) {
          const bot = (await bots.list())[0];
          if (!bot) throw new Error("No selected assistant for project completion.");
          const snapshot = await knowledge.snapshot(bot.id, bot, projectId);
          return {
            memoryWritten: snapshot.memories.some(row => row.projectId === projectId),
            scope: snapshot.mappings.some(row => row.projectId === projectId) ? "confirmed"
              : snapshot.proposals.some(row => row.projectId === projectId && row.kind === "mapping" && !row.changed) ? "proposed" : "none",
          };
        },
        async proposalProject(threadId, proposalId) {
          const bot = await bots.forCaller(threadId);
          const bound = bots.projectOnboardingTurn(threadId);
          if (!bound) return null;
          const proposal = (await knowledge.listProposals(bot.id, bot, bound.projectId)).find(row => row.id === proposalId);
          return proposal?.kind === "mapping" ? proposal.projectId : null;
        },
      } });
      await bots.initialize();
      admissionBots = bots;
      const savedAdmission = z.object({ selectionRevision: z.number().int().nonnegative(), armed: z.boolean() }).nullable().parse(await bb.storage.kv.get("forwarding/admission-v1") ?? null);
      if (savedAdmission?.selectionRevision === bots.revision()) {
        forwardingArmed ||= savedAdmission.armed;
        persistedArmRevision = savedAdmission.selectionRevision;
      }
      for (const id of await bots.controlThreadIds()) registeredThreadIds.add(id);
      const knowledge = createKnowledgeService(bb, bots, { confirmation: createOperatorConfirmation(bb, async threadId => {
        const bot = await bots.forCaller(threadId);
        // A Bot Chat's tool call returns while the form waits, so the operator can keep talking; give them a day.
        if (bot.kind === "hermes-bot") return 24 * 60 * 60 * 1000;
        if (bot.kind === "native" || !legacyBots?.isRegistered(bot.threadId)) return 360_000;
        const status = await legacyBots.status(bot.id);
        if (!status.ready) throw new Error(status.reason ?? "The selected ACP profile policy is not configured.");
        return status.toolTimeoutMs === null ? 360_000 : status.toolTimeoutMs - 30_000;
      }), github, signal: sourceSignal, async onConfirmationReopened({ botId, threadId, proposalId, kind }) {
        const bot = await bots.forCaller(threadId);
        if (bot.id !== botId) throw new Error("Pending confirmation no longer belongs to the selected assistant");
        await bb.sdk.threads.send({ threadId: bot.threadId, input: [{ type: "text", text: `Headquarters reopened your pending ${kind} confirmation for the same proposal ${proposalId} after reload. Wait for the operator's native confirmation; do not create another proposal or approve it yourself.`, mentions: [] }], mode: "queue-if-active", pluginSubmission: { pluginId: bb.pluginId, data: { kind: "confirmation-reopened", selectionRevision: bots.revision(), proposalId } } });
      } });
      const blockers = createBlockerRoutingService({ bb, bots, knowledge, onChange: () => blockersSource.request(500), chatForwardingEnabled: () => needsYouForwarding === true && forwardingArmed, excludedManagerThreads: () => excludedManagerThreads, forwardingWaitMs: () => (forwardingWaitMinutes ?? 15) * 60_000,
        async onForwarded(stop) {
          await forwardedStops.record(stop);
          forwardingSource.request(0);
        },
        async onSourceOutcome(threadId, outcome, at) {
          await forwardedStops.settle(threadId, outcome, at);
          forwardingSource.request(0);
          if (outcome === "closed") {
            // Case queues can recheck the forwarding queue; never await them while that queue reports an outcome.
            const closing = cases.sourceFinished(threadId, at).catch(cause => { if (!sourceSignal.aborted) bb.log.warn(`Case closure deferred: ${String(cause)}`); })
              .finally(() => caseSettlements.delete(closing));
            caseSettlements.add(closing);
          }
        },
      });
      owners.add(blockers);
      const cofounder = createCofounder({ bb, bots, cases, blockers, signal: sourceSignal, configuredBotKey: () => cofounderBotKey || null });
      await cofounder.initialize();
      const repoRemotes = createRepoRemotes({ bb, host: bb.hosts.experimental_client({ contract: hostContract }), signal: sourceSignal });
      const projectDescriptions = createProjectDescriptions({ bb, signal: sourceSignal });
      const tools = createMainTools(knowledge, bots, () => knowledgeSource.request(500), {
        remotes: () => repoRemotes.list(),
        async inventory() {
          const requestedAt = Date.now();
          await inventorySource.refresh(); sourceSignal.throwIfAborted();
          if (!liveInventory || Date.parse(liveInventory.freshness.attemptedAt) < requestedAt) throw new Error("BB inventory refresh did not produce current source evidence; prior cached inventory is not a fresh check");
          return liveInventory;
        },
        async refreshWork() {
          await knowledgeSyncSource.refresh(); sourceSignal.throwIfAborted();
          return workSyncError;
        },
        async progress() {
          const requestedAt = Date.now();
          // Resolve current confirmed scopes before reading commits. Never infer repositories from checkout names.
          await knowledgeSource.refresh(); await githubSource.refresh(); sourceSignal.throwIfAborted();
          if (!liveGitHub || Date.parse(liveGitHub.period.until) < requestedAt) throw new Error("GitHub progress refresh did not produce current source evidence; prior cached progress is not a fresh check");
          return liveGitHub;
        },
      }, createProjectFileReader(bb));
      tools.push({ name: "orchestrator_reply_to_agent", description: "Inactive in shadow mode. Record an unsent proposal in the case instead. Source replies, relays, and Undo are not authorized.", parameters: replySchema, inputSchema: z.toJSONSchema(replySchema) as Record<string, unknown>, execute: (input, context) => cofounder.reply(context.threadId, input, context.signal) });
      registerMainTools(bb, tools, bots);
      admissionBots = bots;
      const track = (work: Promise<void>) => {
        const settlement = work.catch(cause => { if (!sourceSignal.aborted) bb.log.error(String(cause)); })
          .finally(() => onboardingSettlements.delete(settlement));
        onboardingSettlements.add(settlement);
      };
      // The legacy profile's read-only exchange settles from its turn's events; a selected bot settles through its tools.
      const settleOnboarding = ({ thread }: { thread: { id: string } }) => {
        const legacy = legacyBots;
        if (sourceSignal.aborted || !legacy?.isOnboarding(thread.id)) return;
        track((async () => {
          await legacy.finishOnboarding(thread.id);
          sourceSignal.throwIfAborted();
          const bot = await legacy.forCaller(thread.id);
          sourceSignal.throwIfAborted();
          const status = await legacy.onboardingStatus(bot.id);
          sourceSignal.throwIfAborted();
          botOnboardingStatuses.set(bot.id, status);
          reportBots();
          knowledgeSource.request(0);
        })());
      };
      bb.events.on("thread.idle", settleOnboarding);
      bb.events.on("thread.idle", ({ thread }) => {
        if (!sourceSignal.aborted && bots.projectOnboardingTurn(thread.id)) projectOnboardingSource.request(0);
      });
      bb.events.on("thread.failed", event => {
        settleOnboarding(event);
        // A bot chat that fails before acknowledging onboarding leaves a real error to re-run from.
        if (!sourceSignal.aborted && bots.isOnboarding(event.thread.id)) track(bots.failBotOnboarding(event.thread.id, event.error));
      });
      const value: Runtime = { bots, knowledge, blockers, cofounder };
      runtime = value;
      configurationError = null;
      await blockers.start();
      if (!savedAdmission && needsYouForwarding === true && blockers.hasPendingForwarding()) await setForwardingArmed(true);
      sourceSignal.throwIfAborted();
      runtimeReady = true;
      await knowledge.resumePendingConfirmations();
      return value;
    })();
    try { return await starting; } catch (cause) { if (!sourceSignal.aborted) configurationError = cause instanceof Error ? cause.message : String(cause); throw cause; } finally {
      starting = null;
      // The runtime's sources report what this start settled: its bots, knowledge and recovery, or why it could not start.
      botsSource.request(0);
      knowledgeSource.request(0);
      recoverySource.request(0);
    }
  }
  /** The original dedicated Hermes profile's enrolled host, project and environment, as its onboarding recorded them. */
  async function legacyBinding() {
    const registry = z.array(z.object({ binding: z.object({ hostId: z.string(), projectId: z.string(), environmentId: z.string() }) })).parse(await bb.storage.kv.get<unknown>(legacyRegistryKey) ?? []);
    return registry[0]?.binding ?? null;
  }
  async function getLegacyBots(): Promise<OrchestratorBotRuntime | null> {
    if (legacyBots) return legacyBots;
    const binding = await legacyBinding();
    if (!binding?.hostId || !binding.projectId || !binding.environmentId) return null;
    // Identity is enrollment-based, never an assumed machine name. The runtime preserves and validates the original profile home.
    legacyBots = createBotRuntime({ bb, legacyHostId: binding.hostId, projectId: binding.projectId, environmentId: binding.environmentId, signal: sourceSignal });
    return legacyBots;
  }
  let pluginRootDir: string | undefined;
  /** The installed package's directory as BB reports it, the same for path, git and npm installs. */
  async function pluginRoot(): Promise<string | undefined> {
    pluginRootDir ??= (await bb.sdk.plugins.list()).plugins.find(plugin => plugin.id === bb.pluginId)?.rootDir;
    return pluginRootDir;
  }
  /**
   * An uploaded picture wins over the packaged lighthouse; their versions are prefixed so the two never collide.
   * `path` is the packaged file, or null for the uploaded picture.
   */
  async function currentPanorama(): Promise<{ version: string; path: string | null } | null> {
    const uploaded = panoramas.version();
    if (uploaded) return { version: `u-${uploaded}`, path: null };
    const root = await pluginRoot();
    if (!root) return null;
    const path = join(root, ...DEFAULT_PANORAMA);
    const version = await panoramaVersion(path);
    return version ? { version: `d-${version}`, path } : null;
  }
  function requireOperator(context: ExperimentalPluginRpcHandlerContext): void {
    if (context.experimental_caller.kind !== "client") throw new Error("This Headquarters operation is available only to the operator through the native frontend or CLI.");
  }
  async function requireIntegrationCaller(context: ExperimentalPluginRpcHandlerContext): Promise<void> {
    const caller = context.experimental_caller;
    if (caller.kind === "client") return;
    if (caller.kind === "plugin" && asSet(integrationIds.parse((await settings.get()).trustedIntegrationPluginIds)).has(caller.pluginId)) return;
    throw new Error("This Headquarters operation requires the operator or a trusted integration plugin.");
  }
  bb.rpc.register(rpcContract, {
    async dashboard_sync({ known, refresh }) {
      schedule.touch();
      pool.resume();
      // A row read and a stat; also retries a picture read that failed.
      panoramaSource.request(0);
      if (refresh) await refreshAll();
      return stream.sync(known);
    },
    async bot_prepare({ profileName, repair }, context) {
      requireOperator(context);
      if (profileName !== "bb_orchestrator") throw new Error("Only the existing bb_orchestrator profile can be onboarded.");
      const current = await startRuntime();
      const legacy = await getLegacyBots();
      if (!legacy) throw new Error("Dedicated Hermes onboarding is only for the originally registered Hermes profile, and none is registered. Choose a bot or thread in Headquarters settings instead.");
      const prepared = await legacy.onboard({ repair });
      if (!prepared.bot) throw new Error(prepared.status.reason ?? "The selected Hermes ACP profile is not ready.");
      registeredThreadIds.add(prepared.bot.threadId);
      await current.bots.refreshLegacy();
      const status = await legacy.onboardingStatus(prepared.bot.id);
      sourceSignal.throwIfAborted();
      botOnboardingStatuses.set(prepared.bot.id, status);
      await botsSource.refresh();
      return { botId: prepared.bot.id, threadId: prepared.bot.threadId };
    },
    async nudger_pause({ paused }, context) {
      requireOperator(context);
      await nudger.pause(paused);
      await recoverySource.refresh();
      return { paused };
    },
    async attention_dismiss({ fingerprint }, context) {
      requireOperator(context);
      const facts = stream.facts("attention");
      const candidate = facts ? attentionCandidates(facts).find(entry => entry.fingerprint === fingerprint) : undefined;
      if (!candidate) return { dismissed: false };
      const attentionDismissals = await attentionState.dismiss(fingerprint, candidate.threadId);
      sourceSignal.throwIfAborted();
      stream.update(["blockers"], { attentionDismissals });
      return { dismissed: true };
    },
    async panorama_set({ data }, context) {
      requireOperator(context);
      const version = panoramas.set(data);
      await panoramaSource.refresh();
      return { url: `${panoramaUrl}?v=u-${version}` };
    },
    async panorama_clear(_input, context) {
      requireOperator(context);
      const cleared = panoramas.clear();
      await panoramaSource.refresh();
      return { cleared };
    },
    async gardening_seen({ profile }, context) {
      requireOperator(context);
      const reading = gardeningShown.find(candidate => candidate.profile === profile);
      if (!reading) throw new Error(`No gardener report for ${profile} is on the dashboard.`);
      const seenAt = await markGardenerSeen(bb.storage.kv, reading, Date.now());
      await gardeningSource.refresh();
      return { seenAt };
    },
    chat_state: ({ threadId }) => chat.state(threadId),
    chat_send: async ({ threadId, text, attachments }, context) => { requireOperator(context); await setForwardingArmed(true); return chat.send(threadId, text, attachments); },
    chat_stop: ({ threadId }, context) => { requireOperator(context); return chat.stop(threadId); },
    chat_answer: ({ threadId, interactionId, answer }, context) => { requireOperator(context); return chat.answer(threadId, interactionId, answer); },
  });
  bb.rpc.register(conversationRpcContract, {
    conversation_state: async () => (await startRuntime()).bots.state(),
    conversation_choices: async input => (await startRuntime()).bots.choices(input),
    conversation_select: async ({ selection, expectedRevision }, context) => { requireOperator(context); return (await startRuntime()).bots.select(selection, expectedRevision); },
    async assistant_bots(_input, context) {
      requireOperator(context);
      const reading = await hermesChats.read();
      return { available: reading.available, reason: reading.reason, bots: reading.bots.map(bot => ({
        key: bot.key, name: bot.name, nickname: bot.nickname, profile: bot.profile, hostName: bot.hostName, hostConnected: bot.hostConnected,
        avatar: bot.avatar, model: bot.model, threadId: bot.threadId, routable: bot.conversation.routable,
        blockedReason: !bot.hostConnected ? `${bot.hostName} is offline.` : bot.sendBlockedReason ?? (bot.conversation.routable ? null : bot.conversation.unroutableReason ?? "Hermes cannot receive messages for this bot right now."),
      })) };
    },
    async conversation_select_bot({ expectedRevision, botKey }, context) {
      requireOperator(context);
      const reading = await hermesChats.read();
      if (!reading.available) throw new Error(`Bot picking requires the Hermes Chats plugin. ${reading.reason}`);
      const bot = reading.bots.find(candidate => candidate.key === botKey);
      if (!bot) throw new Error("Hermes Chats no longer lists this bot. Refresh the list and choose again.");
      return (await startRuntime()).bots.selectBot({ botKey: bot.key, hostId: bot.hostId, profile: bot.profile, name: bot.name }, expectedRevision);
    },
    async assistant_bot_open({ expectedRevision }, context) {
      requireOperator(context);
      const state = await (await startRuntime()).bots.openBotChat(expectedRevision);
      botsSource.request(0);
      return state;
    },
    async assistant_onboard({ expectedRevision, repair }, context) {
      requireOperator(context);
      const current = await startRuntime();
      const state = await current.bots.onboardBot(expectedRevision ?? current.bots.revision(), repair);
      bb.realtime.publish("conversation-changed", {});
      await botsSource.refresh();
      return state;
    },
  });
  async function requireAlignmentCaller(key: string, context: ExperimentalPluginRpcHandlerContext): Promise<void> {
    if (key.includes("-private-")) requireOperator(context);
    else await requireIntegrationCaller(context);
  }
  bb.rpc.register(cofounderRpcContract, {
    forwarded_stops_v1: async (input, context) => { await requireIntegrationCaller(context); return forwardedStops.readPage(input); },
    cofounder_bridge: async input => (await startRuntime()).cofounder.bridge(input),
    watcher_signal: async (input, context) => {
      await requireIntegrationCaller(context);
      return { admitted: await (await startRuntime()).blockers.reportWatcherSignal(input) };
    },
    alignment_trigger: async (input, context) => {
      await requireAlignmentCaller(input.alignmentKey, context);
      return (await startRuntime()).bots.triggerAlignment(input);
    },
    alignment_find: async ({ alignmentKey }, context) => { await requireAlignmentCaller(alignmentKey, context); return (await startRuntime()).bots.findAlignment(alignmentKey); },
    alignment_result: async ({ alignmentKey }, context) => { await requireAlignmentCaller(alignmentKey, context); return (await startRuntime()).bots.alignmentResult(alignmentKey); },
    alignment_retire: async ({ alignmentKey }, context) => { await requireAlignmentCaller(alignmentKey, context); return (await startRuntime()).bots.retireAlignment(alignmentKey); },
  });
  bb.rpc.register(projectOnboardingRpcContract, {
    project_onboarding_list: async ({ includeSkipped, includeCompleted }) => (await startRuntime()).bots.projectOnboardingList(includeSkipped, includeCompleted),
    project_onboarding_result: async ({ projectId }) => (await startRuntime()).bots.projectOnboardingResult(projectId),
    async project_onboarding_action(input, context) {
      requireOperator(context);
      const current = await startRuntime();
      const page = await current.bots.projectOnboardingAction(input);
      stream.update(["projectOnboarding"], { projectOnboarding: page });
      for (const id of await current.bots.controlThreadIds()) registeredThreadIds.add(id);
      return page;
    },
  });
  bb.rpc.register(headquartersIntegrationContract, createHeadquartersIntegration({
    bb,
    controls: async () => runtime ? runtime.bots.controlThreadIds() : readHeadquartersControlThreadIds(bb),
    async legacySettings() {
      const publicSettings = await bb.sdk.plugins.getSettings({ pluginId: bb.pluginId });
      // The retired host setting migrates as stored; without it, the original profile's recorded host is that same machine.
      const hostId = publicSettings.values.hostId || (await legacyBinding().catch(() => null))?.hostId;
      return { ...publicSettings.values, ...await settings.get(), ...hostId ? { hostId } : {} };
    },
  }));
  bb.rpc.register(telemetryRpcContract, { telemetry_snapshot: () => telemetry.snapshot() });
  bb.http.route("GET", "/panorama", async context => {
    const current = await currentPanorama();
    if (!current) return context.text("No dashboard picture is available.", 404);
    // The dashboard links the image with its version, so that URL never changes content and caches for good; anything else revalidates.
    const etag = `"${current.version}"`;
    const headers = { etag, "cache-control": context.req.query("v") === current.version ? "private, max-age=31536000, immutable" : "private, no-cache" };
    if (context.req.header("if-none-match") === etag) return new Response(null, { status: 304, headers });
    if (current.path === null) {
      const uploaded = panoramas.get();
      if (!uploaded) return context.text("The dashboard picture just changed; reload the dashboard.", 404);
      return new Response(new Uint8Array(uploaded.bytes), { headers: { ...headers, "content-type": uploaded.mime } });
    }
    try {
      return new Response(await readFile(current.path), { headers: { ...headers, "content-type": "image/jpeg" } });
    } catch { return context.text("The packaged dashboard picture is unavailable.", 404); }
  });
  for (const file of ["Inter-Regular.woff2", "Inter-Medium.woff2", "JetBrainsMono-Regular.woff2"]) {
    bb.http.route("GET", `/fonts/${file}`, async context => {
      const root = await pluginRoot();
      if (!root) return context.text("The installed plugin font directory is unavailable.", 404);
      try {
        const font = await readFile(join(root, "dashboard-assets", "fonts", file));
        return new Response(font, { headers: { "content-type": "font/woff2", "cache-control": "private, max-age=86400" } });
      } catch { return context.text("The reference font is unavailable.", 404); }
    });
  }
  bb.cli.register({ name: "headquarters", summary: "Inspect Headquarters and manage the optional original Hermes conversation.", commands: [
    { name: "status", summary: "Read current Headquarters dashboard and conversation state.", usage: "bb headquarters status" },
    { name: "profiles", summary: "Discover actual Hermes profiles on the original profile's enrolled host.", usage: "bb headquarters profiles" },
    { name: "onboard", summary: "Explicitly onboard the original dedicated Hermes conversation, or repair its operating understanding.", usage: "bb headquarters onboard [--repair|--resume-rejected]" },
    { name: "case-retain", summary: "Authorize an already existing Hermes Chats case for the selected assistant and source.", usage: "bb headquarters case-retain <sourceThreadId>" },
    { name: "case-close", summary: "Ask an owned case to write its note, then retire that generation after completion.", usage: "bb headquarters case-close <sourceThreadId>" },
    { name: "alignment-trigger", summary: "Run one hidden read-only alignment per scheduled slot or private key.", usage: "bb headquarters alignment-trigger <alignment:YYYY-MM-DD-0900|1800|private-NONCE>" },
    { name: "alignment-find", summary: "Find a retained alignment without creating or sending.", usage: "bb headquarters alignment-find <alignmentKey>" },
    { name: "alignment-result", summary: "Read exact alignment turn completion and bounded output.", usage: "bb headquarters alignment-result <alignmentKey>" },
    { name: "alignment-retire", summary: "Retire a completed hidden alignment; refuses active work.", usage: "bb headquarters alignment-retire <alignmentKey>" },
  ], async run(args) {
    const resumeRejected = args[0] === "onboard" && args.length === 2 && args[1] === "--resume-rejected";
    const repair = args[0] === "onboard" && args.length === 2 && args[1] === "--repair";
    if (["alignment-trigger", "alignment-find", "alignment-result", "alignment-retire"].includes(args[0]!) && args.length === 2) {
      const key = alignmentKeySchema.parse(args[1]);
      const current = await startRuntime();
      const result = args[0] === "alignment-trigger" ? await current.bots.triggerAlignment(alignmentTriggerSchema.parse({ alignmentKey: key }))
        : args[0] === "alignment-find" ? await current.bots.findAlignment(key)
        : args[0] === "alignment-result" ? await current.bots.alignmentResult(key)
        : await current.bots.retireAlignment(key);
      return { exitCode: 0, stdout: JSON.stringify(result, null, 2) };
    }
    if (["case-retain", "case-close"].includes(args[0]!) && args.length === 2 && args[1]) {
      const current = await startRuntime();
      const state = await current.bots.state();
      if (!state.valid || state.selected?.kind !== "bot") throw new Error("Select a valid Hermes Chats bot before managing its cases.");
      const selected = state.selected;
      if (args[0] === "case-close") {
        await cases.close(args[1]);
        return { exitCode: 0, stdout: JSON.stringify(cases.bindings().filter(binding => binding.botKey === selected.botKey && binding.sourceThreadId === args[1]), null, 2) };
      }
      const source = await bb.sdk.threads.get({ threadId: args[1] });
      if (!source || source.deletedAt !== null) throw new Error("The source thread does not exist.");
      return { exitCode: 0, stdout: JSON.stringify(await cases.retain({ botKey: selected.botKey, hostId: selected.hostId, sourceThreadId: source.id, projectId: source.projectId, title: source.title ?? source.id, selectionRevision: state.revision }), null, 2) };
    }
    if ((!resumeRejected && !repair && args.length !== 1) || !["status", "profiles", "onboard"].includes(args[0]!)) return { exitCode: !args.length || args.length === 1 && ["--help", "-h"].includes(args[0]!) ? 0 : 1, stdout: "Usage: bb headquarters <status|profiles|onboard [--repair|--resume-rejected]|case-retain <sourceThreadId>|case-close <sourceThreadId>>" };
    if (args[0] === "status") {
      // A live dashboard keeps the cards current; otherwise (paused, or never composed) read every source once, without resuming the cadence.
      if (!schedule.active() || !stream.snapshot()) {
        await refreshAll();
        await githubSource.refresh();
      }
      return { exitCode: 0, stdout: JSON.stringify(stream.snapshot() ?? stream.sync({ cards: {}, header: null }), null, 2) };
    }
    const current = await startRuntime();
    const legacy = await getLegacyBots();
    if (!legacy) return { exitCode: 1, stderr: "Dedicated Hermes profile commands are only for the originally registered Hermes profile, and none is registered. Choose a bot or thread in Headquarters settings instead." };
    if (args[0] === "onboard") {
      const prepared = await legacy.onboard({ resumeRejected, repair });
      if (!prepared.bot) throw new Error(prepared.status.reason ?? "Read-only onboarding was not admitted.");
      registeredThreadIds.add(prepared.bot.threadId);
      await current.bots.refreshLegacy();
      const status = await legacy.onboardingStatus(prepared.bot.id);
      sourceSignal.throwIfAborted();
      botOnboardingStatuses.set(prepared.bot.id, status);
      await botsSource.refresh();
      return { exitCode: 0, stdout: JSON.stringify({ botId: prepared.bot.id, threadId: prepared.bot.threadId, onboarding: await legacy.onboardingStatus(prepared.bot.id) }, null, 2) };
    }
    return { exitCode: 0, stdout: JSON.stringify(await legacy.sourceInfo(), null, 2) };
  } });
  bb.background.service("source-facts", { async start(signal) {
    const stop = () => lifetime.abort(signal.reason);
    if (signal.aborted) stop();
    else signal.addEventListener("abort", stop, { once: true });
    try {
      maintenanceSource.request(0);
      recoverySource.request(0);
      const { promise: stopped, resolve } = Promise.withResolvers<void>();
      if (sourceSignal.aborted) resolve();
      else sourceSignal.addEventListener("abort", () => resolve(), { once: true });
      await stopped;
    } finally {
      signal.removeEventListener("abort", stop);
      lifetime.abort();
      await finishShutdown();
    }
  } });
  settings.onChange(async (next, previous) => {
    if (sourceSignal.aborted) return;
    needsYouForwarding = next.forwardNeedsYouToOrchestrator;
    forwardingWaitMinutes = next.forwardNeedsYouWaitMinutes;
    cofounderBotKey = next.cofounderBotKey;
    if (next.forwardingExcludedManagerThreadIds !== previous.forwardingExcludedManagerThreadIds) {
      excludedManagerThreads = asSet(managerIds.parse(next.forwardingExcludedManagerThreadIds));
      maintenanceSource.request(0);
    }
    if (next.forwardNeedsYouToOrchestrator !== previous.forwardNeedsYouToOrchestrator || next.forwardNeedsYouWaitMinutes !== previous.forwardNeedsYouWaitMinutes) {
      await setForwardingArmed(next.forwardNeedsYouToOrchestrator);
      maintenanceSource.request(0);
    }
  });
}

/** Shared by the dashboard's image URL and the route that serves it: changes whenever the file is replaced or edited; null when unreadable. */
async function panoramaVersion(path: string): Promise<string | null> {
  const info = await stat(path).catch(() => null);
  return info?.isFile() ? `${Math.trunc(info.mtimeMs).toString(36)}-${info.size.toString(36)}` : null;
}
