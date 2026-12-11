import assert from 'node:assert/strict';
import test from 'node:test';
import { createFakePluginHost, makeThreadResponse } from '@get-bb/plugin-sdk/testing';
import type { NativeConversationThread, ThreadEventRow } from '../src/bot-contract.js';
import { botOnboardingAttemptSchema, newBotOnboardingAttempt } from '../src/bot-onboarding.js';
import { createProjectOnboarding, type ProjectOnboardingOptions, type ProjectOnboardingSelection } from '../src/project-onboarding.js';
import { projectOnboardingActionSchema, projectOnboardingOutputSchema, type ProjectWalkRecord } from '../src/project-onboarding-contract.js';
import type { ProjectRemotes } from '../src/repo-remotes.js';

const projectId = 'proj_sample_service';
const botKey = 'host:assistant';
const repository = 'example-org/sample-service';
function fixture() {
  let saved: ProjectWalkRecord[] = [];
  let current: ProjectOnboardingSelection | null = { botKey, hostId: 'host', revision: 1 };
  const initial = { walkedProjectIds: ['proj_initial'], skippedProjectIds: ['proj_nevertouch'] };
  const projects = [projectId, 'proj_other', 'proj_initial', 'proj_nevertouch'].map(id => ({ id, name: id === projectId ? 'Sample service' : id, kind: 'standard' as const, gitRemoteUrl: null, sources: [{ id: `${id}-checkout`, hostId: 'host', path: `/Projects/${id}`, isDefault: true, createdAt: 1, updatedAt: 1 }], createdAt: 1, updatedAt: 1 }));
  const threads = new Map<string, NativeConversationThread>();
  const mappings = new Map<string, { threadId: string; generation: number }>();
  const events = new Map<string, ThreadEventRow[]>();
  const opens: string[] = [];
  let memoryWritten = true;
  let scope: 'none' | 'proposed' | 'confirmed' = 'none';
  let remote = false;
  let failSend = false;
  let queueSend = false;
  let selectedOnSend: (() => void) | null = null;
  let hostId = 'host';
  let reserved: string | null = null;
  let sends = 0;
  const canceled: string[] = [];
  function append(threadId: string, type: ThreadEventRow['type'], data: unknown, turnId?: string) {
    const history = events.get(threadId) ?? [];
    const seq = (history.at(-1)?.seq ?? 0) + 1;
    history.push({ id: `${threadId}:${seq}`, threadId, seq, createdAt: seq, scope: turnId ? { kind: 'turn', turnId } : { kind: 'thread' }, type, data } as ThreadEventRow);
    events.set(threadId, history);
  }
  const { bb, harness } = createFakePluginHost({ pluginId: 'orchestrator', sdk: {
    projects: { list: async () => projects },
    hosts: { list: async () => [{ id: 'host', name: 'Sample host', status: 'connected' }] },
    environments: { get: async () => ({ id: 'env', hostId, projectId: 'hc-control', status: 'ready' }) },
    threads: {
      list: async ({ offset = 0, limit = 100 } = {}) => [...threads.values()].slice(offset, offset + limit),
      get: async ({ threadId }) => { const thread = threads.get(threadId); if (!thread) throw new Error('Missing thread'); return thread; },
      interactions: { list: async () => [] },
      queuedMessages: { delete: async ({ queuedMessageId }) => { canceled.push(queuedMessageId); return { ok: true }; } },
      events: { list: async ({ threadId, afterSeq, limit, order, types }) => {
        if (Number(limit ?? 100) > 100) throw new Error('Thread event limit cannot exceed 100');
        const history = (events.get(threadId) ?? []).filter(row => row.seq > Number(afterSeq ?? -1) && (!types || types.includes(row.type)));
        return (order === 'desc' ? history.reverse() : history).slice(0, Number(limit ?? 100));
      } },
      send: async input => {
        const record = saved.find(row => row.threadId === input.threadId);
        assert.equal(record?.phase, 'submitting', 'durable reservation must precede dispatch');
        sends++;
        if (queueSend) return { delivery: 'queued', queuedMessage: { id: 'queued' } };
        append(input.threadId, 'client/turn/requested', { requestId: `request-${sends}`, input: input.input });
        selectedOnSend?.();
        if (failSend) throw new Error('Transport lost after acceptance');
        return { delivery: 'sent' };
      },
    },
  } });
  const options: ProjectOnboardingOptions = {
    bb, signal: new AbortController().signal,
    hermesChats: {
      openOnboarding: async ({ key, onboardingKey }) => {
        opens.push(onboardingKey);
        const identity = `${key}/${onboardingKey}`;
        if (mappings.has(identity)) throw new Error('Key already exists');
        const target = { threadId: `hidden-${onboardingKey}`, generation: 1 };
        mappings.set(identity, target);
        threads.set(target.threadId, makeThreadResponse({ id: target.threadId, providerId: 'hermes-bot', originPluginId: 'hermes-chats', projectId: 'hc-control', environmentId: 'env', visibility: 'hidden', parentThreadId: null, status: 'idle' }));
        return target;
      },
      findOnboarding: async ({ key, onboardingKey }) => mappings.get(`${key}/${onboardingKey}`) ?? null,
      retireOnboarding: async () => { throw new Error('Onboarding must not retire native forms'); },
    },
    selection: async () => current,
    records: async () => structuredClone(saved),
    save: async records => { saved = structuredClone(records); },
    initial: async () => structuredClone(initial),
    remotes: async (): Promise<ProjectRemotes[]> => projects.map(project => ({ projectId: project.id, suggestedRepositories: remote ? [repository] : [], remotes: [{ hostId: 'host', path: project.sources[0]!.path, url: remote ? `https://github.com/${repository}.git` : null, repository: remote ? repository : null, source: 'checkout', error: null }] })),
    completion: async () => ({ memoryWritten, scope }),
    isReservedThread: threadId => threadId === reserved,
  };
  const onboarding = createProjectOnboarding(options);
  const action = (action: 'onboard' | 'skip' | 'unskip', id = projectId, reason?: string) => ({ version: 1 as const, projectId: id, expectedSelectionRevision: current?.revision ?? 1, action, ...(reason ? { reason } : {}) });
  function complete(threadId: string, output?: string, targetId = projectId) {
    const request = events.get(threadId)?.findLast(row => row.type === 'client/turn/requested');
    assert.ok(request?.type === 'client/turn/requested');
    const turnId = `turn-${request.data.requestId}`;
    append(threadId, 'thread/identity', { providerThreadId: 'native-session' });
    append(threadId, 'turn/input/accepted', { clientRequestId: request.data.requestId, providerThreadId: 'native-session' }, turnId);
    append(threadId, 'item/started', { providerThreadId: 'native-session', item: { id: `answer-${turnId}`, type: 'agentMessage', text: '' } }, turnId);
    append(threadId, 'item/agentMessage/delta', { providerThreadId: 'native-session', itemId: `answer-${turnId}`, delta: output ?? '{}' }, turnId);
    append(threadId, 'item/completed', { providerThreadId: 'native-session', item: { id: `answer-${turnId}`, type: 'agentMessage', text: output ?? JSON.stringify({ schema: 'rocky-project-onboarding/v1', projectId: targetId, summary: 'A service that indexes documents; no GitHub remote yet.', questions: ['What matters most?', 'Should we monitor this project?'], github: remote ? 'scope-proposed' : 'no-remote' }) } }, turnId);
    append(threadId, 'turn/completed', { providerThreadId: 'native-session', status: 'completed' }, turnId);
  }
  return { bb, harness, onboarding, options, action, complete, append, initial, projects, mappings, threads, events, opens, canceled,
    get sends() { return sends; }, get saved() { return saved; },
    fail: () => { failSend = true; }, queue: () => { queueSend = true; }, setRemote: () => { remote = true; },
    select: (selection: ProjectOnboardingSelection | null) => { current = selection; }, memory: (value: boolean) => { memoryWritten = value; },
    scope: (value: typeof scope) => { scope = value; }, setHost: (value: string) => { hostId = value; }, reserve: (id: string) => { reserved = id; },
    onSend: (fn: () => void) => { selectedOnSend = fn; },
  };
}

test('plain project descriptions retain source evidence, expire on source changes and never start a walk', async t => {
  const h = fixture(); t.after(() => h.harness.dispose());
  let source = 'Your agents stop halfway. Then this tool prompts them to continue.';
  h.options.describe = async () => ({ description: source, looksAccidental: false });
  const input = { version: 1 as const, projectId, expectedSelectionRevision: 1, action: 'describe' as const,
    expectedDescription: source, description: 'Prompts agents to continue unfinished work.' };
  const page = await h.onboarding.act(input);
  assert.equal(page.projects.find(row => row.id === projectId)!.description, input.description);
  assert.equal(h.saved[0]!.descriptionPresentation!.sourceDescription, source);
  assert.equal(h.saved[0]!.phase, 'new');
  assert.equal(h.sends, 0);
  assert.deepEqual(h.opens, []);
  source = 'The project now has a different purpose.';
  assert.equal((await h.onboarding.list()).projects.find(row => row.id === projectId)!.description, source);
  await assert.rejects(h.onboarding.act(input), /evidence changed/);
  await h.onboarding.act({ ...input, projectId: 'proj_nevertouch', expectedDescription: source });
  assert.equal((await h.onboarding.list(true)).projects.find(row => row.id === 'proj_nevertouch')!.state, 'skipped');
  assert.equal(h.sends, 0);
});

test('presentation binds accepted evidence without changing questions or dispatching another walk', async t => {
  const h = fixture(); t.after(() => h.harness.dispose());
  await h.onboarding.act(h.action('onboard'));
  const threadId = h.saved[0]!.threadId!;
  await h.onboarding.recordMemory(threadId, projectId);
  h.complete(threadId);
  const accepted = await h.onboarding.result(projectId);
  assert.equal(accepted?.phase, 'walked');
  const input = { version: 1 as const, projectId, expectedSelectionRevision: 1, action: 'present' as const,
    expectedRequestId: accepted!.requestId!, displaySummary: 'Indexes P5 sensor readings. Watch for gaps when a sensor goes offline.' };
  await h.onboarding.act(input);
  const page = await h.onboarding.list(false, true);
  const row = page.projects.find(row => row.id === projectId)!;
  assert.equal(row.displaySummary, input.displaySummary);
  assert.deepEqual(row.displayQuestions, accepted!.questions);
  const result = await h.onboarding.result(projectId);
  assert.deepEqual({ ...result, presentation: null }, accepted);
  assert.equal(h.sends, 1);
  await assert.rejects(h.onboarding.act({ ...input, expectedRequestId: 'another-request' }), /exact accepted/);
  await assert.rejects(h.onboarding.act({ ...input, displayQuestions: ['May I send agents instructions?'] }), /cannot change/);
  for (const displaySummary of ['See thr_sample event 5235.', 'Memory saved and read back.', 'One. Two. Three. Four.']) {
    assert.equal(projectOnboardingActionSchema.safeParse({ ...input, displaySummary }).success, false);
  }
});

function attachBootstrap(h: { options: ProjectOnboardingOptions; append(threadId: string, type: ThreadEventRow['type'], data: unknown, turnId?: string): void }, text = '<!-- hermes-chats:attach -->') {
  const open = h.options.hermesChats.openOnboarding!;
  h.options.hermesChats.openOnboarding = async input => {
    const target = await open(input);
    h.append(target.threadId, 'client/turn/requested', {
      requestId: 'attach-request', direction: 'outbound', source: 'spawn', initiator: 'user', senderThreadId: null,
      request: { method: 'thread/start', params: {} }, target: { kind: 'thread-start' }, input: [{ type: 'text', text, mentions: [], visibility: 'agent-only' }],
    });
    h.append(target.threadId, 'turn/input/accepted', { clientRequestId: 'attach-request', providerThreadId: 'native-session' }, 'attach-turn');
    h.append(target.threadId, 'turn/completed', { providerThreadId: 'native-session', status: 'completed' }, 'attach-turn');
    return target;
  };
}

test('completed HC attach bootstrap is not prior user work; an unsubmitted retained walk resumes once', async t => {
  const h = fixture(); t.after(() => h.harness.dispose());
  attachBootstrap(h);
  await h.onboarding.act(h.action('onboard'));
  const record = h.saved[0]!;
  assert.equal(record.phase, 'submitted');
  assert.equal(h.sends, 1);
  assert.equal(record.baselineSeq, 3);
  // Recreate the old guard failure, before any semantic request was sent.
  h.events.set(record.threadId!, h.events.get(record.threadId!)!.slice(0, 3));
  await h.options.save([{ ...record, phase: 'failed', baselineSeq: null, requestId: null, turnId: null, reason: 'Old freshness guard rejected attach.' }]);
  const reload = createProjectOnboarding(h.options);
  await reload.act(h.action('onboard'));
  assert.equal(h.opens.length, 1);
  assert.equal(h.sends, 2);
  assert.equal(h.saved[0]!.phase, 'submitted');
  await reload.act(h.action('onboard'));
  assert.equal(h.sends, 2);
});

test('unsubmitted continuation cannot rebind a retained execution environment', async t => {
  const h = fixture(); t.after(() => h.harness.dispose());
  attachBootstrap(h, 'Prior user work');
  await h.onboarding.act(h.action('onboard'));
  const record = h.saved[0]!;
  assert.equal(h.sends, 0);
  h.events.set(record.threadId!, []);
  h.threads.set(record.threadId!, { ...h.threads.get(record.threadId!)!, environmentId: 'replaced-env' });
  await createProjectOnboarding(h.options).act(h.action('onboard'));
  assert.equal(h.sends, 0);
  assert.equal(h.saved[0]!.environmentId, 'env');
  assert.equal(h.saved[0]!.phase, 'failed');
});

test('explicit tool-free continuation retains failed native evidence, sends nothing during preparation, and never reopens the key', async t => {
  const h = fixture(); t.after(() => h.harness.dispose());
  h.memory(false);
  await h.onboarding.act(h.action('onboard'));
  const first = h.saved[0]!;
  h.complete(first.threadId!);
  const failed = (await h.onboarding.result(projectId))!;
  assert.equal(failed.phase, 'failed');
  await h.onboarding.act({ ...h.action('onboard'), action: 'prepare-continuation' });
  const prepared = (await h.onboarding.result(projectId))!;
  assert.equal(prepared.phase, 'open');
  assert.equal(h.sends, 1);
  assert.equal(prepared.previousTurn?.requestId, failed.requestId);
  assert.equal(prepared.previousTurn?.turnId, failed.turnId);
  assert.equal(prepared.previousTurn?.text, failed.text);
  assert.notEqual(prepared.requestToken, failed.requestToken);
  assert.equal(prepared.threadId, failed.threadId);
  await assert.rejects(h.onboarding.act({ ...h.action('onboard'), action: 'prepare-continuation' }));
  const continued = createProjectOnboarding(h.options);
  await continued.act(h.action('onboard'));
  assert.equal(h.opens.length, 1);
  assert.equal(h.sends, 2);
  assert.equal(h.saved[0]!.phase, 'submitted');
  await continued.act(h.action('onboard'));
  assert.equal(h.sends, 2);
  h.complete(first.threadId!);
  const failedAgain = (await continued.result(projectId))!;
  assert.equal(failedAgain.phase, 'failed');
  await continued.act({ ...h.action('onboard'), action: 'prepare-continuation' });
  const secondPreparation = (await continued.result(projectId))!;
  assert.deepEqual(secondPreparation.earlierTurns.map(turn => turn.requestId), [failed.requestId]);
  assert.equal(secondPreparation.previousTurn?.requestId, failedAgain.requestId);
  assert.notEqual(secondPreparation.requestToken, prepared.requestToken);
  assert.equal(h.sends, 2, 'another explicit preparation still sends nothing');
  assert.equal(h.opens.length, 1);
});

test('continuation rejects native tool content, changed provider identity or prior project memory', async t => {
  for (const cause of ['tool', 'memory', 'identity']) {
    const h = fixture(); t.after(() => h.harness.dispose());
    h.memory(false);
    await h.onboarding.act(h.action('onboard'));
    const first = h.saved[0]!;
    if (cause === 'tool') h.append(first.threadId!, 'item/completed', { item: { type: 'toolCall', id: 'side-effect' } }, 'turn-request-1');
    h.complete(first.threadId!);
    if (cause === 'identity') {
      const identity = h.events.get(first.threadId!)!.find(row => row.type === 'thread/identity');
      if (identity?.type === 'thread/identity') identity.data.providerThreadId = 'foreign-session';
    }
    await h.onboarding.result(projectId);
    if (cause === 'memory') h.memory(true);
    await assert.rejects(h.onboarding.act({ ...h.action('onboard'), action: 'prepare-continuation' }));
    assert.equal(h.sends, 1);
    assert.equal(h.saved[0]!.phase, 'failed');
  }
});

test('bootstrap lookalikes and prior semantic work never gain fresh-walk authority', async t => {
  for (const text of ['Do project work', '<!-- hermes-chats:attach -->\\nDo project work']) {
    const h = fixture(); t.after(() => h.harness.dispose());
    attachBootstrap(h, text);
    await h.onboarding.act(h.action('onboard'));
    assert.equal(h.saved[0]!.phase, 'failed');
    assert.equal(h.sends, 0);
    await createProjectOnboarding(h.options).act(h.action('onboard'));
    assert.equal(h.sends, 0);
    assert.equal(h.opens.length, 1);
  }
});

test('attach freshness denies tool content, repeated requests, and an incomplete or failed bootstrap', async t => {
  for (const change of ['tool', 'repeat', 'incomplete', 'failed']) {
    const h = fixture(); t.after(() => h.harness.dispose());
    attachBootstrap(h);
    const open = h.options.hermesChats.openOnboarding;
    h.options.hermesChats.openOnboarding = async input => {
      const target = await open(input);
      const rows = h.events.get(target.threadId)!;
      if (change === 'incomplete') rows.pop();
      else if (change === 'failed') {
        const completed = rows.at(-1)!;
        if (completed.type === 'turn/completed') completed.data.status = 'failed';
      } else if (change === 'repeat') h.append(target.threadId, 'client/turn/requested', rows[0]!.data);
      else h.append(target.threadId, 'item/completed', { item: { type: 'agentMessage', id: 'content', text: 'Prior content' } }, 'attach-turn');
      return target;
    };
    await h.onboarding.act(h.action('onboard'));
    assert.equal(h.saved[0]!.phase, 'failed', change);
    assert.equal(h.sends, 0, change);
  }
});

test('discovery is read-only; old walked/skipped arrays survive schema migration and explicit unskip', async t => {
  const h = fixture(); t.after(() => h.harness.dispose());
  const page = await h.onboarding.list();
  assert.deepEqual(page.projects.map(row => row.id), [projectId, 'proj_other']);
  assert.equal(h.sends, 0); assert.equal(h.opens.length, 0);
  const skipped = (await h.onboarding.list(true)).projects.find(row => row.id === 'proj_nevertouch');
  assert.equal(skipped?.state, 'skipped');
  await assert.rejects(h.onboarding.act(h.action('onboard', 'proj_nevertouch')), /Unskip/);
  await h.onboarding.act(h.action('unskip', 'proj_nevertouch'));
  assert.equal((await h.onboarding.list()).projects.find(row => row.id === 'proj_nevertouch')?.state, 'new');
  assert.deepEqual(h.initial.skippedProjectIds, ['proj_nevertouch']);
  const old = newBotOnboardingAttempt();
  const { projectWalks: omitted, ...legacy } = old;
  void omitted;
  assert.deepEqual(botOnboardingAttemptSchema.parse(legacy).projectWalks, []);
});

test('skip requires a bounded nonblank reason, persists across reload, and never dispatches', async t => {
  const h = fixture(); t.after(() => h.harness.dispose());
  for (const reason of [undefined, '', '   ', 'x'.repeat(501)]) assert.equal(projectOnboardingActionSchema.safeParse({ ...h.action('skip'), reason }).success, false);
  await h.onboarding.act(h.action('skip', projectId, 'Operator deliberately excluded it.'));
  const reload = createProjectOnboarding(h.options);
  assert.equal((await reload.list()).projects.some(row => row.id === projectId), false);
  assert.equal((await reload.list(true)).projects.find(row => row.id === projectId)?.reason, 'Operator deliberately excluded it.');
  await reload.act(h.action('unskip'));
  await assert.rejects(reload.act(h.action('unskip')), /Only a skipped/);
  assert.equal(h.sends, 0);
});

test('one fresh hidden session and durable initial send per project survive concurrent tap and reload', async t => {
  const h = fixture(); t.after(() => h.harness.dispose());
  await Promise.all([h.onboarding.act(h.action('onboard')), h.onboarding.act(h.action('onboard'))]);
  const first = h.saved[0]!;
  assert.equal(h.sends, 1); assert.equal(h.opens.length, 1);
  const reload = createProjectOnboarding(h.options);
  await reload.act(h.action('onboard'));
  assert.equal(h.sends, 1);
  await reload.recordMemory(first.threadId!, projectId);
  h.complete(first.threadId!);
  const result = await reload.result(projectId);
  assert.equal(result?.phase, 'walked'); assert.equal(result?.noRemote, true);
  assert.equal(result?.reason, 'no GitHub remote yet'); assert.equal(result?.questions.length, 2);
  assert.ok(result?.summary?.includes('indexes documents'));
  assert.equal((await reload.list()).projects.some(row => row.id === projectId), false);
  const completedPage = await reload.list(false, true);
  assert.equal(completedPage.projects.find(row => row.id === projectId)?.summary, result?.summary);
  assert.deepEqual(completedPage.projects.find(row => row.id === projectId)?.questions, ['What matters most?', 'Should we monitor this project?']);
  await reload.act(h.action('onboard'));
  assert.equal(h.sends, 1);
});

test('ambiguous send remains visible without retry and exact native completion can recover it', async t => {
  const h = fixture(); t.after(() => h.harness.dispose()); h.fail();
  const page = await h.onboarding.act(h.action('onboard'));
  assert.equal(page.projects.find(row => row.id === projectId)?.state, 'failed');
  const first = h.saved[0]!;
  assert.equal(first.phase, 'submitting');
  const reload = createProjectOnboarding(h.options);
  await reload.act(h.action('onboard')); assert.equal(h.sends, 1);
  await reload.recordMemory(first.threadId!, projectId);
  h.append(first.threadId!, 'turn/completed', { status: 'completed', providerThreadId: 'native-session' }, 'unrelated');
  assert.equal((await reload.result(projectId))?.phase, 'submitting');
  h.complete(first.threadId!);
  assert.equal((await reload.result(projectId))?.phase, 'walked');
  assert.equal(h.sends, 1);
});

test('queued initial input is canceled and cannot replay', async t => {
  const h = fixture(); t.after(() => h.harness.dispose()); h.queue();
  const page = await h.onboarding.act(h.action('onboard'));
  assert.equal(page.projects.find(row => row.id === projectId)?.state, 'failed');
  assert.deepEqual(h.canceled, ['queued']);
  await h.onboarding.act(h.action('onboard')); assert.equal(h.sends, 1);
});

test('selection revision, HC revocation, environment host, and cross-project memory all revoke authority', async t => {
  const h = fixture(); t.after(() => h.harness.dispose());
  await assert.rejects(h.onboarding.act({ ...h.action('onboard'), expectedSelectionRevision: 0 }), /Selected bot changed/);
  assert.equal(h.opens.length, 0);
  await h.onboarding.act(h.action('onboard'));
  const first = h.saved[0]!;
  await assert.rejects(h.onboarding.recordMemory(first.threadId!, 'proj_other'), /another project/);
  h.select({ botKey, hostId: 'host', revision: 2 });
  await assert.rejects(h.onboarding.authorize(first.threadId!, 1), /unchanged/);
  h.select({ botKey, hostId: 'host', revision: 1 });
  h.setHost('foreign'); await assert.rejects(h.onboarding.authorize(first.threadId!), /outside/);
  h.setHost('host'); h.mappings.clear();
  await assert.rejects(h.onboarding.authorize(first.threadId!), /revoked/);
});

test('foreign retained key and reserved Bot Chat/case cannot be adopted', async t => {
  const h = fixture(); t.after(() => h.harness.dispose());
  h.mappings.set(`${botKey}/onboarding:${projectId}`, { threadId: 'foreign', generation: 1 });
  const page = await h.onboarding.act(h.action('onboard'));
  assert.equal(page.projects.find(row => row.id === projectId)?.state, 'failed'); assert.equal(h.sends, 0);
  const other = fixture(); t.after(() => other.harness.dispose());
  other.reserve(`hidden-onboarding:${projectId}`);
  await other.onboarding.act(other.action('onboard'));
  assert.equal(other.sends, 0); assert.equal(other.saved[0]?.phase, 'failed');
});

test('completion requires both scoped remember proof and independent persisted memory', async t => {
  const h = fixture(); t.after(() => h.harness.dispose());
  await h.onboarding.act(h.action('onboard'));
  h.complete(h.saved[0]!.threadId!);
  assert.equal((await h.onboarding.result(projectId))?.phase, 'failed');
  const second = fixture(); t.after(() => second.harness.dispose());
  await second.onboarding.act(second.action('onboard'));
  await second.onboarding.recordMemory(second.saved[0]!.threadId!, projectId);
  second.memory(false); second.complete(second.saved[0]!.threadId!);
  assert.equal((await second.onboarding.result(projectId))?.phase, 'failed');
});

test('remote appearance starts only a scope follow-up in the retained conversation and preserves walk memory/questions', async t => {
  const h = fixture(); t.after(() => h.harness.dispose());
  await h.onboarding.act(h.action('onboard'));
  const first = h.saved[0]!;
  await h.onboarding.recordMemory(first.threadId!, projectId); h.complete(first.threadId!);
  const walked = await h.onboarding.result(projectId);
  h.setRemote();
  const offered = await h.onboarding.list();
  assert.equal(offered.projects.find(row => row.id === projectId)?.state, 'scope-needed');
  assert.equal(h.sends, 1);
  await h.onboarding.refreshScopes();
  assert.equal(h.sends, 2); assert.equal(h.opens.length, 1);
  const review = h.saved[0]!;
  assert.equal(review.mode, 'scope-review'); assert.equal(review.threadId, first.threadId);
  assert.notEqual(review.requestToken, first.requestToken);
  await assert.rejects(h.onboarding.recordMemory(first.threadId!, projectId), /preserves/);
  h.scope('proposed'); h.complete(first.threadId!);
  const result = await h.onboarding.result(projectId);
  assert.equal(result?.phase, 'walked'); assert.equal(result?.noRemote, false);
  assert.equal(result?.summary, walked?.summary); assert.deepEqual(result?.questions, walked?.questions);
  assert.deepEqual(result?.memoryProof, walked?.memoryProof);
  assert.equal(result?.walkedAt, walked?.walkedAt);
});

test('output preserves genuine quoted text and rejects wrong project, extra questions, oversized and non-JSON output', async t => {
  const quoted = 'A **gateway** says "read only"; Unicode café.';
  assert.equal(projectOnboardingOutputSchema.parse({ schema: 'rocky-project-onboarding/v1', projectId, summary: quoted, questions: [], github: 'no-remote' }).summary, quoted);
  for (const output of [
    JSON.stringify({ schema: 'rocky-project-onboarding/v1', projectId: 'proj_other', summary: quoted, questions: [], github: 'no-remote' }),
    JSON.stringify({ schema: 'rocky-project-onboarding/v1', projectId, summary: quoted, questions: ['a', 'b', 'c'], github: 'no-remote' }),
    '"' + '😀'.repeat(13000) + '"',
    '```json\n{}\n```',
  ]) {
    const h = fixture(); t.after(() => h.harness.dispose());
    await h.onboarding.act(h.action('onboard')); const binding = h.saved[0]!;
    await h.onboarding.recordMemory(binding.threadId!, projectId); h.complete(binding.threadId!, output);
    assert.equal((await h.onboarding.result(projectId))?.phase, 'failed');
    await h.onboarding.act(h.action('onboard')); assert.equal(h.sends, 1);
  }
});

test('duplicate exact request correlation fails closed without accepting an unrelated answer', async t => {
  const h = fixture(); t.after(() => h.harness.dispose());
  await h.onboarding.act(h.action('onboard')); const binding = h.saved[0]!;
  const request = h.events.get(binding.threadId!)![0]!;
  assert.ok(request.type === 'client/turn/requested');
  h.append(binding.threadId!, 'client/turn/requested', { ...request.data, requestId: 'duplicate' });
  assert.equal((await h.onboarding.result(projectId))?.phase, 'failed');
  assert.equal(h.sends, 1);
});

test('selected-attempt callbacks reload per bot and never save another bot records', async t => {
  const h = fixture(); t.after(() => h.harness.dispose());
  let selected: ProjectOnboardingSelection = { botKey, hostId: 'host', revision: 1 };
  const attempts = new Map<string, ProjectWalkRecord[]>();
  const options: ProjectOnboardingOptions = {
    ...h.options,
    selection: async () => selected,
    records: async () => structuredClone(attempts.get(selected.botKey) ?? []),
    save: async records => {
      assert.ok(records.every(record => record.botKey === selected.botKey));
      attempts.set(selected.botKey, structuredClone(records));
    },
  };
  const onboarding = createProjectOnboarding(options);
  await onboarding.act(h.action('skip', projectId, 'Exclude this project from this assistant.'));
  selected = { botKey: 'host:another', hostId: 'host', revision: 2 };
  await onboarding.initialize();
  assert.equal((await onboarding.list()).projects.find(row => row.id === projectId)?.state, 'new');
  await onboarding.act({ version: 1, projectId: 'proj_other', expectedSelectionRevision: 2, action: 'skip', reason: 'Other assistant excludes another project.' });
  selected = { botKey, hostId: 'host', revision: 3 };
  await onboarding.initialize();
  assert.equal((await onboarding.list(true)).projects.find(row => row.id === projectId)?.state, 'skipped');
  assert.equal((await onboarding.list()).projects.find(row => row.id === 'proj_other')?.state, 'new');
  assert.deepEqual(attempts.get(botKey)?.map(record => record.projectId), [projectId]);
});

test('project and native history bounds fail closed without launching another turn', async t => {
  const h = fixture(); t.after(() => h.harness.dispose());
  h.harness.sdk.stub('projects.list', async () => Array.from({ length: 1001 }, (_, index) => ({ ...h.projects[0]!, id: `proj_${index}` })));
  await assert.rejects(h.onboarding.list(), /1,000 projects/);
  assert.equal(h.sends, 0);
  const second = fixture(); t.after(() => second.harness.dispose());
  await second.onboarding.act(second.action('onboard'));
  const binding = second.saved[0]!;
  second.harness.sdk.stub('threads.events.list', async () => Array.from({ length: 101 }, (_, index) => ({
    id: `event-${index}`, threadId: binding.threadId!, seq: index + 1, createdAt: 1,
    scope: { kind: 'thread' as const }, type: 'client/turn/requested' as const, data: { requestId: `request-${index}`, input: [] },
  })));
  const failed = await second.onboarding.result(projectId);
  assert.equal(failed?.phase, 'failed'); assert.match(failed?.reason ?? '', /oversized page/);
  assert.equal(second.sends, 1);
});

test('remote scope output alone never substitutes for independently verified proposal', async t => {
  const h = fixture(); t.after(() => h.harness.dispose()); h.setRemote();
  await h.onboarding.act(h.action('onboard'));
  const binding = h.saved[0]!;
  await h.onboarding.recordMemory(binding.threadId!, projectId);
  h.complete(binding.threadId!);
  const result = await h.onboarding.result(projectId);
  assert.equal(result?.phase, 'failed'); assert.match(result?.reason ?? '', /independently verified/);
});
