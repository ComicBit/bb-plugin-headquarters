import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createFakePluginHost, makeMessageDispatchHookContext, makeThreadResponse } from '@get-bb/plugin-sdk/testing';
import type { PluginThreadEventPayloads } from '@get-bb/plugin-sdk';
import plugin from '../src/server.js';
import { dashboardSyncSchema } from '../src/dashboard-contract.js';
import { assistantBotsSchema, conversationStateSchema } from '../src/conversation-contract.js';
import { controlThreadsSchema, migrationSchema } from 'bb-plugin-nudger/contract';
import type { NudgerBlocker, NudgerSnapshot, NudgerRecord } from 'bb-plugin-nudger/contract';
import type { NativeConversationListRow, NativeConversationThread, ThreadEventRow } from '../src/bot-contract.js';

function listRow(thread: NativeConversationThread, hasPendingInteraction = false): NativeConversationListRow {
  return { ...thread, hasPendingInteraction, environmentHostId: 'host',
    activity: { activeBackgroundAgentCount: thread.activeBackgroundAgentCount, activeBackgroundCommandCount: 0, activeGoalCount: 0, activePlanModeCount: 0, activeWorkflowCount: 0 },
    environmentBranchName: null, environmentIsWorktree: null, environmentName: null, environmentPath: null, environmentProviderId: null, environmentWorkspaceDisplayKind: 'other',
    lastReadAt: null, latestAttentionAt: thread.updatedAt, lifecycleOwnerThreadId: null, originKind: null, pinSortKey: null, pinnedAt: null,
    queuedWork: thread.queuedMessageCount > 0 ? 'waiting' : 'none', runtime: { displayStatus: thread.status },
    sectionId: null, sourceThreadId: null, titleFallback: null };
}

function fixture(forwarding = false, allowForwarding = false, recovery?: { snapshot: NudgerSnapshot; history: Map<string, ThreadEventRow[]>; records?: NudgerRecord[] }) {
  const work = { ...makeThreadResponse({ id: 'work', title: 'Independent native work', projectId: 'project', providerId: 'codex', environmentId: 'environment' }), hasPendingInteraction: true, environmentHostId: 'host' };
  const assistant = makeThreadResponse({ id: 'assistant', title: 'Chosen native assistant', projectId: 'project', providerId: 'codex', environmentId: 'environment' });
  const delivered = Promise.withResolvers<void>();
  const deliveries: string[] = [];
  const project = { id: 'project', name: 'Real project', kind: 'standard', gitRemoteUrl: null, sources: [], createdAt: 1, updatedAt: 1 };
  const interaction: PluginThreadEventPayloads['interaction.pending']['interaction'] = { id: 'question', threadId: work.id, turnId: 'turn', providerId: 'codex', providerThreadId: 'session', providerRequestId: 'request', createdAt: 1, resolvedAt: null, resolution: null, status: 'pending', statusReason: null, payload: { kind: 'user_question', questions: [{ id: 'choice', prompt: 'Which release should ship?', multiSelect: false, allowFreeText: true }] } };
  const { bb, harness } = createFakePluginHost({ pluginId: 'orchestrator', settings: { forwardNeedsYouToOrchestrator: forwarding, forwardNeedsYouWaitMinutes: 0 }, sdk: {
    hosts: { list: async () => [] }, projects: { list: async () => [project] },
    plugins: {
      list: async () => ({ plugins: recovery ? [{ id: 'nudger', enabled: true, status: 'running' }] : [] }),
      callRpc: async ({ method, input, outputSchema }) => {
        const value = method === 'nudger_snapshot_v1' ? recovery?.snapshot
          : method === 'nudger_history_v1' ? { version: 1, records: recovery?.records ?? [], nextCursor: null }
          : method === 'nudger_pause_v1' ? input
          : null;
        if (value === null || value === undefined) throw new Error('Unexpected peer RPC');
        return outputSchema ? outputSchema.parse(value) : value;
      },
    }, providers: { catalog: async () => [] },
    environments: { get: async () => ({ id: 'environment', projectId: 'project', hostId: 'host', status: 'ready' }) },
    threads: {
      list: async ({ offset = 0 } = {}) => offset === 0 ? [listRow(work, work.hasPendingInteraction), listRow(assistant)] : [],
      get: async ({ threadId }) => { if (threadId === work.id) return work; if (threadId === assistant.id) return assistant; throw Object.assign(new Error('HTTP 404: Thread not found'), { status: 404, code: 'thread_not_found' }); },
      getPluginMetadata: async () => ({}),
      interactions: { list: async ({ threadId }) => threadId === work.id && work.hasPendingInteraction ? [interaction] : [] },
      events: { list: async ({ threadId }) => recovery?.history.get(threadId) ?? [] }, queuedMessages: { list: async () => [] },
      send: async ({ threadId }) => { if (!allowForwarding) throw new Error('This test must never send a native message'); deliveries.push(threadId); delivered.resolve(); return { delivery: 'sent' }; },
      spawn: async () => { throw new Error('This test must never launch an agent'); },
    },
  } });
  plugin(bb);
  return { bb, harness, work, assistant, interaction, delivered, deliveries };
}

test('fresh Headquarters renders native attention without a selected conversation, enrolled machine, Hermes, or Nudger', async t => {
  const h = fixture(); t.after(() => h.harness.dispose());
  const sync = dashboardSyncSchema.parse(await h.harness.callRpc('dashboard_sync', { known: { cards: {}, header: null }, refresh: true }));
  assert.ok(JSON.stringify(sync).includes('Independent native work'));
  assert.ok(JSON.stringify(sync).includes('Needs input'));
  const state = conversationStateSchema.parse(await h.harness.callRpc('conversation_state', {}));
  assert.equal(state.selected, null); assert.equal(state.error, null);
  assert.equal(h.harness.sdk.calls.some(call => ['threads.send', 'threads.spawn', 'threads.update', 'hosts.get'].includes(call.path)), false);
  const decision = await h.harness.registrations.hooks['message.dispatch']!(makeMessageDispatchHookContext({ thread: h.work, requestedExecution: { providerId: 'codex' } }));
  assert.deepEqual(decision, { action: 'proceed' });
});

test('recorded native blockers keep their detail with no selected assistant knowledge to carry them', async t => {
  const h = fixture(); t.after(() => h.harness.dispose());
  const sync = dashboardSyncSchema.parse(await h.harness.callRpc('dashboard_sync', { known: { cards: {}, header: null }, refresh: true }));
  const rows = sync.cards.find(card => card.id === 'attention')?.rows ?? [];
  assert.deepEqual(rows.map(row => row.id), ['native-interaction:question']);
  assert.match(rows[0]!.detail ?? '', /Which release should ship\?/);
});

test('saved forwarding never sends or launches on startup and survives settings off/on with no conversation', async t => {
  const h = fixture(true); t.after(() => h.harness.dispose());
  await h.harness.callRpc('dashboard_sync', { known: { cards: {}, header: null }, refresh: true });
  await h.harness.setSettings({ forwardNeedsYouToOrchestrator: false });
  await h.harness.setSettings({ forwardNeedsYouToOrchestrator: true });
  await h.harness.emitThreadEvent('interaction.pending', { thread: h.work, interaction: h.interaction });
  await h.harness.callRpc('dashboard_sync', { known: { cards: {}, header: null }, refresh: true });
  assert.equal(h.harness.sdk.calls.some(call => ['threads.send', 'threads.spawn', 'threads.update'].includes(call.path)), false);
  await assert.rejects(h.harness.callRpc('chat_send', { threadId: h.work.id, text: 'Not selected' }), /selected Headquarters/);
});

test('root legacy export remains server-authenticated and dashboard clients cannot read it', async t => {
  const h = fixture(); t.after(() => h.harness.dispose());
  await h.bb.storage.kv.set('continuation.sentCounts', { work: 4 });
  await assert.rejects(h.harness.callRpc('nudger_export_v1', { version: 1 }), /authenticated Nudger/);
  await assert.rejects(h.harness.callRpc('headquarters_controls_v1', { version: 1 }), /authenticated Nudger/);
});

test('real root factory exports retained legacy policy, history and usage through public settings', async t => {
  const h = fixture(); t.after(() => h.harness.dispose());
  h.harness.sdk.stub('plugins.getSettings', async (...args: unknown[]) => {
    assert.deepEqual(args, [{ pluginId: 'orchestrator' }]);
    return { ok: true, schema: {}, values: { detector: 'none', hostId: 'old-host', forwardNeedsYouToOrchestrator: false } };
  });
  const retained = {
    'recovery.paused': true,
    'continuation.off.work': true,
    'continuation.sentCounts': { work: 5 },
    'recovery.records.legacy': { id: 'legacy', action: 'finished', reason: 'Retained legacy ending' },
    'usage.detector.jev.2026-10-12': { requests: 7, errors: 1, inputTokens: 1000, outputTokens: 0 },
  };
  for (const [key, value] of Object.entries(retained)) await h.bb.storage.kv.set(key, value);
  const exported = migrationSchema.parse(await h.harness.callRpc('nudger_export_v1', { version: 1 }, { experimental_caller: { kind: 'plugin', pluginId: 'nudger' } }));
  assert.deepEqual(Object.fromEntries(exported.entries.map(entry => [entry.key, entry.value])), retained);
  assert.equal(exported.settings.detector, 'none');
  assert.equal(exported.settings.typesafeApiKey, undefined);
  for (const [key, value] of Object.entries(retained)) assert.deepEqual(await h.bb.storage.kv.get(key), value);
  assert.equal(h.harness.sdk.calls.some(call => ['threads.send', 'threads.spawn', 'threads.update'].includes(call.path)), false);
});

test('Nudger control discovery reads persisted identities without requiring assistant setup', async t => {
  const h = fixture(); t.after(() => h.harness.dispose());
  await h.bb.storage.kv.set('conversation/selection-v1', { revision: 1, selected: { threadId: h.work.id, providerId: h.work.providerId, projectId: h.work.projectId, environmentId: h.work.environmentId, hostId: 'host', title: h.work.title, providerName: 'Codex', projectName: 'Real project', legacy: false } });
  await h.bb.storage.kv.set('bots/registered-hermes-agent-v1', [{ bot: { id: 'legacy-profile', name: 'bb_orchestrator', threadId: 'original-hermes-thread', providerId: 'hermes-agent', hostId: 'original-host', homePath: '/original/hermes/home' } }]);
  const controls = controlThreadsSchema.parse(await h.harness.callRpc('headquarters_controls_v1', { version: 1 }, { experimental_caller: { kind: 'plugin', pluginId: 'nudger' } }));
  assert.deepEqual(controls.threadIds.sort(), ['original-hermes-thread', 'work']);
  assert.equal(h.harness.sdk.calls.some(call => ['threads.send', 'threads.spawn', 'threads.update', 'hosts.get'].includes(call.path)), false);
});

test('selected native conversation stays valid and a stale selection returns only an actionable settings error', async t => {
  const h = fixture(); t.after(() => h.harness.dispose());
  const selected = conversationStateSchema.parse(await h.harness.callRpc('conversation_select', { expectedRevision: 0, selection: { threadId: h.work.id, providerId: h.work.providerId, projectId: h.work.projectId, environmentId: h.work.environmentId, hostId: 'host' } }));
  assert.equal(selected.valid, true);
  const state = conversationStateSchema.parse(await h.harness.callRpc('conversation_state', {}));
  assert.partialDeepStrictEqual(state.selected, { kind: 'thread', threadId: h.work.id }); assert.equal(state.valid, true);
  const ready = dashboardSyncSchema.parse(await h.harness.callRpc('dashboard_sync', { known: { cards: {}, header: null }, refresh: true }));
  assert.equal(ready.header?.bots[0]?.kind, 'native');
  assert.equal(h.harness.sdk.calls.some(call => ['threads.send', 'threads.spawn', 'threads.update', 'hosts.get'].includes(call.path)), false);
  h.work.visibility = 'hidden';
  const invalid = dashboardSyncSchema.parse(await h.harness.callRpc('dashboard_sync', { known: { cards: {}, header: null }, refresh: true }));
  assert.deepEqual(invalid.header?.bots, []);
  assert.match(invalid.header?.connectionError ?? '', /hidden|top-level/);
});

test('assistant bots come from a running Hermes Chats, and a chosen bot without a Bot Chat asks to open one without opening it', async t => {
  const h = fixture(); t.after(() => h.harness.dispose());
  assert.deepEqual(assistantBotsSchema.parse(await h.harness.callRpc('assistant_bots', {})), { available: false, reason: 'Hermes Chats is not installed.', bots: [] });
  await assert.rejects(h.harness.callRpc('conversation_select_bot', { expectedRevision: 0, botKey: 'host:gardener' }), /requires the Hermes Chats plugin/);
  const view = { key: 'host:gardener', hostId: 'host', hostName: 'Build host', hostConnected: true, profile: 'gardener', name: 'Gardener', realName: 'Gardener', nickname: null, description: '', model: 'hermes', pinned: false, pinnedAt: null,
    avatar: { seed: 1, shape: 'cercle', color: 'vert', expression: 'neutre' }, gatewayRunning: true, telegramConnected: false, sendBlockedReason: null, status: null, threadId: null,
    conversation: { channel: null, availableChannels: [], sessionKey: null, sessionId: null, chatId: null, peerName: null, routable: false, unroutableReason: 'No Bot Chat yet', busy: false, lastMessageAt: null, lastMessageRole: null, lastMessagePreview: null } };
  const peerCalls: string[] = [];
  h.harness.sdk.stub('plugins.list', async () => ({ plugins: [{ id: 'hermes-chats', enabled: true, status: 'running' }] }));
  h.harness.sdk.stub('plugins.callRpc', async (...args: unknown[]) => {
    const { pluginId, method, outputSchema } = args[0] as { pluginId: string; method: string; outputSchema: { parse(value: unknown): unknown } };
    peerCalls.push(`${pluginId}.${method}`);
    if (pluginId !== 'hermes-chats' || method !== 'state') throw new Error('Unexpected peer RPC');
    return outputSchema.parse({ machines: [], bots: [view], refreshedAt: 1 });
  });
  const listed = assistantBotsSchema.parse(await h.harness.callRpc('assistant_bots', {}));
  assert.deepEqual(listed.bots, [{ key: 'host:gardener', name: 'Gardener', nickname: null, profile: 'gardener', hostName: 'Build host', hostConnected: true, avatar: { shape: 'cercle', color: 'vert', expression: 'neutre' }, model: 'hermes', threadId: null, routable: false, blockedReason: 'No Bot Chat yet' }]);
  await assert.rejects(h.harness.callRpc('conversation_select_bot', { expectedRevision: 0, botKey: 'host:missing' }), /no longer lists/);
  const state = conversationStateSchema.parse(await h.harness.callRpc('conversation_select_bot', { expectedRevision: 0, botKey: 'host:gardener' }));
  assert.deepEqual(state.selected, { kind: 'bot', botKey: 'host:gardener', hostId: 'host', profile: 'gardener', name: 'Gardener' });
  assert.equal(state.valid, false); assert.deepEqual(state.bot, { threadId: null, needsOpen: true, onboarding: null });
  assert.equal(peerCalls.every(call => call === 'hermes-chats.state'), true);
  assert.equal(h.harness.sdk.calls.some(call => ['threads.send', 'threads.spawn', 'threads.update'].includes(call.path)), false);
});

test('saved opt-in forwards a genuinely new external interaction once without manual assistant chat, while startup and replacement stay silent', { timeout: 10_000 }, async t => {
  const h = fixture(true, true); t.after(() => h.harness.dispose());
  const selection = { threadId: h.assistant.id, providerId: h.assistant.providerId, projectId: h.assistant.projectId, environmentId: h.assistant.environmentId, hostId: 'host' };
  await h.bb.storage.kv.set('conversation/selection-v1', { revision: 1, selected: { ...selection, title: h.assistant.title, providerName: 'Codex', projectName: 'Real project', legacy: false } });
  await h.harness.callRpc('dashboard_sync', { known: { cards: {}, header: null }, refresh: true });
  assert.deepEqual(h.deliveries, []);
  h.interaction.id = 'new-external-question';
  h.interaction.payload = { kind: 'user_question', questions: [{ id: 'next', prompt: 'Which new milestone takes priority?', multiSelect: false, allowFreeText: true }] };
  await h.harness.emitThreadEvent('interaction.pending', { thread: h.work, interaction: h.interaction });
  await h.delivered.promise;
  await h.harness.emitThreadEvent('interaction.pending', { thread: h.work, interaction: h.interaction });
  await h.harness.callRpc('dashboard_sync', { known: { cards: {}, header: null }, refresh: true });
  assert.deepEqual(h.deliveries, [h.assistant.id]);
  h.interaction.id = 'existing-at-replacement';
  h.interaction.payload = { kind: 'user_question', questions: [{ id: 'replacement', prompt: 'Existing unresolved decision during replacement', multiSelect: false, allowFreeText: true }] };
  await h.harness.callRpc('conversation_select', { expectedRevision: 1, selection });
  await h.harness.callRpc('dashboard_sync', { known: { cards: {}, header: null }, refresh: true });
  assert.deepEqual(h.deliveries, [h.assistant.id]);
});

test('explicit forwarding off-to-on reconciles pending external items for a selected native conversation', { timeout: 10_000 }, async t => {
  const h = fixture(true, true); t.after(() => h.harness.dispose());
  await h.bb.storage.kv.set('conversation/selection-v1', { revision: 1, selected: { threadId: h.assistant.id, providerId: h.assistant.providerId, projectId: h.assistant.projectId, environmentId: h.assistant.environmentId, hostId: 'host', title: h.assistant.title, providerName: 'Codex', projectName: 'Real project', legacy: false } });
  await h.harness.callRpc('dashboard_sync', { known: { cards: {}, header: null }, refresh: true });
  assert.deepEqual(h.deliveries, []);
  await h.harness.setSettings({ forwardNeedsYouToOrchestrator: false });
  await h.harness.setSettings({ forwardNeedsYouToOrchestrator: true });
  await h.delivered.promise;
  assert.deepEqual(h.deliveries, [h.assistant.id]);
});

function recoveredSnapshot(blockers: NudgerBlocker[]): NudgerSnapshot {
  return { version: 1, historyVersion: 'stable-history', records: [], jevUsage: null, blockers,
    status: { enabled: true, observing: true, classifying: false, paused: false, detectorId: 'luna', gates: [], startedAt: 1, lastObservedAt: 10, threads: [], projects: [], watchedCount: 1, error: null } };
}

function finalHistory(blocker: NudgerBlocker): ThreadEventRow[] {
  return [
    { id: `completion-${blocker.runId}`, threadId: blocker.threadId, seq: blocker.messageRevision + 1, createdAt: blocker.observedAt,
      scope: { kind: 'turn', turnId: blocker.runId }, type: 'turn/completed', data: { status: 'completed', providerThreadId: 'native-session' } },
    { id: `final-${blocker.messageId}`, threadId: blocker.threadId, seq: blocker.messageRevision, createdAt: blocker.observedAt,
      scope: { kind: 'turn', turnId: blocker.runId }, type: 'item/completed',
      data: { providerThreadId: 'native-session', item: { id: blocker.messageId, type: 'agentMessage', text: blocker.finalAssistantMessage } } },
  ];
}

test('saved forwarding admits new and changed Nudger-only final obstacles after a silent startup and replacement baseline', { timeout: 10_000 }, async t => {
  const initial: NudgerBlocker = { recordId: 'initial-record', threadId: 'work', projectId: 'project', runId: 'initial-run', messageId: 'initial-final', messageRevision: 3, kind: 'uncertainty', finalAssistantMessage: 'Initial unresolved operator decision', observedAt: 10 };
  const recovery = { snapshot: recoveredSnapshot([initial]), history: new Map([[initial.threadId, finalHistory(initial)]]) };
  const h = fixture(true, true, recovery); t.after(() => h.harness.dispose());
  h.work.hasPendingInteraction = false;
  const selection = { threadId: h.assistant.id, providerId: h.assistant.providerId, projectId: h.assistant.projectId, environmentId: h.assistant.environmentId, hostId: 'host' };
  await h.bb.storage.kv.set('conversation/selection-v1', { revision: 1, selected: { ...selection, title: h.assistant.title, providerName: 'Codex', projectName: 'Real project', legacy: false } });
  await h.harness.callRpc('dashboard_sync', { known: { cards: {}, header: null }, refresh: true });
  assert.deepEqual(h.deliveries, []);
  const metadataOnly = { ...initial, messageRevision: 4 };
  recovery.snapshot = recoveredSnapshot([metadataOnly]);
  recovery.history.set(metadataOnly.threadId, finalHistory(metadataOnly));
  await h.harness.callRpc('dashboard_sync', { known: { cards: {}, header: null }, refresh: true });
  assert.deepEqual(h.deliveries, []);
  const changed = { ...initial, recordId: 'new-record', runId: 'new-run', messageId: 'new-final', messageRevision: 7, finalAssistantMessage: 'New final-only blocker needs an operator decision', observedAt: 20 };
  recovery.snapshot = recoveredSnapshot([changed]);
  recovery.history.set(changed.threadId, finalHistory(changed));
  await h.harness.callRpc('dashboard_sync', { known: { cards: {}, header: null }, refresh: true });
  await h.delivered.promise;
  assert.deepEqual(h.deliveries, [h.assistant.id]);
  await h.harness.callRpc('dashboard_sync', { known: { cards: {}, header: null }, refresh: true });
  assert.deepEqual(h.deliveries, [h.assistant.id]);
  const changedRevision = { ...changed, messageRevision: 9, finalAssistantMessage: 'Changed final-only operator decision', observedAt: 30 };
  recovery.snapshot = recoveredSnapshot([changedRevision]);
  recovery.history.set(changed.threadId, finalHistory(changedRevision));
  await h.harness.callRpc('dashboard_sync', { known: { cards: {}, header: null }, refresh: true });
  assert.deepEqual(h.deliveries, [h.assistant.id, h.assistant.id]);
  const replacementBaseline = { ...changedRevision, runId: 'replacement-run', messageId: 'replacement-final', messageRevision: 12, observedAt: 40 };
  recovery.snapshot = recoveredSnapshot([replacementBaseline]);
  recovery.history.set(changed.threadId, finalHistory(replacementBaseline));
  await h.harness.callRpc('conversation_select', { expectedRevision: 1, selection });
  await h.harness.callRpc('dashboard_sync', { known: { cards: {}, header: null }, refresh: true });
  assert.deepEqual(h.deliveries, [h.assistant.id, h.assistant.id]);
  assert.equal(h.harness.sdk.calls.some(call => ['threads.spawn', 'threads.update'].includes(call.path)), false);
  assert.equal(h.harness.sdk.calls.some(call => call.path === 'threads.send' && JSON.stringify(call.args).includes('"threadId":"work"')), false);
});

test('foreign plugin callers cannot mutate operator controls or launder Nudger pause through Headquarters', async t => {
  const h = fixture(); t.after(() => h.harness.dispose());
  const caller = { experimental_caller: { kind: 'plugin' as const, pluginId: 'unrelated-plugin' } };
  for (const [method, input] of [
    ['nudger_pause', { paused: true }],
    ['conversation_select', { expectedRevision: 0, selection: null }],
    ['conversation_select_bot', { expectedRevision: 0, botKey: 'host:gardener' }],
    ['assistant_bots', {}],
    ['bot_prepare', { profileName: 'bb_orchestrator', repair: false }],
    ['panorama_set', { data: 'data:image/png;base64,aGVsbG8=' }],
    ['panorama_clear', {}],
    ['chat_send', { threadId: h.assistant.id, text: 'Untrusted authority', attachments: [] }],
    ['chat_stop', { threadId: h.assistant.id }],
    ['chat_answer', { threadId: h.assistant.id, interactionId: 'question', answer: { kind: 'cancel' } }],
    ['alignment_trigger', { alignmentKey: 'alignment:2026-10-23-private-' + 'a'.repeat(32) }],
    ['project_onboarding_action', { version: 1, projectId: 'proj_scope', expectedSelectionRevision: 0, action: 'onboard' }],
  ] as const) {
    await assert.rejects(h.harness.callRpc(method, input, caller), /only to the operator/);
  }
  assert.equal(h.harness.sdk.calls.some(call => call.path === 'plugins.callRpc' && JSON.stringify(call.args).includes('nudger_pause_v1')), false);
  assert.equal(await h.bb.storage.kv.get('conversation/selection-v1'), undefined);
  const state = conversationStateSchema.parse(await h.harness.callRpc('conversation_state', {}, caller));
  assert.equal(state.selected, null);
  const choices = await h.harness.callRpc('conversation_choices', { search: '', offset: 0, limit: 20 }, caller);
  assert.ok(choices);
  await assert.rejects(h.harness.callRpc('headquarters_controls_v1', { version: 1 }, caller), /authenticated Nudger/);
  await assert.rejects(h.harness.callRpc('nudger_export_v1', { version: 1 }, caller), /authenticated Nudger/);
});

test('integration allowlist grants scheduled RPCs while retaining operator-only private access', async t => {
  const h = fixture(); t.after(() => h.harness.dispose());
  const caller = { experimental_caller: { kind: 'plugin' as const, pluginId: 'review-worker' } };
  const page = { version: 1 };
  const watcher = { signalId: 'loop-1', sourceThreadId: 'missing-source', kind: 'loop', observedAt: new Date().toISOString(), evidence: [{ ref: 'message', text: 'Repeated status without progress' }], fingerprint: 'loop-1' };
  const scheduled = { alignmentKey: 'alignment:2026-10-23-0900' };
  const privateSlot = { alignmentKey: 'alignment:2026-10-23-private-' + 'a'.repeat(32) };
  await assert.rejects(h.harness.callRpc('forwarded_stops_v1', page, caller), /trusted integration plugin/);
  await assert.rejects(h.harness.callRpc('alignment_find', scheduled, caller), /trusted integration plugin/);
  await assert.rejects(h.harness.callRpc('watcher_signal', watcher, caller), /trusted integration plugin/);
  await h.harness.setSettings({ trustedIntegrationPluginIds: 'other-worker\nreview-worker' });
  assert.equal((await h.harness.callRpc('forwarded_stops_v1', page, caller) as { nextCursor: string | null }).nextCursor, null);
  assert.deepEqual(await h.harness.callRpc('watcher_signal', watcher, caller), { admitted: false });
  for (const method of ['alignment_trigger', 'alignment_find', 'alignment_result', 'alignment_retire']) {
    await assert.rejects(h.harness.callRpc(method, privateSlot, caller), /only to the operator/);
  }
  await h.harness.setSettings({ trustedIntegrationPluginIds: 'review-worker-other' });
  await assert.rejects(h.harness.callRpc('forwarded_stops_v1', page, caller), /trusted integration plugin/);
});

test('native client retains the trusted pause bridge', async t => {
  const recovery = { snapshot: recoveredSnapshot([]), history: new Map<string, ThreadEventRow[]>() };
  const h = fixture(false, false, recovery); t.after(() => h.harness.dispose());
  assert.deepEqual(await h.harness.callRpc('nudger_pause', { paused: true }), { paused: true });
  assert.equal(h.harness.sdk.calls.some(call => call.path === 'plugins.callRpc' && JSON.stringify(call.args).includes('nudger_pause_v1')), true);
});

test('the dashboard picture defaults to the packaged lighthouse, an upload overrides it, and reset restores it', async t => {
  const h = fixture(); t.after(() => h.harness.dispose());
  const rootDir = dirname(dirname(fileURLToPath(import.meta.url)));
  h.harness.sdk.stub('plugins.list', async () => ({ plugins: [{ id: 'orchestrator', enabled: true, status: 'running', rootDir }] }));
  const picture = async () => dashboardSyncSchema.parse(await h.harness.callRpc('dashboard_sync', { known: { cards: {}, header: null }, refresh: true })).header!.panorama;
  const fetchPicture = (url: string | null) => h.harness.fetchHttp('GET', `/panorama${new URL(url!, 'http://plugin.test').search}`);
  const lighthouse = await picture();
  assert.deepEqual([lighthouse.custom, lighthouse.error], [false, null]);
  const served = await fetchPicture(lighthouse.url);
  assert.equal(served.headers.get('content-type'), 'image/jpeg');
  assert.ok(Buffer.from(await served.arrayBuffer()).equals(await readFile(join(rootDir, 'dashboard-assets', 'generated.jpg'))));
  await h.harness.callRpc('panorama_set', { data: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]).toString('base64') });
  const uploaded = await picture();
  assert.equal(uploaded.custom, true);
  assert.notEqual(uploaded.url, lighthouse.url);
  assert.equal((await fetchPicture(uploaded.url)).headers.get('content-type'), 'image/png');
  assert.deepEqual(await h.harness.callRpc('panorama_clear', {}), { cleared: true });
  assert.deepEqual(await picture(), lighthouse);
});

test('the operator dismisses an attention row; it stays hidden across a reload until the thread ends differently', { timeout: 10_000 }, async t => {
  const ending: NudgerBlocker = { recordId: 'record', threadId: 'work', projectId: 'project', runId: 'run', messageId: 'final', messageRevision: 3, kind: 'blocker', finalAssistantMessage: 'The deploy key is missing.', observedAt: 10 };
  const recovery = { snapshot: recoveredSnapshot([ending]), history: new Map([[ending.threadId, finalHistory(ending)]]) };
  const h = fixture(false, false, recovery);
  let current = h.harness; t.after(() => current.dispose());
  h.work.hasPendingInteraction = false;
  const attention = async () => dashboardSyncSchema.parse(await current.callRpc('dashboard_sync', { known: { cards: {}, header: null }, refresh: true })).cards.find(card => card.id === 'attention')!.rows;
  const [row] = await attention();
  assert.equal(row!.id, 'nudger:record');
  await assert.rejects(current.callRpc('attention_dismiss', { fingerprint: row!.dismissal! }, { experimental_caller: { kind: 'plugin', pluginId: 'unrelated' } }), /only to the operator/);
  assert.deepEqual(await current.callRpc('attention_dismiss', { fingerprint: 'f'.repeat(64) }), { dismissed: false });
  assert.deepEqual(await current.callRpc('attention_dismiss', { fingerprint: row!.dismissal! }), { dismissed: true });
  assert.deepEqual(await attention(), []);
  current = (await current.reload(plugin)).harness;
  assert.deepEqual(await attention(), []);
  const next = { ...ending, recordId: 'next-record', runId: 'next-run', messageId: 'next-final', messageRevision: 9, finalAssistantMessage: 'The deploy key was revoked.', observedAt: Date.now() };
  recovery.snapshot = recoveredSnapshot([next]); recovery.history.set(next.threadId, finalHistory(next));
  const [changed] = await attention();
  assert.equal(changed!.id, 'nudger:next-record');
  assert.match(changed!.context ?? '', /Changed since you dismissed it/);
});

for (const change of ['unchanged', 'legacy-admission', 'source-resumes', 'selection-replaced'] as const) {
test(`a reload between an admitted stop and its wait expiry preserves only valid forwarding (${change})`, { timeout: 10_000 }, async t => {
  let now = 1_000_000;
  t.mock.method(Date, 'now', () => now);
  const recovery: { snapshot: NudgerSnapshot; history: Map<string, ThreadEventRow[]>; records?: NudgerRecord[] } = { snapshot: recoveredSnapshot([]), history: new Map(),
    records: [{ id: 'retained-finished', threadId: 'removed-native-thread', projectId: 'project', runId: 'retired-root', messageId: 'old-final', messageRevision: 1, observedAt: 1, classification: 'finished', action: 'finished', reason: 'Retained final classification', detector: 'detector', judgment: null }] };
  const h = fixture(true, true, recovery);
  let current = h.harness;
  t.after(() => current.dispose());
  h.work.hasPendingInteraction = false;
  await current.setSettings({ forwardNeedsYouWaitMinutes: 15 });
  await h.bb.storage.kv.set('conversation/selection-v1', { revision: 1, selected: { threadId: h.assistant.id, providerId: h.assistant.providerId, projectId: h.assistant.projectId, environmentId: h.assistant.environmentId, hostId: 'host', title: h.assistant.title, providerName: 'Codex', projectName: 'Real project', legacy: false } });
  const refresh = () => current.callRpc('dashboard_sync', { known: { cards: {}, header: null }, refresh: true });
  await refresh();
  now += 60_000;
  const ending: NudgerBlocker = { recordId: 'record', threadId: 'work', projectId: 'project', runId: 'run', messageId: 'final', messageRevision: 3, kind: 'uncertainty', finalAssistantMessage: 'The exact deployment account needs the operator.', observedAt: now };
  recovery.snapshot = recoveredSnapshot([ending]);
  recovery.history.set('work', finalHistory(ending));
  await refresh();
  assert.deepEqual(h.deliveries, []);
  if (change === 'legacy-admission') await h.bb.storage.kv.delete('forwarding/admission-v1');
  now += 5 * 60_000;
  current = (await current.reload(plugin)).harness;
  await refresh();
  assert.deepEqual(h.deliveries, []);
  if (change === 'source-resumes') {
    recovery.history.get('work')!.unshift({ id: 'new-root', threadId: 'work', seq: 5, createdAt: now, scope: { kind: 'turn', turnId: 'later' }, type: 'turn/started', data: { providerThreadId: 'native-session' } });
    h.work.status = 'active';
  } else if (change === 'selection-replaced') {
    await current.callRpc('conversation_select', { expectedRevision: 1, selection: { threadId: h.assistant.id, providerId: h.assistant.providerId, projectId: h.assistant.projectId, environmentId: h.assistant.environmentId, hostId: 'host' } });
  }
  now += 10 * 60_000 - 1;
  await refresh();
  assert.deepEqual(h.deliveries, []);
  now += 1;
  const snapshot = dashboardSyncSchema.parse(await refresh());
  assert.equal(snapshot.header?.nudgerAvailable, true);
  assert.deepEqual(h.deliveries, change === 'unchanged' || change === 'legacy-admission' ? ['assistant'] : []);
  const graph = snapshot.cards.find(card => card.id === 'forwarded');
  assert.equal(graph?.series?.day.reduce((sum, point) => sum + point.value, 0), change === 'unchanged' || change === 'legacy-admission' ? 1 : 0);
  await refresh();
  assert.deepEqual(h.deliveries, change === 'unchanged' || change === 'legacy-admission' ? ['assistant'] : []);
});
}
