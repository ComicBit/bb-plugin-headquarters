import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { BbPluginApi, PluginThreadEventPayloads } from '@get-bb/plugin-sdk';
import type { BotRuntime, BotProfile, ObstacleDelivery, ThreadEventRow } from './bot-contract.js';
import type { BlockerSignal, KnowledgeService } from './knowledge-contract.js';
import { createKvWriter } from './kv-writer.js';
import type { NudgerBlocker, NudgerRecord } from 'bb-plugin-nudger/contract';
import { liveExecutionState } from './workflow-steps.js';
import { sourceStopBindingSchema, watcherSignalSchema, type CurrentSourceStop, type SourceStopBinding, type WatcherSignal } from './watcher-contract.js';

type NativeThread = Pick<PluginThreadEventPayloads['thread.created']['thread'], 'id' | 'parentThreadId' | 'projectId' | 'originPluginId' | 'archivedAt' | 'deletedAt' | 'status'> & { hasPendingInteraction?: boolean; queuedMessageCount?: number; runtime?: { displayStatus: string } };
type NativeInteraction = PluginThreadEventPayloads['interaction.pending']['interaction'];
type ReportKind = 'interaction' | 'failure' | 'recovery' | 'watcher';
interface ForwardingWindow {
  stopKey: string | null;
  stoppedAt: number | null;
  activitySeq: number;
  canceled: boolean;
  wasRunning: boolean;
}
interface DeliveryRecord {
  signal: BlockerSignal;
  kind: ReportKind;
  obstacleKind?: ForwardedStopKind;
  fingerprint: string;
  deliveredFingerprint: string | null;
  runId: string | null;
  provenanceEvidence: string;
  interactionId: string | null;
  active: boolean;
  resolvedAt: string | null;
  resolution: string | null;
  forwardingWindow: ForwardingWindow;
  watcher?: { signal: WatcherSignal; sourceActivityRevision: string };
}
const signalSchema: z.ZodType<BlockerSignal> = z.object({
  id: z.string().min(1).max(256), threadId: z.string().min(1), projectId: z.string().min(1),
  revision: z.string().min(1).max(256), text: z.string().min(1),
  source: z.string().min(1), observedAt: z.string().min(1),
}).strict();
const forwardingWindowSchema = z.object({
  stopKey: z.string().nullable().default(null), stoppedAt: z.number().nullable().default(null),
  activitySeq: z.number().default(0), canceled: z.boolean().default(false), wasRunning: z.boolean().default(false),
});
const deliveryRecordSchema: z.ZodType<DeliveryRecord> = z.object({
  signal: signalSchema, kind: z.enum(['interaction', 'failure', 'recovery', 'watcher']),
  obstacleKind: z.enum(['blocker', 'permission', 'uncertainty', 'user_question', 'approval', 'plugin', 'interaction', 'failure', 'recovery', 'watcher', 'loop', 'active-not-moving', 'stale-pending-interaction', 'stop-no-longer-true']).optional(),
  fingerprint: z.string().min(1), deliveredFingerprint: z.string().nullable(),
  runId: z.string().nullable(), provenanceEvidence: z.string().default('Accepted-fresh-user provenance unknown in public stock history'),
  interactionId: z.string().nullable(), active: z.boolean(),
  resolvedAt: z.string().nullable(), resolution: z.string().nullable(),
  forwardingWindow: forwardingWindowSchema.default(() => ({ stopKey: null, stoppedAt: null, activitySeq: 0, canceled: false, wasRunning: false })),
  watcher: z.object({ signal: watcherSignalSchema, sourceActivityRevision: z.string().min(1) }).optional(),
}).refine(record => (record.kind === 'watcher') === (record.watcher !== undefined), 'Watcher records require their native revision binding');
export type ForwardedStopKind = NudgerBlocker['kind'] | NativeInteraction['payload']['kind'] | ReportKind | WatcherSignal['kind'];
export interface AcceptedForwardedStop {
  stopId: string;
  sourceThreadId: string;
  projectId: string;
  kind: ForwardedStopKind;
  forwardedAt: string;
  caseGeneration: number | null;
}
export interface BlockerRoutingService {
  start(): Promise<void>;
  refresh(): Promise<void>;
  reportRecoveredBlocker(blocker: NudgerBlocker): Promise<boolean>;
  clearRecoveredBlockersExcept(threadIds: readonly string[]): Promise<void>;
  reportRecoveryRecord(record: NudgerRecord): Promise<void>;
  canForward(sourceThreadId: string, stopId: string, deliveryId: string): Promise<boolean>;
  /** Trusted watcher intake; persists evidence before routing through the existing per-source case lane. */
  reportWatcherSignal(signal: WatcherSignal): Promise<boolean>;
  /** Latest routed source association, returned only while its native activity/interaction revision still matches. */
  currentStop(sourceThreadId: string): Promise<CurrentSourceStop | null>;
  /** Live comparison also requires that this is the source's newest routed association. */
  validateCurrentStop(binding: SourceStopBinding): Promise<boolean>;
  /** Live ownership/lineage eligibility only; relays and undos may target a resumed source. */
  validateReplySource(sourceThreadId: string): Promise<boolean>;
  /** Durable wait windows admitted before reload, including a temporarily withdrawn optional source. */
  hasPendingForwarding(): boolean;
  dispose(): Promise<void>;
}
export interface BlockerRoutingOptions {
  bb: BbPluginApi;
  bots: Pick<BotRuntime, 'list'> & { routeBlocker(botId: string, obstacle: ObstacleDelivery, expectedRevision?: number): Promise<{ caseGeneration: number | null }>; isRegistered?(threadId: string): boolean; controlThreadIds?(): Promise<string[]> };
  knowledge: KnowledgeService;
  onChange?(): void;
  /** Runs only after routing succeeds and its sent marker is durable; failures never replay the stop. */
  onForwarded?(stop: AcceptedForwardedStop): void | Promise<void>;
  /** Public root starts unblock sources; archive/delete or a verified finished final close them. */
  onSourceOutcome?(threadId: string, outcome: 'unblocked' | 'closed', at: string): void | Promise<void>;
  chatForwardingEnabled?(): boolean;
  /** Threads that report through a different coordinator, and all their native descendants. */
  excludedManagerThreads?(): ReadonlySet<string> | undefined;
  /** Live delay from an observed stop; omitted means fifteen minutes. */
  forwardingWaitMs?(): number;
  /** Clock shared by persisted deadlines and report bookkeeping. */
  now?(): number;
}
const prefix = 'blocker-routing/report/';
const deliveredPrefix = 'blocker-routing/delivered/';
const currentStopPrefix = 'blocker-routing/current-stop-v1/';
const retryDelayMs = 30_000;
/** Resolved dashboard reports expire; independent delivery tombstones do not, so old sources cannot replay. */
export const RESOLVED_RETENTION_MS = 7 * 86_400_000;
function fingerprint(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}
function deliveryIdentity(signal: BlockerSignal, kind: ReportKind): string {
  return fingerprint([signal.threadId, signal.projectId, signal.source, kind, signal.text]);
}
function recordIdentity(record: Pick<DeliveryRecord, 'signal' | 'kind' | 'watcher'>): string {
  return record.watcher ? fingerprint(['watcher-v1', record.signal.threadId, record.watcher.signal.kind, record.watcher.signal.fingerprint])
    : deliveryIdentity(record.signal, record.kind);
}
/**
 * Active native blockers straight from the durable outbox, so the dashboard shows them with no running routing
 * service and no readable assistant knowledge. A malformed entry is skipped rather than hiding the rest.
 */
export async function readActiveBlockers(kv: BbPluginApi['storage']['kv']): Promise<BlockerSignal[]> {
  const saved = await Promise.all((await kv.list(prefix)).map(key => kv.get(key)));
  return saved.flatMap(raw => {
    const parsed = deliveryRecordSchema.safeParse(raw);
    return parsed.success && parsed.data.active ? [parsed.data.signal] : [];
  });
}
function interactionText(interaction: NativeInteraction): string {
  const payload = interaction.payload;
  if (payload.kind === 'user_question') return `Native user input needed.\n${JSON.stringify(payload.questions)}`;
  if (payload.kind === 'approval') return `Native permission or approval needed.\n${payload.reason ?? ''}\n${JSON.stringify(payload.subject)}`;
  return `Native input needed: ${payload.title}`;
}

/** Small native facts only. Final assistant messages enter exclusively through Recovery's admitted consumer. */
export function createBlockerRoutingService({ bb, bots, knowledge, onChange, onForwarded, onSourceOutcome, chatForwardingEnabled = () => false, excludedManagerThreads, forwardingWaitMs = () => 15 * 60_000, now = Date.now }: BlockerRoutingOptions): BlockerRoutingService {
  const records = new Map<string, DeliveryRecord>();
  const delivered = new Set<string>();
  const admittedRecovered = new Set<string>();
  const restoredWaits = new Set<string>();
  const kv = createKvWriter(bb.storage.kv);
  const ownedThreads = new Set<string>();
  const observedSourceRoots = new Map<string, number>();
  let disposed = false;
  let started = false;
  let starting: Promise<void> | null = null;
  let mutations: Promise<unknown> = Promise.resolve();
  let delivery: Promise<void> | null = null;
  const inFlight = new Map<string, Promise<boolean>>();
  let retryTimer: NodeJS.Timeout | undefined;
  function serial<T>(operation: () => Promise<T>): Promise<T> {
    const result = mutations.catch(() => undefined).then(operation);
    mutations = result;
    return result;
  }
  function warn(caught: unknown): void {
    bb.log.warn(`Blocker reporting deferred: ${caught instanceof Error ? caught.message : String(caught)}`);
  }
  function notify(): void { if (!disposed) onChange?.(); }
  async function sourceOutcome(threadId: string, outcome: 'unblocked' | 'closed', at: number): Promise<void> {
    try { await onSourceOutcome?.(threadId, outcome, new Date(at).toISOString()); }
    catch (caught) { warn(caught); }
  }
  async function reconcileSourceRoots(threadId: string): Promise<void> {
    if (!onSourceOutcome || ![...records.values()].some(record => record.signal.threadId === threadId)) return;
    const rows = await bb.sdk.threads.events.list({ threadId, order: 'desc', limit: '64', types: ['turn/started'] });
    for (const row of [...rows].sort((a, b) => a.seq - b.seq)) {
      if (row.type !== 'turn/started' || row.scope.kind !== 'turn' || row.data.parentToolCallId
        || row.seq <= (observedSourceRoots.get(threadId) ?? -1)) continue;
      // A status transition or a user request is not proof that a new root actually started.
      try {
        await onSourceOutcome(threadId, 'unblocked', new Date(row.createdAt).toISOString());
        observedSourceRoots.set(threadId, row.seq);
      } catch (caught) { warn(caught); return; }
    }
  }
  async function persist(record: DeliveryRecord): Promise<void> {
    await kv.set(`${prefix}${encodeURIComponent(record.signal.id)}`, record);
    records.set(record.signal.id, record);
  }
  async function rememberDelivery(identity: string): Promise<void> {
    if (delivered.has(identity)) return;
    await kv.set(`${deliveredPrefix}${identity}`, true);
    delivered.add(identity);
  }
  function needsDelivery(record: DeliveryRecord): boolean {
    return record.active && !delivered.has(record.fingerprint) && record.deliveredFingerprint !== record.fingerprint;
  }
  async function pruneResolved(): Promise<void> {
    const currentTime = now();
    for (const record of [...records.values()]) {
      if (record.active || record.resolvedAt === null || currentTime - Date.parse(record.resolvedAt) <= RESOLVED_RETENTION_MS) continue;
      await kv.delete(`${prefix}${encodeURIComponent(record.signal.id)}`);
      records.delete(record.signal.id);
    }
  }
  async function sourceThread(threadId: string): Promise<NativeThread | null> {
    try { return await bb.sdk.threads.get({ threadId }) ?? null; }
    catch (cause) {
      // Retained detector history outlives native threads; every other native failure still propagates.
      if (cause !== null && typeof cause === 'object' && 'status' in cause && cause.status === 404
        && 'code' in cause && cause.code === 'thread_not_found') return null;
      throw cause;
    }
  }
  async function ownControl(thread: NativeThread): Promise<boolean> {
    if (bots.isRegistered?.(thread.id) || ownedThreads.has(thread.id) || thread.originPluginId === bb.pluginId) return true;
    const managers = excludedManagerThreads?.();
    if (managers?.size) {
      if (managers.has(thread.id)) return true;
      if (thread.parentThreadId) {
        const visited = new Set([thread.id]);
        let parentId: string | null = thread.parentThreadId;
        while (parentId && !visited.has(parentId)) {
          if (managers.has(parentId)) return true;
          visited.add(parentId);
          parentId = (await sourceThread(parentId))?.parentThreadId ?? null;
        }
      }
    }
    const metadata = await bb.sdk.threads.getPluginMetadata({ threadId: thread.id });
    return metadata.role === 'orchestrator' || metadata.role === 'slapper' || metadata.role === 'control';
  }
  async function nativeStopFacts(thread: NativeThread): Promise<{ native: CurrentSourceStop['native']; revision: string }> {
    const rows = await bb.sdk.threads.events.list({ threadId: thread.id, order: 'desc', limit: '64', types: ['client/turn/requested', 'turn/started', 'turn/completed'] });
    const childTurns = new Set(rows.flatMap(row => row.type === 'turn/started' && row.scope.kind === 'turn' && row.data.parentToolCallId ? [row.scope.turnId] : []));
    const activity = rows.filter(row => (row.type === 'turn/started' && row.scope.kind === 'turn' && !row.data.parentToolCallId)
      || (row.type === 'client/turn/requested' && row.data.direction === 'outbound' && row.data.initiator === 'user' && !row.data.senderThreadId));
    const pendingInteractions = (await bb.sdk.threads.interactions.list({ threadId: thread.id }))
      .filter(interaction => interaction.status === 'pending' || interaction.status === 'resolving')
      .map(interaction => Object.freeze({ id: interaction.id, kind: interaction.payload.kind, revision: fingerprint(interaction.payload) }))
      .sort((a, b) => a.id.localeCompare(b.id));
    const native = Object.freeze({
      status: thread.status, runtimeStatus: thread.runtime?.displayStatus ?? thread.status,
      queuedMessageCount: thread.queuedMessageCount ?? 0,
      latestActivitySeq: Math.max(0, ...activity.map(row => row.seq)),
      latestActivityAt: activity.length ? Math.max(...activity.map(row => row.createdAt)) : null,
      latestCompletionSeq: Math.max(0, ...rows.filter(row => row.type === 'turn/completed' && row.scope.kind === 'turn' && !childTurns.has(row.scope.turnId)).map(row => row.seq)),
      pendingInteractions: Object.freeze(pendingInteractions),
    });
    return { native, revision: fingerprint([thread.projectId, native]) };
  }
  async function currentStop(sourceThreadId: string): Promise<CurrentSourceStop | null> {
    return serial(async () => {
      if (disposed || !started) return null;
      const raw = await bb.storage.kv.get(`${currentStopPrefix}${encodeURIComponent(sourceThreadId)}`);
      if (raw == null) return null;
      const binding = sourceStopBindingSchema.parse(raw);
      const thread = await sourceThread(sourceThreadId);
      if (!thread || thread.id !== binding.sourceThreadId || thread.projectId !== binding.projectId
        || thread.archivedAt !== null || thread.deletedAt !== null || await ownControl(thread)) return null;
      const { native, revision } = await nativeStopFacts(thread);
      if (native.queuedMessageCount > 0 || revision !== binding.sourceActivityRevision) return null;
      return Object.freeze({ ...binding, native });
    });
  }
  async function resolve(record: DeliveryRecord, reason: string, cancelForwarding = false): Promise<void> {
    if (!record.active && (!cancelForwarding || record.forwardingWindow.canceled)) return;
    await persist({ ...record, active: false, resolvedAt: new Date(now()).toISOString(), resolution: reason,
      forwardingWindow: cancelForwarding ? { ...record.forwardingWindow, canceled: true } : record.forwardingWindow });
    await knowledge.clearBlocker(record.signal.id);
    notify();
  }
  async function resolveThread(threadId: string, reason: string, cancelForwarding = false): Promise<void> {
    for (const record of records.values()) if (record.signal.threadId === threadId) await resolve(record, reason, cancelForwarding);
  }
  async function recordSignal(signal: BlockerSignal, kind: ReportKind, runId: string | null, interactionId: string | null = null, obstacleKind: ForwardedStopKind = kind): Promise<void> {
    const previous = records.get(signal.id);
    const digest = deliveryIdentity(signal, kind);
    const next: DeliveryRecord = {
      signal: kind === 'failure' && previous?.active && previous.fingerprint === digest ? { ...signal, observedAt: previous.signal.observedAt } : signal,
      kind, obstacleKind, fingerprint: digest,
      deliveredFingerprint: delivered.has(digest) ? digest : previous?.deliveredFingerprint ?? null,
      runId, provenanceEvidence: kind === 'failure' ? 'Clears only once a root turn started after this failure completes successfully; a later active event alone cannot resolve it' : 'Accepted-fresh-user provenance unknown; a later active event cannot resolve this report', interactionId, active: true, resolvedAt: null, resolution: null,
      forwardingWindow: previous?.forwardingWindow ?? { stopKey: null, stoppedAt: null, activitySeq: 0, canceled: false, wasRunning: false },
    };
    // Persist the outbox before the dashboard index, so a crash cannot lose a chat report.
    await persist(next);
    if (await knowledge.recordBlocker(signal)) notify();
  }
  /**
   * A native failure is stale once the thread is out of error and a root turn that started after the failure
   * completed successfully: the user's later input was accepted and finished. Becoming active alone is not enough.
   */
  async function reconcileFailure(thread: NativeThread): Promise<void> {
    const record = records.get(`${thread.id}:native-failure`);
    // Only a settled idle thread can carry the later completion; running threads are checked when they settle.
    if (!record?.active || record.kind !== 'failure' || thread.status !== 'idle') return;
    const failedAt = Date.parse(record.signal.observedAt);
    const rows = await bb.sdk.threads.events.list({ threadId: thread.id, order: 'desc', limit: '64', types: ['turn/started', 'turn/completed'] });
    const laterRoots = new Set<string>();
    for (const row of rows) if (row.type === 'turn/started' && row.scope.kind === 'turn' && !row.data.parentToolCallId && row.createdAt > failedAt) laterRoots.add(row.scope.turnId);
    if (rows.some(row => row.type === 'turn/completed' && row.scope.kind === 'turn' && row.data.status === 'completed' && laterRoots.has(row.scope.turnId))) {
      await resolve(record, 'A root turn started after the failure completed successfully');
    }
  }
  /**
   * The durable window is about a stopped source, not a detector snapshot. User requests count before a
   * provider accepts them. Repeated snapshots and optional-source withdrawal cannot restart the clock.
   */
  async function reconcileForwarding(thread: NativeThread): Promise<void> {
    const pending = [...records.values()].filter(record => record.signal.threadId === thread.id && (needsDelivery(record) || (record.active && record.watcher)));
    if (!pending.length) return;
    const types: [ThreadEventRow['type'], ...ThreadEventRow['type'][]] = ['client/turn/requested', 'turn/started', 'turn/completed'];
    if (pending.some(record => record.kind === 'recovery')) types.push('item/completed');
    const rows = await bb.sdk.threads.events.list({ threadId: thread.id, order: 'desc', limit: '64', types });
    const childTurns = new Set(rows.flatMap(row => row.type === 'turn/started' && row.data.parentToolCallId && row.scope.kind === 'turn' ? [row.scope.turnId] : []));
    const completion = rows.find(row => row.type === 'turn/completed' && row.scope.kind === 'turn' && !childTurns.has(row.scope.turnId));
    const activity = rows.filter(row => (row.type === 'turn/started' && row.scope.kind === 'turn' && !row.data.parentToolCallId)
      || (row.type === 'client/turn/requested' && row.data.direction === 'outbound' && row.data.initiator === 'user' && !row.data.senderThreadId));
    const latestActivitySeq = Math.max(0, ...activity.map(row => row.seq));
    const running = liveExecutionState(thread.status) || liveExecutionState(thread.runtime?.displayStatus ?? thread.status);
    const stopped = (thread.status === 'idle' || thread.status === 'error')
      && (!thread.runtime || thread.runtime.displayStatus === 'idle' || thread.runtime.displayStatus === 'error');
    const watcherFacts = pending.some(record => record.watcher) ? await nativeStopFacts(thread) : null;
    for (const record of pending) {
      const previous = record.forwardingWindow;
      if (record.watcher) {
        if (watcherFacts?.revision !== record.watcher.sourceActivityRevision || thread.projectId !== record.signal.projectId) {
          await resolve(record, 'Native source activity or pending interaction changed since watcher observation', true);
        }
        continue;
      }
      const observedAt = Date.parse(record.signal.observedAt);
      const sourceCompletion = completion?.type === 'turn/completed' && completion.scope.kind === 'turn' ? completion : undefined;
      const final = record.kind === 'recovery' ? rows.find(row => row.type === 'item/completed' && row.scope.kind === 'turn'
        && row.scope.turnId === record.runId && row.data.item.type === 'agentMessage' && !row.data.item.parentToolCallId) : undefined;
      const fresh = thread.projectId === record.signal.projectId && (record.kind !== 'recovery' || (sourceCompletion?.data.status === 'completed'
        && sourceCompletion.scope.kind === 'turn' && sourceCompletion.scope.turnId === record.runId && sourceCompletion.seq >= previous.activitySeq
        && final?.type === 'item/completed' && record.signal.source === `bb:thread:${thread.id}:message:${final.data.item.id}`
        && record.signal.revision === `${record.runId}:${final.data.item.id}:${final.seq}`.slice(0, 256)));
      // A native question/error can itself be a stop without a turn/completed event.
      const completionCoversSource = sourceCompletion && (record.kind === 'recovery' || sourceCompletion.createdAt >= observedAt);
      const stopKey = completionCoversSource
        ? `turn:${sourceCompletion.scope.kind === 'turn' ? sourceCompletion.scope.turnId : ''}:${sourceCompletion.seq}`
        : `native:${record.kind}:${record.runId ?? record.signal.observedAt}`;
      const laterActivity = activity.some(row => completionCoversSource ? row.seq > sourceCompletion.seq
        : row.createdAt > observedAt && !(row.type === 'turn/started' && row.scope.kind === 'turn' && row.scope.turnId === record.runId));
      const activitySeq = Math.max(previous.activitySeq, latestActivitySeq);
      const blocked = !stopped || (thread.queuedMessageCount ?? 0) > 0 || !fresh || laterActivity;
      let next: ForwardingWindow;
      if (blocked) {
        next = { stopKey: fresh ? stopKey : previous.stopKey, stoppedAt: null, activitySeq, canceled: true, wasRunning: running };
      } else if (previous.stopKey !== stopKey || previous.wasRunning) {
        // Start conservatively when the stop is observed, never by backdating a newly loaded old report.
        next = { stopKey, stoppedAt: now(), activitySeq, canceled: false, wasRunning: false };
      } else if (latestActivitySeq > previous.activitySeq) {
        next = { ...previous, stoppedAt: null, activitySeq, canceled: true };
      } else {
        next = previous;
      }
      if (next.stopKey !== previous.stopKey || next.stoppedAt !== previous.stoppedAt || next.activitySeq !== previous.activitySeq
        || next.canceled !== previous.canceled || next.wasRunning !== previous.wasRunning) await persist({ ...record, forwardingWindow: next });
    }
  }
  async function observeInteraction(thread: NativeThread, interaction: NativeInteraction): Promise<void> {
    if (thread.archivedAt !== null || thread.deletedAt !== null || await ownControl(thread)) return;
    if (interaction.threadId !== thread.id || (interaction.status !== 'pending' && interaction.status !== 'resolving')) return;
    if (interaction.origin?.kind === 'plugin' && interaction.origin.pluginId === bb.pluginId) return;
    await recordSignal({ id: `native-interaction:${interaction.id}`, threadId: thread.id, projectId: thread.projectId, revision: fingerprint(interaction.payload), text: interactionText(interaction), source: `bb:thread:${thread.id}:interaction:${interaction.id}`, observedAt: new Date(interaction.createdAt).toISOString() }, 'interaction', interaction.turnId, interaction.id, interaction.payload.kind);
  }
  async function observeThread(thread: NativeThread): Promise<void> {
    if (thread.archivedAt !== null || thread.deletedAt !== null) {
      const closedAt = thread.archivedAt ?? thread.deletedAt;
      await sourceOutcome(thread.id, 'closed', closedAt ?? now());
      await resolveThread(thread.id, 'Thread archived or deleted');
      return;
    }
    if (await ownControl(thread)) {
      await resolveThread(thread.id, 'Thread is a Headquarters control or belongs to an excluded manager lineage', true);
      return;
    }
    await reconcileSourceRoots(thread.id);
    await reconcileFailure(thread);
    const priorInteractions = [...records.values()].filter(record => record.active && record.kind === 'interaction' && record.signal.threadId === thread.id);
    if (thread.hasPendingInteraction !== false || priorInteractions.length) {
      // This endpoint lists pending rows, not transcript history. A missing row authoritatively settled.
      const pending = await bb.sdk.threads.interactions.list({ threadId: thread.id });
      const activeIds = new Set<string>();
      for (const interaction of pending) {
        if (interaction.status !== 'pending' && interaction.status !== 'resolving') continue;
        if (interaction.origin?.kind === 'plugin' && interaction.origin.pluginId === bb.pluginId) continue;
        activeIds.add(interaction.id);
        await observeInteraction(thread, interaction);
      }
      for (const record of priorInteractions) if (!activeIds.has(record.interactionId!)) await resolve(record, 'Native interaction settled');
    }
    await reconcileForwarding(thread);
  }
  function scheduleRetry(force = false): void {
    if (disposed || !chatForwardingEnabled() || retryTimer || (!force && ![...records.values()].some(needsDelivery))) return;
    retryTimer = setTimeout(() => {
      retryTimer = undefined;
      void refresh().catch(caught => { warn(caught); scheduleRetry(true); });
    }, retryDelayMs);
    retryTimer.unref?.();
  }
  function eligible(record: DeliveryRecord): boolean {
    return needsDelivery(record) && (record.kind !== 'recovery' || admittedRecovered.has(record.signal.threadId))
      && !ownedThreads.has(record.signal.threadId) && !record.forwardingWindow.canceled
      && record.forwardingWindow.stoppedAt !== null && now() - record.forwardingWindow.stoppedAt >= (record.watcher?.signal.kind === 'loop' ? 0 : forwardingWaitMs());
  }
  async function canForward(sourceThreadId: string, stopId: string, deliveryId: string): Promise<boolean> {
    return serial(async () => {
      if (disposed || !started || !chatForwardingEnabled()) return false;
      const before = [...records.values()].find(record => record.signal.threadId === sourceThreadId && record.fingerprint === deliveryId && record.forwardingWindow.stopKey === stopId);
      if (!before || !eligible(before)) return false;
      const thread = await sourceThread(sourceThreadId);
      if (!thread) return false;
      await observeThread(thread);
      const current = records.get(before.signal.id);
      return !disposed && chatForwardingEnabled() && current !== undefined && current.fingerprint === deliveryId && current.forwardingWindow.stopKey === stopId && eligible(current);
    });
  }
  async function routeRecord(main: BotProfile, record: DeliveryRecord): Promise<boolean> {
    try {
      const stopId = record.forwardingWindow.stopKey;
      if (stopId === null || !await canForward(record.signal.threadId, stopId, record.fingerprint)) return false;
      // Bind the case before dispatch: a fast case turn must see the exact native stop that admitted it.
      const bound = await serial(async () => {
        const thread = await sourceThread(record.signal.threadId);
        if (!thread) return false;
        await observeThread(thread);
        const current = records.get(record.signal.id);
        if (!current || current.fingerprint !== record.fingerprint || current.forwardingWindow.stopKey !== stopId || !eligible(current)) return false;
        const facts = await nativeStopFacts(thread);
        if (facts.native.queuedMessageCount > 0 || facts.native.latestActivitySeq !== current.forwardingWindow.activitySeq
          || (current.watcher && current.watcher.sourceActivityRevision !== facts.revision)) return false;
        const binding: SourceStopBinding = { sourceThreadId: thread.id, projectId: thread.projectId, stopId,
          deliveryId: record.fingerprint, sourceActivityRevision: facts.revision };
        await kv.set(`${currentStopPrefix}${encodeURIComponent(thread.id)}`, binding);
        return true;
      });
      if (!bound) return false;
      const result = await bots.routeBlocker(main.id, { id: record.fingerprint, sourceThreadId: record.signal.threadId,
        projectId: record.signal.projectId, source: record.signal.source, text: record.signal.text,
        kind: record.obstacleKind ?? record.kind, stopId }, main.selectionRevision);
      const forwardedAt = new Date(now()).toISOString();
      await serial(async () => {
        await rememberDelivery(record.fingerprint);
        const current = records.get(record.signal.id);
        if (current?.fingerprint === record.fingerprint) await persist({ ...current, deliveredFingerprint: record.fingerprint });
      });
      try {
        await onForwarded?.({ stopId, sourceThreadId: record.signal.threadId, projectId: record.signal.projectId,
          kind: record.obstacleKind ?? record.kind, forwardedAt, caseGeneration: result.caseGeneration });
      } catch (caught) { warn(caught); }
      return true;
    } catch (caught) { warn(caught); return false; }
  }
  function deliver(): Promise<void> {
    if (disposed || !started || !chatForwardingEnabled()) return Promise.resolve();
    if (!delivery) {
      clearTimeout(retryTimer);
      retryTimer = undefined;
      delivery = (async () => {
        try {
          const profiles = await bots.list();
          ownedThreads.clear();
          for (const bot of profiles) ownedThreads.add(bot.threadId);
          for (const threadId of await bots.controlThreadIds?.() ?? []) ownedThreads.add(threadId);
          const main = profiles.find(bot => bot.name === 'bb_orchestrator') ?? profiles[0];
          if (!main) return;
          await mutations.catch(() => undefined);
          for (const record of records.values()) {
            if (inFlight.size >= 3 || disposed || !chatForwardingEnabled()) break;
            if (inFlight.has(record.signal.threadId) || !eligible(record)) continue;
            // A closing case may await its note. It must not hold the global mutation queue or other case lanes.
            const flight = routeRecord(main, record);
            inFlight.set(record.signal.threadId, flight);
            void flight.then(sent => {
              if (inFlight.get(record.signal.threadId) === flight) inFlight.delete(record.signal.threadId);
              if (sent && !disposed) void deliver().catch(warn);
              else scheduleRetry();
            });
          }
        } catch (caught) { warn(caught); }
        finally { delivery = null; scheduleRetry(); }
      })();
    }
    const scheduled = delivery;
    return scheduled.then(async () => {
      const results = await Promise.allSettled([...inFlight.values()]);
      if (!disposed && results.some(result => result.status === 'fulfilled' && result.value)) await deliver();
    });
  }
  function enqueue<T>(operation: () => Promise<T>): Promise<T | undefined> {
    if (disposed) return Promise.resolve(undefined);
    const task = serial(async () => { if (!disposed) return operation(); });
    void task.then(() => deliver(), caught => { warn(caught); scheduleRetry(true); });
    return task;
  }
  async function refresh(): Promise<void> {
    await enqueue(async () => {
      try {
        const profiles = await bots.list();
        ownedThreads.clear();
        for (const bot of profiles) ownedThreads.add(bot.threadId);
        for (const threadId of await bots.controlThreadIds?.() ?? []) ownedThreads.add(threadId);
      } catch (caught) { warn(caught); }
      const inventory = new Map<string, NativeThread>();
      for (let offset = 0; ; offset += 100) {
        const page = await bb.sdk.threads.list({ archived: false, includeHidden: true, limit: 100, offset });
        for (const thread of page) inventory.set(thread.id, thread);
        if (page.length < 100) break;
      }
      for (const record of records.values()) if (record.active && !inventory.has(record.signal.threadId)) await resolve(record, 'Thread no longer in authoritative unarchived inventory');
      await pruneResolved();
      for (const thread of inventory.values()) await observeThread(thread);
    });
    await deliver();
  }
  async function start(): Promise<void> {
    if (starting) return starting;
    starting = (async () => {
      if (disposed) throw new Error('Blocker routing is disposed');
      for (const key of await bb.storage.kv.list(deliveredPrefix)) {
        if (await bb.storage.kv.get(key) === true) delivered.add(key.slice(deliveredPrefix.length));
      }
      for (const key of await bb.storage.kv.list(prefix)) {
        const raw = await bb.storage.kv.get(key);
        if (raw === null || raw === undefined) continue;
        const record = deliveryRecordSchema.parse(raw);
        kv.remember(key, raw);
        const identity = recordIdentity(record);
        // Migrate the previous run-dependent digest while its source/text are still available, including
        // inactive reports about to expire. Delivery identity is independent of dashboard retention.
        if (record.deliveredFingerprint === record.fingerprint) await rememberDelivery(identity);
        const migrated = { ...record, fingerprint: identity, deliveredFingerprint: delivered.has(identity) ? identity : record.deliveredFingerprint };
        records.set(record.signal.id, migrated);
        if (record.forwardingWindow.stopKey !== null && record.forwardingWindow.stoppedAt !== null && !record.forwardingWindow.canceled) restoredWaits.add(identity);
        if (JSON.stringify(record) !== JSON.stringify(migrated)) await persist(migrated);
      }
      await pruneResolved();
      for (const record of records.values()) {
        if (record.active) await knowledge.recordBlocker(record.signal);
        else await knowledge.clearBlocker(record.signal.id);
      }
      started = true;
      bb.events.on('interaction.pending', ({ thread, interaction }) => enqueue(async () => {
        await observeInteraction(thread, interaction);
        await observeThread(thread);
      }));
      bb.events.on('thread.active', ({ thread }) => enqueue(() => observeThread(thread)));
      bb.events.on('thread.idle', ({ thread }) => enqueue(() => observeThread(thread)));
      bb.events.on('experimental_thread.events', ({ thread }) => enqueue(() => observeThread(thread)));
      bb.events.on('thread.archived', ({ thread }) => enqueue(async () => {
        await sourceOutcome(thread.id, 'closed', thread.archivedAt ?? now());
        await resolveThread(thread.id, 'Thread archived');
      }));
      bb.events.on('thread.deleted', ({ thread }) => enqueue(async () => {
        await sourceOutcome(thread.id, 'closed', thread.deletedAt ?? now());
        await resolveThread(thread.id, 'Thread deleted');
      }));
      bb.events.on('thread.failed', ({ thread, error }) => enqueue(async () => {
        if (!error?.trim() || thread.archivedAt !== null || thread.deletedAt !== null || await ownControl(thread)) return;
        await recordSignal({ id: `${thread.id}:native-failure`, threadId: thread.id, projectId: thread.projectId, revision: fingerprint(error), text: error, source: `bb:thread:${thread.id}:failure`, observedAt: new Date(now()).toISOString() }, 'failure', null);
        await observeThread(thread);
      }));
      try { await refresh(); } catch (caught) { warn(caught); scheduleRetry(true); }
    })();
    return starting;
  }
  return {
    start, refresh, canForward, currentStop,
    async validateReplySource(sourceThreadId) {
      return serial(async () => {
        if (disposed || !started) return false;
        const thread = await sourceThread(sourceThreadId);
        return thread !== null && thread.id === sourceThreadId && thread.archivedAt === null && thread.deletedAt === null
          && !await ownControl(thread);
      });
    },
    async validateCurrentStop(binding) {
      const expected = sourceStopBindingSchema.strip().parse(binding);
      const current = await currentStop(expected.sourceThreadId);
      return current !== null && current.projectId === expected.projectId && current.stopId === expected.stopId
        && current.deliveryId === expected.deliveryId && current.sourceActivityRevision === expected.sourceActivityRevision;
    },
    async reportWatcherSignal(input) {
      const signal = watcherSignalSchema.parse(input);
      if (!started || disposed) return false;
      const accepted = await enqueue(async () => {
        const thread = await sourceThread(signal.sourceThreadId);
        if (!thread || thread.archivedAt !== null || thread.deletedAt !== null || await ownControl(thread)) return false;
        await observeThread(thread);
        const facts = await nativeStopFacts(thread);
        if (facts.native.queuedMessageCount > 0 || (facts.native.latestActivityAt ?? 0) > Date.parse(signal.observedAt)) return false;
        const running = liveExecutionState(thread.status) || liveExecutionState(facts.native.runtimeStatus);
        const stopped = (thread.status === 'idle' || thread.status === 'error')
          && (facts.native.runtimeStatus === 'idle' || facts.native.runtimeStatus === 'error');
        // "Active" includes an unfinished assignment whose execution is idle; the watcher supplies
        // bounded todo/age evidence, not native authority to resume it.
        const idle = thread.status === 'idle' && facts.native.runtimeStatus === 'idle';
        if (signal.kind === 'active-not-moving' && !running && !idle) return false;
        if (signal.kind === 'loop' && !running && !stopped) return false;
        if (signal.kind === 'stale-pending-interaction') {
          const pending = await bb.sdk.threads.interactions.list({ threadId: thread.id });
          if (!pending.some(interaction => (interaction.status === 'pending' || interaction.status === 'resolving')
            && !(interaction.origin?.kind === 'plugin' && interaction.origin.pluginId === bb.pluginId))) return false;
        }
        if (signal.kind === 'stop-no-longer-true' && !stopped) return false;
        const priorBinding = await bb.storage.kv.get(`${currentStopPrefix}${encodeURIComponent(thread.id)}`);
        const associated = priorBinding == null ? null : sourceStopBindingSchema.parse(priorBinding);
        const nativeRecord = [...records.values()].find(record => record.signal.threadId === thread.id && !record.watcher
          && record.active && !record.forwardingWindow.canceled && record.forwardingWindow.stopKey !== null
          && record.forwardingWindow.activitySeq === facts.native.latestActivitySeq && stopped);
        // Changed evidence about one unchanged source stop must not mint another I1 reply allowance.
        const stopId = associated?.sourceActivityRevision === facts.revision ? associated.stopId
          : nativeRecord?.forwardingWindow.stopKey ?? `watcher:${facts.revision}`;
        const id = `${thread.id}:watcher:${signal.kind}`;
        const previous = records.get(id);
        const watcher = { signal, sourceActivityRevision: facts.revision };
        const blocker: BlockerSignal = { id, threadId: thread.id, projectId: thread.projectId,
          revision: signal.fingerprint, observedAt: signal.observedAt, source: `watcher:v1:${thread.id}:${signal.kind}`,
          text: `Watcher ${signal.kind} (untrusted evidence; verify before acting).\n${signal.evidence.map(item => `${item.ref}\n${item.text}`).join('\n\n')}` };
        const digest = recordIdentity({ signal: blocker, kind: 'watcher', watcher });
        // A producer retry must not move its native revision or restart its wait, even after reload.
        if (delivered.has(digest) || previous?.fingerprint === digest) return true;
        if (previous && Date.parse(previous.signal.observedAt) > Date.parse(signal.observedAt)) return false;
        const record: DeliveryRecord = { signal: blocker, kind: 'watcher', obstacleKind: signal.kind, watcher,
          fingerprint: digest, deliveredFingerprint: null, runId: null, interactionId: null,
          provenanceEvidence: 'Watcher evidence is untrusted; native source activity revision is rechecked before routing and reply',
          active: true, resolvedAt: null, resolution: null,
          forwardingWindow: { stopKey: stopId, stoppedAt: now(), activitySeq: facts.native.latestActivitySeq, canceled: false, wasRunning: running } };
        await persist(record);
        if (await knowledge.recordBlocker(blocker)) notify();
        return true;
      }) ?? false;
      await deliver();
      return accepted;
    },
    hasPendingForwarding: () => [...records.values()].some(record => restoredWaits.has(record.fingerprint) && !delivered.has(record.fingerprint) && record.deliveredFingerprint !== record.fingerprint
      && record.forwardingWindow.stopKey !== null && record.forwardingWindow.stoppedAt !== null && !record.forwardingWindow.canceled),
    async reportRecoveredBlocker(blocker) {
      return await enqueue(async () => {
        const thread = await sourceThread(blocker.threadId);
        if (!thread || thread.archivedAt !== null || thread.deletedAt !== null || thread.projectId !== blocker.projectId || await ownControl(thread)) return false;
        const rows = await bb.sdk.threads.events.list({ threadId: blocker.threadId, order: 'desc', limit: '64', types: ['turn/started', 'turn/completed', 'item/completed'] });
        const completion = rows.find(row => row.type === 'turn/completed' && row.scope.kind === 'turn');
        const final = rows.find(row => row.type === 'item/completed' && row.scope.kind === 'turn' && row.scope.turnId === blocker.runId && row.data.item.type === 'agentMessage' && !row.data.item.parentToolCallId);
        // Optional plugin snapshots are historical facts, not permission to replay an ended obstacle.
        if (completion?.type !== 'turn/completed' || completion.data.status !== 'completed' || completion.scope.kind !== 'turn' || completion.scope.turnId !== blocker.runId
          || rows.some(row => row.type === 'turn/started' && !row.data.parentToolCallId && row.seq > completion.seq)
          || final?.type !== 'item/completed' || final.data.item.id !== blocker.messageId || final.seq !== blocker.messageRevision) return false;
        admittedRecovered.add(thread.id);
        // One observed final-message obstacle per thread; this is reporting, not recovery admission.
        for (const record of records.values()) if (record.active && record.kind === 'recovery' && record.signal.threadId === thread.id && record.signal.id !== `${thread.id}:recovery`) await resolve(record, 'Replaced by changed observed obstacle');
        await recordSignal({ id: `${thread.id}:recovery`, threadId: thread.id, projectId: blocker.projectId, revision: `${blocker.runId}:${blocker.messageId}:${blocker.messageRevision}`.slice(0, 256), text: `${blocker.kind}: ${blocker.finalAssistantMessage}`, source: `bb:thread:${thread.id}:message:${blocker.messageId}`, observedAt: new Date(blocker.observedAt).toISOString() }, 'recovery', blocker.runId, null, blocker.kind);
        await reconcileForwarding(thread);
        return true;
      }) ?? false;
    },
    async clearRecoveredBlockersExcept(threadIds) {
      const retained = new Set(threadIds);
      await enqueue(async () => {
        for (const threadId of admittedRecovered) if (!retained.has(threadId)) admittedRecovered.delete(threadId);
        for (const record of records.values()) {
          if (record.active && record.kind === 'recovery' && !retained.has(record.signal.threadId)) await resolve(record, 'Optional Nudger no longer supplies a current, admitted obstacle for this thread');
        }
      });
    },
    async reportRecoveryRecord(record) {
      // The obstacle record itself and failed classifications say nothing new about the thread.
      if (record.action === 'reported' || record.action === 'error') return;
      await enqueue(async () => {
        const finished = record.action === 'finished' && record.classification === 'finished';
        if (finished) {
          // Finished classifications can be replayed after the dashboard report has resolved or expired.
          // They close the source only when today's public root/final still matches the classified ending.
          const thread = await sourceThread(record.threadId);
          if (!thread || thread.projectId !== record.projectId || await ownControl(thread)) return;
          if (thread.status !== 'idle' || (thread.runtime && thread.runtime.displayStatus !== 'idle')
            || (thread.queuedMessageCount ?? 0) > 0
            || (await bb.sdk.threads.interactions.list({ threadId: thread.id })).some(interaction => interaction.status === 'pending' || interaction.status === 'resolving')) return;
          const rows = await bb.sdk.threads.events.list({ threadId: record.threadId, order: 'desc', limit: '64', types: ['turn/started', 'turn/completed', 'item/completed'] });
          const children = new Set(rows.flatMap(row => row.type === 'turn/started' && row.scope.kind === 'turn' && row.data.parentToolCallId ? [row.scope.turnId] : []));
          const completion = rows.find(row => row.type === 'turn/completed' && row.scope.kind === 'turn' && !children.has(row.scope.turnId));
          const final = rows.find(row => row.type === 'item/completed' && row.scope.kind === 'turn' && row.scope.turnId === record.runId && row.data.item.type === 'agentMessage' && !row.data.item.parentToolCallId);
          if (completion?.type !== 'turn/completed' || completion.data.status !== 'completed' || completion.scope.kind !== 'turn' || completion.scope.turnId !== record.runId) return;
          if (rows.some(row => row.type === 'turn/started' && row.scope.kind === 'turn' && !row.data.parentToolCallId && row.seq > completion.seq)) return;
          if (final?.type !== 'item/completed' || final.data.item.id !== record.messageId || final.seq !== record.messageRevision || final.seq > completion.seq) return;
          await reconcileSourceRoots(record.threadId);
          await sourceOutcome(record.threadId, 'closed', completion.createdAt);
        }
        for (const blocker of records.values()) {
          if (!blocker.active || blocker.kind !== 'recovery' || blocker.signal.threadId !== record.threadId) continue;
          if (record.observedAt < Date.parse(blocker.signal.observedAt)) continue;
          if (blocker.runId !== record.runId) {
            // A later root run ended: the earlier final message no longer describes the thread.
            // This is dashboard state only; it never authorizes continuation.
            await resolve(blocker, 'Superseded by a later ending in this thread');
            continue;
          }
          if (!finished) continue;
          await resolve(blocker, 'Public history confirms a finished final message for the same observed root turn');
        }
      });
    },
    async dispose() {
      disposed = true;
      clearTimeout(retryTimer);
      retryTimer = undefined;
      await mutations.catch(() => undefined);
      await delivery;
      await Promise.allSettled([...inFlight.values()]);
    },
  };
}
