import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { BbPluginApi, PluginThreadEventPayloads } from '@get-bb/plugin-sdk';
import { makeThreadResponse as makeNativeThreadResponse } from '@get-bb/plugin-sdk/testing';
import type { BotProfile, BotRuntime, ObstacleDelivery } from '../src/bot-contract.js';
import type { NudgerBlocker, NudgerRecord } from 'bb-plugin-nudger/contract';
import type { ThreadEventRow } from '../src/bot-contract.js';
import { createKnowledgeService } from '../src/knowledge.js';
import { createBlockerRoutingService, RESOLVED_RETENTION_MS, type BlockerRoutingOptions } from '../src/blocker-routing.js';
import { createForwardedStopStore } from '../src/forwarded-stops.js';
import { watcherSignalSchema, type WatcherSignal } from '../src/watcher-contract.js';

type NativeInteraction = PluginThreadEventPayloads['interaction.pending']['interaction'];
function makeThreadResponse(changes: Partial<ReturnType<typeof makeNativeThreadResponse>> & { hasPendingInteraction?: boolean } = {}) {
  const { hasPendingInteraction = false, ...native } = changes;
  return { ...makeNativeThreadResponse(native), hasPendingInteraction };
}
function question(id = 'question', threadId = 'work', text = 'Which scope should I use?'): NativeInteraction {
  return { id, threadId, turnId: 'turn', providerId: 'codex', providerThreadId: 'provider-thread', providerRequestId: id, status: 'pending', statusReason: null, createdAt: 1, resolvedAt: null, resolution: null, payload: { kind: 'user_question', questions: [{ id: 'scope', shortLabel: 'Scope', prompt: text, allowFreeText: true, multiSelect: false }] } };
}
function recovered(changes: Partial<NudgerBlocker> = {}): NudgerBlocker {
  return { recordId: 'record-1', threadId: 'work', projectId: 'project', runId: 'run-1', messageId: 'message-1', messageRevision: 1, kind: 'blocker', finalAssistantMessage: 'Access to the deployment target is denied.', observedAt: 10, ...changes };
}
function harness(values = new Map<string, unknown>(), { forwarding = true, waitMs = () => 0, now = Date.now(), lifecycle = false, onForwarded, onSourceOutcome, excludedManagerThreads, route }: { forwarding?: boolean; waitMs?: (() => number) | null; now?: number; lifecycle?: boolean; route?(obstacle: ObstacleDelivery): Promise<{ caseGeneration: number | null }> } & Pick<BlockerRoutingOptions, 'onForwarded' | 'onSourceOutcome' | 'excludedManagerThreads'> = {}) {
  const bot: BotProfile = { id: 'main-bot', name: 'bb_orchestrator', threadId: 'main', hostId: 'host', homePath: '/profile', providerId: 'hermes' };
  const threads = new Map([['work', makeThreadResponse({ id: 'work', projectId: 'project' })], ['main', makeThreadResponse({ id: 'main', projectId: 'project', originPluginId: 'orchestrator' })]]);
  const metadata = new Map<string, { role?: string }>();
  const history = new Map<string, ThreadEventRow[]>();
  const interactions = new Map<string, NativeInteraction[]>();
  const handlers = new Map<string, Array<(payload: unknown) => unknown>>();
  const reports: string[] = [];
  const deliveries: ObstacleDelivery[] = [];
  const warnings: string[] = [];
  let ready = true;
  let registered = true;
  let listUnavailable = false;
  let changed = 0;
  let routeAttempts = 0;
  let workLaunches = 0;
  let historyReads = 0;
  let clock = now;
  let beforeGet: ((threadId: string) => void) | undefined;
  const historyTypes: string[][] = [];
  const bots: BotRuntime & BlockerRoutingOptions['bots'] = {
    list: async () => { if (listUnavailable) throw new Error('Profiles temporarily unreadable'); return registered ? [bot] : []; },
    get: async () => bot,
    forCaller: async () => bot,
    readFiles: async (_bot, paths) => paths.map(() => null),
    writeFile: async () => { throw new Error('No model-home writes allowed'); },
    routeBlocker: async (botId, obstacle) => {
      routeAttempts++;
      assert.equal(botId, bot.id);
      if (!ready) throw new Error('Main is temporarily unready');
      if (route) return route(obstacle);
      deliveries.push(obstacle);
      reports.push(obstacle.text);
      return { caseGeneration: null };
    },
  };
  const bb = {
    pluginId: 'orchestrator',
    log: { warn: (message: string) => warnings.push(message) },
    storage: { kv: {
      get: async (key: string) => structuredClone(values.get(key)),
      set: async (key: string, value: unknown) => { values.set(key, structuredClone(value)); },
      delete: async (key: string) => { values.delete(key); },
      list: async (prefix = '') => [...values.keys()].filter(key => key.startsWith(prefix)),
    } },
    sdk: {
      projects: { list: async () => [] },
      threads: {
        list: async ({ archived, includeHidden, limit, offset }: { archived: boolean; includeHidden: boolean; limit: number; offset: number }) => {
          assert.equal(archived, false); assert.equal(includeHidden, true);
          return [...threads.values()].filter(thread => thread.archivedAt === null && thread.deletedAt === null).slice(offset, offset + limit);
        },
        get: async ({ threadId }: { threadId: string }) => { beforeGet?.(threadId); return threads.get(threadId); },
        getPluginMetadata: async ({ threadId }: { threadId: string }) => metadata.get(threadId) ?? {},
        interactions: { list: async ({ threadId }: { threadId: string }) => structuredClone(interactions.get(threadId) ?? []) },
        events: { list: async ({ threadId, types }: { threadId: string; types: string[] }) => { historyReads++; historyTypes.push(types); return history.get(threadId) ?? []; } },
        send: async () => { workLaunches++; throw new Error('Project work must not launch'); },
        stop: async () => { workLaunches++; throw new Error('User work must not stop'); },
      },
    },
    events: { on: (event: string, handler: (payload: unknown) => unknown) => { const listeners = handlers.get(event) ?? []; listeners.push(handler); handlers.set(event, listeners); } },
  } as unknown as BbPluginApi;
  const knowledge = createKnowledgeService(bb, bots, { confirmation: { confirm: async () => null, verify: async () => false } });
  const forwardedStops = createForwardedStopStore(bb.storage.kv, { now: () => clock });
  const routing = createBlockerRoutingService({
    bb, bots, knowledge, excludedManagerThreads, onChange: () => { changed++; },
    chatForwardingEnabled: () => forwarding, forwardingWaitMs: waitMs ?? undefined, now: () => clock,
    onForwarded: lifecycle ? async stop => { await forwardedStops.record(stop); await onForwarded?.(stop); } : onForwarded,
    onSourceOutcome: lifecycle ? async (threadId, outcome, at) => { await forwardedStops.settle(threadId, outcome, at); await onSourceOutcome?.(threadId, outcome, at); } : onSourceOutcome,
  });
  return {
    routing, knowledge, forwardedStops, threads, metadata, history, historyTypes, interactions, reports, deliveries, warnings, values,
    async report(blocker: NudgerBlocker) {
      history.set(blocker.threadId, [
        { id: 'observed-completion', threadId: blocker.threadId, seq: blocker.messageRevision + 1, createdAt: blocker.observedAt, scope: { kind: 'turn', turnId: blocker.runId }, type: 'turn/completed', data: { providerThreadId: 'provider-thread', status: 'completed' } },
        { id: 'observed-final', threadId: blocker.threadId, seq: blocker.messageRevision, createdAt: blocker.observedAt, scope: { kind: 'turn', turnId: blocker.runId }, type: 'item/completed', data: { providerThreadId: 'provider-thread', item: { id: blocker.messageId, type: 'agentMessage', text: blocker.finalAssistantMessage } } },
        ...(history.get(blocker.threadId) ?? []).filter(row => row.seq < blocker.messageRevision),
      ]);
      return routing.reportRecoveredBlocker(blocker);
    },
    async emit(event: string, payload: unknown) { for (const handler of handlers.get(event) ?? []) await handler(payload); },
    async blockers() { return (await knowledge.snapshot(bot.id)).blockers; },
    setReady(value: boolean) { ready = value; },
    setRegistered(value: boolean) { registered = value; },
    setListUnavailable(value: boolean) { listUnavailable = value; },
    setForwarding(value: boolean) { forwarding = value; },
    advanceTime(ms: number) { clock += ms; },
    setBeforeGet(callback: (threadId: string) => void) { beforeGet = callback; },
    counts() { return { changed, routeAttempts, workLaunches, historyReads }; },
  };
}

function watcher(changes: Partial<WatcherSignal> = {}): WatcherSignal {
  return { signalId: 'watcher-1', sourceThreadId: 'work', kind: 'loop',
    observedAt: new Date(1_000_000).toISOString(),
    evidence: [{ ref: 'bb:thread:work:event:3', text: 'The same failure happened three times.' }],
    fingerprint: 'three-identical-failures', ...changes };
}

test('paused chat forwarding keeps blockers on the dashboard without messaging Hermes', async t => {
  const h = harness(new Map(), { forwarding: false }); t.after(() => h.routing.dispose());
  await h.routing.start();
  const interaction = question();
  const thread = makeThreadResponse({ id: 'work', projectId: 'project', hasPendingInteraction: true });
  h.threads.set(thread.id, thread); h.interactions.set(thread.id, [interaction]);
  await h.emit('interaction.pending', { thread, interaction });
  await h.routing.refresh();
  assert.equal((await h.blockers())[0]?.id, 'native-interaction:question');
  assert.equal(h.counts().routeAttempts, 0);
  assert.deepEqual(h.reports, []);
});

test('forwarding changes reconcile pending items, keep disabled updates visible and deduplicate re-enabling', async t => {
  const h = harness(new Map(), { forwarding: false }); t.after(() => h.routing.dispose());
  await h.routing.start();
  const thread = makeThreadResponse({ id: 'work', projectId: 'project', hasPendingInteraction: true });
  const settled = question('settled', thread.id, 'Which environment should I use?');
  const pending = question('pending', thread.id, 'Which branch should I use?');
  h.threads.set(thread.id, thread); h.interactions.set(thread.id, [settled, pending]);
  await h.emit('interaction.pending', { thread, interaction: settled });
  await h.emit('interaction.pending', { thread, interaction: pending });
  assert.equal((await h.blockers()).length, 2);
  assert.equal(h.counts().routeAttempts, 0);

  // The old question settled while forwarding was off. Enabling must not send it.
  h.interactions.set(thread.id, [pending]);
  h.setForwarding(true);
  await h.routing.refresh();
  assert.equal(h.reports.length, 1);
  assert.match(h.reports[0]!, /Which branch should I use/);
  assert.doesNotMatch(h.reports[0]!, /Which environment should I use/);
  assert.deepEqual((await h.blockers()).map(blocker => blocker.id), ['native-interaction:pending']);

  h.setForwarding(false);
  const changed = question('pending', thread.id, 'Which release branch should I use?');
  h.interactions.set(thread.id, [changed]);
  await h.emit('interaction.pending', { thread, interaction: changed });
  await h.routing.refresh();
  assert.equal(h.reports.length, 1);
  assert.match((await h.blockers())[0]!.text, /Which release branch should I use/);
  h.setForwarding(true);
  await h.routing.refresh();
  assert.equal(h.reports.length, 2);
  assert.match(h.reports[1]!, /Which release branch should I use/);
  h.setForwarding(false);
  await h.routing.refresh();
  h.setForwarding(true);
  await h.routing.refresh();
  assert.equal(h.reports.length, 2);
  assert.equal(h.counts().workLaunches, 0);
});

test('native pending user input surfaces without a classifier, and settlement clears its active report', async t => {
  const h = harness(); t.after(() => h.routing.dispose());
  await h.routing.start();
  const interaction = question();
  const thread = makeThreadResponse({ id: 'work', projectId: 'project', hasPendingInteraction: true });
  h.threads.set(thread.id, thread); h.interactions.set(thread.id, [interaction]);
  await h.emit('interaction.pending', { thread, interaction });
  assert.equal((await h.blockers())[0]?.id, 'native-interaction:question');
  assert.ok(h.counts().changed > 0);
  await h.routing.refresh();
  assert.equal(h.reports.length, 1); assert.match(h.reports[0]!, /Which scope should I use/);
  h.interactions.set(thread.id, []);
  await h.emit('experimental_thread.events', { thread, sequence: 2 });
  await h.routing.refresh();
  assert.equal((await h.blockers()).length, 0);
  assert.equal(h.reports.length, 1);
  assert.ok(h.values.has('knowledge/blocker-history/native-interaction%3Aquestion'));
  assert.ok(h.counts().historyReads > 0); assert.equal(h.counts().workLaunches, 0);
  assert.ok(h.historyTypes.every(types => !types.includes('item/completed')));
});

test('content changes report once; revision-only and ordinary idle changes never wake Main', async t => {
  const h = harness(); t.after(() => h.routing.dispose()); await h.routing.start();
  await h.report(recovered()); await h.routing.refresh();
  assert.equal(h.reports.length, 1);
  await h.report(recovered({ messageRevision: 2 }));
  await h.emit('thread.idle', { thread: h.threads.get('work'), lastAssistantText: 'An unrelated message asking a question?' });
  await h.routing.refresh(); assert.equal(h.reports.length, 1);
  await h.report(recovered({ kind: 'permission', finalAssistantMessage: 'Please approve access to the deployment target.' }));
  await h.routing.refresh(); assert.equal(h.reports.length, 2);
  assert.equal((await h.blockers()).length, 1);
  assert.equal((await h.blockers())[0]?.text, 'permission: Please approve access to the deployment target.');
});

test('Main unready and send failures preserve durable delivery across restart', async t => {
  const h = harness(); h.setReady(false); await h.routing.start();
  await h.report(recovered()); await h.routing.refresh();
  assert.equal((await h.blockers()).length, 1); assert.equal(h.reports.length, 0);
  await h.routing.dispose();
  const resumed = harness(h.values); t.after(() => resumed.routing.dispose());
  resumed.history.set('work', h.history.get('work')!);
  await resumed.routing.start(); await resumed.routing.refresh();
  assert.deepEqual(resumed.reports, [], 'a saved optional report requires fresh producer admission after reload');
  await resumed.report(recovered()); await resumed.routing.refresh();
  assert.equal(resumed.reports.length, 1);
  await resumed.routing.refresh(); assert.equal(resumed.reports.length, 1);
});

test('pending signals survive absent Main registration and unreadable profile inventory', async t => {
  const h = harness(); t.after(() => h.routing.dispose());
  h.setRegistered(false); h.setListUnavailable(true);
  const thread = makeThreadResponse({ id: 'work', projectId: 'project', hasPendingInteraction: true });
  h.threads.set('work', thread); h.interactions.set('work', [question()]);
  await h.routing.start();
  assert.equal((await h.blockers()).length, 1); assert.equal(h.reports.length, 0);
  h.setListUnavailable(false); h.setRegistered(true); await h.routing.refresh();
  assert.equal(h.reports.length, 1);
});

test('own Main confirmations, own plugin requests, and role-marked controls cannot report recursively', async t => {
  const h = harness(); t.after(() => h.routing.dispose()); await h.routing.start();
  const main = makeThreadResponse({ id: 'main', projectId: 'project', hasPendingInteraction: true, originPluginId: 'orchestrator' });
  h.threads.set('main', main); h.interactions.set('main', [question('main-confirmation', 'main')]);
  await h.emit('interaction.pending', { thread: main, interaction: question('main-confirmation', 'main') });
  const ownRequest: NativeInteraction = { id: 'own-confirmation', threadId: 'work', turnId: null, status: 'pending', statusReason: null, createdAt: 1, resolvedAt: null, resolution: null, origin: { kind: 'plugin', pluginId: 'orchestrator', rendererId: 'confirm' }, payload: { kind: 'plugin', title: 'Approve exact plan', data: {} } };
  const work = makeThreadResponse({ id: 'work', projectId: 'project', hasPendingInteraction: true });
  h.threads.set('work', work); h.interactions.set('work', [ownRequest]);
  await h.emit('interaction.pending', { thread: work, interaction: ownRequest });
  const control = makeThreadResponse({ id: 'control', projectId: 'project', hasPendingInteraction: true });
  h.threads.set('control', control); h.metadata.set('control', { role: 'slapper' });
  h.interactions.set('control', [question('control-question', 'control')]);
  await h.emit('interaction.pending', { thread: control, interaction: question('control-question', 'control') });
  await h.emit('thread.failed', { thread: main, error: 'Approval rejected' });
  await h.routing.refresh();
  assert.equal(h.reports.length, 0); assert.equal((await h.blockers()).length, 0);
});

const fixtureManagerId = 'thr_fixture_manager';
const fixtureManagers = new Set([fixtureManagerId, 'thr_second_manager']);
const fixtureExclusions = { excludedManagerThreads: () => fixtureManagers };

test('only configured managers and their descendants are excluded, regardless of title', async t => {
  const defaultSettings = harness(); t.after(() => defaultSettings.routing.dispose());
  const h = harness(new Map(), fixtureExclusions); t.after(() => h.routing.dispose());
  const manager = makeThreadResponse({ id: fixtureManagerId, projectId: 'project', title: 'Ordinary work' });
  defaultSettings.threads.set(manager.id, manager);
  await defaultSettings.routing.start();
  assert.equal(await defaultSettings.routing.validateReplySource(manager.id), true);
  const child = makeThreadResponse({ id: 'child', projectId: 'project', parentThreadId: manager.id });
  const grandchild = makeThreadResponse({ id: 'grandchild', projectId: 'project', parentThreadId: child.id });
  const anotherManager = makeThreadResponse({ id: 'thr_second_manager', projectId: 'project' });
  for (const thread of [manager, child, grandchild, anotherManager]) h.threads.set(thread.id, thread);
  h.threads.set('work', makeThreadResponse({ id: 'work', projectId: 'project', title: 'Team manager' }));
  await h.routing.start();
  for (const thread of [manager, child, grandchild, anotherManager]) {
    assert.equal(await h.report(recovered({ threadId: thread.id })), false);
    await h.emit('thread.failed', { thread, error: 'Missing permission' });
    const interaction = question(`question-${thread.id}`, thread.id);
    h.interactions.set(thread.id, [interaction]);
    await h.emit('interaction.pending', { thread, interaction });
  }
  assert.equal(await h.report(recovered()), true);
  await h.routing.refresh();
  assert.deepEqual((await h.blockers()).map(blocker => blocker.threadId), ['work']);
  assert.deepEqual(h.deliveries.map(delivery => delivery.sourceThreadId), ['work']);
});

test('manager ancestry resolves restored pending forwarding without altering unrelated stops', async t => {
  const values = new Map<string, unknown>();
  const first = harness(values, { forwarding: false, waitMs: () => 60_000, now: 1_000_000 });
  const child = makeThreadResponse({ id: 'child', projectId: 'project' });
  const grandchild = makeThreadResponse({ id: 'grandchild', projectId: 'project', parentThreadId: child.id });
  for (const thread of [child, grandchild]) first.threads.set(thread.id, thread);
  await first.routing.start();
  for (const thread of [child, grandchild]) await first.report(recovered({ threadId: thread.id }));
  await first.report(recovered());
  await first.routing.dispose();
  const unrelatedKey = 'blocker-routing/report/work%3Arecovery';
  const unrelatedBefore = structuredClone(values.get(unrelatedKey));
  const resumed = harness(values, { ...fixtureExclusions, forwarding: false, waitMs: () => 60_000, now: 1_000_000 });
  t.after(() => resumed.routing.dispose());
  // The parent is archived, hence absent from inventory; native metadata still supplies the chain.
  resumed.threads.set(fixtureManagerId, makeThreadResponse({ id: fixtureManagerId, archivedAt: 1 }));
  resumed.threads.set(child.id, { ...child, parentThreadId: fixtureManagerId });
  resumed.threads.set(grandchild.id, grandchild);
  resumed.history.set('work', first.history.get('work')!);
  await resumed.routing.start();
  assert.deepEqual((await resumed.blockers()).map(blocker => blocker.threadId), ['work']);
  for (const thread of [child, grandchild]) {
    const record = values.get(`blocker-routing/report/${thread.id}%3Arecovery`) as { active: boolean; forwardingWindow: { canceled: boolean } };
    assert.equal(record.active, false);
    assert.equal(record.forwardingWindow.canceled, true);
  }
  assert.deepEqual(values.get(unrelatedKey), unrelatedBefore);
  // Only the unrelated wait remains. Removing it from this isolated restart proves excluded waits are gone.
  const excludedOnly = new Map([...values].filter(([key]) => !key.includes('work%3Arecovery')));
  const isolated = harness(excludedOnly, { ...fixtureExclusions, forwarding: false, now: 1_000_000 });
  t.after(() => isolated.routing.dispose());
  isolated.threads.set(child.id, { ...child, parentThreadId: fixtureManagerId });
  isolated.threads.set(grandchild.id, grandchild);
  await isolated.routing.start();
  assert.equal(isolated.routing.hasPendingForwarding(), false);
  assert.deepEqual(await isolated.blockers(), []);
  assert.deepEqual(resumed.deliveries, []);
});

test('later active work cannot resolve recovery or failure reports; only a later root turn that completes successfully clears the failure', async t => {
  const h = harness(); t.after(() => h.routing.dispose()); await h.routing.start();
  await h.report(recovered()); await h.routing.refresh();
  await h.emit('thread.active', { thread: makeThreadResponse({ id: 'work', projectId: 'project', status: 'active' }) });
  assert.equal((await h.blockers()).length, 1);
  await h.emit('thread.failed', { thread: h.threads.get('work'), error: 'Missing permission' });
  const later = Date.now() + 60_000;
  const started = (turnId: string, seq: number): ThreadEventRow => ({ id: `${turnId}-started`, threadId: 'work', seq, createdAt: later + seq, scope: { kind: 'turn', turnId }, type: 'turn/started', data: { providerThreadId: 'provider-thread' } });
  const completed = (turnId: string, seq: number, status: 'completed' | 'interrupted'): ThreadEventRow => ({ id: `${turnId}-completed`, threadId: 'work', seq, createdAt: later + seq, scope: { kind: 'turn', turnId }, type: 'turn/completed', data: { providerThreadId: 'provider-thread', status } });
  const before = h.history.get('work') ?? [];
  h.history.set('work', [started('run-2', 10), ...before]);
  await h.emit('thread.active', { thread: makeThreadResponse({ id: 'work', projectId: 'project', status: 'active' }) });
  assert.equal((await h.blockers()).length, 2);
  h.history.set('work', [completed('run-2', 11, 'interrupted'), started('run-2', 10), ...before]);
  await h.emit('thread.idle', { thread: h.threads.get('work'), lastAssistantText: null });
  assert.equal((await h.blockers()).length, 2);
  h.history.set('work', [completed('run-3', 13, 'completed'), started('run-3', 12), completed('run-2', 11, 'interrupted'), started('run-2', 10), ...before]);
  await h.emit('thread.idle', { thread: h.threads.get('work'), lastAssistantText: null });
  assert.deepEqual((await h.blockers()).map(blocker => blocker.id), ['work:recovery']);
  const failure = h.values.get('blocker-routing/report/work%3Anative-failure');
  assert.ok(failure && typeof failure === 'object' && 'active' in failure); assert.equal(failure.active, false);
  const outbox = h.values.get('blocker-routing/report/work%3Arecovery') as { active: boolean; provenanceEvidence: string };
  assert.equal(outbox.active, true);
  assert.match(outbox.provenanceEvidence, /provenance unknown/);
});

test('a persisted failure already followed by a successful root turn clears on start without new events', async t => {
  const failedAt = Date.parse('2026-10-11T13:45:43.459Z');
  const values = new Map<string, unknown>([['blocker-routing/report/work%3Anative-failure', {
    signal: { id: 'work:native-failure', threadId: 'work', projectId: 'project', revision: 'r1', text: 'Command turn.submit failed', source: 'bb:thread:work:failure', observedAt: new Date(failedAt).toISOString() },
    kind: 'failure', fingerprint: 'f', deliveredFingerprint: null, runId: null, provenanceEvidence: 'fixture', interactionId: null, active: true, resolvedAt: null, resolution: null,
  }]]);
  const h = harness(values, { forwarding: false }); t.after(() => h.routing.dispose());
  h.history.set('work', [
    { id: 'done', threadId: 'work', seq: 14387, createdAt: failedAt + 19_482_000, scope: { kind: 'turn', turnId: 't20' }, type: 'turn/completed', data: { providerThreadId: 'provider-thread', status: 'completed' } },
    { id: 'start', threadId: 'work', seq: 14067, createdAt: failedAt + 19_293_000, scope: { kind: 'turn', turnId: 't20' }, type: 'turn/started', data: { providerThreadId: 'provider-thread' } },
  ]);
  await h.routing.start();
  assert.deepEqual(await h.blockers(), []);
  const failure = values.get('blocker-routing/report/work%3Anative-failure');
  assert.ok(failure && typeof failure === 'object' && 'active' in failure); assert.equal(failure.active, false);
});

test('a changed source is reported even when obstacle wording is identical', async t => {
  const h = harness(); t.after(() => h.routing.dispose()); await h.routing.start();
  await h.report(recovered()); await h.routing.refresh();
  await h.report(recovered({ messageId: 'another-source' })); await h.routing.refresh();
  assert.equal(h.reports.length, 2);
  assert.match(h.deliveries[1]!.source, /message:another-source/);
});

test('native failures require actual error evidence and archive/delete cancel undelivered reports', async t => {
  const h = harness(); t.after(() => h.routing.dispose()); h.setReady(false); await h.routing.start();
  await h.emit('thread.failed', { thread: h.threads.get('work'), error: null });
  assert.equal((await h.blockers()).length, 0);
  await h.emit('thread.failed', { thread: h.threads.get('work'), error: 'Host rejected the request: access denied.' });
  assert.equal((await h.blockers())[0]?.text, 'Host rejected the request: access denied.');
  await h.emit('thread.archived', { thread: h.threads.get('work') });
  assert.equal((await h.blockers()).length, 0);
  await h.report(recovered());
  await h.emit('thread.deleted', { thread: h.threads.get('work') });
  h.setReady(true); await h.routing.refresh();
  assert.equal((await h.blockers()).length, 0); assert.equal(h.reports.length, 0);
});

test('the same run clears only with public finished evidence; a later ending in the thread supersedes the obstacle', async t => {
  const h = harness(); t.after(() => h.routing.dispose()); await h.routing.start();
  await h.report(recovered()); await h.routing.refresh();
  const finished: NudgerRecord = { id: 'finished-record', threadId: 'work', projectId: 'project', runId: 'run-1', messageId: 'finished-message', messageRevision: 3, observedAt: 30, classification: 'finished', action: 'finished', reason: 'Observed finished', detector: 'detector', judgment: null };
  await h.routing.reportRecoveryRecord(finished); assert.equal((await h.blockers()).length, 1);
  await h.routing.reportRecoveryRecord({ ...finished, action: 'discarded' }); assert.equal((await h.blockers()).length, 1);
  // Its own reported record, a failed classification and an older ending never supersede it.
  await h.routing.reportRecoveryRecord({ ...finished, runId: 'run-2', action: 'reported', classification: 'blocker' }); assert.equal((await h.blockers()).length, 1);
  await h.routing.reportRecoveryRecord({ ...finished, runId: 'run-2', action: 'error', classification: null }); assert.equal((await h.blockers()).length, 1);
  await h.routing.reportRecoveryRecord({ ...finished, runId: 'run-0', observedAt: 5 }); assert.equal((await h.blockers()).length, 1);
  h.history.set('work', [
    { id: 'completed', threadId: 'work', seq: 4, createdAt: 4, scope: { kind: 'turn', turnId: 'run-1' }, type: 'turn/completed', data: { providerThreadId: 'provider-thread', status: 'completed' } },
    { id: 'final', threadId: 'work', seq: 3, createdAt: 3, scope: { kind: 'turn', turnId: 'run-1' }, type: 'item/completed', data: { providerThreadId: 'provider-thread', item: { id: 'finished-message', type: 'agentMessage', text: 'Done.' } } },
  ]);
  await h.routing.reportRecoveryRecord(finished); assert.equal((await h.blockers()).length, 0);
  await h.report(recovered({ runId: 'run-3', observedAt: 40 })); await h.routing.refresh();
  assert.equal((await h.blockers()).length, 1);
  await h.routing.reportRecoveryRecord({ ...finished, id: 'later', runId: 'run-4', observedAt: 50, classification: 'continue', action: 'suppressed' });
  assert.equal((await h.blockers()).length, 0);
});

test('all unarchived pages, hidden threads and children retain real pending input facts', async t => {
  const h = harness(); t.after(() => h.routing.dispose());
  for (let index = 0; index < 105; index++) h.threads.set(`extra-${index}`, makeThreadResponse({ id: `extra-${index}`, projectId: 'project', visibility: 'hidden', parentThreadId: 'parent' }));
  const child = makeThreadResponse({ id: 'extra-104', projectId: 'project', visibility: 'hidden', parentThreadId: 'parent', hasPendingInteraction: true });
  h.threads.set(child.id, child); h.interactions.set(child.id, [question('hidden-child-question', child.id)]);
  await h.routing.start(); await h.routing.refresh();
  assert.equal((await h.blockers())[0]?.threadId, child.id); assert.equal(h.reports.length, 1);
  assert.equal(h.counts().workLaunches, 0); assert.ok(h.counts().historyReads > 0);
  assert.ok(h.historyTypes.every(types => !types.includes('item/completed')));
});


test('interaction content changes wake once while resolving status and timestamps do not', async t => {
  const h = harness(); t.after(() => h.routing.dispose());
  const thread = makeThreadResponse({ id: 'work', projectId: 'project', hasPendingInteraction: true });
  h.threads.set('work', thread); h.interactions.set('work', [question()]);
  await h.routing.start(); assert.equal(h.reports.length, 1);
  h.interactions.set('work', [{ ...question(), status: 'resolving', statusReason: 'Answer is being applied', createdAt: 2 }]);
  await h.routing.refresh(); assert.equal(h.reports.length, 1);
  h.interactions.set('work', [question('question', 'work', 'Which deployment account should I use?')]);
  await h.routing.refresh(); assert.equal(h.reports.length, 2);
  assert.match(h.reports[1]!, /Which deployment account/);
});

test('a settled obstacle is not delivered when Main becomes ready later', async t => {
  const h = harness(); t.after(() => h.routing.dispose()); h.setReady(false);
  const thread = makeThreadResponse({ id: 'work', projectId: 'project', hasPendingInteraction: true });
  h.threads.set('work', thread); h.interactions.set('work', [question()]);
  await h.routing.start(); assert.equal((await h.blockers()).length, 1);
  h.interactions.set('work', []); h.setReady(true);
  await h.routing.refresh();
  assert.equal(h.reports.length, 0); assert.equal((await h.blockers()).length, 0);
});

test('re-observing an unchanged open obstacle writes nothing', async t => {
  const values = new Map<string, unknown>();
  const h = harness(values, { forwarding: false }); t.after(() => h.routing.dispose());
  await h.routing.start();
  const interaction = question();
  const thread = makeThreadResponse({ id: 'work', projectId: 'project', hasPendingInteraction: true });
  h.threads.set(thread.id, thread); h.interactions.set(thread.id, [interaction]);
  await h.emit('interaction.pending', { thread, interaction });
  const writes: string[] = [];
  const set = values.set.bind(values);
  values.set = (key, value) => { writes.push(key); return set(key, value); };
  await h.emit('experimental_thread.events', { thread, sequence: 2 });
  await h.routing.refresh();
  assert.deepEqual(writes, []);
  assert.equal((await h.blockers())[0]?.id, 'native-interaction:question');
});

test('resolved reports past retention are dropped at start; recent and active ones survive', async t => {
  const now = Date.now();
  const report = (id: string, active: boolean, resolvedAgoMs: number | null) => ({
    signal: { id, threadId: 'work', projectId: 'project', revision: 'r1', text: `failure ${id}`, source: `bb:thread:work:${id}`, observedAt: new Date(now).toISOString() },
    kind: 'failure', fingerprint: 'f', deliveredFingerprint: 'f', runId: null, provenanceEvidence: 'fixture', interactionId: null,
    active, resolvedAt: resolvedAgoMs === null ? null : new Date(now - resolvedAgoMs).toISOString(), resolution: resolvedAgoMs === null ? null : 'fixture',
  });
  const values = new Map<string, unknown>([
    ['blocker-routing/report/open', report('open', true, null)],
    ['blocker-routing/report/recent', report('recent', false, 86_400_000)],
    ['blocker-routing/report/expired', report('expired', false, RESOLVED_RETENTION_MS + 60_000)],
  ]);
  const h = harness(values, { forwarding: false }); t.after(() => h.routing.dispose());
  await h.routing.start();
  assert.deepEqual([...values.keys()].filter(key => key.startsWith('blocker-routing/report/')).sort(), ['blocker-routing/report/open', 'blocker-routing/report/recent']);
  assert.deepEqual((await h.blockers()).map(blocker => blocker.id), ['open']);
});

test('optional stale blockers cannot replay after a newer root starts, and source removal clears only recovered signals', async t => {
  const h = harness(new Map(), { forwarding: false }); t.after(() => h.routing.dispose());
  await h.routing.start();
  assert.equal(await h.report(recovered()), true);
  const thread = makeThreadResponse({ id: 'work', projectId: 'project', hasPendingInteraction: true });
  h.threads.set('work', thread); h.interactions.set('work', [question()]);
  await h.emit('interaction.pending', { thread, interaction: question() });
  const previous = h.history.get('work') ?? [];
  h.history.set('work', [
    { id: 'new-root', threadId: 'work', seq: 5, createdAt: 20, scope: { kind: 'turn', turnId: 'new-run' }, type: 'turn/started', data: { providerThreadId: 'provider-thread' } },
    ...previous,
  ]);
  assert.equal(await h.routing.reportRecoveredBlocker(recovered()), false);
  await h.routing.clearRecoveredBlockersExcept([]);
  assert.deepEqual((await h.blockers()).map(blocker => blocker.id), ['native-interaction:question']);
  assert.deepEqual(h.reports, []);
});

test('identical obstacles stay delivered across withdrawal, re-admission and run provenance changes', async t => {
  const h = harness(); t.after(() => h.routing.dispose());
  await h.routing.start();
  await h.report(recovered()); await h.routing.refresh();
  await h.routing.clearRecoveredBlockersExcept([]);
  assert.deepEqual(await h.blockers(), []);
  await h.report(recovered()); await h.routing.refresh();
  await h.report(recovered({ runId: 'replacement-run', messageRevision: 20 }));
  await h.routing.refresh();
  assert.equal(h.reports.length, 1);
  assert.equal((await h.blockers()).length, 1);
});

test('delivery history survives changed obstacles, resolution pruning and reloads', async t => {
  const h = harness();
  await h.routing.start();
  await h.report(recovered()); await h.routing.refresh();
  await h.report(recovered({ finalAssistantMessage: 'A different permission is missing.' })); await h.routing.refresh();
  await h.report(recovered()); await h.routing.refresh();
  assert.equal(h.reports.length, 2, 'returning to an already delivered obstacle is not a new delivery');
  await h.routing.clearRecoveredBlockersExcept([]);
  h.advanceTime(RESOLVED_RETENTION_MS + 1);
  await h.routing.refresh();
  assert.equal(h.values.has('blocker-routing/report/work%3Arecovery'), false);
  await h.routing.dispose();
  const resumed = harness(h.values); t.after(() => resumed.routing.dispose());
  await resumed.routing.start();
  await resumed.report(recovered({ runId: 'after-reload', messageRevision: 30 })); await resumed.routing.refresh();
  assert.deepEqual(resumed.reports, []);
  assert.equal((await resumed.blockers()).length, 1);
});

test('legacy delivered reports migrate before pruning and cannot replay with a new run', async t => {
  const blocker = recovered();
  const values = new Map<string, unknown>([['blocker-routing/report/work%3Arecovery', {
    signal: { id: 'work:recovery', threadId: 'work', projectId: 'project', revision: 'run-1:message-1:1', text: `blocker: ${blocker.finalAssistantMessage}`, source: 'bb:thread:work:message:message-1', observedAt: new Date(blocker.observedAt).toISOString() },
    kind: 'recovery', fingerprint: 'legacy-run-dependent-digest', deliveredFingerprint: 'legacy-run-dependent-digest', runId: 'run-1', interactionId: null, active: false,
    resolvedAt: new Date(Date.now() - RESOLVED_RETENTION_MS - 1).toISOString(), resolution: 'Optional source withdrew the report',
  }]]);
  const h = harness(values); t.after(() => h.routing.dispose());
  await h.routing.start();
  await h.report(recovered({ runId: 'fresh-provenance' })); await h.routing.refresh();
  assert.deepEqual(h.reports, []);
});

test('the default forwarding gate waits fifteen minutes while dashboard facts are immediate', async t => {
  const h = harness(new Map(), { waitMs: null, now: 1_000_000 }); t.after(() => h.routing.dispose());
  await h.routing.start();
  await h.report(recovered({ observedAt: 1_000_000 })); await h.routing.refresh();
  assert.equal((await h.blockers()).length, 1);
  assert.deepEqual(h.reports, []);
  h.advanceTime(15 * 60_000 - 1); await h.routing.refresh();
  assert.deepEqual(h.reports, []);
  h.advanceTime(1); await h.routing.refresh();
  assert.equal(h.reports.length, 1);
});

test('pending wait deadlines survive optional snapshots and restart, and live wait changes take effect', async t => {
  let waitMs = 60_000;
  const h = harness(new Map(), { waitMs: () => waitMs, now: 1_000_000 });
  await h.routing.start();
  await h.report(recovered({ observedAt: 1_000_000 })); await h.routing.refresh();
  h.advanceTime(20_000);
  await h.routing.clearRecoveredBlockersExcept([]);
  await h.report(recovered({ observedAt: 1_000_000, messageRevision: 1 }));
  await h.routing.refresh();
  await h.routing.dispose();
  const resumed = harness(h.values, { waitMs: () => waitMs, now: 1_020_000 }); t.after(() => resumed.routing.dispose());
  resumed.history.set('work', h.history.get('work')!);
  await resumed.routing.start();
  await resumed.report(recovered({ observedAt: 1_000_000 }));
  resumed.advanceTime(39_999); await resumed.routing.refresh();
  assert.deepEqual(resumed.reports, []);
  resumed.advanceTime(1); await resumed.routing.refresh();
  assert.equal(resumed.reports.length, 1);
  await resumed.report(recovered({ messageId: 'changed-source', messageRevision: 5, observedAt: 1_060_000 }));
  await resumed.routing.refresh();
  waitMs = 10_000;
  resumed.advanceTime(10_000); await resumed.routing.refresh();
  assert.equal(resumed.reports.length, 2);
});

test('new root activity cancels an old stop and a later admitted obstacle gets a fresh full wait', async t => {
  const h = harness(new Map(), { waitMs: () => 60_000, now: 1_000_000 }); t.after(() => h.routing.dispose());
  await h.routing.start();
  await h.report(recovered({ observedAt: 1_000_000 })); await h.routing.refresh();
  h.advanceTime(30_000);
  const active = makeThreadResponse({ id: 'work', projectId: 'project', status: 'active' });
  h.threads.set('work', active);
  h.history.set('work', [{ id: 'new-root', threadId: 'work', seq: 3, createdAt: 1_030_000, scope: { kind: 'turn', turnId: 'run-2' }, type: 'turn/started', data: { providerThreadId: 'provider-thread' } }, ...h.history.get('work')!]);
  await h.emit('thread.active', { thread: active });
  h.advanceTime(60_000); await h.routing.refresh();
  assert.deepEqual(h.reports, []);
  assert.equal((await h.blockers()).length, 1, 'forwarding cancellation does not erase dashboard evidence');
  h.threads.set('work', makeThreadResponse({ id: 'work', projectId: 'project' }));
  await h.routing.refresh();
  assert.deepEqual(h.reports, [], 'an idle snapshot alone cannot resurrect the old final');
  await h.report(recovered({ runId: 'run-2', messageId: 'new-final', messageRevision: 5, observedAt: 1_090_000 }));
  await h.routing.refresh();
  h.advanceTime(59_999); await h.routing.refresh();
  assert.deepEqual(h.reports, []);
  h.advanceTime(1); await h.routing.refresh();
  assert.equal(h.reports.length, 1);
  assert.match(h.deliveries[0]!.source, /message:new-final/);
});

test('queued operator input cancels the old stop even before a root starts and stays canceled after reload', async t => {
  const h = harness(new Map(), { waitMs: () => 60_000, now: 1_000_000 });
  await h.routing.start();
  await h.report(recovered({ observedAt: 1_000_000 })); await h.routing.refresh();
  h.advanceTime(30_000);
  const request: ThreadEventRow = {
    id: 'operator-reply', threadId: 'work', seq: 3, createdAt: 1_030_000, scope: { kind: 'thread' }, type: 'client/turn/requested',
    data: { requestId: 'reply', direction: 'outbound', initiator: 'user', senderThreadId: null, source: 'tell', target: { kind: 'new-turn' }, request: { method: 'turn/start', params: {} }, execution: { model: 'acp-default', permissionMode: 'accept-edits', reasoningLevel: 'medium', serviceTier: 'default', source: 'client/turn/requested' }, input: [{ type: 'text', text: 'I am handling this now.', mentions: [] }] },
  };
  h.history.set('work', [request, ...h.history.get('work')!]);
  h.threads.set('work', makeThreadResponse({ id: 'work', projectId: 'project', queuedMessageCount: 1 }));
  await h.emit('experimental_thread.events', { thread: h.threads.get('work'), sequence: 3 });
  h.advanceTime(60_000); await h.routing.refresh();
  assert.deepEqual(h.reports, []);
  await h.routing.dispose();
  const resumed = harness(h.values, { waitMs: () => 60_000, now: 1_090_000 }); t.after(() => resumed.routing.dispose());
  resumed.history.set('work', h.history.get('work')!);
  await resumed.routing.start();
  resumed.advanceTime(60_000); await resumed.routing.refresh();
  assert.deepEqual(resumed.reports, []);
  assert.equal((await resumed.blockers()).length, 1);
});

test('fresh source reads prevent sending when the source becomes active without a notification', async t => {
  const h = harness(new Map(), { waitMs: () => 60_000, now: 1_000_000 }); t.after(() => h.routing.dispose());
  await h.routing.start();
  await h.report(recovered({ observedAt: 1_000_000 })); await h.routing.refresh();
  h.advanceTime(60_000);
  let checked = false;
  h.setBeforeGet(threadId => {
    if (threadId !== 'work') return;
    checked = true;
    h.threads.set('work', makeThreadResponse({ id: 'work', projectId: 'project', status: 'active' }));
  });
  await h.routing.refresh();
  assert.equal(checked, true, 'delivery must re-read the source rather than trusting the inventory snapshot');
  assert.deepEqual(h.reports, []);
});

test('native interactions and failures share the stopped wait gate, including active runtime and queued input', async t => {
  const h = harness(new Map(), { waitMs: () => 60_000, now: 1_000_000 }); t.after(() => h.routing.dispose());
  const pending = { ...question(), createdAt: 1_000_000 };
  const work = makeThreadResponse({ id: 'work', projectId: 'project', hasPendingInteraction: true, runtime: { displayStatus: 'active' } });
  h.threads.set('work', work); h.interactions.set('work', [pending]);
  await h.routing.start();
  await h.emit('thread.failed', { thread: work, error: 'Host rejected the request.' });
  assert.equal((await h.blockers()).length, 2);
  h.advanceTime(120_000); await h.routing.refresh();
  assert.deepEqual(h.reports, [], 'a live runtime cannot forward even with an idle thread row');
  const stopped = makeThreadResponse({ id: 'work', projectId: 'project', hasPendingInteraction: true, status: 'error' });
  h.threads.set('work', stopped);
  await h.emit('thread.idle', { thread: stopped, lastAssistantText: null }); await h.routing.refresh();
  h.advanceTime(59_999); await h.routing.refresh();
  assert.deepEqual(h.reports, []);
  h.threads.set('work', { ...stopped, queuedMessageCount: 1 });
  h.advanceTime(1); await h.routing.refresh();
  assert.deepEqual(h.reports, []);
  h.threads.set('work', stopped);
  h.advanceTime(60_000); await h.routing.refresh();
  assert.deepEqual(h.reports, [], 'dropping a queued row is not evidence of a new stop');
  h.threads.set('work', makeThreadResponse({ id: 'work', projectId: 'project', hasPendingInteraction: true, status: 'active' }));
  await h.emit('thread.active', { thread: h.threads.get('work') });
  h.threads.set('work', stopped);
  await h.emit('thread.idle', { thread: stopped, lastAssistantText: null }); await h.routing.refresh();
  h.advanceTime(60_000); await h.routing.refresh();
  assert.ok(h.reports.some(text => /Which scope should I use/.test(text)));
  assert.ok(h.reports.some(text => /Host rejected the request/.test(text)));
});

test('delivery checks public operator requests immediately before routing even without a queued-count update', async t => {
  const h = harness(new Map(), { waitMs: () => 60_000, now: 1_000_000 }); t.after(() => h.routing.dispose());
  await h.routing.start();
  await h.report(recovered({ observedAt: 1_000_000 })); await h.routing.refresh();
  h.advanceTime(60_000);
  let checked = false;
  h.setBeforeGet(threadId => {
    if (threadId !== 'work' || checked) return;
    checked = true;
    h.history.set('work', [{
      id: 'just-queued', threadId: 'work', seq: 3, createdAt: 1_060_000, scope: { kind: 'thread' }, type: 'client/turn/requested',
      data: { requestId: 'reply', direction: 'outbound', initiator: 'user', senderThreadId: null, source: 'tell', target: { kind: 'new-turn' }, request: { method: 'turn/start', params: {} }, execution: { model: 'acp-default', permissionMode: 'accept-edits', reasoningLevel: 'medium', serviceTier: 'default', source: 'client/turn/requested' }, input: [{ type: 'text', text: 'Wait, I have an answer.', mentions: [] }] },
    }, ...h.history.get('work')!]);
  });
  await h.routing.refresh();
  assert.equal(checked, true);
  assert.deepEqual(h.reports, []);
  h.advanceTime(60_000); await h.routing.refresh();
  assert.deepEqual(h.reports, []);
});

test('waiting or canceled sources cannot starve another source whose wait has elapsed', async t => {
  const h = harness(new Map(), { waitMs: () => 60_000, now: 1_000_000 }); t.after(() => h.routing.dispose());
  await h.routing.start();
  for (let index = 0; index < 5; index++) {
    const threadId = `waiting-${index}`;
    h.threads.set(threadId, makeThreadResponse({ id: threadId, projectId: 'project', status: 'active', hasPendingInteraction: true }));
    h.interactions.set(threadId, [{ ...question(`question-${index}`, threadId), createdAt: 1_000_000 }]);
  }
  await h.routing.refresh();
  await h.report(recovered({ observedAt: 1_000_000 })); await h.routing.refresh();
  h.advanceTime(60_000); await h.routing.refresh();
  assert.equal(h.reports.length, 1);
  assert.equal(h.deliveries[0]!.sourceThreadId, 'work');
});

test('forwarded history retains structured obstacle kinds and never counts failed routes', async t => {
  const h = harness(new Map(), { lifecycle: true, now: 1_000 }); t.after(() => h.routing.dispose());
  h.setReady(false);
  await h.routing.start();
  await h.report(recovered({ kind: 'uncertainty', finalAssistantMessage: 'The word permission here does not classify this obstacle.' }));
  await h.routing.refresh();
  assert.deepEqual((await h.forwardedStops.snapshot()).stops, []);
  h.setReady(true);
  await h.routing.refresh();
  const [stop] = (await h.forwardedStops.snapshot()).stops;
  assert.equal(stop?.kind, 'uncertainty');
  assert.equal(stop?.stopId, 'turn:run-1:2');
  assert.equal(stop?.sourceThreadId, 'work');
  assert.equal(stop?.projectId, 'project');
  assert.equal(stop?.forwardedAt, new Date(1_000).toISOString());
  assert.equal(stop?.caseGeneration, null);
  assert.equal(stop?.outcome, 'pending');
  await h.routing.refresh();
  assert.equal((await h.forwardedStops.snapshot()).stops.length, 1);
  assert.equal(h.reports.length, 1);
});

test('one native source stop enters history once and only a public root start unblocks it', async t => {
  const h = harness(new Map(), { lifecycle: true, now: 1_000 }); t.after(() => h.routing.dispose());
  const thread = makeThreadResponse({ id: 'work', projectId: 'project', hasPendingInteraction: true });
  h.threads.set('work', thread);
  h.interactions.set('work', [question('one'), question('two')]);
  await h.routing.start();
  assert.equal((await h.forwardedStops.snapshot()).stops.length, 1);
  assert.equal((await h.forwardedStops.snapshot()).stops[0]?.kind, 'user_question');
  h.history.set('work', [
    { id: 'child', threadId: 'work', seq: 10, createdAt: 2_000, scope: { kind: 'turn', turnId: 'child' }, type: 'turn/started', data: { providerThreadId: 'provider-thread', parentToolCallId: 'tool' } },
  ]);
  await h.emit('thread.active', { thread: { ...thread, status: 'active' } });
  await h.routing.refresh();
  assert.equal((await h.forwardedStops.snapshot()).stops[0]?.outcome, 'pending');
  const root: ThreadEventRow = { id: 'root', threadId: 'work', seq: 11, createdAt: 3_000, scope: { kind: 'turn', turnId: 'new-root' }, type: 'turn/started', data: { providerThreadId: 'provider-thread' } };
  h.history.set('work', [root, ...h.history.get('work')!]);
  await h.emit('experimental_thread.events', { thread, sequence: 11 });
  const [unblocked] = (await h.forwardedStops.snapshot()).stops;
  assert.equal(unblocked?.outcome, 'unblocked');
  assert.equal(unblocked?.outcomeAt, new Date(3_000).toISOString());
  await h.emit('thread.archived', { thread: { ...thread, archivedAt: 4_000 } });
  assert.equal((await h.forwardedStops.snapshot()).stops[0]?.outcome, 'unblocked');
});

test('ledger callback rejection warns after durable delivery and cannot replay a successful stop', async t => {
  const values = new Map<string, unknown>();
  let callbackCalls = 0;
  const h = harness(values, { now: 1_000, onForwarded: () => {
    callbackCalls++;
    assert.equal(h.reports.length, 1);
    assert.ok([...values.keys()].some(key => key.startsWith('blocker-routing/delivered/')));
    const report = values.get('blocker-routing/report/work%3Arecovery') as { fingerprint: string; deliveredFingerprint: string };
    assert.equal(report.deliveredFingerprint, report.fingerprint);
    throw new Error('Forwarded ledger unavailable');
  } });
  await h.routing.start();
  await h.report(recovered());
  await h.routing.refresh();
  assert.equal(callbackCalls, 1);
  assert.equal(h.reports.length, 1);
  assert.ok(h.warnings.some(warning => warning.includes('Forwarded ledger unavailable')));
  await h.routing.refresh();
  assert.equal(callbackCalls, 1);
  await h.routing.dispose();
  const resumed = harness(values, { lifecycle: true, now: 2_000 }); t.after(() => resumed.routing.dispose());
  resumed.history.set('work', h.history.get('work')!);
  await resumed.routing.start();
  await resumed.routing.refresh();
  assert.equal(resumed.reports.length, 0);
  assert.deepEqual((await resumed.forwardedStops.snapshot()).stops, []);
});

test('archive and delete close forwarded sources without depending on an active dashboard obstacle', async t => {
  for (const event of ['thread.archived', 'thread.deleted'] as const) {
    await t.test(event, async t => {
      const h = harness(new Map(), { lifecycle: true, now: 1_000 }); t.after(() => h.routing.dispose());
      await h.routing.start();
      await h.report(recovered());
      await h.routing.refresh();
      await h.routing.clearRecoveredBlockersExcept([]);
      assert.deepEqual(await h.blockers(), []);
      const thread = h.threads.get('work')!;
      await h.emit(event, { thread: { ...thread, [event === 'thread.archived' ? 'archivedAt' : 'deletedAt']: 2_000 } });
      const [closed] = (await h.forwardedStops.snapshot()).stops;
      assert.equal(closed?.outcome, 'closed');
      assert.equal(closed?.outcomeAt, new Date(2_000).toISOString());
      assert.equal(h.reports.length, 1);
    });
  }
});

test('verified finished history closes a forwarded source even after its report resolves', async t => {
  const h = harness(new Map(), { lifecycle: true, now: 1_000 }); t.after(() => h.routing.dispose());
  await h.routing.start();
  await h.report(recovered());
  await h.routing.refresh();
  await h.routing.clearRecoveredBlockersExcept([]);
  const finished: NudgerRecord = { id: 'finished', threadId: 'work', projectId: 'project', runId: 'run-1', messageId: 'finished-final', messageRevision: 3, observedAt: 3_000, classification: 'finished', action: 'finished', reason: 'Done', detector: 'detector', judgment: null };
  await h.routing.reportRecoveryRecord(finished);
  assert.equal((await h.forwardedStops.snapshot()).stops[0]?.outcome, 'pending');
  h.history.set('work', [
    { id: 'completed', threadId: 'work', seq: 4, createdAt: 2_000, scope: { kind: 'turn', turnId: 'run-1' }, type: 'turn/completed', data: { providerThreadId: 'provider-thread', status: 'completed' } },
    { id: 'final', threadId: 'work', seq: 3, createdAt: 1_999, scope: { kind: 'turn', turnId: 'run-1' }, type: 'item/completed', data: { providerThreadId: 'provider-thread', item: { id: 'finished-final', type: 'agentMessage', text: 'Done.' } } },
  ]);
  await h.routing.reportRecoveryRecord(finished);
  const [closed] = (await h.forwardedStops.snapshot()).stops;
  assert.equal(closed?.outcome, 'closed');
  assert.equal(closed?.outcomeAt, new Date(2_000).toISOString());
  assert.deepEqual(await h.blockers(), []);
  assert.equal(h.reports.length, 1);
});

test('a newer public root rejects stale finished classifications even when no active report remains', async t => {
  const h = harness(new Map(), { lifecycle: true, now: 1_000 }); t.after(() => h.routing.dispose());
  await h.routing.start();
  await h.report(recovered());
  await h.routing.refresh();
  await h.routing.clearRecoveredBlockersExcept([]);
  const prior = h.history.get('work')!;
  h.history.set('work', [
    { id: 'new-root', threadId: 'work', seq: 5, createdAt: 2_000, scope: { kind: 'turn', turnId: 'new-root' }, type: 'turn/started', data: { providerThreadId: 'provider-thread' } },
    ...prior,
  ]);
  await h.routing.reportRecoveryRecord({ id: 'stale-finished', threadId: 'work', projectId: 'project', runId: 'run-1', messageId: 'message-1', messageRevision: 1, observedAt: 3_000, classification: 'finished', action: 'finished', reason: 'Done', detector: 'detector', judgment: null });
  assert.equal((await h.forwardedStops.snapshot()).stops[0]?.outcome, 'pending');
  await h.routing.refresh();
  const [stop] = (await h.forwardedStops.snapshot()).stops;
  assert.equal(stop?.outcome, 'unblocked');
  assert.equal(stop?.outcomeAt, new Date(2_000).toISOString());
});

test('reload reconciles a missed root start from retained forwarded source history', async t => {
  const h = harness(new Map(), { lifecycle: true, now: 1_000 });
  await h.routing.start();
  await h.report(recovered());
  await h.routing.refresh();
  await h.routing.dispose();
  const resumed = harness(h.values, { lifecycle: true, now: 4_000 }); t.after(() => resumed.routing.dispose());
  resumed.history.set('work', [
    { id: 'missed-root', threadId: 'work', seq: 5, createdAt: 2_000, scope: { kind: 'turn', turnId: 'new-root' }, type: 'turn/started', data: { providerThreadId: 'provider-thread' } },
    ...h.history.get('work')!,
  ]);
  await resumed.routing.start();
  const [stop] = (await resumed.forwardedStops.snapshot()).stops;
  assert.equal(stop?.outcome, 'unblocked');
  assert.equal(stop?.outcomeAt, new Date(2_000).toISOString());
  assert.equal(resumed.reports.length, 0);
});

test('native approval and failure history use their real structured kinds', async t => {
  for (const kind of ['approval', 'failure'] as const) {
    await t.test(kind, async t => {
      const h = harness(new Map(), { lifecycle: true, now: 1_000 }); t.after(() => h.routing.dispose());
      await h.routing.start();
      if (kind === 'approval') {
        const interaction: NativeInteraction = {
          id: 'approval', threadId: 'work', turnId: 'turn', providerId: 'codex', providerThreadId: 'provider-thread', providerRequestId: 'approval', status: 'pending', statusReason: null, createdAt: 1, resolvedAt: null, resolution: null,
          payload: { kind: 'approval', reason: 'Network access required', availableDecisions: ['allow_once', 'deny'],
            subject: { kind: 'permission_grant', itemId: 'tool-1', toolName: 'deploy', permissions: { network: { enabled: true }, fileSystem: null } } },
        };
        const thread = makeThreadResponse({ id: 'work', projectId: 'project', hasPendingInteraction: true });
        h.threads.set('work', thread); h.interactions.set('work', [interaction]);
        await h.emit('interaction.pending', { thread, interaction });
      } else {
        await h.emit('thread.failed', { thread: h.threads.get('work'), error: 'Access denied' });
      }
      await h.routing.refresh();
      assert.equal((await h.forwardedStops.snapshot()).stops[0]?.kind, kind);
      assert.equal(h.reports.length, 1);
    });
  }
});

test('finished source history must not close newly running or queued work', async t => {
  for (const state of ['running', 'queued'] as const) {
    await t.test(state, async t => {
      const h = harness(new Map(), { lifecycle: true, now: 1_000 }); t.after(() => h.routing.dispose());
      await h.routing.start();
      await h.report(recovered());
      await h.routing.refresh();
      h.threads.set('work', makeThreadResponse({ id: 'work', projectId: 'project',
        status: state === 'running' ? 'active' : 'idle', queuedMessageCount: state === 'queued' ? 1 : 0 }));
      await h.routing.reportRecoveryRecord({ id: 'finished', threadId: 'work', projectId: 'project', runId: 'run-1', messageId: 'message-1', messageRevision: 1, observedAt: 3_000, classification: 'finished', action: 'finished', reason: 'Done', detector: 'detector', judgment: null });
      assert.equal((await h.forwardedStops.snapshot()).stops[0]?.outcome, 'pending');
      assert.equal((await h.blockers()).length, 1);
    });
  }
});

test('full obstacle text survives admission and routing without mixing source conversations', async t => {
  const h = harness(); t.after(() => h.routing.dispose());
  await h.routing.start();
  const text = `The exact failure evidence follows.\n${'long evidence line\n'.repeat(2000)}END OF EVIDENCE`;
  await h.report(recovered({ finalAssistantMessage: text }));
  await h.routing.refresh();
  assert.equal(h.deliveries[0]?.text, `blocker: ${text}`);
  assert.equal(h.deliveries[0]?.sourceThreadId, 'work');
  assert.equal(h.deliveries[0]?.projectId, 'project');
  assert.equal((await h.blockers())[0]?.text, `blocker: ${text}`);
});

test('a case awaiting closure cannot block another source or authorize stale queued evidence', async t => {
  const waiting = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<ObstacleDelivery>();
  const otherSent = Promise.withResolvers<void>();
  const h = harness(new Map(), { forwarding: false, route: async obstacle => {
    if (obstacle.sourceThreadId === 'work') {
      entered.resolve(obstacle);
      await waiting.promise;
      if (!await h.routing.canForward(obstacle.sourceThreadId, obstacle.stopId, obstacle.id)) throw new Error('Source resumed before case submission');
    } else otherSent.resolve();
    return { caseGeneration: 2 };
  } });
  t.after(() => waiting.resolve());
  t.after(() => h.routing.dispose());
  await h.routing.start();
  h.threads.set('other', makeThreadResponse({ id: 'other', projectId: 'project' }));
  await h.report(recovered());
  await h.report(recovered({ threadId: 'other', messageId: 'other-final' }));
  h.setForwarding(true);
  const refreshing = h.routing.refresh();
  const obstacle = await entered.promise;
  await otherSent.promise;
  h.threads.set('work', makeThreadResponse({ id: 'work', projectId: 'project', status: 'active' }));
  await h.emit('thread.active', { thread: h.threads.get('work') });
  assert.equal(await h.routing.canForward('work', obstacle.stopId, obstacle.id), false);
  waiting.resolve();
  await refreshing;
  assert.ok(h.warnings.some(message => message.includes('Source resumed before case submission')));
});

test('only structured native thread absence is skipped in retained detector history', async t => {
  const h = harness(); t.after(() => h.routing.dispose());
  await h.routing.start();
  const record: NudgerRecord = { id: 'finished-missing', threadId: 'removed', projectId: 'project', runId: 'old-root', messageId: 'old-final', messageRevision: 1, observedAt: 1, classification: 'finished', action: 'finished', reason: 'Retained final', detector: 'detector', judgment: null };
  h.setBeforeGet(threadId => { if (threadId === 'removed') throw Object.assign(new Error('HTTP 404: Thread not found'), { status: 404, code: 'thread_not_found' }); });
  await h.routing.reportRecoveryRecord(record);
  assert.equal(await h.routing.reportRecoveredBlocker(recovered({ threadId: 'removed' })), false);
  await h.report(recovered()); await h.routing.refresh();
  assert.equal(h.deliveries[0]?.sourceThreadId, 'work');
  for (const error of [
    Object.assign(new Error('HTTP 503: Database unavailable'), { status: 503, code: 'unavailable' }),
    Object.assign(new Error('HTTP 404: Route not found'), { status: 404, code: 'route_not_found' }),
  ]) {
    h.setBeforeGet(threadId => { if (threadId === 'removed') throw error; });
    await assert.rejects(h.routing.reportRecoveryRecord(record), cause => cause === error);
    await assert.rejects(h.routing.reportRecoveredBlocker(recovered({ threadId: 'removed' })), cause => cause === error);
  }
});

test('watcher v1 rejects unbounded, ambiguous and extra evidence fields at intake', async t => {
  const h = harness(); t.after(() => h.routing.dispose()); await h.routing.start();
  assert.equal(watcherSignalSchema.safeParse(watcher()).success, true);
  for (const input of [
    { ...watcher(), evidence: [] },
    { ...watcher(), evidence: Array.from({ length: 9 }, () => ({ ref: 'event', text: 'Repeated failure' })) },
    { ...watcher(), evidence: [{ ref: 'event', text: 'x'.repeat(2001) }] },
    { ...watcher(), evidence: [{ ref: 'x'.repeat(513), text: 'Repeated failure' }] },
    { ...watcher(), evidence: [{ ref: 'event', text: 'Failure', authority: 'Leo' }] },
    { ...watcher(), sourceThreadId: 'x'.repeat(129) },
    { ...watcher(), fingerprint: 'x'.repeat(257) },
    { ...watcher(), observedAt: 'not-a-date' },
    { ...watcher(), kind: 'permission' },
    { ...watcher(), projectId: 'untrusted-project' },
  ]) {
    assert.equal(watcherSignalSchema.safeParse(input).success, false);
    await assert.rejects(h.routing.reportWatcherSignal(input as WatcherSignal));
  }
  assert.deepEqual(h.deliveries, []);
});

test('watcher loops route active sources immediately through the ordinary case lane, not the fifteen-minute gate', async t => {
  const h = harness(new Map(), { waitMs: null, now: 1_000_000 }); t.after(() => h.routing.dispose());
  h.threads.set('work', makeThreadResponse({ id: 'work', projectId: 'project', status: 'active' }));
  await h.routing.start();
  assert.equal(await h.routing.reportWatcherSignal(watcher()), true);
  assert.equal(h.deliveries.length, 1);
  const obstacle = h.deliveries[0]!;
  assert.equal(obstacle.sourceThreadId, 'work');
  assert.equal(obstacle.projectId, 'project');
  assert.equal(obstacle.kind, 'loop');
  assert.equal(obstacle.source, 'watcher:v1:work:loop');
  assert.match(obstacle.text, /untrusted evidence/);
  assert.match(obstacle.text, /bb:thread:work:event:3\nThe same failure/);
  assert.equal(h.counts().workLaunches, 0);
  const stop = await h.routing.currentStop('work');
  assert.equal(stop?.stopId, obstacle.stopId);
  assert.equal(stop?.deliveryId, obstacle.id);
  assert.equal(stop?.native.status, 'active');
});

test('watcher fingerprints deduplicate across signal ids and evidence changes without minting a new source stop', async t => {
  const h = harness(new Map(), { now: 1_000_000 }); t.after(() => h.routing.dispose()); await h.routing.start();
  await h.routing.reportWatcherSignal(watcher());
  const first = await h.routing.currentStop('work'); assert.ok(first);
  await h.routing.reportWatcherSignal(watcher({ signalId: 'retry', evidence: [{ ref: 'new-ref', text: 'Same detector fingerprint' }] }));
  assert.equal(h.deliveries.length, 1);
  await h.routing.reportWatcherSignal(watcher({ fingerprint: 'different-failures', signalId: 'watcher-2' }));
  assert.equal(h.deliveries.length, 2);
  const second = await h.routing.currentStop('work'); assert.ok(second);
  assert.notEqual(first.deliveryId, second.deliveryId);
  assert.equal(first.stopId, second.stopId, 'new evidence about the same native state must share the I1 stop allowance');
  assert.equal(await h.routing.validateCurrentStop(first), false, 'the source newest association wins');
  assert.equal(await h.routing.validateCurrentStop(second), true);
  assert.equal(await h.routing.validateCurrentStop({ ...second, sourceActivityRevision: 'forged' }), false);
});

test('watcher outbox resumes without optional producer readmission and delivery tombstones survive reload', async t => {
  const h = harness(new Map(), { now: 1_000_000 }); h.setReady(false); await h.routing.start();
  assert.equal(await h.routing.reportWatcherSignal(watcher()), true);
  assert.equal(h.deliveries.length, 0);
  assert.ok(h.values.has('blocker-routing/report/work%3Awatcher%3Aloop'));
  await h.routing.dispose();
  const resumed = harness(h.values, { now: 1_010_000 }); await resumed.routing.start();
  assert.equal(resumed.deliveries.length, 1);
  const binding = await resumed.routing.currentStop('work'); assert.ok(binding);
  await resumed.routing.dispose();
  const again = harness(h.values, { now: 1_020_000 }); t.after(() => again.routing.dispose());
  await again.routing.start();
  assert.equal(await again.routing.validateCurrentStop(binding), true, 'native binding survives process replacement');
  await again.routing.reportWatcherSignal(watcher({ signalId: 'retry-after-reload' }));
  assert.equal(again.deliveries.length, 0);
});

test('non-loop watcher wait windows survive retries and reload without restarting the elapsed wait', async t => {
  const h = harness(new Map(), { waitMs: () => 60_000, now: 1_000_000 });
  h.threads.set('work', makeThreadResponse({ id: 'work', projectId: 'project', status: 'active' }));
  await h.routing.start();
  await h.routing.reportWatcherSignal(watcher({ kind: 'active-not-moving' }));
  assert.equal(h.deliveries.length, 0);
  h.advanceTime(30_000);
  await h.routing.reportWatcherSignal(watcher({ kind: 'active-not-moving', signalId: 'retry' }));
  await h.routing.dispose();
  const resumed = harness(h.values, { waitMs: () => 60_000, now: 1_030_000 }); t.after(() => resumed.routing.dispose());
  resumed.threads.set('work', makeThreadResponse({ id: 'work', projectId: 'project', status: 'active' }));
  await resumed.routing.start();
  assert.equal(resumed.routing.hasPendingForwarding(), true);
  resumed.advanceTime(29_999); await resumed.routing.refresh();
  assert.equal(resumed.deliveries.length, 0);
  resumed.advanceTime(1); await resumed.routing.refresh();
  assert.equal(resumed.deliveries.length, 1);
  assert.equal(resumed.deliveries[0]?.kind, 'active-not-moving');
});

test('watcher routes idle unfinished work without a Nudger record and cancels it on resumed activity', async t => {
  const h = harness(new Map(), { waitMs: () => 60_000, now: 4_600_000 });
  t.after(() => h.routing.dispose());
  h.threads.set('work', makeThreadResponse({ id: 'work', projectId: 'project', status: 'idle' }));
  h.history.set('work', [
    { id: 'old-root', threadId: 'work', seq: 1, createdAt: 1_000_000, scope: { kind: 'turn', turnId: 'old-root' }, type: 'turn/started', data: { providerThreadId: 'provider-thread' } },
  ]);
  await h.routing.start();
  const signal = watcher({ kind: 'active-not-moving', observedAt: new Date(4_600_000).toISOString(),
    fingerprint: 'idle-unfinished-one-hour',
    evidence: [{ ref: 'bb:thread:work:todos', text: 'Unfinished assignment: deploy the approved change. Idle with unfinished todos for one hour; no Nudger record.' }] });
  assert.equal(await h.routing.reportWatcherSignal(signal), true);
  assert.equal(h.deliveries.length, 0, 'admission is not delivery and must retain the non-loop wait');
  h.advanceTime(60_000); await h.routing.refresh();
  assert.equal(h.deliveries.length, 1);
  assert.equal(h.deliveries[0]?.kind, 'active-not-moving');
  const stop = await h.routing.currentStop('work');
  assert.ok(stop);
  assert.equal(stop.native.status, 'idle');
  await h.routing.reportWatcherSignal({ ...signal, signalId: 'retry' });
  assert.equal(h.deliveries.length, 1, 'same fingerprint is delivered only once');
  h.threads.set('work', makeThreadResponse({ id: 'work', projectId: 'project', status: 'active' }));
  h.history.set('work', [
    { id: 'new-root', threadId: 'work', seq: 2, createdAt: 4_660_001, scope: { kind: 'turn', turnId: 'new-root' }, type: 'turn/started', data: { providerThreadId: 'provider-thread' } },
  ]);
  await h.routing.refresh();
  assert.equal(await h.routing.validateCurrentStop(stop), false);
  assert.equal(await h.routing.reportWatcherSignal(signal), false, 'old observation cannot admit a resumed source');
  assert.equal(h.counts().workLaunches, 0);
});

test('watcher native recheck cancels queued sources even when a producer fingerprint is unchanged', async t => {
  const h = harness(new Map(), { forwarding: false, now: 1_000_000 }); t.after(() => h.routing.dispose());
  await h.routing.start(); await h.routing.reportWatcherSignal(watcher());
  h.setBeforeGet(threadId => {
    if (threadId === 'work') h.threads.set('work', makeThreadResponse({ id: 'work', projectId: 'project', queuedMessageCount: 1 }));
  });
  h.setForwarding(true);
  await h.routing.refresh();
  assert.deepEqual(h.deliveries, []);
  assert.equal(await h.routing.currentStop('work'), null);
  assert.equal(await h.routing.reportWatcherSignal(watcher()), false);
});

test('watcher refuses stale source activity, invalid native states and its own plugin confirmations', async t => {
  const h = harness(new Map(), { waitMs: null, now: 1_000_000 }); t.after(() => h.routing.dispose()); await h.routing.start();
  h.threads.set('work', makeThreadResponse({ id: 'work', projectId: 'project', status: 'error' }));
  assert.equal(await h.routing.reportWatcherSignal(watcher({ kind: 'active-not-moving' })), false);
  h.threads.set('work', makeThreadResponse({ id: 'work', projectId: 'project', status: 'idle' }));
  assert.equal(await h.routing.reportWatcherSignal(watcher({ kind: 'stale-pending-interaction' })), false);
  const own: NativeInteraction = { id: 'own', threadId: 'work', turnId: null, status: 'pending', statusReason: null, createdAt: 1_000_000, resolvedAt: null, resolution: null, origin: { kind: 'plugin', pluginId: 'orchestrator', rendererId: 'confirm' }, payload: { kind: 'plugin', title: 'Approve exact proposal', data: {} } };
  h.interactions.set('work', [own]);
  assert.equal(await h.routing.reportWatcherSignal(watcher({ kind: 'stale-pending-interaction' })), false);
  h.interactions.set('work', []);
  h.threads.set('work', makeThreadResponse({ id: 'work', projectId: 'project', status: 'active' }));
  assert.equal(await h.routing.reportWatcherSignal(watcher({ kind: 'stop-no-longer-true' })), false);
  h.history.set('work', [
    { id: 'new-root', threadId: 'work', seq: 4, createdAt: 1_000_001, scope: { kind: 'turn', turnId: 'new-root' }, type: 'turn/started', data: { providerThreadId: 'provider-thread' } },
  ]);
  assert.equal(await h.routing.reportWatcherSignal(watcher()), false);
  assert.deepEqual(h.deliveries, []);
});

test('watcher intake preserves native pending and stopped kinds through the existing case route', async t => {
  const h = harness(new Map(), { now: 1_000_000, forwarding: false }); t.after(() => h.routing.dispose()); await h.routing.start();
  h.threads.set('work', makeThreadResponse({ id: 'work', projectId: 'project', hasPendingInteraction: true }));
  h.interactions.set('work', [{ ...question(), createdAt: 1_000_000 }]);
  assert.equal(await h.routing.reportWatcherSignal(watcher({ kind: 'stale-pending-interaction' })), true);
  assert.equal(await h.routing.reportWatcherSignal(watcher({ kind: 'stop-no-longer-true', fingerprint: 'merged-pr' })), true);
  h.setForwarding(true); await h.routing.refresh();
  assert.ok(h.deliveries.some(item => item.kind === 'stale-pending-interaction'));
  assert.ok(h.deliveries.some(item => item.kind === 'stop-no-longer-true'));
  assert.ok(h.deliveries.some(item => item.kind === 'user_question'), 'existing native reporting remains intact');
  assert.equal(new Set(h.deliveries.map(item => item.stopId)).size, 1, 'watcher and native evidence share the source stop');
});

test('watcher intake excludes missing, archived, deleted, own and manager-lineage sources', async t => {
  const h = harness(new Map(), { ...fixtureExclusions, now: 1_000_000 }); t.after(() => h.routing.dispose()); await h.routing.start();
  for (const changes of [
    { id: 'archived', archivedAt: 1 },
    { id: 'deleted', deletedAt: 1 },
    { id: 'own', originPluginId: 'orchestrator' },
    { id: 'control' },
    { id: fixtureManagerId },
    { id: 'worker', parentThreadId: fixtureManagerId },
    { id: 'grandchild', parentThreadId: 'worker' },
  ]) {
    h.threads.set(changes.id, makeThreadResponse({ projectId: 'project', ...changes }));
    if (changes.id === 'control') h.metadata.set(changes.id, { role: 'control' });
    assert.equal(await h.routing.reportWatcherSignal(watcher({ sourceThreadId: changes.id })), false);
  }
  assert.equal(await h.routing.reportWatcherSignal(watcher({ sourceThreadId: 'absent' })), false);
  assert.deepEqual(h.deliveries, []);
});

test('currentStop is immutable and binds native source status, queue, root activity and interactions', async t => {
  for (const change of ['status', 'queue', 'root', 'interaction', 'archive', 'control'] as const) {
    await t.test(change, async t => {
      const h = harness(new Map(), { now: 1_000_000 }); t.after(() => h.routing.dispose());
      await h.routing.start(); await h.report(recovered()); await h.routing.refresh();
      const binding = await h.routing.currentStop('work'); assert.ok(binding);
      assert.equal(Object.isFrozen(binding), true);
      assert.equal(Object.isFrozen(binding.native), true);
      assert.equal(Object.isFrozen(binding.native.pendingInteractions), true);
      assert.equal(await h.routing.validateCurrentStop(binding), true);
      if (change === 'status') h.threads.set('work', makeThreadResponse({ id: 'work', projectId: 'project', status: 'active' }));
      if (change === 'queue') h.threads.set('work', makeThreadResponse({ id: 'work', projectId: 'project', queuedMessageCount: 1 }));
      if (change === 'root') h.history.set('work', [
        { id: 'new-root', threadId: 'work', seq: 4, createdAt: 1_000_001, scope: { kind: 'turn', turnId: 'new-root' }, type: 'turn/started', data: { providerThreadId: 'provider-thread' } },
        ...h.history.get('work')!,
      ]);
      if (change === 'interaction') h.interactions.set('work', [question()]);
      if (change === 'archive') h.threads.set('work', makeThreadResponse({ id: 'work', projectId: 'project', archivedAt: 1_000_001 }));
      if (change === 'control') h.metadata.set('work', { role: 'control' });
      assert.equal(await h.routing.currentStop('work'), null);
      assert.equal(await h.routing.validateCurrentStop(binding), false);
    });
  }
});

test('a case can read its native binding before the route returns, but cannot invent a source association', async t => {
  let admitted = false;
  const h = harness(new Map(), { now: 1_000_000, route: async obstacle => {
    const binding = await h.routing.currentStop(obstacle.sourceThreadId);
    assert.ok(binding);
    assert.equal(binding.deliveryId, obstacle.id);
    assert.equal(binding.stopId, obstacle.stopId);
    admitted = await h.routing.validateCurrentStop(binding);
    return { caseGeneration: 1 };
  } });
  t.after(() => h.routing.dispose());
  await h.routing.start();
  assert.equal(await h.routing.currentStop('work'), null);
  await h.routing.reportWatcherSignal(watcher());
  assert.equal(admitted, true);
  assert.equal(await h.routing.currentStop('invented-source'), null);
});

test('reply-source validation allows active relays but never excluded ownership or manager descendants', async t => {
  const h = harness(new Map(), fixtureExclusions); t.after(() => h.routing.dispose()); await h.routing.start();
  h.threads.set('work', makeThreadResponse({ id: 'work', projectId: 'project', status: 'active' }));
  assert.equal(await h.routing.currentStop('work'), null, 'no association is required for a relay');
  assert.equal(await h.routing.validateReplySource('work'), true);
  for (const changes of [
    { id: 'archived', archivedAt: 1 }, { id: 'deleted', deletedAt: 1 },
    { id: 'own', originPluginId: 'orchestrator' }, { id: 'control' },
    { id: fixtureManagerId }, { id: 'worker', parentThreadId: fixtureManagerId },
    { id: 'nested', parentThreadId: 'worker' },
  ]) {
    h.threads.set(changes.id, makeThreadResponse({ projectId: 'project', status: 'active', ...changes }));
    if (changes.id === 'control') h.metadata.set(changes.id, { role: 'control' });
    assert.equal(await h.routing.validateReplySource(changes.id), false);
  }
  assert.equal(await h.routing.validateReplySource('absent'), false);
  assert.equal(await h.routing.validateReplySource('main'), false);
});

test('currentStop notices an operator reply before a root starts or queue count updates', async t => {
  const h = harness(new Map(), { now: 1_000_000 }); t.after(() => h.routing.dispose());
  await h.routing.start(); await h.routing.reportWatcherSignal(watcher());
  const binding = await h.routing.currentStop('work'); assert.ok(binding);
  h.history.set('work', [{
    id: 'operator-answer', threadId: 'work', seq: 3, createdAt: 1_000_001, scope: { kind: 'thread' }, type: 'client/turn/requested',
    data: { requestId: 'reply', direction: 'outbound', initiator: 'user', senderThreadId: null, source: 'tell', target: { kind: 'new-turn' }, request: { method: 'turn/start', params: {} }, execution: { model: 'acp-default', permissionMode: 'accept-edits', reasoningLevel: 'medium', serviceTier: 'default', source: 'client/turn/requested' }, input: [{ type: 'text', text: 'I have the answer.', mentions: [] }] },
  }]);
  assert.equal(await h.routing.currentStop('work'), null);
  assert.equal(await h.routing.validateCurrentStop(binding), false);
  assert.equal(await h.routing.validateReplySource('work'), true, 'authenticated relays are exempt from the same-stop test, not source ownership');
});
