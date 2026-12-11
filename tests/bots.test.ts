import assert from 'node:assert/strict';
import test from 'node:test';
import type { BbPluginApi, MessageDispatchHookContext } from '@get-bb/plugin-sdk';
import { makeHostResponse, makeThreadResponse } from '@get-bb/plugin-sdk/testing';
import { claimsOrchestratorThread, createBotRuntime, hermesAgentProviderId } from '../src/bots.js';
import { legacyOperatingContractVersion as operatingContractVersion } from '../src/bot-contract.js';
import type { ThreadEventRow } from '../src/bot-contract.js';
import { createConversationRuntime } from '../src/conversation-runtime.js';
import type { HermesChatsClient } from '../src/hermes-chats-client.js';
import { applyOnboardingIndex, hasAcknowledgment, newOnboardingAttempt, onboardingAttemptSchema } from '../src/onboarding-attempt.js';

const registryKey = 'bots/registered-hermes-agent-v1';
const ticketKey = 'bots/onboarding-ticket-hermes-agent-v1';
function dispatchContext(thread: { id: string; originPluginId: string | null }, environment: unknown, overrides: Record<string, unknown> = {}) {
  return {
    thread, environment, environmentIntent: null, host: { id: 'build-host' }, project: { id: 'project' },
    requestedExecution: { providerId: hermesAgentProviderId, permissionMode: 'accept-edits' },
    input: { text: 'hello' }, origin: null, originPluginId: null, ...overrides,
  } as unknown as MessageDispatchHookContext;
}
interface HistoryQuery {
  afterSeq?: string;
  types?: readonly ThreadEventRow['type'][];
  order?: 'asc' | 'desc';
  limit?: string;
}

function fixture(signal?: AbortSignal) {
  const profile = { name: 'bb_orchestrator', homePath: '/home/operator/.hermes/profiles/bb_orchestrator', gatewayRunning: false, model: 'native-config-model', provider: 'native-config-provider' };
  const values = new Map<string, unknown>();
  const calls: Array<{ method: string; input: Record<string, unknown> }> = [];
  const history: ThreadEventRow[] = [];
  const thread = makeThreadResponse({ id: 'thr_existing', environmentId: 'environment', providerId: hermesAgentProviderId, projectId: 'project', originPluginId: null, parentThreadId: null, visibility: 'visible', deletedAt: null, archivedAt: null });
  const environment = { id: 'environment', hostId: 'build-host', projectId: 'project', path: '/checkout', status: 'ready' };
  const status = { profile, ready: true, toolPolicyReady: true, policySourceMatched: true, acpToolsetsConfined: true, toolTimeoutMs: 300_000, sourceRevision: 'revision', reason: null, reasoningEffort: null, operatingContractVersion, operatingContextInstalled: true };
  const hostClient = { call: async (method: string, input: Record<string, unknown>, _options?: { signal?: AbortSignal }) => {
    calls.push({ method, input });
    if (method === 'prepareProfile') return profile;
    if (method === 'profileStatus') return status;
    if (method === 'discoverProfiles') return { machineName: 'Build host', sourceRevision: 'revision', bindingDir: '/private/bindings', profiles: [profile] };
    if (method === 'registerBot') return { bindingDir: '/private/bindings' };
    if (method === 'readBotFiles') return { contents: (input.relativePaths as string[]).map(path => path.endsWith('/absent.json') ? null : `content of ${path}`) };
    return {};
  } };
  const bb = {
    pluginId: 'orchestrator', storage: { kv: { get: async (key: string) => structuredClone(values.get(key)), set: async (key: string, value: unknown) => { values.set(key, structuredClone(value)); }, list: async (prefix = '') => [...values.keys()].filter(key => key.startsWith(prefix)) } },
    hosts: { experimental_client: () => hostClient },
    sdk: { projects: { list: async () => [{ id: 'project', name: 'Existing project' }] }, providers: { catalog: async () => [{ id: hermesAgentProviderId, displayName: 'Hermes', available: true, enabled: true }] }, hosts: { get: async () => ({ id: 'build-host', name: 'Build host' }) }, environments: { get: async () => environment }, threads: {
      get: async ({ threadId }: { threadId: string }) => { if (threadId !== thread.id) throw new Error('missing thread'); return thread; },
      spawn: async () => { throw new Error('No model turn authorized in attachment tests'); },
      send: async (input: Record<string, unknown>) => { calls.push({ method: 'send', input }); return {}; },
      events: { list: async (args: HistoryQuery) => {
        const rows = history.filter(row => row.seq > Number(args.afterSeq ?? -1) && (!args.types || args.types.includes(row.type)));
        return (args.order === 'desc' ? [...rows].reverse() : rows).slice(0, Number(args.limit ?? 100));
      } },
    } },
  } as unknown as BbPluginApi;
  const options = { bb, legacyHostId: 'build-host', environmentId: 'environment', projectId: 'project', signal };
  return { runtime: createBotRuntime(options), options, calls, thread, environment, profile, status, values, history, hostClient };
}

test('prepare is nonexecuting and never depends on a gateway owner or fork capabilities', async () => {
  const { runtime, calls } = fixture();
  const result = await runtime.prepare();
  assert.equal(result.bot, null);
  assert.equal(result.profile.gatewayRunning, false);
  assert.equal(calls.some(call => call.method === 'spawn' || call.method === 'send'), false);
});

test('only the existing bb_orchestrator profile can be inspected or attached', async () => {
  const { runtime, calls } = fixture();
  await assert.rejects(runtime.prepare('default'), /only onboards the existing bb_orchestrator profile/);
  assert.equal(calls.length, 0);
});

test('explicit attachment accepts stock-created top-level history and survives registry reload', async () => {
  const { runtime, options, thread } = fixture();
  const result = await runtime.attachExisting(thread.id);
  assert.equal(result.bot?.threadId, thread.id);
  assert.equal((await createBotRuntime(options).forCaller(thread.id)).threadId, thread.id);
  await assert.rejects(runtime.attachExisting('thr_other'), /second bb_orchestrator/);
});

test('unregistered metadata claims and provider changes do not authorize a caller', async () => {
  const { runtime, thread } = fixture();
  await runtime.attachExisting(thread.id);
  await assert.rejects(runtime.forCaller('thr_metadata_claim'), /registered dedicated/);
  thread.providerId = 'other-provider';
  await assert.rejects(runtime.forCaller(thread.id), /registered visible top-level ACP/);
});

test('archived, hidden, nested, cross-project and moved checkout identities fail closed', async () => {
  for (const mutation of [{ archivedAt: 1 }, { visibility: 'hidden' }, { parentThreadId: 'thr_parent' }, { projectId: 'other' }]) {
    const { runtime, thread } = fixture();
    await runtime.attachExisting(thread.id);
    Object.assign(thread, mutation);
    await assert.rejects(runtime.forCaller(thread.id), /registered visible top-level ACP/);
  }
  const { runtime, thread, environment } = fixture();
  await runtime.attachExisting(thread.id);
  environment.path = '/another-checkout';
  await assert.rejects(runtime.forCaller(thread.id), /checkout changed/);
});

test('caller-supplied home cannot redirect confined memory access', async () => {
  const { runtime, thread, calls } = fixture();
  const { bot } = await runtime.attachExisting(thread.id);
  await assert.rejects(runtime.readFiles({ ...bot!, homePath: '/other/home' }, ['orchestrator/projects/project/memory.json']), /identity does not match/);
  assert.equal(calls.some(call => call.method === 'readBotFiles'), false);
});

test('batched memory reads validate identity once and keep path order across host batches', async () => {
  const { runtime, thread, calls } = fixture();
  const { bot } = await runtime.attachExisting(thread.id);
  const paths = Array.from({ length: 130 }, (_, index) => `orchestrator/projects/p${index}/${index % 7 ? 'memory' : 'absent'}.json`);
  const before = calls.length;
  const contents = await runtime.readFiles(bot!, paths);
  assert.deepEqual(contents, paths.map(path => path.endsWith('/absent.json') ? null : `content of ${path}`));
  const made = calls.slice(before);
  assert.deepEqual(made.filter(call => call.method === 'readBotFiles').map(call => (call.input.relativePaths as string[]).length).sort((a, b) => a - b), [2, 64, 64]);
  assert.equal(made.filter(call => call.method === 'prepareProfile').length, 1);
  assert.deepEqual(await runtime.readFiles(bot!, []), []);
});

test('blocked ACP policy cannot authorize onboarding or replace a bot conversation', async () => {
  const { runtime, status } = fixture(); status.ready = false;
  await assert.rejects(runtime.onboard(), /policy is not configured/);
});

test('forged durable registry home and provider are rejected before host file operations', async () => {
  const { runtime, options, thread, values } = fixture();
  await runtime.attachExisting(thread.id);
  const entries = values.get(registryKey) as Array<{ bot: { providerId: string } }>;
  entries[0].bot.providerId = 'forged';
  await assert.rejects(createBotRuntime(options).forCaller(thread.id), /Stored bot identity/);
});

test('registrations bound to the retired plugin-owned provider are ignored, never migrated or attached', async () => {
  const { runtime, options, thread, environment, profile, values, calls } = fixture();
  const retiredProvider = 'retired-plugin-owned-hermes-provider';
  const retiredBinding = { profileName: 'bb_orchestrator', homePath: profile.homePath, threadId: 'thr_retired', environmentId: 'environment', projectId: 'project', hostId: 'build-host', providerId: retiredProvider, cwd: environment.path };
  const retired = [{ bot: { id: 'hermes-retired', name: 'bb_orchestrator', hostId: 'build-host', homePath: profile.homePath, providerId: retiredProvider, threadId: 'thr_retired' }, binding: retiredBinding, bindingDir: '/private/bindings', onboarding: false, onboardingAttempt: null }];
  const retiredTicket = { token: '8345ff09-5a32-4117-817c-6c110f3cd9ce', profile, cwd: environment.path, threadId: 'thr_retired' };
  values.set('bots/registered-acp-v2', structuredClone(retired));
  values.set('bots/onboarding-ticket-v1', structuredClone(retiredTicket));
  assert.deepEqual(await runtime.list(), []);
  assert.equal((await runtime.prepare()).bot, null);
  thread.providerId = retiredProvider;
  await assert.rejects(runtime.attachExisting(thread.id), /registered visible top-level ACP/);
  thread.providerId = hermesAgentProviderId;
  let metadata: Awaited<ReturnType<BbPluginApi['sdk']['threads']['getPluginMetadata']>> = {};
  options.bb.sdk.threads.getPluginMetadata = async () => metadata;
  options.bb.sdk.threads.spawn = async input => {
    calls.push({ method: 'spawn', input: input as unknown as Record<string, unknown> });
    metadata = structuredClone(input.pluginMetadata ?? {});
    thread.originPluginId = 'orchestrator';
    const text = input.input?.filter(block => block.type === 'text').map(block => block.text).join('\n');
    assert.deepEqual(await runtime.admitDispatch(dispatchContext(thread, environment, { input: { text }, origin: 'plugin', originPluginId: 'orchestrator', requestedExecution: { providerId: input.providerId, permissionMode: input.permissionMode } })), { action: 'proceed' });
    return thread;
  };
  const prepared = await runtime.onboard();
  assert.equal(prepared.bot?.threadId, thread.id);
  const spawn = calls.find(call => call.method === 'spawn')!.input;
  assert.equal(spawn.providerId, 'acp-hermes-agent');
  assert.equal(spawn.model, 'acp-default');
  assert.equal(spawn.visibility, 'visible');
  assert.deepEqual(spawn.environment, { type: 'reuse', environmentId: 'environment' });
  assert.deepEqual(await runtime.hermesEnvironment({ threadId: thread.id, projectId: 'project', hostId: 'build-host' }), [{ name: 'HERMES_HOME', value: profile.homePath, reason: 'Pin the registered Headquarters conversation to the existing bb_orchestrator Hermes profile.' }]);
  assert.deepEqual(values.get('bots/registered-acp-v2'), retired);
  assert.deepEqual(values.get('bots/onboarding-ticket-v1'), retiredTicket);
  assert.equal((values.get(registryKey) as Array<{ bot: { threadId: string; providerId: string } }>)[0]!.bot.providerId, 'acp-hermes-agent');
});

test('HERMES_HOME is contributed only to the registered conversation; other Hermes Agent threads get nothing', async () => {
  const { runtime, thread, profile } = fixture();
  const unrelated = { threadId: 'thr_someone_else', projectId: 'project', hostId: 'build-host' };
  assert.deepEqual(await runtime.hermesEnvironment({ threadId: thread.id, projectId: 'project', hostId: 'build-host' }), []);
  await runtime.attachExisting(thread.id);
  assert.deepEqual(await runtime.hermesEnvironment(unrelated), []);
  assert.deepEqual(await runtime.hermesEnvironment({ ...unrelated, projectId: 'other', hostId: 'elsewhere' }), []);
  const [entry] = await runtime.hermesEnvironment({ threadId: thread.id, projectId: 'project', hostId: 'build-host' });
  assert.deepEqual({ name: entry!.name, value: entry!.value }, { name: 'HERMES_HOME', value: profile.homePath });
  await assert.rejects(runtime.hermesEnvironment({ threadId: thread.id, projectId: 'other', hostId: 'build-host' }), /execution identity changed/);
});

test('dispatch for unrelated Hermes Agent threads proceeds untouched; only Orchestrator-owned threads are gated', async () => {
  const { runtime, options, thread, environment, profile, values } = fixture();
  const foreign = makeThreadResponse({ id: 'thr_someone_else', providerId: hermesAgentProviderId, projectId: 'other-project', originPluginId: null });
  options.bb.sdk.threads.getPluginMetadata = async () => { throw new Error('Foreign threads must not be inspected'); };
  assert.deepEqual(await runtime.admitDispatch(dispatchContext(foreign, null, { host: { id: 'elsewhere' }, project: { id: 'other-project' } })), { action: 'proceed' });
  values.set(ticketKey, { token: '3d88a8a7-7d8a-4d35-8897-551a5c738edb', profile, cwd: environment.path, threadId: null });
  assert.deepEqual(await runtime.admitDispatch(dispatchContext(foreign, null, { origin: 'plugin', originPluginId: 'another-plugin' })), { action: 'proceed' });
  assert.deepEqual(await runtime.admitDispatch(dispatchContext({ ...foreign, originPluginId: 'another-plugin' }, null)), { action: 'proceed' });
  values.delete(ticketKey);
  assert.deepEqual((await runtime.admitDispatch(dispatchContext({ ...foreign, originPluginId: 'orchestrator' }, null))).action, 'reject');
  await runtime.attachExisting(thread.id);
  assert.deepEqual(await runtime.admitDispatch(dispatchContext(thread, environment)), { action: 'proceed' });
  assert.deepEqual((await runtime.admitDispatch(dispatchContext(thread, { ...environment, path: '/moved' }))).action, 'reject');
  assert.deepEqual(await runtime.admitDispatch(dispatchContext(foreign, null)), { action: 'proceed' });
  assert.equal(await claimsOrchestratorThread(options.bb, foreign), false);
  assert.equal(await claimsOrchestratorThread(options.bb, thread), true);
  assert.equal(await claimsOrchestratorThread(options.bb, { ...foreign, originPluginId: 'orchestrator' }), true);
});

test('rejected-intent continuation preserves authority and read-only admission with zero existing conversations', async () => {
  const { runtime, options, thread, environment, profile, values } = fixture();
  const token = '3d88a8a7-7d8a-4d35-8897-551a5c738edb';
  values.set(ticketKey, { token, profile, cwd: environment.path, threadId: null });
  const listed: Array<Record<string, unknown>> = [];
  options.bb.sdk.threads.list = async input => { listed.push({ ...input }); return []; };
  let metadata: Awaited<ReturnType<BbPluginApi['sdk']['threads']['getPluginMetadata']>> = {};
  options.bb.sdk.threads.getPluginMetadata = async () => metadata;
  options.bb.sdk.threads.spawn = async input => {
    metadata = structuredClone(input.pluginMetadata ?? {});
    thread.originPluginId = 'orchestrator';
    const context = dispatchContext(thread, environment, {
      requestedExecution: { providerId: input.providerId, permissionMode: input.permissionMode },
      input: { text: input.input?.filter(block => block.type === 'text').map(block => block.text).join('\n') },
      origin: 'plugin', originPluginId: 'orchestrator',
    });
    assert.deepEqual(await runtime.admitDispatch(context), { action: 'proceed' });
    assert.equal(runtime.isOnboarding(thread.id), true);
    const bot = await runtime.forCaller(thread.id);
    await assert.rejects(runtime.writeFile(bot, 'orchestrator/projects/project/memory.json', '{}'), /Read-only onboarding/);
    return thread;
  };
  const prepared = await runtime.onboard({ resumeRejected: true });
  assert.equal(prepared.bot?.threadId, thread.id);
  assert.equal(runtime.isOnboarding(thread.id), true);
  assert.deepEqual(listed.map(input => [input.originPluginId, input.archived]), [['orchestrator', false], ['orchestrator', true]]);
  const stored = values.get(ticketKey);
  assert.ok(stored !== null && typeof stored === 'object' && 'token' in stored);
  assert.equal(stored.token, token);
});

test('explicit rejected-intent continuation never displaces an already bound conversation', async () => {
  const { runtime, values, profile, environment } = fixture();
  values.set(ticketKey, { token: '3d88a8a7-7d8a-4d35-8897-551a5c738edb', profile, cwd: environment.path, threadId: 'thr_pending' });
  await assert.rejects(runtime.onboard({ resumeRejected: true }), /already bound/);
});

const indexResult = {
  observedAt: '2026-10-08T10:00:00Z',
  projects: [{ id: 'project', name: 'Existing project', checkouts: [{ path: '/checkout', hostId: 'build-host' }], mappingConfirmed: false }],
  sources: [],
  inventory: {
    freshness: { source: 'bb:inventory', status: 'available', get attemptedAt() { return new Date().toISOString(); }, get lastSuccessfulAt() { return new Date().toISOString(); }, reason: null },
    evidenceId: 'a'.repeat(64), scope: 'all-unarchived-all-clients-including-hidden',
    threadCount: 115, workingCount: 4, pendingInteractionCount: 1, errorCount: 2, idleCount: 108,
    lastActivityAt: '2026-10-09T10:00:00Z', oldestIdleUpdatedAt: '2026-10-01T10:00:00Z',
  },
};

test('legacy durable index loses hostless authority without revoking its verified acknowledgment', () => {
  const attempt = newOnboardingAttempt('legacy assistant');
  const legacyIndex = { ...indexResult, projects: [{ id: 'project', name: 'Existing project', checkoutPaths: ['/checkout'], mappingConfirmed: false }] };
  const completed = { ...attempt, state: 'ready', acknowledgedAt: Date.now(), index: legacyIndex,
    evidence: { requestId: 'request', turnId: 'turn', finalItemId: 'final', completionSeq: 1 } };
  const restored = onboardingAttemptSchema.parse(completed);
  assert.equal(restored.index, null);
  assert.equal(hasAcknowledgment(restored), true);
  assert.equal(hasAcknowledgment(onboardingAttemptSchema.parse(restored)), true);
  const pending = onboardingAttemptSchema.parse({ ...attempt, index: legacyIndex });
  assert.equal(pending.state, 'pending');
  assert.equal(pending.index, null);
  assert.equal(hasAcknowledgment(pending), false);
  assert.equal(applyOnboardingIndex(pending, indexResult), true);
  assert.deepEqual(onboardingAttemptSchema.parse(pending).index?.projects[0]!.checkouts, [{ path: '/checkout', hostId: 'build-host' }]);
});
const policyAcknowledgment = {
  operatingContractVersion, role: 'orchestrator', projectIds: ['project'],
  bbInventoryEvidenceId: indexResult.inventory.evidenceId, bbThreadCount: indexResult.inventory.threadCount, statusReads: 'fresh-tools-at-request-time',
  memoryRoot: 'orchestrator/projects/<projectId>/', githubScopes: 'operator-confirmed-only',
  semanticWakes: ['operator-request', 'changed-blocker', 'setup'],
  slapper: 'separate-final-only-classifier', autonomousProjectWork: false,
  planPublication: 'exact-native-approval-no-agent-launch', shellAndDelegation: false,
  understanding: 'I coordinate the indexed Existing project at /checkout; each project has separate home-owned memory. GitHub scopes and exact plans need native operator confirmation. Changed blockers, asks and setup are the only semantic wakes. The Slapper is separate and final-only; approved publication never launches agents.',
  missingScopeProjectIds: ['project'], prerequisites: ['Project scope is unconfirmed; automatic continuation remains disabled.'],
};
function completionRows(threadId: string, prompt: string, finalText: string): ThreadEventRow[] {
  const common = { threadId, createdAt: 100, scope: { kind: 'turn' as const, turnId: 'onboarding-turn' } };
  return [
    { ...common, id: 'requested', seq: 1, type: 'client/turn/requested', data: { requestId: 'request', direction: 'outbound', initiator: 'user', senderThreadId: null, source: 'tell', target: { kind: 'new-turn' }, request: { method: 'turn/start', params: {} }, execution: { model: 'acp-default', permissionMode: 'accept-edits', reasoningLevel: 'medium', serviceTier: 'default', source: 'client/turn/requested' }, input: [{ type: 'text', text: prompt, mentions: [] }] } },
    { ...common, id: 'accepted', seq: 2, type: 'turn/input/accepted', data: { clientRequestId: 'request', providerThreadId: 'native-session' } },
    { ...common, id: 'started', seq: 3, type: 'turn/started', data: { providerThreadId: 'native-session' } },
    { ...common, id: 'final', seq: 4, type: 'item/completed', data: { providerThreadId: 'native-session', item: { id: 'final-item', type: 'agentMessage', text: finalText } } },
    { ...common, id: 'completed', seq: 5, type: 'turn/completed', data: { providerThreadId: 'native-session', status: 'completed' } },
  ];
}

test('existing-thread repair is bounded and idempotent while acknowledgment is pending', async () => {
  const { runtime, options, thread, calls } = fixture();
  const { bot } = await runtime.attachExisting(thread.id);
  assert.equal((await runtime.onboardingStatus(bot!.id)).state, 'required');
  await runtime.onboard({ repair: true });
  await runtime.onboard({ repair: true });
  await createBotRuntime(options).onboard({ repair: true });
  const sends = calls.filter(call => call.method === 'send');
  assert.equal(sends.length, 1);
  assert.equal(sends[0]!.input.threadId, thread.id);
  assert.equal(sends[0]!.input.mode, 'start');
  assert.equal((await runtime.onboardingStatus(bot!.id)).state, 'pending');
});

test('generic root completion and old readiness flags never acknowledge the operating contract', async () => {
  const { runtime, thread, values, calls, history } = fixture();
  const { bot } = await runtime.attachExisting(thread.id);
  await runtime.onboard({ repair: true });
  const sent = calls.find(call => call.method === 'send')!.input.input as Array<{ text: string }>;
  await runtime.recordOnboardingIndex(thread.id, indexResult);
  history.push(...completionRows(thread.id, sent[0]!.text, 'Transport works. Ready.'));
  await runtime.finishOnboarding(thread.id);
  assert.equal((await runtime.onboardingStatus(bot!.id)).state, 'failed');
  assert.equal(runtime.isOnboarding(thread.id), true);
  const record = (values.get(registryKey) as Array<{ onboarding: boolean }>)[0]!;
  assert.equal(record.onboarding, true);
  await assert.rejects(runtime.writeFile(bot!, 'orchestrator/projects/project/memory.json', '{}'), /Read-only onboarding/);
});

test('a transport failure before root acceptance releases pending onboarding for same-thread repair', async () => {
  const { runtime, thread, calls, history } = fixture();
  const { bot } = await runtime.attachExisting(thread.id);
  await runtime.onboard({ repair: true });
  const input = calls.find(call => call.method === 'send')!.input.input as Array<{ text: string }>;
  history.push(completionRows(thread.id, input[0]!.text, '')[0]!);
  history.push({ id: 'resume-failure', threadId: thread.id, seq: 2, createdAt: 200, scope: { kind: 'thread' }, type: 'system/error', data: { code: 'thread_command_failed', message: 'Command turn.submit failed', detail: 'Native resume failed before root acceptance' } });
  thread.status = 'error';
  await runtime.finishOnboarding(thread.id);
  assert.equal((await runtime.onboardingStatus(bot!.id)).state, 'failed');
  assert.equal(runtime.isOnboarding(thread.id), true);
  await runtime.onboard({ repair: true });
  assert.equal((await runtime.onboardingStatus(bot!.id)).state, 'pending');
  assert.equal((await runtime.get(bot!.id)).threadId, thread.id);
});

test('stale acknowledgment, omitted project identities and missing real index evidence fail closed', async () => {
  for (const variant of ['stale-attempt', 'stale-version', 'missing-project', 'missing-index', 'wrong-inventory', 'wrong-thread-count']) {
    const { runtime, thread, calls, history } = fixture();
    const { bot } = await runtime.attachExisting(thread.id);
    await runtime.onboard({ repair: true });
    const send = calls.find(call => call.method === 'send')!.input;
    const submission = send.pluginSubmission as { data: { attemptId: string } };
    const ack = { ...policyAcknowledgment, attemptId: submission.data.attemptId };
    if (variant === 'stale-attempt') ack.attemptId = '3d88a8a7-7d8a-4d35-8897-551a5c738edb';
    if (variant === 'stale-version') ack.operatingContractVersion = 99;
    if (variant === 'missing-project') ack.projectIds = [];
    if (variant === 'wrong-inventory') ack.bbInventoryEvidenceId = 'b'.repeat(64);
    if (variant === 'wrong-thread-count') ack.bbThreadCount = 1;
    if (variant !== 'missing-index') await runtime.recordOnboardingIndex(thread.id, indexResult);
    const input = send.input as Array<{ text: string }>;
    history.push(...completionRows(thread.id, input[0]!.text, JSON.stringify(ack)));
    await runtime.finishOnboarding(thread.id);
    assert.equal((await runtime.onboardingStatus(bot!.id)).state, 'failed', variant);
    assert.equal(runtime.isOnboarding(thread.id), true, variant);
  }
});

test('actual current index and correlated policy acknowledgment establish durable readiness without activating scopes', async () => {
  const { runtime, options, thread, calls, history } = fixture();
  const { bot } = await runtime.attachExisting(thread.id);
  await runtime.onboard({ repair: true });
  const send = calls.find(call => call.method === 'send')!.input;
  const submission = send.pluginSubmission as { data: { attemptId: string } };
  const input = send.input as Array<{ text: string }>;
  await runtime.recordOnboardingIndex(thread.id, indexResult);
  history.push(...completionRows(thread.id, input[0]!.text, JSON.stringify({ ...policyAcknowledgment, attemptId: submission.data.attemptId })));
  await runtime.finishOnboarding(thread.id);
  const reloaded = createBotRuntime(options);
  assert.equal((await reloaded.onboardingStatus(bot!.id)).state, 'ready');
  assert.equal(reloaded.isOnboarding(thread.id), false);
  await reloaded.onboard();
  assert.equal(calls.filter(call => call.method === 'send').length, 1);
  assert.equal(calls.some(call => call.method === 'writeBotFile'), false);
});

test('installed context and valid index sources are prerequisites, not implied by configuration readiness', async () => {
  const { runtime, thread, status } = fixture();
  const { bot } = await runtime.attachExisting(thread.id);
  status.operatingContextInstalled = false;
  await assert.rejects(runtime.onboard({ repair: true }), /operating context is not installed/);
  assert.equal((await runtime.onboardingStatus(bot!.id)).state, 'required');
  status.operatingContextInstalled = true;
  await runtime.onboard({ repair: true });
  await runtime.recordOnboardingIndex(thread.id, { ...indexResult, sources: [{ source: 'github:scope', succeededAt: null, error: 'unavailable', complete: false, version: null }] });
  assert.equal((await runtime.onboardingStatus(bot!.id)).state, 'failed');
  assert.match((await runtime.onboardingStatus(bot!.id)).error!, /unavailable\/incomplete/);
});

test('GitHub-only, stale and partial BB evidence cannot establish operating readiness', async () => {
  for (const variant of ['missing', 'stale', 'partial']) {
    const { runtime, thread } = fixture();
    const { bot } = await runtime.attachExisting(thread.id);
    await runtime.onboard({ repair: true });
    const index = { ...indexResult, inventory: variant === 'missing' ? null : {
      ...indexResult.inventory, freshness: { ...indexResult.inventory.freshness,
        attemptedAt: variant === 'stale' ? '2026-10-01T00:00:00Z' : new Date().toISOString(),
        status: variant === 'partial' ? 'partial' : 'available', reason: variant === 'partial' ? 'thread source failed; retaining stale evidence' : null },
    } };
    await runtime.recordOnboardingIndex(thread.id, index);
    assert.equal((await runtime.onboardingStatus(bot!.id)).state, 'failed', variant);
    assert.match((await runtime.onboardingStatus(bot!.id)).error!, /BB inventory evidence/);
  }
});

test('legacy registry completion flag is not a durable operating acknowledgment', async () => {
  const { runtime, options, thread, values } = fixture();
  const { bot } = await runtime.attachExisting(thread.id);
  const stored = values.get(registryKey) as Array<{ onboarding: boolean; onboardingAttempt?: unknown }>;
  stored[0]!.onboarding = false;
  delete stored[0]!.onboardingAttempt;
  const reloaded = createBotRuntime(options);
  assert.equal((await reloaded.onboardingStatus(bot!.id)).state, 'required');
  assert.equal(reloaded.isOnboarding(thread.id), true);
});

test('retiring the bot runtime cancels its pending native call and stops startup before the next profile read', { timeout: 10000 }, async () => {
  const controller = new AbortController();
  const reason = new Error('Source runtime retired');
  const started = Promise.withResolvers<void>();
  const { runtime, calls, hostClient } = fixture(controller.signal);
  let cancelled = false;
  hostClient.call = async (method, input, options) => {
    calls.push({ method, input });
    const pending = Promise.withResolvers<never>();
    const cancel = () => {
      cancelled = true;
      options!.signal!.removeEventListener('abort', cancel);
      pending.reject(options!.signal!.reason);
    };
    options?.signal?.addEventListener('abort', cancel, { once: true });
    started.resolve();
    return pending.promise;
  };
  const rejected = assert.rejects(runtime.prepare(), error => error === reason);
  await started.promise;
  controller.abort(reason);
  await rejected;
  assert.equal(cancelled, true);
  assert.deepEqual(calls.map(call => call.method), ['prepareProfile']);
  await assert.rejects(runtime.prepare(), error => error === reason);
  assert.equal(calls.length, 1);
});

test('a repair history read completing after retirement cannot create an onboarding attempt or send a turn', async () => {
  const controller = new AbortController();
  const reason = new Error('Onboarding retired');
  const { runtime, options, thread, calls, values } = fixture(controller.signal);
  await runtime.attachExisting(thread.id);
  const stored = structuredClone(values.get(registryKey));
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const read = options.bb.sdk.threads.events.list;
  options.bb.sdk.threads.events.list = async input => {
    started.resolve(); await release.promise;
    return read(input);
  };
  const rejected = assert.rejects(runtime.onboard({ repair: true }), error => error === reason);
  await started.promise;
  controller.abort(reason); release.resolve();
  await rejected;
  assert.equal(calls.some(call => call.method === 'send'), false);
  assert.deepEqual(values.get(registryKey), stored);
});

test('late native readiness cannot acknowledge onboarding after the runtime retires', async () => {
  const controller = new AbortController();
  const reason = new Error('Acknowledgment retired');
  const { runtime, thread, calls, history, values, hostClient } = fixture(controller.signal);
  await runtime.attachExisting(thread.id);
  await runtime.onboard({ repair: true });
  const send = calls.find(call => call.method === 'send')!.input;
  const submission = send.pluginSubmission as { data: { attemptId: string } };
  const input = send.input as Array<{ text: string }>;
  await runtime.recordOnboardingIndex(thread.id, indexResult);
  history.push(...completionRows(thread.id, input[0]!.text, JSON.stringify({ ...policyAcknowledgment, attemptId: submission.data.attemptId })));
  const stored = structuredClone(values.get(registryKey));
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const call = hostClient.call;
  hostClient.call = async (method, input, options) => {
    const result = await call(method, input, options);
    if (method === 'profileStatus') { started.resolve(); await release.promise; }
    return result;
  };
  const rejected = assert.rejects(runtime.finishOnboarding(thread.id), error => error === reason);
  await started.promise;
  controller.abort(reason); release.resolve();
  await rejected;
  assert.deepEqual(values.get(registryKey), stored);
  assert.equal(calls.filter(call => call.method === 'send').length, 1);
});


test('legacy Hermes enrollment validates host identity, not a specific machine name', async () => {
  const h = fixture();
  h.options.bb.sdk.hosts.get = async () => ({ ...makeHostResponse({ id: 'build-host', name: 'Enrolled remote workstation' }), connectMachineId: null, threadStorageRootPath: null });
  const prepared = await h.runtime.attachExisting(h.thread.id);
  assert.equal(prepared.bot?.homePath, h.profile.homePath);
  assert.equal((await h.runtime.forCaller(h.thread.id)).hostId, 'build-host');
  assert.equal(h.calls.some(call => call.method === 'send' || call.method === 'spawn'), false);
});

const noHermesChats: HermesChatsClient = {
  read: async () => ({ available: false, reason: 'Hermes Chats is not installed.', bots: [] }),
  openThread: async () => { throw new Error('Legacy tests never open bot chats'); },
  openCase: async () => { throw new Error('Legacy tests never open cases'); },
  findCase: async () => null,
  retireCase: async () => { throw new Error('Legacy tests never retire cases'); },
  openAlignment: async () => { throw new Error('Legacy tests never open alignments'); },
  findAlignment: async () => null,
  retireAlignment: async () => { throw new Error('Legacy tests never retire alignments'); },
  openOnboarding: async () => { throw new Error('Legacy tests never open project walks'); },
  findOnboarding: async () => null,
  retireOnboarding: async () => { throw new Error('Legacy tests never retire project walks'); },
};

test('native selection wrapper preserves the registered Hermes home, binding and separate memory through clear and re-selection', async () => {
  const h = fixture();
  const attached = await h.runtime.attachExisting(h.thread.id);
  const originalRegistry = structuredClone(h.values.get(registryKey));
  const options = { bb: h.options.bb, signal: new AbortController().signal, legacy: async () => h.runtime, hermesChats: noHermesChats, onChange() {} };
  const conversation = createConversationRuntime(options);
  const original = await conversation.forCaller(h.thread.id);
  assert.deepEqual(original, { ...attached.bot, selectionRevision: 0 });
  assert.equal(original.homePath, h.profile.homePath);
  const memoryPath = 'orchestrator/projects/project/memory.json';
  assert.deepEqual(await conversation.readFiles(original, [memoryPath]), [`content of ${memoryPath}`]);
  await conversation.select(null, 0);
  assert.equal((await createConversationRuntime(options).state()).selected, null);
  await conversation.select({ threadId: h.thread.id, providerId: h.thread.providerId, projectId: h.thread.projectId, environmentId: h.thread.environmentId, hostId: h.environment.hostId }, 1);
  assert.equal((await createConversationRuntime(options).forCaller(h.thread.id)).homePath, h.profile.homePath);
  assert.deepEqual(h.values.get(registryKey), originalRegistry);
  assert.equal([...h.values.keys()].some(key => key.startsWith('conversation/memory/')), false);
  assert.equal(h.calls.some(call => call.method === 'send' || call.method === 'spawn'), false);
});

test('preexisting tagless root user packets remain admitted only for the unchanged original legacy identity', async () => {
  const h = fixture();
  await h.runtime.attachExisting(h.thread.id);
  const conversation = createConversationRuntime({ bb: h.options.bb, signal: new AbortController().signal, legacy: async () => h.runtime, hermesChats: noHermesChats, onChange() {} });
  const packet = dispatchContext(h.thread, h.environment, { origin: 'plugin', originPluginId: 'orchestrator', experimental_submission: null });
  assert.deepEqual(await conversation.admitDispatch(packet), { action: 'proceed' });
  assert.deepEqual(await conversation.admitDispatch(dispatchContext(h.thread, h.environment, { origin: 'plugin', originPluginId: 'orchestrator', experimental_submission: { pluginId: 'orchestrator', data: null } })), { action: 'proceed' });
  assert.equal((await conversation.admitDispatch(dispatchContext(h.thread, { ...h.environment, path: '/moved-checkout' }, { origin: 'plugin', originPluginId: 'orchestrator', experimental_submission: null }))).action, 'reject');
  assert.equal((await conversation.admitDispatch(dispatchContext(h.thread, h.environment, { origin: 'plugin', originPluginId: 'orchestrator', experimental_submission: { pluginId: 'orchestrator', data: { kind: 'automatic-continuation' } } }))).action, 'reject');
  await conversation.select(null, 0);
  await conversation.select({ threadId: h.thread.id, providerId: h.thread.providerId, projectId: h.thread.projectId, environmentId: h.thread.environmentId, hostId: h.environment.hostId }, 1);
  assert.equal((await conversation.admitDispatch(packet)).action, 'reject');
});
