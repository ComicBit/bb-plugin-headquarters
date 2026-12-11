import assert from 'node:assert/strict';
import test from 'node:test';
import { createFakePluginHost, makeMessageDispatchHookContext, makePluginAgentConfigurationContext, makeThreadResponse } from '@get-bb/plugin-sdk/testing';
import { randomUUID } from 'node:crypto';
import type { BbPluginApi, JsonValue } from '@get-bb/plugin-sdk';
import type { NativeConversationListRow, NativeConversationThread, ObstacleDelivery, ThreadEventRow } from '../src/bot-contract.js';
import { createConversationRuntime, readHeadquartersControlThreadIds, type ConversationRuntime } from '../src/conversation-runtime.js';
import { createChat } from '../src/chat.js';
import { createKnowledgeService } from '../src/knowledge.js';
import { createMainTools, registerMainTools } from '../src/tools.js';
import type { LiveSourceReader } from '../src/tools.js';
import type { ConversationIdentity } from '../src/conversation-contract.js';
import type { HermesChatsBot, HermesChatsClient } from '../src/hermes-chats-client.js';
import type { OperatorConfirmation, OperatorReceipt } from '../src/knowledge-contract.js';
import { botOnboardingAttemptSchema, isBotOnboardingReady, newBotOnboardingAttempt, recordBotOnboardingIndex } from '../src/bot-onboarding.js';
import { indexEvidenceSchema, newOnboardingAttempt } from '../src/onboarding-attempt.js';
import { CASE_CLOSE_TEXT, createCaseRouting, readCaseControlThreadIds, type CaseRouting } from '../src/case-routing.js';
import { projectOnboardingOpeningTitle } from '../src/project-onboarding.js';
import type { ProjectWalkRecord } from '../src/project-onboarding-contract.js';

function listRow(thread: NativeConversationThread): NativeConversationListRow {
  return { ...thread, hasPendingInteraction: false, environmentHostId: 'host',
    activity: { activeBackgroundAgentCount: thread.activeBackgroundAgentCount, activeBackgroundCommandCount: 0, activeGoalCount: 0, activePlanModeCount: 0, activeWorkflowCount: 0 },
    environmentBranchName: null, environmentIsWorktree: null, environmentName: null, environmentPath: null, environmentProviderId: null, environmentWorkspaceDisplayKind: 'other',
    lastReadAt: null, latestAttentionAt: thread.updatedAt, lifecycleOwnerThreadId: null, originKind: null, pinSortKey: null, pinnedAt: null,
    queuedWork: thread.queuedMessageCount > 0 ? 'waiting' : 'none', runtime: { displayStatus: thread.status },
    sectionId: null, sourceThreadId: null, titleFallback: null };
}

function fixture() {
  const first = makeThreadResponse({ id: 'thread-codex', title: 'Release planning', providerId: 'codex', projectId: 'project', environmentId: 'environment', visibility: 'visible', parentThreadId: null });
  const second = makeThreadResponse({ id: 'thread-other', title: 'Architecture review', providerId: 'another-native-provider', projectId: 'project', environmentId: 'environment', visibility: 'visible', parentThreadId: null });
  const threads = new Map([[first.id, first], [second.id, second]]);
  const environment = { id: 'environment', projectId: 'project', hostId: 'host', status: 'ready', path: '/existing/checkout' };
  const environments = new Map([[environment.id, environment]]);
  const project = { id: 'project', name: 'Release project', kind: 'standard', createdAt: 1, updatedAt: 1, gitRemoteUrl: null, sources: [{ id: 'source', hostId: 'host', projectId: 'project', path: '/existing/checkout', type: 'local_path', isDefault: true, createdAt: 1, updatedAt: 1 }] };
  const personal = { id: 'personal', name: 'Personal', kind: 'personal', createdAt: 1, updatedAt: 1, gitRemoteUrl: null, sources: [] };
  let legacyReads = 0;
  let changes = 0;
  let beforeThreadGet: ((threadId: string) => Promise<void>) | null = null;
  /** Hermes Chats' bot list; null while Hermes Chats is not installed. */
  let hermesBots: HermesChatsBot[] | null = null;
  const opened: string[] = [];
  let openThread: (key: string) => string = () => { throw new Error('This test never opens a bot chat'); };
  const liveCases = new Map<string, { threadId: string; generation: number }>();
  const caseGenerations = new Map<string, number>();
  const liveAlignments = new Map<string, { threadId: string; generation: number }>();
  const retiredAlignments = new Set<string>();
  const hermesChats: HermesChatsClient = {
    read: async () => hermesBots ? { available: true, reason: null, bots: hermesBots } : { available: false, reason: 'Hermes Chats is not installed.', bots: [] },
    openThread: async key => { opened.push(key); return openThread(key); },
    openCase: async ({ key, caseKey }) => {
      const id = `${key}/${caseKey}`;
      const found = liveCases.get(id);
      if (found) return { ...found };
      const generation = (caseGenerations.get(id) ?? 0) + 1;
      const target = { threadId: `case-thread-${encodeURIComponent(id)}-${generation}`, generation };
      caseGenerations.set(id, generation);
      liveCases.set(id, target);
      botThread({ threads }, target.threadId, { projectId: 'case-project', environmentId: 'case-environment' });
      environments.set('case-environment', { ...environment, id: 'case-environment', projectId: 'case-project' });
      return { ...target };
    },
    findCase: async ({ key, caseKey }) => liveCases.get(`${key}/${caseKey}`) ?? null,
    retireCase: async ({ key, caseKey }) => {
      const target = liveCases.get(`${key}/${caseKey}`);
      if (target) threads.set(target.threadId, { ...threads.get(target.threadId)!, archivedAt: Date.now() });
      liveCases.delete(`${key}/${caseKey}`);
      return null;
    },
    openAlignment: async ({ key, alignmentKey }) => {
      const id = `${key}/${alignmentKey}`;
      if (retiredAlignments.has(id)) throw new Error('Retired alignment cannot reopen');
      let target = liveAlignments.get(id);
      if (!target) {
        target = { threadId: `alignment-thread-${encodeURIComponent(id)}`, generation: 1 };
        liveAlignments.set(id, target);
        botThread({ threads }, target.threadId, { projectId: 'alignment-project', environmentId: 'alignment-environment' });
        environments.set('alignment-environment', { ...environment, id: 'alignment-environment', projectId: 'alignment-project' });
      }
      return { ...target };
    },
    findAlignment: async ({ key, alignmentKey }) => liveAlignments.get(`${key}/${alignmentKey}`) ?? null,
    retireAlignment: async ({ key, alignmentKey }) => {
      const id = `${key}/${alignmentKey}`;
      const target = liveAlignments.get(id);
      if (target) threads.set(target.threadId, { ...threads.get(target.threadId)!, archivedAt: Date.now() });
      liveAlignments.delete(id);
      retiredAlignments.add(id);
      return null;
    },
    openOnboarding: async () => { throw new Error('This fixture does not start project walks'); },
    findOnboarding: async () => null,
    retireOnboarding: async () => null,
  };
  let beforeProjectList: (() => Promise<void>) | null = null;
  /** Hermes profile homes per `${hostId}:${profile}` on the fake machines, and their project files by absolute path. */
  const profileHomes: Record<string, string> = { 'host:gardener': '/Users/operator/.hermes/profiles/gardener' };
  const profileFiles = new Map<string, string>();
  let hostReachable = true;
  let beforeProfileRead: (() => Promise<void>) | null = null;
  const { bb, harness } = createFakePluginHost({ pluginId: 'orchestrator', experimental_callHostRpc: async ({ method, input, hostId }) => {
    const request = input as { profile: string; homePath?: string; relativePaths?: string[]; relativePath?: string; content?: string };
    if (!hostReachable) throw new Error('Host is disconnected');
    const home = profileHomes[`${hostId}:${request.profile}`];
    if (!home) throw new Error('Existing Hermes profile not found');
    if (method === 'resolveProfile') return { name: request.profile, homePath: home, model: 'hermes' };
    if (request.homePath !== home) throw new Error('Profile identity changed');
    if (method === 'readProfileFiles') { await beforeProfileRead?.(); return { contents: request.relativePaths!.map(path => profileFiles.get(`${home}/${path}`) ?? null) }; }
    if (method === 'writeProfileFile') { profileFiles.set(`${home}/${request.relativePath}`, request.content!); return {}; }
    throw new Error(`Unexpected host call ${method}`);
  }, sdk: {
    projects: { list: async () => { await beforeProjectList?.(); return [project, personal]; } },
    providers: { catalog: async () => [{ id: 'codex', displayName: 'Codex' }, { id: 'another-native-provider', displayName: 'Other provider' }, { id: 'hermes-bot', displayName: 'Hermes bot', info: { capabilities: { permissionModes: ['full'] } } }] },
    environments: { get: async ({ environmentId }) => { const found = environments.get(environmentId); if (!found) throw new Error('Environment is unavailable'); return found; } },
    threads: {
      get: async ({ threadId }) => { await beforeThreadGet?.(threadId); const thread = threads.get(threadId); if (!thread) throw new Error('Conversation was deleted'); return thread; },
      list: async ({ offset = 0, limit = 100 } = {}) => [...threads.values()].slice(offset, offset + limit).map(listRow),
      send: async () => ({ delivery: 'sent' }),
      events: { list: async () => [] }, interactions: { list: async () => [] },
    },
  } });
  const signal = new AbortController();
  const cases: CaseRouting = createCaseRouting({ bb, hermesChats, signal: signal.signal, selection: async () => {
    const state = await runtime.state();
    return state.selected?.kind === 'bot' ? { botKey: state.selected.botKey, hostId: state.selected.hostId, revision: state.revision } : null;
  } });
  const options = { bb, signal: signal.signal, legacy: async () => { legacyReads++; return null; }, hermesChats, cases, onChange: () => { changes++; } };
  const runtime = createConversationRuntime(options);
  const selection = (thread: NativeConversationThread): ConversationIdentity => ({ threadId: thread.id, providerId: thread.providerId, projectId: thread.projectId, environmentId: thread.environmentId, hostId: environment.hostId });
  return { bb, harness, signal, runtime, options, cases, liveCases, liveAlignments, environments, first, second, threads, environment, selection, opened, profileFiles,
    setHostReachable: (reachable: boolean) => { hostReachable = reachable; },
    pauseProfileReads: (read: (() => Promise<void>) | null) => { beforeProfileRead = read; },
    setHermesBots: (bots: HermesChatsBot[] | null) => { hermesBots = bots; }, onOpenThread: (open: (key: string) => string) => { openThread = open; },
    pauseReads: (read: ((threadId: string) => Promise<void>) | null) => { beforeThreadGet = read; }, pauseProjects: (read: (() => Promise<void>) | null) => { beforeProjectList = read; }, counts: () => ({ legacyReads, changes }) };
}

function obstacle(text: string, overrides: Partial<ObstacleDelivery> = {}) {
  const delivery: ObstacleDelivery = { id: 'delivery', sourceThreadId: 'thread-codex', projectId: 'project', source: 'nudger', text, kind: 'obstacle', stopId: 'stop', ...overrides };
  return delivery;
}

test('fresh conversation runtime needs no host, Hermes installation, or model call', async t => {
  const h = fixture(); t.after(() => h.harness.dispose());
  await h.runtime.initialize();
  assert.deepEqual(await h.runtime.list(), []);
  assert.deepEqual(await h.runtime.state(), { revision: 0, selected: null, valid: false, error: null, memory: null, bot: null });
  assert.equal(h.counts().legacyReads, 0);
  assert.deepEqual(h.harness.sdk.calls, []);
  assert.deepEqual(await h.runtime.admitDispatch(makeMessageDispatchHookContext({ thread: h.first, requestedExecution: { providerId: 'codex' } })), { action: 'proceed' });
});

test('search and pagination list real visible conversations by title, provider and project', async t => {
  const h = fixture(); t.after(() => h.harness.dispose());
  for (let index = 0; index < 22; index++) {
    const thread = makeThreadResponse({ ...h.first, id: `extra-${index}`, title: `Release ${index}` });
    h.threads.set(thread.id, thread);
  }
  h.threads.set('hidden', makeThreadResponse({ ...h.first, id: 'hidden', visibility: 'hidden' }));
  h.threads.set('child', makeThreadResponse({ ...h.first, id: 'child', parentThreadId: 'parent' }));
  h.threads.set('archived', makeThreadResponse({ ...h.first, id: 'archived', archivedAt: 1 }));
  const first = await h.runtime.choices({ search: 'Release project', offset: 0, limit: 20 });
  assert.equal(first.choices.length, 20); assert.equal(first.hasMore, true);
  const next = await h.runtime.choices({ search: 'Release project', offset: 20, limit: 20 });
  assert.equal(next.choices.length, 4); assert.equal(next.hasMore, false);
  const other = await h.runtime.choices({ search: 'Other provider', offset: 0, limit: 20 });
  assert.deepEqual(other.choices.map(row => row.threadId), [h.second.id]);
  const title = await h.runtime.choices({ search: 'Architecture', offset: 0, limit: 20 });
  assert.equal(title.choices[0]?.title, 'Architecture review');
});

test('selecting an unrelated native provider preserves execution and gives real confined knowledge memory', async t => {
  const h = fixture(); t.after(() => h.harness.dispose());
  const saved = await h.runtime.select(h.selection(h.second), 0);
  assert.equal(saved.valid, true); assert.partialDeepStrictEqual(saved.selected, { kind: 'thread', providerId: 'another-native-provider' });
  const bot = await h.runtime.forCaller(h.second.id);
  assert.equal(bot.providerId, h.second.providerId);
  const knowledge = createKnowledgeService(h.bb, h.runtime, { confirmation: { confirm: async () => null, verify: async () => false } });
  const snapshot = await knowledge.snapshot(bot.id);
  assert.equal(snapshot.projects[0]?.name, 'Release project');
  await h.runtime.writeFile(bot, 'orchestrator/projects/project/memory.json', '{"reviewed":"operator context"}');
  assert.deepEqual(await h.runtime.readFiles(bot, ['orchestrator/projects/project/memory.json']), ['{"reviewed":"operator context"}']);
  await assert.rejects(h.runtime.writeFile(bot, 'orchestrator/projects/project/../../escape.json', 'x'), /inside/);
  await assert.rejects(h.runtime.writeFile({ ...bot, homePath: '/some/provider/home' }, 'orchestrator/projects/project/memory.json', 'x'), /different selected/);
  assert.equal(bot.kind, 'native');
  assert.equal(h.counts().legacyReads, 0);
  assert.equal(h.harness.sdk.calls.some(call => ['threads.update', 'threads.spawn', 'threads.send', 'providers.setEnabled'].includes(call.path)), false);
  const reloaded = createConversationRuntime(h.options);
  assert.partialDeepStrictEqual((await reloaded.state()).selected, { kind: 'thread', threadId: h.second.id });
  assert.equal((await reloaded.forCaller(h.second.id)).homePath, bot.homePath);
});

for (const [name, mutation] of Object.entries({ deleted: { deletedAt: 1 }, archived: { archivedAt: 1 }, hidden: { visibility: 'hidden' }, child: { parentThreadId: 'parent' }, provider: { providerId: 'changed' }, project: { projectId: 'changed' }, environment: { environmentId: 'changed' }, host: { hostId: 'changed' } })) {
  test(`saved selection fails closed after ${name} identity changes, without choosing another thread`, async t => {
    const h = fixture(); t.after(() => h.harness.dispose());
    await h.runtime.select(h.selection(h.first), 0);
    if (name === 'host') Object.assign(h.environment, mutation); else Object.assign(h.first, mutation);
    const state = await h.runtime.state();
    assert.equal(state.valid, false); assert.partialDeepStrictEqual(state.selected, { kind: 'thread', threadId: h.first.id }); assert.ok(state.error);
    assert.equal(await h.runtime.authorized(h.first.id), false);
    await assert.rejects(h.runtime.forCaller(h.first.id));
    assert.deepEqual(await h.runtime.list(), []);
    assert.equal(await h.runtime.authorized(h.second.id), false);
    assert.equal(h.harness.sdk.calls.some(call => call.path === 'threads.send'), false);
  });
}

test('selection save rejects stale picker identity and concurrent edits; clearing remains explicit after reload', async t => {
  const h = fixture(); t.after(() => h.harness.dispose());
  const stale = h.selection(h.first); h.first.providerId = 'changed-provider';
  await assert.rejects(h.runtime.select(stale, 0), /changed since/);
  await h.runtime.select(h.selection(h.second), 0);
  await assert.rejects(h.runtime.select(h.selection(h.first), 0), /changed elsewhere/);
  await h.runtime.select(null, 1);
  assert.deepEqual(await h.runtime.list(), []);
  assert.equal(await h.runtime.authorized(h.second.id), false);
  assert.equal((await createConversationRuntime(h.options).state()).selected, null);
});

test('replacement invalidates old native chat and queued plugin dispatch, including replacement back to the same thread', async t => {
  const h = fixture(); t.after(() => h.harness.dispose());
  await h.runtime.select(h.selection(h.first), 0);
  const chat = createChat({ bb: h.bb, isOrchestratorThread: id => h.runtime.authorized(id), pluginSubmission: () => ({ pluginId: h.bb.pluginId, data: { kind: 'headquarters-chat', selectionRevision: h.runtime.revision() } }) });
  const oldRevision = h.runtime.revision();
  await h.runtime.select(h.selection(h.second), oldRevision);
  await assert.rejects(chat.send(h.first.id, 'Do not send this'), /selected Headquarters/);
  assert.equal(h.harness.sdk.calls.some(call => call.path === 'threads.send'), false);
  await h.runtime.select(h.selection(h.first), h.runtime.revision());
  const stale = makeMessageDispatchHookContext({ thread: h.first, origin: 'plugin', originPluginId: 'orchestrator', experimental_submission: { pluginId: 'orchestrator', data: { kind: 'headquarters-chat', selectionRevision: oldRevision } } });
  assert.equal((await h.runtime.admitDispatch(stale)).action, 'reject');
  const current = await h.runtime.forCaller(h.first.id);
  assert.deepEqual(await h.runtime.routeBlocker(current.id, obstacle('Changed native blocker')), { caseGeneration: null });
  const send = h.harness.sdk.calls.find(call => call.path === 'threads.send');
  assert.ok(send); assert.equal(JSON.stringify(send.args).includes(h.first.id), true);
});

test('selection replacement during an in-flight native admission cannot send to the old conversation', async t => {
  const h = fixture(); t.after(() => h.harness.dispose());
  await h.runtime.select(h.selection(h.first), 0);
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let paused = false;
  h.pauseReads(async threadId => {
    if (threadId !== h.first.id || paused) return;
    paused = true;
    started.resolve();
    await release.promise;
  });
  const chat = createChat({ bb: h.bb, isOrchestratorThread: id => h.runtime.authorized(id), pluginSubmission: () => ({ pluginId: h.bb.pluginId, data: { kind: 'headquarters-chat', selectionRevision: h.runtime.revision() } }) });
  const sending = chat.send(h.first.id, 'Must not reach the previous conversation');
  await started.promise;
  await h.runtime.select(h.selection(h.second), h.runtime.revision());
  release.resolve();
  await assert.rejects(sending, /selected Headquarters/);
  assert.equal(h.harness.sdk.calls.some(call => call.path === 'threads.send'), false);
});

test('native configuration and tools are authorized only for the selected identity and revoked on replacement/disable', async t => {
  const h = fixture(); t.after(() => h.harness.dispose());
  await h.runtime.select(h.selection(h.first), 0);
  const knowledge = createKnowledgeService(h.bb, h.runtime, { confirmation: { confirm: async () => null, verify: async () => false } });
  const live: LiveSourceReader = { inventory: async () => { throw new Error('No live status read requested'); }, progress: async () => { throw new Error('No live status read requested'); }, refreshWork: async () => null, remotes: async () => [] };
  registerMainTools(h.bb, createMainTools(knowledge, h.runtime, () => {}, live), h.runtime);
  const configuration = makePluginAgentConfigurationContext({ thread: { id: h.first.id }, provider: { id: h.first.providerId }, project: { id: h.first.projectId }, environment: { id: h.first.environmentId! }, host: { id: h.environment.hostId } });
  const configure = h.harness.registrations.agentConfigurationProvider!;
  assert.ok(configure(configuration).tools?.includes('orchestrator_index'));
  assert.deepEqual(configure(makePluginAgentConfigurationContext({ ...configuration, provider: { id: 'foreign-provider' } })).tools, []);
  await h.runtime.select(h.selection(h.second), h.runtime.revision());
  assert.deepEqual(configure(configuration).tools, []);
  const tool = h.harness.registrations.agentTools.find(row => row.name === 'orchestrator_remember')!;
  const result = await tool.execute({ projectId: 'project', text: 'Should be refused', evidence: ['source'] }, { threadId: h.first.id, projectId: 'project', signal: h.signal.signal });
  assert.equal(typeof result === 'object' && result !== null && 'isError' in result && result.isError, true);
  h.signal.abort();
  assert.equal(h.runtime.isRegistered(h.second.id), false);
  assert.deepEqual(configure(makePluginAgentConfigurationContext({ ...configuration, thread: { id: h.second.id }, provider: { id: h.second.providerId } })).tools, []);
});

test('changing an originally registered provider requires explicit replacement and keeps its original home separate', async t => {
  const h = fixture(); t.after(() => h.harness.dispose());
  h.first.providerId = 'hermes-agent';
  const original = [{ bot: { id: 'original-profile', name: 'bb_orchestrator', threadId: h.first.id, providerId: h.first.providerId, hostId: 'host', homePath: '/original/hermes/home' } }];
  await h.bb.storage.kv.set('bots/registered-hermes-agent-v1', original);
  h.first.providerId = 'another-native-provider';
  const stale = await h.runtime.state();
  assert.equal(stale.valid, false); assert.match(stale.error ?? '', /changed provider|replace/);
  assert.equal(h.counts().legacyReads, 0);
  const configuration = makePluginAgentConfigurationContext({ thread: { id: h.first.id }, provider: { id: h.first.providerId }, project: { id: h.first.projectId }, environment: { id: h.first.environmentId! }, host: { id: h.environment.hostId } });
  assert.equal(h.runtime.matchesConfiguration(configuration), false);
  const replacement = await h.runtime.select(h.selection(h.first), stale.revision);
  assert.equal(replacement.valid, true); assert.partialDeepStrictEqual(replacement.selected, { kind: 'thread', legacy: false });
  assert.equal(h.runtime.matchesConfiguration(configuration), true);
  const native = await h.runtime.forCaller(h.first.id);
  assert.equal(native.kind, 'native');
  assert.match(native.homePath, /^Headquarters plugin KV:/);
  await h.runtime.writeFile(native, 'orchestrator/projects/project/memory.json', 'Separate native memory');
  assert.deepEqual(await h.bb.storage.kv.get('bots/registered-hermes-agent-v1'), original);
  assert.equal(h.counts().legacyReads, 0);
  assert.equal(h.harness.sdk.calls.some(call => ['threads.send', 'threads.spawn', 'threads.update'].includes(call.path)), false);
});

for (const operation of ['remember', 'mapping'] as const) {
  test(`a paused ${operation} project lookup cannot regain authority after A to B to A replacement`, async t => {
    const h = fixture(); t.after(() => h.harness.dispose());
    await h.runtime.select(h.selection(h.first), 0);
    const knowledge = createKnowledgeService(h.bb, h.runtime, { confirmation: { confirm: async () => null, verify: async () => false } });
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let paused = false;
    h.pauseProjects(async () => {
      if (!paused) { paused = true; started.resolve(); await release.promise; }
    });
    const mapping = { projectId: 'project', scopes: [], include: [], exclude: [], shared: [], evidence: ['native project sources'] };
    const live: LiveSourceReader = { inventory: async () => { throw new Error('No inventory requested'); }, progress: async () => { throw new Error('No progress requested'); }, refreshWork: async () => null, remotes: async () => [] };
    registerMainTools(h.bb, createMainTools(knowledge, h.runtime, () => {}, live), h.runtime);
    const toolName = operation === 'remember' ? 'orchestrator_remember' : 'orchestrator_propose_scope';
    const tool = h.harness.registrations.agentTools.find(row => row.name === toolName)!;
    const input = operation === 'remember' ? { projectId: 'project', text: 'Revoked old operation', evidence: ['source'] } : mapping;
    const pending = tool.execute(input, { threadId: h.first.id, projectId: 'project', signal: h.signal.signal });
    await started.promise;
    await h.runtime.select(h.selection(h.second), h.runtime.revision());
    await h.runtime.select(h.selection(h.first), h.runtime.revision());
    release.resolve();
    const result = await pending;
    assert.equal(typeof result === 'object' && result !== null && 'isError' in result && result.isError, true);
    assert.match(JSON.stringify(result), /revoked|changed|different selected/);
    const memoryKey = `conversation/memory/${h.first.id}/orchestrator/projects/project/memory.json`;
    assert.equal(await h.bb.storage.kv.get(memoryKey), undefined);
    assert.deepEqual(await h.bb.storage.kv.list('knowledge/proposal/'), []);
    if (operation === 'mapping') {
      const proposal = await knowledge.proposeMapping(h.first.id, mapping);
      assert.equal((await knowledge.listProposals(proposal.botId))[0]?.id, proposal.id);
    }
    await knowledge.writeMemory(h.first.id, { projectId: 'project', text: 'New A operation', evidence: ['source'] });
    const reloaded = createConversationRuntime(h.options);
    const current = await reloaded.forCaller(h.first.id);
    const [saved] = await reloaded.readFiles(current, ['orchestrator/projects/project/memory.json']);
    assert.equal(JSON.parse(saved!).text, 'New A operation');
    assert.equal(h.harness.sdk.calls.some(call => ['threads.send', 'threads.spawn', 'threads.update'].includes(call.path)), false);
  });
}

test('a memory commit already in progress finishes before replacement commits, and revoked reads fail after I/O', async t => {
  const h = fixture(); t.after(() => h.harness.dispose());
  await h.runtime.select(h.selection(h.first), 0);
  const original = await h.runtime.forCaller(h.first.id);
  const path = 'orchestrator/projects/project/memory.json';
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const set = h.bb.storage.kv.set.bind(h.bb.storage.kv);
  h.bb.storage.kv.set = async (key, value) => {
    if (key.includes('/memory.json')) { started.resolve(); await release.promise; }
    return set(key, value);
  };
  const writing = h.runtime.writeFile(original, path, 'Before replacement');
  await started.promise;
  const replacing = h.runtime.select(h.selection(h.second), 1);
  await Promise.resolve();
  assert.equal(h.runtime.revision(), 1);
  release.resolve();
  await writing;
  await replacing;
  await h.runtime.select(h.selection(h.first), 2);
  const current = await h.runtime.forCaller(h.first.id);
  assert.deepEqual(await h.runtime.readFiles(current, [path]), ['Before replacement']);
  await assert.rejects(h.runtime.writeFile(original, path, 'Revoked'), /revoked/);
  const readStarted = Promise.withResolvers<void>();
  const readRelease = Promise.withResolvers<void>();
  const get = h.bb.storage.kv.get.bind(h.bb.storage.kv);
  h.bb.storage.kv.get = async <T>(key: string) => {
    const value = await get<T>(key);
    if (key.includes('/memory.json')) { readStarted.resolve(); await readRelease.promise; }
    return value;
  };
  const rejected = assert.rejects(h.runtime.readFiles(current, [path]), /changed during the memory read/);
  await readStarted.promise;
  await h.runtime.select(h.selection(h.second), 3);
  await h.runtime.select(h.selection(h.first), 4);
  readRelease.resolve();
  await rejected;
});

test('dispatch admission fails closed when the selection is replaced while active authorization is loading', async t => {
  const h = fixture(); t.after(() => h.harness.dispose());
  await h.runtime.select(h.selection(h.first), 0);
  const originalRevision = h.runtime.revision();
  h.pauseReads(async threadId => {
    if (threadId !== h.first.id) return;
    h.pauseReads(null);
    await h.runtime.select(h.selection(h.second), originalRevision);
  });
  const data = { kind: 'headquarters-chat', selectionRevision: originalRevision };
  const context = makeMessageDispatchHookContext({
    thread: h.first, project: { id: 'project' }, environment: { id: 'environment' }, host: { id: 'host' },
    requestedExecution: { providerId: h.first.providerId }, origin: 'plugin', originPluginId: h.bb.pluginId,
    experimental_submission: { pluginId: h.bb.pluginId, data },
  });
  assert.equal((await h.runtime.admitDispatch(context)).action, 'reject');
  assert.ok(h.runtime.revision() > originalRevision);
});

test('originating scope snapshots cannot reacquire authority through a stable bot ID', async t => {
  const h = fixture(); t.after(() => h.harness.dispose());
  await h.runtime.select(h.selection(h.first), 0);
  const original = await h.runtime.forCaller(h.first.id);
  const knowledge = createKnowledgeService(h.bb, h.runtime, { confirmation: { confirm: async () => null, verify: async () => false } });
  await h.runtime.select(h.selection(h.second), 1);
  await h.runtime.select(h.selection(h.first), 2);
  await assert.rejects(knowledge.snapshot(original.id, original), /revoked/);
  await assert.rejects(knowledge.listProposals(original.id, original), /revoked/);
  assert.equal((await knowledge.snapshot(original.id)).botId, original.id);
});

test('proposal metadata commits hold the selection boundary until persistence completes', async t => {
  const h = fixture(); t.after(() => h.harness.dispose());
  await h.runtime.select(h.selection(h.first), 0);
  const knowledge = createKnowledgeService(h.bb, h.runtime, { confirmation: { confirm: async () => null, verify: async () => false } });
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const set = h.bb.storage.kv.set.bind(h.bb.storage.kv);
  h.bb.storage.kv.set = async (key, value) => {
    if (key.startsWith('knowledge/proposal/')) { started.resolve(); await release.promise; }
    return set(key, value);
  };
  const proposing = knowledge.proposeMapping(h.first.id, { projectId: 'project', scopes: [], include: [], exclude: [], shared: [], evidence: ['native sources'] });
  await started.promise;
  const replacing = h.runtime.select(h.selection(h.second), 1);
  await Promise.resolve();
  assert.equal(h.runtime.revision(), 1);
  release.resolve();
  const proposal = await proposing;
  await replacing;
  await h.runtime.select(h.selection(h.first), 2);
  const reloaded = createConversationRuntime(h.options);
  const restored = createKnowledgeService(h.bb, reloaded, { confirmation: { confirm: async () => null, verify: async () => false } });
  assert.equal((await restored.listProposals(proposal.botId))[0]?.id, proposal.id);
});

test('a replacement has no send authority until selection persistence commits', async t => {
  const h = fixture(); t.after(() => h.harness.dispose());
  await h.runtime.select(h.selection(h.first), 0);
  const original = await h.runtime.forCaller(h.first.id);
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const set = h.bb.storage.kv.set.bind(h.bb.storage.kv);
  h.bb.storage.kv.set = async (key, value) => {
    if (key === 'conversation/selection-v1') { started.resolve(); await release.promise; }
    return set(key, value);
  };
  const replacing = h.runtime.select(h.selection(h.first), 1);
  await started.promise;
  await assert.rejects(h.runtime.routeBlocker(original.id, obstacle('Must not send during a selection commit')), /being saved/);
  assert.equal(h.runtime.isRegistered(h.first.id), false);
  assert.equal(h.harness.sdk.calls.some(call => call.path === 'threads.send'), false);
  release.resolve();
  await replacing;
  await assert.rejects(h.runtime.routeBlocker(original.id, obstacle('Revoked previous delivery'), original.selectionRevision), /selection changed/);
  const current = await h.runtime.forCaller(h.first.id);
  await h.runtime.routeBlocker(current.id, obstacle('New authorized report'), current.selectionRevision);
  assert.equal(h.harness.sdk.calls.filter(call => call.path === 'threads.send').length, 1);
});

const gardener = { botKey: 'host:gardener', hostId: 'host', profile: 'gardener', name: 'Gardener' };
function botView(threadId: string | null): HermesChatsBot {
  return { key: gardener.botKey, hostId: 'host', hostName: 'Build host', hostConnected: true, profile: 'gardener', name: 'Gardener', nickname: null, model: 'hermes', avatar: null, conversation: { routable: true, unroutableReason: null }, threadId, sendBlockedReason: null };
}
function botThread(h: { threads: Map<string, NativeConversationThread> }, id: string, changes: Partial<NativeConversationThread> = {}) {
  const thread = makeThreadResponse({ id, title: 'Gardener', providerId: 'hermes-bot', originPluginId: 'hermes-chats', visibility: 'hidden', projectId: 'project', environmentId: 'environment', parentThreadId: null, ...changes });
  h.threads.set(id, thread);
  return thread;
}
const botConfiguration = (thread: NativeConversationThread) => makePluginAgentConfigurationContext({ thread: { id: thread.id }, provider: { id: 'hermes-bot' }, project: { id: 'project' }, environment: { id: 'environment' }, host: { id: 'host' } });
interface BotSend { origin?: 'plugin'; originPluginId?: string; experimental_submission?: { pluginId: string; data: JsonValue }; input?: { text: string } }
const botDispatch = (thread: NativeConversationThread, send: BotSend = {}) => makeMessageDispatchHookContext({ thread, project: { id: 'project' }, environment: { id: 'environment' }, host: { id: 'host' }, requestedExecution: { providerId: 'hermes-bot' }, ...send });
const headquartersSend = (pluginId: string, data: { [key: string]: JsonValue }): BotSend => ({ origin: 'plugin', originPluginId: pluginId, experimental_submission: { pluginId, data } });

test('a selected bot is admitted only through its current Hermes Chats Bot Chat binding', async t => {
  const h = fixture(); t.after(() => h.harness.dispose());
  await h.runtime.select(h.selection(h.first), 0);
  await assert.rejects(h.runtime.selectBot({ ...gardener, botKey: 'host:other' }, 1), /does not match/);
  const unavailable = await h.runtime.selectBot(gardener, 1);
  assert.deepEqual(unavailable.selected, { kind: 'bot', ...gardener });
  assert.equal(unavailable.valid, false); assert.match(unavailable.error ?? '', /Hermes Chats plugin/);
  assert.deepEqual(await h.bb.storage.kv.get('conversation/selection-v1'), { revision: 2, selected: { kind: 'bot', ...gardener } });
  assert.equal(h.runtime.isRegistered(h.first.id), false);
  h.setHermesBots([botView(null)]);
  assert.deepEqual((await h.runtime.state()).bot, { threadId: null, needsOpen: true, onboarding: null });
  const chat = botThread(h, 'bot-chat');
  h.onOpenThread(() => { h.setHermesBots([botView(chat.id)]); return chat.id; });
  const bound = await h.runtime.openBotChat(2);
  assert.deepEqual(h.opened, [gardener.botKey]);
  assert.equal(bound.valid, true);
  assert.deepEqual(bound.bot, { threadId: chat.id, needsOpen: false, onboarding: { state: 'required', error: null, acknowledgedAt: null, progress: null } });
  assert.equal(h.runtime.isRegistered(chat.id), true);
  assert.equal(await h.runtime.authorized(chat.id), true);
  assert.equal(h.runtime.isOnboarding(chat.id), false);
  // Before onboarding no Headquarters tools or instructions reach the bot.
  assert.equal(h.runtime.matchesConfiguration(botConfiguration(chat)), false);
  assert.equal(h.runtime.onboardingTurn(chat.id), null);
  assert.deepEqual(await h.runtime.admitDispatch(botDispatch(chat, headquartersSend(h.bb.pluginId, { kind: 'headquarters-chat', selectionRevision: 2 }))), { action: 'proceed' });
  // Every other hidden Hermes Chats thread stays foreign: never authorized, and its own sends proceed untouched.
  const other = botThread(h, 'other-bot-chat');
  assert.equal(h.runtime.isRegistered(other.id), false);
  assert.equal(await h.runtime.authorized(other.id), false);
  assert.equal((await h.runtime.admitDispatch(botDispatch(other, headquartersSend(h.bb.pluginId, { kind: 'headquarters-chat', selectionRevision: 2 })))).action, 'reject');
  assert.deepEqual(await h.runtime.admitDispatch(botDispatch(other)), { action: 'proceed' });
  // Hermes Chats rebinding the bot moves authority; the stale chat is refused.
  const next = botThread(h, 'bot-chat-2');
  h.setHermesBots([botView(next.id)]);
  assert.equal((await h.runtime.state()).bot?.threadId, next.id);
  assert.equal(h.runtime.isRegistered(chat.id), false); assert.equal(h.runtime.isRegistered(next.id), true);
  assert.equal((await h.runtime.admitDispatch(botDispatch(chat, headquartersSend(h.bb.pluginId, { kind: 'headquarters-chat', selectionRevision: 2 })))).action, 'reject');
  // A listed thread Hermes Chats did not create is never admitted, and the bot's own chat is not blocked.
  const forged = botThread(h, 'forged-bot-chat', { originPluginId: 'another-plugin' });
  h.setHermesBots([botView(forged.id)]);
  const refused = await h.runtime.state();
  assert.equal(refused.valid, false); assert.match(refused.error ?? '', /not its current Bot Chat/);
  assert.equal(h.runtime.isRegistered(forged.id), false); assert.equal(h.runtime.isRegistered(next.id), false);
  assert.deepEqual(await h.runtime.admitDispatch(botDispatch(forged)), { action: 'proceed' });
  assert.equal(h.harness.sdk.calls.some(call => ['threads.send', 'threads.spawn', 'threads.update'].includes(call.path)), false);
});

const day = 24 * 60 * 60 * 1000;
const indexResult = {
  observedAt: new Date().toISOString(),
  projects: [
    { id: 'project', name: 'Release project', checkouts: [{ path: '/existing/checkout', hostId: 'host' }], mappingConfirmed: false, activity: { threadCount: 3, lastActivityAt: new Date(Date.now() - day).toISOString() }, remotes: { remotes: [], omittedRemotes: 0, suggestedRepositories: ['owner/release'] } },
    { id: 'archive', name: 'Archive', checkouts: [], mappingConfirmed: false, activity: { threadCount: 1, lastActivityAt: new Date(Date.now() - 30 * day).toISOString() }, remotes: null },
    // BB's Personal bucket: recently active, yet never walked or scoped as a project.
    { id: 'personal', name: 'Personal', kind: 'unfiled-threads', checkouts: [], mappingConfirmed: false, activity: { threadCount: 4, lastActivityAt: new Date(Date.now() - day).toISOString() }, remotes: null },
  ],
  sources: [], workRefreshError: null,
  inventory: {
    freshness: { source: 'bb:inventory', status: 'available', get attemptedAt() { return new Date().toISOString(); }, get lastSuccessfulAt() { return new Date().toISOString(); }, reason: null },
    evidenceId: 'a'.repeat(64), scope: 'all-unarchived-all-clients-including-hidden',
    threadCount: 12, workingCount: 2, pendingInteractionCount: 0, errorCount: 0, idleCount: 10,
    lastActivityAt: new Date().toISOString(), oldestIdleUpdatedAt: '2026-10-01T10:00:00Z',
  },
};

test('old bot attempt indexes require host-aware refresh while preserving setup progress and completed readiness', () => {
  const attempt = newBotOnboardingAttempt();
  const legacyIndex = { ...indexResult, projects: indexResult.projects.map(({ checkouts, ...project }) => ({ ...project, checkoutPaths: checkouts.map(checkout => checkout.path) })) };
  assert.equal(indexEvidenceSchema.safeParse(legacyIndex).success, false);
  const restored = botOnboardingAttemptSchema.parse({ ...attempt, state: 'setup', acknowledgedAt: Date.now(),
    index: legacyIndex, walkedProjectIds: ['project'], unfiledReviewed: true });
  assert.equal(restored.state, 'pending');
  assert.equal(restored.index, null);
  assert.equal(restored.acknowledgedAt, null);
  assert.deepEqual(restored.walkedProjectIds, ['project']);
  assert.equal(restored.unfiledReviewed, true);
  assert.match(restored.indexProblem!, /no source host identities/);
  assert.equal(recordBotOnboardingIndex(restored, legacyIndex), true);
  assert.equal(restored.index, null);
  assert.equal(recordBotOnboardingIndex(restored, indexResult), true);
  assert.deepEqual(botOnboardingAttemptSchema.parse(restored).index?.projects[0]!.checkouts, [{ path: '/existing/checkout', hostId: 'host' }]);
  const ready = botOnboardingAttemptSchema.parse({ ...attempt, state: 'ready', acknowledgedAt: Date.now(), completedAt: Date.now(), index: legacyIndex });
  assert.equal(ready.index, null);
  assert.equal(isBotOnboardingReady(ready), true);
});
const ack = (attemptId: string) => ({ attemptId, bbInventoryEvidenceId: indexResult.inventory.evidenceId, bbThreadCount: indexResult.inventory.threadCount, projectIds: ['project', 'archive', 'personal'] });
interface KickoffSend { threadId: string; permissionMode: string; input: Array<{ type: string; text: string; mentions: unknown[]; visibility?: string }>; pluginSubmission: { data: { kind: string; attemptId: string; selectionRevision: number } } }
/** Selects Gardener with an open Bot Chat and starts (or restarts) its onboarding; returns the kickoff send. */
async function startBotOnboarding(h: ReturnType<typeof fixture>, chat: NativeConversationThread, repair = false) {
  const state = await h.runtime.onboardBot(h.runtime.revision(), repair);
  const send = h.harness.sdk.calls.findLast(call => call.path === 'threads.send')!.args[0] as KickoffSend;
  assert.equal(send.threadId, chat.id);
  return { state, send, attemptId: send.pluginSubmission.data.attemptId };
}

test('bot onboarding starts with one short hidden kickoff and is acknowledged by tool, never by chat text', async t => {
  const h = fixture(); t.after(() => h.harness.dispose());
  const chat = botThread(h, 'bot-chat');
  h.setHermesBots([botView(chat.id)]);
  await h.runtime.selectBot(gardener, 0);
  const first = await startBotOnboarding(h, chat);
  assert.equal(first.state.bot?.onboarding?.state, 'pending');
  // The operator sees no rules wall: one short agent-only input carries only the attempt.
  assert.deepEqual(first.send.input, [{ type: 'text', text: `<hq-onboarding attempt="${first.attemptId}">Start onboarding.</hq-onboarding>`, mentions: [], visibility: 'agent-only' }]);
  assert.ok(first.send.input[0]!.text.length < 120);
  assert.deepEqual([first.send.permissionMode, first.send.pluginSubmission.data.kind, first.send.pluginSubmission.data.selectionRevision], ['full', 'operating-contract-onboarding', 1]);
  // Only the exact pending kickoff is admitted.
  assert.equal((await h.runtime.admitDispatch(botDispatch(chat, { ...headquartersSend(h.bb.pluginId, { kind: 'operating-contract-onboarding', selectionRevision: 1, attemptId: randomUUID() }), input: { text: first.send.input[0]!.text } }))).action, 'reject');
  assert.deepEqual(await h.runtime.admitDispatch(botDispatch(chat, { ...headquartersSend(h.bb.pluginId, { kind: 'operating-contract-onboarding', selectionRevision: 1, attemptId: first.attemptId }), input: { text: first.send.input[0]!.text } })), { action: 'proceed' });
  // Pending: the procedure arrives as private per-turn instructions, and the bot is read-only.
  assert.equal(h.runtime.matchesConfiguration(botConfiguration(chat)), true);
  assert.equal(h.runtime.isOnboarding(chat.id), true);
  const pending = h.runtime.onboardingTurn(chat.id)!;
  assert.equal(pending.stage, 'pending');
  assert.ok(pending.instructions.length <= 4096, 'BB truncates plugin instructions at 4,096 characters');
  for (const step of [first.attemptId, /orchestrator_onboarding_ack/, /Never show the operator JSON, IDs, evidence hashes/, /one question per message/, /orchestrator_onboarding_complete/, /Now: step 1\./]) assert.match(pending.instructions, typeof step === 'string' ? new RegExp(step) : step);
  assert.match(pending.instructions, /Every BB source on every machine.*checkouts \{path, hostId\}.*route folder reads to that hostId/);
  const bot = await h.runtime.forCaller(chat.id);
  await assert.rejects(h.runtime.routeBlocker(bot.id, obstacle('Not during onboarding')), /Onboard the selected bot/);
  await assert.rejects(h.runtime.writeFile(bot, 'orchestrator/projects/project/memory.json', '{}'), /read-only until the bot acknowledges/);
  // A mismatched acknowledgment is a tool error the bot can fix; the attempt stays pending.
  await assert.rejects(h.runtime.acknowledgeOnboarding(chat.id, ack(first.attemptId)), /Call orchestrator_index during this onboarding first/);
  await h.runtime.recordOnboardingIndex(chat.id, indexResult);
  await assert.rejects(h.runtime.acknowledgeOnboarding(chat.id, { ...ack(first.attemptId), bbInventoryEvidenceId: 'b'.repeat(64) }), /bbInventoryEvidenceId must be inventory\.evidenceId/);
  await assert.rejects(h.runtime.acknowledgeOnboarding(chat.id, { ...ack(first.attemptId), projectIds: ['project'] }), /projectIds is missing archive/);
  await assert.rejects(h.runtime.acknowledgeOnboarding(chat.id, { ...ack(randomUUID()) }), /attemptId must be/);
  assert.equal((await h.runtime.state()).bot?.onboarding?.state, 'pending');
  assert.equal(h.runtime.isOnboarding(chat.id), true);
  // A matching acknowledgment opens setup and names the recently active projects to walk first; the recently active
  // Personal bucket is offered for review as unfiled threads, never as a project.
  const plan = await h.runtime.acknowledgeOnboarding(chat.id, ack(first.attemptId));
  assert.deepEqual(plan.walkFirst.map(project => [project.id, project.suggestedRepositories]), [['project', ['owner/release']]]);
  assert.deepEqual(plan.offerAfterwards.map(project => project.id), ['archive']);
  assert.deepEqual(plan.unfiledThreads, { id: 'personal', threadCount: 4 });
  assert.partialDeepStrictEqual((await h.runtime.state()).bot?.onboarding, { state: 'setup', error: null, progress: { walked: 0, total: 1 } });
  assert.equal(h.runtime.isOnboarding(chat.id), false);
  assert.equal(h.runtime.matchesConfiguration(botConfiguration(chat)), true);
  const setup = h.runtime.onboardingTurn(chat.id)!;
  assert.equal(setup.stage, 'setup');
  assert.match(setup.instructions, /Now: steps 2-8\. Walked 0 of 1 recent projects\. Still to walk: Release project \(project\)\. Unfiled threads \(personal\): not reviewed yet\./);
  assert.match(setup.instructions, /"Personal" entry \(kind "unfiled-threads"\) is not a project/);
  await assert.rejects(h.runtime.acknowledgeOnboarding(chat.id, ack(first.attemptId)), /not waiting for an acknowledgment/);
  assert.equal((await createConversationRuntime(h.options).state()).bot?.onboarding?.state, 'setup');
  // Re-run restarts at pending with a new attempt; a Bot Chat failure before the acknowledgment is a real error.
  const second = await startBotOnboarding(h, chat, true);
  assert.notEqual(second.attemptId, first.attemptId);
  assert.equal(second.state.bot?.onboarding?.state, 'pending');
  await h.runtime.failBotOnboarding(chat.id, 'Provider crashed with token=secret-value');
  assert.deepEqual((await h.runtime.state()).bot?.onboarding, { state: 'failed', error: 'The bot chat failed before acknowledging onboarding: Provider crashed with token=<REDACTED>', acknowledgedAt: null, progress: null });
  assert.equal(h.runtime.matchesConfiguration(botConfiguration(chat)), false);
  assert.equal(h.runtime.onboardingTurn(chat.id), null);
  // A new Bot Chat needs onboarding again.
  const rebound = botThread(h, 'bot-chat-2');
  h.setHermesBots([botView(rebound.id)]);
  assert.equal((await h.runtime.state()).bot?.onboarding?.state, 'required');
  assert.equal(h.harness.sdk.calls.filter(call => call.path === 'threads.send').length, 2);
});

test('a kickoff that cannot be sent fails onboarding with the send error', async t => {
  const h = fixture(); t.after(() => h.harness.dispose());
  const chat = botThread(h, 'bot-chat');
  h.setHermesBots([botView(chat.id)]);
  await h.runtime.selectBot(gardener, 0);
  h.harness.sdk.stub('threads.send', async () => { throw new Error('Bot chat is busy'); });
  await assert.rejects(h.runtime.onboardBot(1, false), /Bot chat is busy/);
  assert.deepEqual((await h.runtime.state()).bot?.onboarding, { state: 'failed', error: 'Headquarters could not start onboarding in the bot chat: Bot chat is busy', acknowledgedAt: null, progress: null });
});

test('a stored contract-v3 bot onboarding reads as onboarding required', async t => {
  const h = fixture(); t.after(() => h.harness.dispose());
  const chat = botThread(h, 'bot-chat');
  h.setHermesBots([botView(chat.id)]);
  const attempt = { ...newOnboardingAttempt('Hermes Chats Bot Chat with Gardener'), state: 'ready', acknowledgedAt: 100,
    index: JSON.parse(JSON.stringify(indexResult)), evidence: { requestId: 'request', turnId: 'onboarding-turn', finalItemId: 'final-item', completionSeq: 5 } };
  assert.equal(attempt.version, 3);
  await h.bb.storage.kv.set(`conversation/bot-onboarding-v1/${encodeURIComponent(gardener.botKey)}`, { threadId: chat.id, attempt });
  assert.equal((await h.runtime.selectBot(gardener, 0)).bot?.onboarding?.state, 'required');
  assert.equal(h.runtime.matchesConfiguration(botConfiguration(chat)), false);
  assert.equal(h.runtime.onboardingTurn(chat.id), null);
});

const gardenerHome = '/Users/operator/.hermes/profiles/gardener';
const releaseMapping = { projectId: 'project', scopes: [], include: [], exclude: [], shared: [], evidence: ['native sources'] };

test('setup completes only once recent projects are walked and scoped and the working agreement is saved', async t => {
  const h = fixture(); t.after(() => h.harness.dispose());
  const chat = botThread(h, 'bot-chat');
  h.setHermesBots([botView(chat.id)]);
  await h.runtime.selectBot(gardener, 0);
  const { attemptId } = await startBotOnboarding(h, chat);
  const knowledge = createKnowledgeService(h.bb, h.runtime, { confirmation: approvingConfirmation() });
  const live: LiveSourceReader = { inventory: async () => { throw new Error('No inventory requested'); }, progress: async () => { throw new Error('No progress requested'); }, refreshWork: async () => null, remotes: async () => [] };
  registerMainTools(h.bb, createMainTools(knowledge, h.runtime, () => {}, live), h.runtime);
  const call = (name: string, input: unknown) => h.harness.registrations.agentTools.find(row => row.name === name)!.execute(input, { threadId: chat.id, projectId: 'project', signal: h.signal.signal });
  const failure = (result: unknown) => { assert.equal(typeof result === 'object' && result !== null && 'isError' in result && result.isError, true); return JSON.stringify(result); };
  // Completion is not offered before the acknowledgment.
  assert.match(failure(await call('orchestrator_onboarding_complete', {})), /No onboarding step is waiting/);
  await h.runtime.recordOnboardingIndex(chat.id, indexResult);
  await h.runtime.acknowledgeOnboarding(chat.id, ack(attemptId));
  let gaps = failure(await call('orchestrator_onboarding_complete', {}));
  assert.match(gaps, /Release project \(project\) was active recently but is not walked yet/);
  assert.match(gaps, /unfiled threads in Personal \(personal\) are not reviewed yet/);
  assert.match(gaps, /No working agreement yet/);
  assert.doesNotMatch(gaps, /Archive|Personal \(personal\) was active recently/);
  assert.equal(typeof await call('orchestrator_remember', { projectId: 'project', text: 'Release ships Friday', evidence: ['operator'] }), 'string');
  assert.deepEqual((await h.runtime.state()).bot?.onboarding?.progress, { walked: 1, total: 1 });
  gaps = failure(await call('orchestrator_onboarding_complete', {}));
  assert.match(gaps, /has GitHub remotes \(owner\/release\) but no scope proposal/);
  assert.doesNotMatch(gaps, /not walked yet/);
  // A scope proposal awaiting the operator's native confirmation is enough; so is an explicit skip.
  assert.equal(typeof await call('orchestrator_propose_scope', releaseMapping), 'string');
  assert.match(failure(await call('orchestrator_onboarding_complete', { skippedProjectIds: ['nope'] })), /nope is not a project from the index/);
  // Unfiled threads are reviewed, not skipped; saving findings on the bucket reviews it without counting as a walk.
  assert.match(failure(await call('orchestrator_onboarding_complete', { skippedProjectIds: ['personal'] })), /Personal holds unfiled threads, not a project, so it cannot be skipped/);
  assert.equal(typeof await call('orchestrator_remember', { projectId: 'personal', text: 'Two project seeds: a podcast tool and a home server; the rest are one-off questions.', evidence: ['unfiled threads'] }), 'string');
  assert.deepEqual((await h.runtime.state()).bot?.onboarding?.progress, { walked: 1, total: 1 });
  assert.equal(await call('orchestrator_agreement', { text: 'Release first. Briefing every morning. Nudge stuck test runs. Short and direct.' }), JSON.stringify({ saved: true }));
  assert.equal(h.profileFiles.get(`${gardenerHome}/orchestrator/projects/_operator/agreement.md`), 'Release first. Briefing every morning. Nudge stuck test runs. Short and direct.');
  assert.equal(await call('orchestrator_onboarding_complete', {}), JSON.stringify({ state: 'ready' }));
  assert.partialDeepStrictEqual((await h.runtime.state()).bot?.onboarding, { state: 'ready', error: null, progress: null });
  assert.equal(h.runtime.onboardingTurn(chat.id), null);
  assert.equal(h.runtime.matchesConfiguration(botConfiguration(chat)), true);
  assert.match(failure(await call('orchestrator_onboarding_complete', {})), /No onboarding step is waiting/);
});

/** Seeds a completed onboarding in the bot's given Bot Chat. */
async function seedOnboarded(bb: BbPluginApi, threadId: string) {
  const attempt = { ...newBotOnboardingAttempt(), state: 'ready', acknowledgedAt: 100, completedAt: 200, index: JSON.parse(JSON.stringify(indexResult)) };
  await bb.storage.kv.set(`conversation/bot-onboarding-v1/${encodeURIComponent(gardener.botKey)}`, { threadId, attempt });
}
/** Native confirmation as the operator approves it: a receipt verifies only for its own thread, proposal and digest. */
function approvingConfirmation(): OperatorConfirmation {
  const receipts = new Map<string, OperatorReceipt>();
  return {
    async confirm(input) { const receipt = { id: randomUUID(), proposalId: input.proposalId, threadId: input.threadId, digest: input.digest, approvedAt: new Date().toISOString() }; receipts.set(receipt.id, receipt); return receipt; },
    async verify(receipt, input) { const saved = receipts.get(receipt.id); return saved !== undefined && JSON.stringify(saved) === JSON.stringify(receipt) && saved.threadId === input.threadId && saved.proposalId === input.proposalId && saved.digest === input.digest; },
  };
}

test('a selected bot keeps project files in its own Hermes profile, across Bot Chat rebinds', async t => {
  const h = fixture(); t.after(() => h.harness.dispose());
  const chat = botThread(h, 'bot-chat');
  h.setHermesBots([botView(chat.id)]);
  await seedOnboarded(h.bb, chat.id);
  assert.equal((await h.runtime.selectBot(gardener, 0)).memory, gardenerHome);
  const bot = await h.runtime.forCaller(chat.id);
  assert.partialDeepStrictEqual(bot, { kind: 'hermes-bot', hostId: 'host', homePath: gardenerHome, providerId: 'hermes-bot', threadId: chat.id });
  assert.deepEqual(await h.runtime.admitDispatch(botDispatch(chat, headquartersSend(h.bb.pluginId, { kind: 'headquarters-chat', selectionRevision: 1 }))), { action: 'proceed' });
  const knowledge = createKnowledgeService(h.bb, h.runtime, { confirmation: approvingConfirmation() });
  const proposal = await knowledge.proposeMapping(chat.id, releaseMapping);
  await knowledge.confirmMapping(chat.id, proposal.id);
  await knowledge.writeMemory(chat.id, { projectId: 'project', text: 'Gardener remembers the release', evidence: ['source'] });
  // Every file goes to the bot's machine and profile home, none to plugin KV or the legacy registration.
  const profileCalls = h.harness.experimental_hostRpcCalls.filter(call => call.method !== 'resolveProfile');
  assert.ok(profileCalls.some(call => call.method === 'writeProfileFile') && profileCalls.some(call => call.method === 'readProfileFiles'));
  for (const call of profileCalls) assert.partialDeepStrictEqual(call, { hostId: 'host', input: { profile: 'gardener', homePath: gardenerHome } });
  assert.deepEqual([...h.profileFiles.keys()].filter(path => !path.includes('/proposals/')).sort(), [`${gardenerHome}/orchestrator/projects/project/mapping.json`, `${gardenerHome}/orchestrator/projects/project/memory.json`]);
  assert.deepEqual(await h.bb.storage.kv.list('conversation/memory/'), []);
  assert.equal(h.counts().legacyReads, 0);
  assert.equal((await knowledge.snapshot(bot.id)).mappings.length, 1);
  // Hermes Chats rebinds the bot: the same profile id and home, and the mapping confirmed in the earlier chat stays valid.
  const next = botThread(h, 'bot-chat-2');
  h.setHermesBots([botView(next.id)]);
  assert.equal((await h.runtime.state()).bot?.threadId, next.id);
  const rebound = await h.runtime.forCaller(next.id);
  assert.deepEqual([rebound.id, rebound.homePath, rebound.threadId], [bot.id, gardenerHome, next.id]);
  const snapshot = await knowledge.snapshot(rebound.id);
  assert.equal(snapshot.mappings.length, 1); assert.equal(snapshot.memories[0]?.text, 'Gardener remembers the release');
  // The new Bot Chat is not onboarded yet, so the bot's memory is read-only there.
  assert.equal(h.runtime.botOnboardingStatus()?.state, 'required');
  await assert.rejects(knowledge.writeMemory(next.id, { projectId: 'project', text: 'Not yet', evidence: ['source'] }), /read-only until the bot acknowledges/);
  assert.equal(JSON.parse(h.profileFiles.get(`${gardenerHome}/orchestrator/projects/project/memory.json`)!).text, 'Gardener remembers the release');
  // A receipt whose proposal another bot drafted never validates this bot's mapping.
  const authorityKey = `knowledge/proposal/${proposal.id}`;
  await h.bb.storage.kv.set(authorityKey, { ...await h.bb.storage.kv.get<Record<string, JsonValue>>(authorityKey), botId: 'bot-other' });
  const paused = await knowledge.snapshot(rebound.id);
  assert.deepEqual(paused.mappings, []);
  assert.equal(paused.projectFailures[0]?.projectId, 'project');
  assert.equal(paused.memories[0]?.text, 'Gardener remembers the release');
});

test('an unreachable bot profile keeps the Bot Chat admitted but memory clearly unavailable', async t => {
  const h = fixture(); t.after(() => h.harness.dispose());
  const chat = botThread(h, 'bot-chat');
  h.setHermesBots([botView(chat.id)]);
  h.setHostReachable(false);
  const state = await h.runtime.selectBot(gardener, 0);
  assert.equal(state.valid, true); assert.equal(state.memory, 'Hermes profile gardener (not reachable)');
  assert.equal(await h.runtime.authorized(chat.id), true);
  assert.deepEqual(await h.runtime.admitDispatch(botDispatch(chat, headquartersSend(h.bb.pluginId, { kind: 'headquarters-chat', selectionRevision: 1 }))), { action: 'proceed' });
  await assert.rejects(h.runtime.forCaller(chat.id), /Could not reach Gardener's Hermes profile on Build host/);
  assert.deepEqual((await h.runtime.list()).map(profile => profile.threadId), [chat.id]);
  h.setHostReachable(true);
  assert.equal((await h.runtime.forCaller(chat.id)).homePath, gardenerHome);
  assert.equal((await h.runtime.state()).memory, gardenerHome);
});

interface CaseFixture {
  bb: BbPluginApi;
  runtime: ConversationRuntime;
  cases: CaseRouting;
  threads: Map<string, NativeConversationThread>;
  first: NativeConversationThread;
  setHermesBots(bots: HermesChatsBot[] | null): void;
}
/** Creates a real Headquarters-owned case binding through Hermes Chats, never metadata or a hand-seeded registry. */
async function openBoundCase(h: CaseFixture, ready = true) {
  const chat = botThread(h, 'selected-bot-chat');
  h.setHermesBots([botView(chat.id)]);
  if (ready) await seedOnboarded(h.bb, chat.id);
  await h.runtime.selectBot(gardener, 0);
  const target = await h.cases.send({ botKey: gardener.botKey, hostId: gardener.hostId, sourceThreadId: h.first.id,
    projectId: h.first.projectId, title: 'An unrelated title is not authority', text: 'Needs an operator decision.', selectionRevision: h.runtime.revision(), stopId: 'source-stop', deliveryId: 'source-delivery' });
  return { chat, thread: h.threads.get(target.threadId)!, binding: h.cases.bindings()[0]! };
}
const caseConfiguration = (thread: NativeConversationThread) => makePluginAgentConfigurationContext({
  thread: { id: thread.id, parentThreadId: thread.parentThreadId }, provider: { id: thread.providerId },
  project: { id: thread.projectId }, environment: { id: thread.environmentId! }, host: { id: 'host' },
  origin: { pluginId: thread.originPluginId },
});
const caseDispatch = (thread: NativeConversationThread, send: BotSend = {}) => makeMessageDispatchHookContext({
  thread, project: { id: thread.projectId }, environment: { id: thread.environmentId! }, host: { id: 'host' },
  requestedExecution: { providerId: thread.providerId }, ...send,
});

test('retained live cases use the ready selected bot canonical profile, memory and receipt authority', async t => {
  const h = fixture(); t.after(async () => { await h.cases.dispose(); h.harness.dispose(); });
  const { chat, thread, binding } = await openBoundCase(h);
  const canonical = await h.runtime.forCaller(chat.id);
  const fromCase = await h.runtime.forCaller(thread.id);
  assert.deepEqual(fromCase, canonical);
  assert.equal(fromCase.threadId, chat.id);
  assert.equal(h.runtime.isRegistered(thread.id), true);
  assert.equal(h.runtime.isOnboarding(thread.id), false);
  assert.equal(h.runtime.onboardingTurn(thread.id), null);
  assert.equal(h.runtime.matchesConfiguration(caseConfiguration(thread)), true);
  assert.equal(await h.runtime.authorized(thread.id), true);
  // Cases have their own project/environment, not the Bot Chat's execution context.
  assert.notEqual(binding.environmentId, chat.environmentId);
  assert.notEqual(binding.threadProjectId, chat.projectId);
  assert.deepEqual(await h.runtime.admitDispatch(caseDispatch(thread)), { action: 'proceed' });
  let confirmationThread: string | null = null;
  const receipts = approvingConfirmation();
  const knowledge = createKnowledgeService(h.bb, h.runtime, { confirmation: {
    ...receipts, confirm: async input => { confirmationThread = input.threadId; return receipts.confirm(input); },
  } });
  const proposal = await knowledge.proposeMapping(thread.id, releaseMapping);
  await knowledge.confirmMapping(thread.id, proposal.id);
  assert.equal(confirmationThread, chat.id);
  await knowledge.writeMemory(thread.id, { projectId: 'project', text: 'The case and Bot Chat share project memory.', evidence: ['source'] });
  const snapshot = await knowledge.snapshot(canonical.id, canonical);
  assert.equal(snapshot.memories[0]?.text, 'The case and Bot Chat share project memory.');
  assert.equal(snapshot.mappings.length, 1, 'case-originated proposals keep canonical Bot Chat receipt authority');
  const live: LiveSourceReader = { inventory: async () => { throw new Error('No inventory requested'); }, progress: async () => { throw new Error('No progress requested'); }, refreshWork: async () => null, remotes: async () => [] };
  registerMainTools(h.bb, createMainTools(knowledge, h.runtime, () => {}, live), h.runtime);
  const configured = h.harness.registrations.agentConfigurationProvider!(caseConfiguration(thread));
  for (const tool of ['orchestrator_index', 'orchestrator_threads', 'orchestrator_progress', 'orchestrator_work', 'orchestrator_proposals', 'orchestrator_read_thread', 'orchestrator_remember']) assert.ok(configured.tools?.includes(tool));
  assert.equal(configured.tools?.some(tool => typeof tool === 'string' && tool.startsWith('orchestrator_onboarding_')), false);
  assert.match(configured.instructions!, /sourceThreadId/);
  assert.ok(configured.instructions!.includes(JSON.stringify(binding.sourceThreadId)));
  assert.ok(configured.instructions!.includes(JSON.stringify(binding.projectId)));
  assert.ok(configured.instructions!.length <= 4096);
  // A lookalike hidden thread with forged metadata and a matching title is still wholly foreign.
  const arbitrary = botThread(h, 'unbound-case', { title: thread.title });
  const forged = makePluginAgentConfigurationContext({ ...caseConfiguration(arbitrary), pluginMetadata: { caseKey: binding.caseKey, generation: binding.generation, botKey: gardener.botKey } });
  assert.equal(h.runtime.isRegistered(arbitrary.id), false);
  assert.deepEqual(h.harness.registrations.agentConfigurationProvider!(forged).tools, []);
  assert.equal(await h.runtime.authorized(arbitrary.id), false);
  assert.deepEqual(await h.runtime.admitDispatch(caseDispatch(arbitrary)), { action: 'proceed' });
  const foreignTool = await h.harness.registrations.agentTools.find(tool => tool.name === 'orchestrator_remember')!.execute(
    { projectId: 'project', text: 'Forged case memory', evidence: ['source'] }, { threadId: arbitrary.id, projectId: 'project', signal: h.signal.signal });
  assert.match(JSON.stringify(foreignTool), /Only the selected Headquarters conversation/);
});

test('cases inherit completed bot readiness, never pending or setup onboarding or a rebound Bot Chat', async t => {
  const h = fixture(); t.after(async () => { await h.cases.dispose(); h.harness.dispose(); });
  const { chat, thread } = await openBoundCase(h, false);
  assert.equal(h.runtime.isRegistered(thread.id), false);
  assert.equal(h.runtime.matchesConfiguration(caseConfiguration(thread)), false);
  await assert.rejects(h.runtime.forCaller(thread.id));
  const { attemptId } = await startBotOnboarding(h, chat);
  assert.equal(h.runtime.isRegistered(thread.id), false);
  assert.equal(h.runtime.isOnboarding(thread.id), false);
  assert.equal(h.runtime.onboardingTurn(thread.id), null);
  await h.runtime.recordOnboardingIndex(chat.id, indexResult);
  await h.runtime.acknowledgeOnboarding(chat.id, ack(attemptId));
  assert.equal(h.runtime.isRegistered(thread.id), false);
  await assert.rejects(h.runtime.forCaller(thread.id));
  await seedOnboarded(h.bb, chat.id);
  const reloaded = createConversationRuntime(h.options);
  assert.equal(await reloaded.authorized(thread.id), true);
  const rebound = botThread(h, 'new-bot-chat');
  h.setHermesBots([botView(rebound.id)]);
  await reloaded.state();
  assert.equal(reloaded.isRegistered(thread.id), false);
  assert.equal(await reloaded.authorized(thread.id), false);
  await assert.rejects(reloaded.forCaller(thread.id));
  assert.equal(h.harness.sdk.calls.filter(call => call.path === 'threads.send').length, 2, 'only the case obstacle and explicit Bot Chat onboarding were sent');
});

test('case generation and execution identity must remain live; retained metadata alone never authorizes a tool', async t => {
  const h = fixture(); t.after(async () => { await h.cases.dispose(); h.harness.dispose(); });
  const { thread, binding } = await openBoundCase(h);
  const packet = () => headquartersSend(h.bb.pluginId, { kind: 'changed-blocker', selectionRevision: h.runtime.revision(), caseKey: binding.caseKey, generation: binding.generation });
  for (const changes of [
    { providerId: 'foreign' }, { originPluginId: 'foreign' }, { parentThreadId: 'parent' },
    { archivedAt: 1 }, { deletedAt: 1 }, { projectId: 'foreign-project' }, { environmentId: 'environment' },
  ]) {
    h.threads.set(thread.id, { ...thread, ...changes });
    assert.equal(await h.runtime.authorized(thread.id), false);
    await assert.rejects(h.runtime.forCaller(thread.id));
    assert.equal((await h.runtime.admitDispatch(caseDispatch(thread, packet()))).action, 'reject');
    assert.deepEqual(await h.runtime.admitDispatch(caseDispatch(thread)), { action: 'proceed' });
  }
  h.threads.set(thread.id, thread);
  const configuration = caseConfiguration(thread);
  for (const changes of [
    { provider: { ...configuration.provider, id: 'foreign' } },
    { origin: { ...configuration.origin, pluginId: 'foreign' } },
    { host: { ...configuration.host, id: 'foreign' } },
    { project: { ...configuration.project, id: 'project' } },
    { environment: { ...configuration.environment, id: 'environment' } },
    { thread: { ...configuration.thread, parentThreadId: 'parent' } },
  ]) assert.equal(h.runtime.matchesConfiguration({ ...configuration, ...changes }), false);
  const environment = h.environments.get(binding.environmentId)!;
  h.environments.set(binding.environmentId, { ...environment, hostId: 'another-host' });
  assert.equal(await h.runtime.authorized(thread.id), false);
  await assert.rejects(h.runtime.forCaller(thread.id));
  h.environments.set(binding.environmentId, environment);
  h.liveCases.set(`${binding.botKey}/${binding.caseKey}`, { threadId: thread.id, generation: binding.generation + 1 });
  assert.equal(await h.runtime.authorized(thread.id), false);
  await assert.rejects(h.runtime.forCaller(thread.id));
  assert.equal((await h.runtime.admitDispatch(caseDispatch(thread, packet()))).action, 'reject');
});

test('case close dispatch requires the exact case generation, selected revision and case execution context', async t => {
  const h = fixture(); t.after(async () => { await h.cases.dispose(); h.harness.dispose(); });
  const { chat, thread, binding } = await openBoundCase(h);
  const data = { kind: 'case-close', selectionRevision: h.runtime.revision(), caseKey: binding.caseKey, generation: binding.generation };
  const packet = (changes: { [key: string]: JsonValue } = {}, text = CASE_CLOSE_TEXT) => ({ ...headquartersSend(h.bb.pluginId, { ...data, ...changes }), input: { text } });
  assert.equal((await h.runtime.admitDispatch(caseDispatch(thread, packet()))).action, 'reject', 'an open case has no requested close');
  await h.cases.sourceFinished(binding.sourceThreadId, new Date().toISOString());
  assert.equal(h.cases.bindings()[0]!.phase, 'closing');
  assert.deepEqual(await h.runtime.admitDispatch(caseDispatch(thread, packet())), { action: 'proceed' });
  for (const changes of [{ caseKey: 'case:foreign' }, { generation: binding.generation + 1 }, { selectionRevision: h.runtime.revision() - 1 }] as Array<{ [key: string]: JsonValue }>) {
    assert.equal((await h.runtime.admitDispatch(caseDispatch(thread, packet(changes)))).action, 'reject');
  }
  assert.equal((await h.runtime.admitDispatch(caseDispatch(thread, packet({}, 'A different close instruction')))).action, 'reject');
  assert.equal((await h.runtime.admitDispatch(botDispatch(chat, packet()))).action, 'reject', 'a case close must never fall back to Bot Chat');
  const valid = caseDispatch(thread, packet());
  for (const changes of [
    { requestedExecution: { ...valid.requestedExecution, providerId: 'foreign' } },
    { project: { ...valid.project, id: chat.projectId } },
    { environment: { ...valid.environment!, id: chat.environmentId! } },
    { host: { ...valid.host!, id: 'foreign' } },
    { thread: { ...thread, originPluginId: 'foreign' } },
  ]) assert.equal((await h.runtime.admitDispatch({ ...valid, ...changes })).action, 'reject');
  const sends = h.harness.sdk.calls.filter(call => call.path === 'threads.send');
  assert.deepEqual(sends.map(call => {
    const input = call.args[0];
    assert.ok(input && typeof input === 'object' && 'threadId' in input);
    return input.threadId;
  }), [thread.id, thread.id]);
  // Removing the live generation revokes tool and closure authority even while Headquarters retains its history.
  h.liveCases.delete(`${binding.botKey}/${binding.caseKey}`);
  assert.equal(await h.runtime.authorized(thread.id), false);
  await assert.rejects(h.runtime.forCaller(thread.id));
  assert.equal((await h.runtime.admitDispatch(caseDispatch(thread, packet()))).action, 'reject');
});

test('selection changes fence live case admission and canonical profile reads and writes', async t => {
  const h = fixture(); t.after(async () => { await h.cases.dispose(); h.harness.dispose(); });
  const { thread, binding } = await openBoundCase(h);
  const fromCase = await h.runtime.forCaller(thread.id);
  const revision = h.runtime.revision();
  h.pauseReads(async threadId => {
    if (threadId !== thread.id) return;
    h.pauseReads(null);
    await h.runtime.select(h.selection(h.second), revision);
  });
  const packet = headquartersSend(h.bb.pluginId, { kind: 'changed-blocker', selectionRevision: revision, caseKey: binding.caseKey, generation: binding.generation });
  assert.equal((await h.runtime.admitDispatch(caseDispatch(thread, packet))).action, 'reject');
  assert.equal(h.runtime.isRegistered(thread.id), false);
  await h.runtime.selectBot(gardener, h.runtime.revision());
  const current = await h.runtime.forCaller(thread.id);
  assert.equal(current.id, fromCase.id);
  assert.notEqual(current.selectionRevision, fromCase.selectionRevision);
  await assert.rejects(h.runtime.readFiles(fromCase, ['orchestrator/projects/project/memory.json']), /revoked/);
  await assert.rejects(h.runtime.writeFile(fromCase, 'orchestrator/projects/project/memory.json', 'Revoked case write'), /revoked/);
});

test('control discovery includes all retained live cases without starting routing or trusting corrupt records', async t => {
  const h = fixture(); t.after(async () => { await h.cases.dispose(); h.harness.dispose(); });
  const { chat, thread, binding } = await openBoundCase(h);
  const key = `case-routing/binding/${encodeURIComponent(binding.botKey)}/${encodeURIComponent(binding.sourceThreadId)}`;
  const retired = { ...binding, sourceThreadId: 'retired-source', caseKey: 'case:retired-source', threadId: 'retired-case', phase: 'retired', retiredAt: Date.now() };
  await h.bb.storage.kv.set(`case-routing/binding/${encodeURIComponent(binding.botKey)}/retired-source`, retired);
  await h.bb.storage.kv.set('case-routing/binding/untrusted/copied', binding);
  await h.bb.storage.kv.set('case-routing/binding/broken', { threadId: 'forged-case' });
  const calls = h.harness.sdk.calls.length;
  assert.deepEqual(await readCaseControlThreadIds(h.bb), [thread.id]);
  assert.deepEqual(new Set(await readHeadquartersControlThreadIds(h.bb)), new Set([chat.id, thread.id]));
  assert.equal(h.harness.sdk.calls.length, calls, 'pure control discovery must not touch RPCs or native threads');
  await h.runtime.select(h.selection(h.second), h.runtime.revision());
  assert.ok((await h.runtime.controlThreadIds()).includes(thread.id), 'deselected cases remain controls, not Nudger work targets');
  await h.bb.storage.kv.set(key, { ...binding, phase: 'retired', retiredAt: Date.now() });
  assert.deepEqual(await readCaseControlThreadIds(h.bb), []);
});

test('Hermes obstacles use one real case per source, return its generation and never enter Bot Chat', async t => {
  const h = fixture(); t.after(async () => { await h.cases.dispose(); h.harness.dispose(); });
  const chat = botThread(h, 'selected-bot-chat');
  h.setHermesBots([botView(chat.id)]);
  await seedOnboarded(h.bb, chat.id);
  await h.runtime.selectBot(gardener, 0);
  const canonical = await h.runtime.forCaller(chat.id);
  const text = 'Complete untruncated case obstacle. '.repeat(1000);
  assert.deepEqual(await h.runtime.routeBlocker(canonical.id, obstacle(text), canonical.selectionRevision), { caseGeneration: 1 });
  const first = h.cases.bindings()[0]!;
  assert.equal(first.title, h.first.title);
  assert.deepEqual(await h.runtime.routeBlocker(canonical.id, obstacle('Changed same source.', { id: 'changed-delivery' })), { caseGeneration: 1 });
  assert.deepEqual(await h.runtime.routeBlocker(canonical.id, obstacle('Another source.', { id: 'other-delivery', sourceThreadId: h.second.id })), { caseGeneration: 1 });
  const bindings = h.cases.bindings();
  assert.equal(bindings.length, 2);
  assert.notEqual(bindings[0]!.threadId, bindings[1]!.threadId);
  const sends = h.harness.sdk.calls.filter(call => call.path === 'threads.send');
  assert.ok(JSON.stringify(sends).includes(text));
  assert.ok(JSON.stringify(sends[0]).includes('Source: nudger'));
  assert.deepEqual(sends.map(call => {
    const input = call.args[0];
    assert.ok(input && typeof input === 'object' && 'threadId' in input);
    return input.threadId;
  }), [first.threadId, first.threadId, bindings[1]!.threadId]);
});

test('a Hermes bot without case routing fails closed instead of forwarding an obstacle to Bot Chat', async t => {
  const h = fixture(); t.after(() => h.harness.dispose());
  const chat = botThread(h, 'selected-bot-chat');
  h.setHermesBots([botView(chat.id)]);
  await seedOnboarded(h.bb, chat.id);
  await h.runtime.selectBot(gardener, 0);
  const withoutCases = createConversationRuntime({ ...h.options, cases: undefined });
  await withoutCases.state();
  const canonical = await withoutCases.forCaller(chat.id);
  await assert.rejects(withoutCases.routeBlocker(canonical.id, obstacle('Must not enter the operator\'s chat.')), /case routing is unavailable/);
  assert.equal(h.harness.sdk.calls.some(call => call.path === 'threads.send'), false);
});

test('case delivery rechecks selection after loading source context', async t => {
  const h = fixture(); t.after(async () => { await h.cases.dispose(); h.harness.dispose(); });
  const chat = botThread(h, 'selected-bot-chat');
  h.setHermesBots([botView(chat.id)]);
  await seedOnboarded(h.bb, chat.id);
  await h.runtime.selectBot(gardener, 0);
  const canonical = await h.runtime.forCaller(chat.id);
  h.pauseReads(async threadId => {
    if (threadId !== h.first.id) return;
    h.pauseReads(null);
    await h.runtime.select(h.selection(h.second), h.runtime.revision());
  });
  await assert.rejects(h.runtime.routeBlocker(canonical.id, obstacle('Revoked source read.')), /selection changed/);
  assert.deepEqual(h.cases.bindings(), []);
  assert.equal(h.harness.sdk.calls.some(call => call.path === 'threads.send'), false);
});

test('generic native obstacle delivery retains full single-source context without a text cap', async t => {
  const h = fixture(); t.after(() => h.harness.dispose());
  await h.runtime.select(h.selection(h.first), 0);
  const canonical = await h.runtime.forCaller(h.first.id);
  const text = 'Complete source evidence. '.repeat(1000);
  assert.deepEqual(await h.runtime.routeBlocker(canonical.id, obstacle(text)), { caseGeneration: null });
  const sends = h.harness.sdk.calls.filter(call => call.path === 'threads.send');
  assert.equal(sends.length, 1);
  assert.ok(JSON.stringify(sends[0]).includes(text));
  assert.ok(JSON.stringify(sends[0]).includes('sourceThreadId: thread-codex'));
  assert.ok(JSON.stringify(sends[0]).includes('projectId: project'));
});

test('selection revocation fences an in-flight canonical memory read originating from a case', async t => {
  const h = fixture(); t.after(async () => { await h.cases.dispose(); h.harness.dispose(); });
  const { thread } = await openBoundCase(h);
  const fromCase = await h.runtime.forCaller(thread.id);
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  h.pauseProfileReads(async () => { started.resolve(); await release.promise; });
  const reading = assert.rejects(h.runtime.readFiles(fromCase, ['orchestrator/projects/project/memory.json']), /changed during the memory read/);
  await started.promise;
  await h.runtime.select(h.selection(h.second), h.runtime.revision());
  await h.runtime.selectBot(gardener, h.runtime.revision());
  release.resolve();
  await reading;
  h.pauseProfileReads(null);
  await assert.rejects(h.runtime.writeFile(fromCase, 'orchestrator/projects/project/memory.json', 'Revoked after source read'), /revoked/);
});

test('retiring the real retained generation removes case tool registration and control authority', async t => {
  const h = fixture(); t.after(async () => { await h.cases.dispose(); h.harness.dispose(); });
  const { chat, thread, binding } = await openBoundCase(h);
  await h.cases.close(binding.sourceThreadId);
  // Public request/acceptance/completion evidence for precisely the note Headquarters just submitted.
  const rows: ThreadEventRow[] = [
    { id: 'close-request', threadId: thread.id, seq: 1, createdAt: Date.now(), scope: { kind: 'thread' }, type: 'client/turn/requested', data: {
      requestId: 'close-request', direction: 'outbound', initiator: 'user', senderThreadId: null, source: 'tell', target: { kind: 'new-turn' },
      request: { method: 'turn/start', params: {} }, execution: { model: 'acp-default', permissionMode: 'full', reasoningLevel: 'medium', serviceTier: 'default', source: 'client/turn/requested' },
      input: [{ type: 'text', text: CASE_CLOSE_TEXT, mentions: [] }],
    } },
    { id: 'close-accepted', threadId: thread.id, seq: 2, createdAt: Date.now(), scope: { kind: 'turn', turnId: 'close-turn' }, type: 'turn/input/accepted', data: { clientRequestId: 'close-request', providerThreadId: 'case-session' } },
    { id: 'close-completed', threadId: thread.id, seq: 3, createdAt: Date.now(), scope: { kind: 'turn', turnId: 'close-turn' }, type: 'turn/completed', data: { providerThreadId: 'case-session', status: 'completed' } },
  ];
  h.harness.sdk.stub('threads.events.list', async () => rows);
  await h.cases.refresh();
  assert.equal(h.cases.bindings()[0]!.phase, 'retired');
  assert.equal(h.runtime.isRegistered(thread.id), false);
  assert.equal(h.runtime.caseTurn(thread.id), null);
  assert.equal(h.runtime.matchesConfiguration(caseConfiguration(thread)), false);
  assert.equal(await h.runtime.authorized(thread.id), false);
  assert.equal((await h.runtime.controlThreadIds()).includes(thread.id), false);
  assert.equal((await h.runtime.forCaller(chat.id)).threadId, chat.id);
});

test('reopened confirmation notifications stay bound to the current canonical conversation or exact live case', async t => {
  const h = fixture(); t.after(async () => { await h.cases.dispose(); h.harness.dispose(); });
  const { chat, thread, binding } = await openBoundCase(h);
  const data = { kind: 'confirmation-reopened', selectionRevision: h.runtime.revision(), proposalId: randomUUID() };
  const packet = (changes: { [key: string]: JsonValue } = {}) => headquartersSend(h.bb.pluginId, { ...data, ...changes });
  assert.deepEqual(await h.runtime.admitDispatch(botDispatch(chat, packet())), { action: 'proceed' });
  assert.equal((await h.runtime.admitDispatch(botDispatch(chat, packet({ selectionRevision: h.runtime.revision() - 1 })))).action, 'reject');
  assert.equal((await h.runtime.admitDispatch(botDispatch(chat, packet({ proposalId: 'not-a-proposal-id' })))).action, 'reject');
  assert.equal((await h.runtime.admitDispatch(botDispatch(chat, headquartersSend(h.bb.pluginId, { kind: data.kind, selectionRevision: data.selectionRevision })))).action, 'reject');
  assert.equal((await h.runtime.admitDispatch(caseDispatch(thread, packet()))).action, 'reject');
  assert.deepEqual(await h.runtime.admitDispatch(caseDispatch(thread, packet({ caseKey: binding.caseKey, generation: binding.generation }))), { action: 'proceed' });
  assert.equal((await h.runtime.admitDispatch(caseDispatch(thread, packet({ caseKey: binding.caseKey, generation: binding.generation + 1 })))).action, 'reject');
  const arbitrary = botThread(h, 'unbound-reopened-confirmation');
  assert.equal((await h.runtime.admitDispatch(botDispatch(arbitrary, packet()))).action, 'reject');
  await h.runtime.select(h.selection(h.second), h.runtime.revision());
  assert.equal((await h.runtime.admitDispatch(botDispatch(chat, packet()))).action, 'reject');
});

test('hidden alignments have ready-bot read authority only, never case, memory-write or onboarding authority', async t => {
  const h = fixture(); t.after(async () => { await h.cases.dispose(); h.harness.dispose(); });
  const chat = botThread(h, 'alignment-selected-chat');
  h.setHermesBots([botView(chat.id)]);
  await seedOnboarded(h.bb, chat.id);
  await h.runtime.selectBot(gardener, 0);
  const first = await h.runtime.triggerAlignment({ alignmentKey: 'alignment:2026-10-23-0900' });
  const thread = h.threads.get(first.threadId!)!;
  assert.equal(h.runtime.isReadOnlyAlignment(thread.id), true);
  assert.equal(h.runtime.isRegistered(thread.id), true);
  assert.equal(await h.runtime.authorized(thread.id), true);
  assert.equal(h.runtime.matchesConfiguration(caseConfiguration(thread)), true);
  assert.equal(h.runtime.caseTurn(thread.id), null);
  assert.equal(h.runtime.onboardingTurn(thread.id), null);
  assert.equal(h.runtime.isOnboarding(thread.id), false);
  assert.deepEqual(h.runtime.alignmentTurn(thread.id), { alignmentKey: first.alignmentKey, generation: first.generation });
  const knowledge = createKnowledgeService(h.bb, h.runtime, { confirmation: approvingConfirmation() });
  const live: LiveSourceReader = { inventory: async () => { throw new Error('No inventory requested'); }, progress: async () => { throw new Error('No progress requested'); }, refreshWork: async () => null, remotes: async () => [] };
  registerMainTools(h.bb, createMainTools(knowledge, h.runtime, () => {}, live), h.runtime);
  const configure = h.harness.registrations.agentConfigurationProvider;
  assert.ok(configure);
  const configured = configure(caseConfiguration(thread));
  assert.deepEqual(configured.tools, ['orchestrator_index', 'orchestrator_threads', 'orchestrator_progress', 'orchestrator_work', 'orchestrator_proposals', 'orchestrator_read_thread']);
  assert.ok(configured.instructions?.includes(JSON.stringify({ alignmentKey: first.alignmentKey, generation: first.generation })));
  const remember = h.harness.registrations.agentTools.find(tool => tool.name === 'orchestrator_remember');
  assert.ok(remember);
  const denied = await remember.execute({ projectId: 'project', text: 'forbidden', evidence: ['source'] }, { threadId: thread.id, projectId: 'project', signal: h.signal.signal });
  assert.equal(typeof denied === 'object' && denied !== null && 'isError' in denied && denied.isError, true);
  const profile = await h.runtime.forCaller(thread.id);
  assert.equal((await knowledge.snapshot(profile.id, profile)).memories.length, 0);
  assert.equal(profile.threadId, thread.id);
  await h.runtime.readFiles(profile, ['orchestrator/projects/project/memory.json']);
  await assert.rejects(h.runtime.writeFile(profile, 'orchestrator/projects/project/memory.json', 'forbidden'), /read-only/);
  const withAuthority = h.runtime.withAuthority;
  assert.ok(withAuthority);
  assert.throws(() => withAuthority(profile, async () => 'forbidden'), /read-only/);
  assert.equal((await h.runtime.admitDispatch(caseDispatch(thread))).action, 'reject', 'no user/chat fallback in alignment');
  const packet = headquartersSend(h.bb.pluginId, { kind: 'alignment-initial', selectionRevision: h.runtime.revision(), alignmentKey: first.alignmentKey, generation: first.generation!, requestToken: first.requestToken });
  assert.equal((await h.runtime.admitDispatch(caseDispatch(thread, { ...packet, input: { text: first.text } }))).action, 'proceed');
  assert.equal((await h.runtime.admitDispatch(caseDispatch(thread, { ...packet, input: { text: 'changed text' } }))).action, 'reject');
  h.liveAlignments.set(`${gardener.botKey}/${first.alignmentKey}`, { threadId: thread.id, generation: first.generation! + 1 });
  assert.equal(await h.runtime.authorized(thread.id), false);
  await assert.rejects(h.runtime.forCaller(thread.id), /generation changed/);
  const reloaded = createConversationRuntime(h.options);
  await reloaded.state();
  assert.equal(reloaded.caseTurn(thread.id), null);
  assert.equal(reloaded.isReadOnlyAlignment(thread.id), true);
  assert.equal(await reloaded.authorized(thread.id), false);
});

test('alignment initial turns require ready selected bot and remain idempotent across runtime reload', async t => {
  const h = fixture(); t.after(async () => { await h.cases.dispose(); h.harness.dispose(); });
  const chat = botThread(h, 'alignment-ready-chat');
  h.setHermesBots([botView(chat.id)]);
  await h.runtime.selectBot(gardener, 0);
  await assert.rejects(h.runtime.triggerAlignment({ alignmentKey: 'alignment:2026-10-23-0900' }), /ready selected/);
  await seedOnboarded(h.bb, chat.id);
  const ready = createConversationRuntime(h.options);
  const first = await ready.triggerAlignment({ alignmentKey: 'alignment:2026-10-23-0900' });
  const reloaded = createConversationRuntime(h.options);
  const retry = await reloaded.triggerAlignment({ alignmentKey: first.alignmentKey });
  assert.equal(retry.requestToken, first.requestToken);
  assert.equal(h.harness.sdk.callsTo('threads.send').length, 1);
  await reloaded.select(null, reloaded.revision());
  assert.equal(reloaded.isReadOnlyAlignment(first.threadId!), true);
  assert.equal(reloaded.isRegistered(first.threadId!), false);
  assert.equal(await reloaded.authorized(first.threadId!), false);
  assert.equal(reloaded.caseTurn(first.threadId!), null);
});

test('trusted cofounder operator-event dispatch stays in its exact ready retained case', async t => {
  const h = fixture(); t.after(async () => { await h.cases.dispose(); h.harness.dispose(); });
  const { chat, thread, binding } = await openBoundCase(h);
  const data = { kind: 'cofounder-leo-event', selectionRevision: h.runtime.revision(), caseKey: binding.caseKey, generation: binding.generation, eventId: 'authenticated-leo-event' };
  assert.equal((await h.runtime.admitDispatch(caseDispatch(thread, headquartersSend(h.bb.pluginId, data)))).action, 'proceed');
  const malformedChanges: { [key: string]: JsonValue }[] = [{ generation: binding.generation + 1 }, { caseKey: 'case:foreign' }, { selectionRevision: h.runtime.revision() + 1 }, { eventId: '' }, { extraAuthority: true }];
  for (const change of malformedChanges) {
    assert.equal((await h.runtime.admitDispatch(caseDispatch(thread, headquartersSend(h.bb.pluginId, { ...data, ...change })))).action, 'reject');
  }
  assert.equal((await h.runtime.admitDispatch(botDispatch(chat, headquartersSend(h.bb.pluginId, data)))).action, 'reject');
});

test('project walks retain canonical memory but cannot cross projects, confirm foreign proposals or accept arbitrary sends', async t => {
  const h = fixture(); t.after(async () => { await h.cases.dispose(); h.harness.dispose(); });
  const chat = botThread(h, 'project-walk-chat');
  h.setHermesBots([botView(chat.id)]);
  await seedOnboarded(h.bb, chat.id);
  await h.runtime.selectBot(gardener, 0);
  h.harness.sdk.stub('hosts.list', async () => [{ id: 'host', name: 'Build host', status: 'connected' }]);
  h.harness.sdk.stub('projects.list', async () => [{ id: 'proj_scope', name: 'New project', kind: 'standard', createdAt: 1, updatedAt: 1, gitRemoteUrl: null, sources: [{ id: 'source', hostId: 'host', projectId: 'proj_scope', path: '/project', type: 'local_path', isDefault: true, createdAt: 1, updatedAt: 1 }] }]);
  let target: { threadId: string; generation: number } | null = null;
  let openingTitle: string | undefined;
  let openingInstructions: string | undefined;
  h.options.hermesChats.openOnboarding = async input => {
    openingTitle = input.title;
    const thread = botThread(h, 'project-walk-thread', { title: input.title, projectId: 'walk-control', environmentId: 'walk-env' });
    h.environments.set('walk-env', { ...h.environment, id: 'walk-env', projectId: 'walk-control' });
    const configuration = makePluginAgentConfigurationContext({ ...caseConfiguration(thread), thread: { id: thread.id, title: input.title, parentThreadId: null, sourceThreadId: null }, origin: { kind: null, pluginId: 'hermes-chats' } });
    const configure = h.harness.registrations.agentConfigurationProvider!;
    const configured = configure(configuration);
    assert.deepEqual(configured.tools?.slice().sort(), projectTools);
    openingInstructions = configured.instructions;
    assert.ok(openingInstructions && openingInstructions.length <= 4096);
    assert.ok(openingInstructions.includes(JSON.stringify({ projectId: 'proj_scope', onboardingKey: 'onboarding:proj_scope', generation: null })));
    assert.equal(runtime.isRegistered(thread.id), false);
    assert.equal(runtime.projectOnboardingTurn(thread.id), null);
    assert.equal(runtime.matchesConfiguration(configuration), false);
    await assert.rejects(runtime.forCaller(thread.id), /retained/);
    for (const changes of [
      { thread: { ...configuration.thread, title: 'HQ onboarding onboarding:proj_other unrelated-token' } },
      { thread: { ...configuration.thread, title: `${input.title} extra` } },
      { thread: { ...configuration.thread, parentThreadId: 'parent' } },
      { thread: { ...configuration.thread, sourceThreadId: 'source' } },
      { provider: { ...configuration.provider, id: 'other' } },
      { host: { ...configuration.host, id: 'other' } },
      { origin: { ...configuration.origin, pluginId: 'other' } },
      { origin: { ...configuration.origin, kind: 'fork' as const } },
    ]) {
      assert.equal(runtime.projectOnboardingOffer({ ...configuration, ...changes }), null);
      assert.deepEqual(configure({ ...configuration, ...changes }).tools, []);
    }
    for (const name of projectTools) {
      const result = await h.harness.registrations.agentTools.find(tool => tool.name === name)!.execute({}, { threadId: thread.id, projectId: 'proj_scope', signal: h.signal.signal });
      assert.match(JSON.stringify(result), /Only the selected Headquarters conversation/);
    }
    target = { threadId: thread.id, generation: 1 };
    return target;
  };
  h.options.hermesChats.findOnboarding = async () => target;
  const runtime = createConversationRuntime({ ...h.options, projectOnboarding: {
    remotes: async () => [{ projectId: 'proj_scope', remotes: [], suggestedRepositories: [] }],
    completion: async () => ({ memoryWritten: false, scope: 'none' }),
    proposalProject: async () => 'proj_other',
  } });
  const state = await runtime.state();
  const knowledge = createKnowledgeService(h.bb, runtime, { confirmation: approvingConfirmation() });
  const live: LiveSourceReader = { inventory: async () => { throw new Error('No inventory requested'); }, progress: async () => { throw new Error('No progress requested'); }, refreshWork: async () => null, remotes: async () => [] };
  const projectTools = ['orchestrator_confirm_scope', 'orchestrator_index', 'orchestrator_proposals', 'orchestrator_propose_scope', 'orchestrator_read_project_file', 'orchestrator_read_thread', 'orchestrator_remember', 'orchestrator_threads', 'orchestrator_work'];
  registerMainTools(h.bb, createMainTools(knowledge, runtime, () => {}, live), runtime);
  await runtime.projectOnboardingAction({ version: 1, projectId: 'proj_scope', action: 'onboard', expectedSelectionRevision: state.revision });
  const record = await runtime.projectOnboardingResult('proj_scope');
  assert.equal(record!.phase, 'submitted');
  const thread = h.threads.get(record!.threadId!)!;
  assert.equal(openingTitle, projectOnboardingOpeningTitle(record!));
  const configure = h.harness.registrations.agentConfigurationProvider!;
  const configuration = caseConfiguration(thread);
  const retained = configure(configuration);
  assert.deepEqual(retained.tools?.slice().sort(), projectTools);
  assert.equal(retained.instructions, openingInstructions!.replace('"generation":null', '"generation":1'));
  assert.deepEqual(runtime.projectOnboardingOffer(configuration), { projectId: 'proj_scope', onboardingKey: 'onboarding:proj_scope', generation: 1 });
  for (const changes of [
    { provider: { ...configuration.provider, id: 'other' } },
    { host: { ...configuration.host, id: 'other' } },
    { origin: { ...configuration.origin, pluginId: 'other' } },
    { project: { ...configuration.project, id: 'proj_scope' } },
    { environment: { ...configuration.environment, id: 'other' } },
    { thread: { ...configuration.thread, parentThreadId: 'parent' } },
  ]) assert.deepEqual(configure({ ...configuration, ...changes }).tools, []);
  const remember = h.harness.registrations.agentTools.find(tool => tool.name === 'orchestrator_remember')!;
  const memory = { projectId: 'proj_scope', text: 'Source-linked native project memory', evidence: ['bb:project:proj_scope'] };
  assert.match(JSON.stringify(await remember.execute({ ...memory, projectId: 'proj_other' }, { threadId: thread.id, projectId: 'proj_other', signal: h.signal.signal })), /exact bound projectId/);
  assert.equal(typeof await remember.execute(memory, { threadId: thread.id, projectId: 'proj_scope', signal: h.signal.signal }), 'string');
  const profile = await runtime.forCaller(thread.id);
  assert.equal(profile.threadId, thread.id);
  assert.equal(profile.id, (await h.runtime.forCaller(chat.id)).id);
  assert.equal(runtime.matchesConfiguration(caseConfiguration(thread)), true);
  await runtime.writeFile(profile, 'orchestrator/projects/proj_scope/memory.json', '{"text":"new memory"}');
  assert.equal(h.profileFiles.get(`${gardenerHome}/orchestrator/projects/proj_scope/memory.json`), '{"text":"new memory"}');
  await assert.rejects(runtime.writeFile(profile, 'orchestrator/projects/proj_other/memory.json', '{}'), /confined/);
  await assert.rejects(runtime.readFiles(profile, ['orchestrator/projects/proj_other/memory.json']), /confined/);
  await assert.rejects(runtime.authorizeProjectTool(thread.id, 'orchestrator_remember', { projectId: 'proj_other' }), /confined/);
  await assert.rejects(runtime.authorizeProjectTool(thread.id, 'orchestrator_confirm_scope', { proposalId: 'foreign' }), /must belong/);
  assert.equal((await runtime.admitDispatch(caseDispatch(thread))).action, 'reject');
  const packet = headquartersSend(h.bb.pluginId, { kind: 'project-onboarding-initial', projectId: record!.projectId, onboardingKey: record!.onboardingKey, generation: record!.generation!, selectionRevision: state.revision, requestToken: record!.requestToken, mode: record!.mode });
  assert.equal((await runtime.admitDispatch(caseDispatch(thread, { ...packet, input: { text: record!.text } }))).action, 'proceed');
  assert.equal((await runtime.admitDispatch(caseDispatch(thread, { ...packet, input: { text: 'changed walk' } }))).action, 'reject');
  await runtime.recordOnboardingMemory(thread.id, 'proj_scope');
  const reloaded = createConversationRuntime({ ...h.options, projectOnboarding: {
    remotes: async () => [], completion: async () => ({ memoryWritten: false, scope: 'none' }), proposalProject: async () => null,
  } });
  await reloaded.controlThreadIds();
  assert.equal(reloaded.isRegistered(thread.id), true);
  h.options.hermesChats.findOnboarding = async () => null;
  assert.equal(await reloaded.authorized(thread.id), false);
  assert.match(JSON.stringify(await remember.execute(memory, { threadId: thread.id, projectId: 'proj_scope', signal: h.signal.signal })), /mapping|generation|retired|binding/i);
  await runtime.select(null, runtime.revision());
  assert.equal(runtime.projectOnboardingOffer(configuration), null);
  assert.deepEqual(configure(configuration).tools, []);
});

test('opening schema offers require the current ready bot and exact durable opening identity', async t => {
  const variants: Array<{ name: string; record?: Partial<ProjectWalkRecord>; ready?: boolean; rebound?: boolean; aborted?: boolean }> = [
    { name: 'current opening' },
    { name: 'another selected bot', record: { botKey: 'host:other' } },
    { name: 'another retained host', record: { hostId: 'other-host' } },
    { name: 'stale selection revision', record: { selectionRevision: 0 } },
    { name: 'already bound thread', record: { threadId: 'retained-thread' } },
    { name: 'not opening', record: { phase: 'new' } },
    { name: 'bot not ready', ready: false },
    { name: 'bot chat replaced', rebound: true },
    { name: 'runtime stopped', aborted: true },
  ];
  for (const [index, variant] of variants.entries()) await t.test(variant.name, async t => {
    const h = fixture(); t.after(async () => { await h.cases.dispose(); h.harness.dispose(); });
    const chat = botThread(h, 'offer-chat');
    h.setHermesBots([botView(chat.id)]);
    const record: ProjectWalkRecord = {
      projectId: 'proj_offer', onboardingKey: 'onboarding:proj_offer', botKey: gardener.botKey, hostId: gardener.hostId,
      selectionRevision: 1, threadId: null, generation: null, environmentId: null, threadProjectId: null,
      phase: 'opening', mode: 'walk', walkedAt: null, requestToken: randomUUID(), text: '', baselineSeq: null,
      requestId: null, turnId: null, summary: null, questions: [], noRemote: false, reason: null, memoryProof: null,
      presentation: null, previousTurn: null, earlierTurns: [], ...variant.record,
    };
    const attempt = { ...newBotOnboardingAttempt(), state: variant.ready === false ? 'setup' : 'ready', acknowledgedAt: 100, completedAt: variant.ready === false ? null : 200, projectWalks: [record] };
    await h.bb.storage.kv.set(`conversation/bot-onboarding-v1/${encodeURIComponent(gardener.botKey)}`, { threadId: chat.id, attempt });
    const runtime = createConversationRuntime({ ...h.options, projectOnboarding: {
      remotes: async () => [], completion: async () => ({ memoryWritten: false, scope: 'none' }), proposalProject: async () => null,
    } });
    await runtime.selectBot(gardener, 0);
    if (variant.rebound) {
      const next = botThread(h, 'replacement-chat');
      h.setHermesBots([botView(next.id)]);
      await runtime.state();
    }
    const knowledge = createKnowledgeService(h.bb, runtime, { confirmation: approvingConfirmation() });
    const live: LiveSourceReader = { inventory: async () => { throw new Error('No source read expected'); }, progress: async () => { throw new Error('No source read expected'); }, refreshWork: async () => null, remotes: async () => [] };
    registerMainTools(h.bb, createMainTools(knowledge, runtime, () => {}, live), runtime);
    if (variant.aborted) h.signal.abort();
    const configuration = makePluginAgentConfigurationContext({
      thread: { id: 'pending-offer-thread', title: projectOnboardingOpeningTitle(record), parentThreadId: null, sourceThreadId: null },
      host: { id: gardener.hostId }, provider: { id: 'hermes-bot' }, origin: { kind: null, pluginId: 'hermes-chats' },
    });
    const configured = h.harness.registrations.agentConfigurationProvider!(configuration);
    if (index === 0) {
      assert.deepEqual(runtime.projectOnboardingOffer(configuration), { projectId: record.projectId, onboardingKey: record.onboardingKey, generation: null });
      assert.equal(configured.tools?.length, 9);
    } else {
      assert.equal(runtime.projectOnboardingOffer(configuration), null);
      assert.deepEqual(configured.tools, []);
    }
    assert.equal(runtime.isRegistered(configuration.thread.id), false);
  });
});
