import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { BbPluginApi } from '@get-bb/plugin-sdk';
import { makeThreadResponse } from '@get-bb/plugin-sdk/testing';
import type { NativeConversationThread, ThreadEventRow } from '../src/bot-contract.js';
import { createHermesChatsClient, type HermesChatsCase, type HermesChatsClient } from '../src/hermes-chats-client.js';
import { CASE_CLOSE_TEXT, CASE_IDLE_MS, createCaseRouting, type CaseBinding, type CaseRoutingInput } from '../src/case-routing.js';

type Send = { threadId: string; mode: string; input: Array<{ type: string; text: string; mentions: unknown[] }>; pluginSubmission: { pluginId: string; data: { kind: string; selectionRevision: number; caseKey: string; generation: number } } };
function state() {
  return {
    values: new Map<string, unknown>(), threads: new Map<string, NativeConversationThread>(), history: new Map<string, ThreadEventRow[]>(),
    cases: new Map<string, HermesChatsCase>(), generations: new Map<string, number>(),
    sends: [] as Send[], retired: [] as string[], opens: [] as string[], warnings: [] as string[], clock: 1_800_000_000_000,
  };
}
function harness(saved = state()) {
  const handlers = new Map<string, Array<(payload: unknown) => unknown>>();
  const controller = new AbortController();
  let current: { botKey: string; hostId: string; revision: number } | null = { botKey: 'host:rocky', hostId: 'host', revision: 1 };
  let beforeSend: ((input: Send) => Promise<void>) | undefined;
  let beforeGet: ((threadId: string) => void) | undefined;
  let rpcFailure: string | null = null;
  let threadHost = 'host';
  let changed = 0;
  let sendAdmission: (input: CaseRoutingInput) => Promise<boolean> = async () => true;
  const ownerKey = (key: string, caseKey: string) => `${key}/${caseKey}`;
  function append(threadId: string, type: ThreadEventRow['type'], data: unknown, turnId?: string) {
    const rows = saved.history.get(threadId) ?? [];
    const seq = (rows[rows.length - 1]?.seq ?? 0) + 1;
    rows.push({ id: `${threadId}:${seq}`, threadId, seq, createdAt: saved.clock, scope: turnId ? { kind: 'turn', turnId } : { kind: 'thread' }, type, data } as ThreadEventRow);
    saved.history.set(threadId, rows);
    return seq;
  }
  const hermesChats: Pick<HermesChatsClient, 'openCase' | 'findCase' | 'retireCase'> = {
    async openCase({ key, caseKey }) {
      if (rpcFailure) throw new Error(rpcFailure);
      const id = ownerKey(key, caseKey);
      saved.opens.push(id);
      const existing = saved.cases.get(id);
      if (existing) return structuredClone(existing);
      const generation = (saved.generations.get(id) ?? 0) + 1;
      saved.generations.set(id, generation);
      const target = { threadId: `${id}:g${generation}`, generation };
      saved.cases.set(id, target);
      saved.threads.set(target.threadId, makeThreadResponse({ id: target.threadId, projectId: 'bot-project', environmentId: 'bot-environment', providerId: 'hermes-bot', originPluginId: 'hermes-chats', visibility: 'hidden' }));
      return structuredClone(target);
    },
    async findCase({ key, caseKey }) {
      if (rpcFailure) throw new Error(rpcFailure);
      return structuredClone(saved.cases.get(ownerKey(key, caseKey)) ?? null);
    },
    async retireCase({ key, caseKey }) {
      if (rpcFailure) throw new Error(rpcFailure);
      const id = ownerKey(key, caseKey);
      const target = saved.cases.get(id);
      assert.ok(target);
      saved.retired.push(target.threadId);
      saved.threads.set(target.threadId, { ...saved.threads.get(target.threadId)!, archivedAt: saved.clock });
      saved.cases.delete(id);
      return null;
    },
  };
  const bb = {
    pluginId: 'orchestrator', log: { warn: (message: string) => saved.warnings.push(message) },
    storage: { kv: {
      get: async (key: string) => structuredClone(saved.values.get(key)),
      set: async (key: string, value: unknown) => { saved.values.set(key, structuredClone(value)); },
      list: async (prefix: string) => [...saved.values.keys()].filter(key => key.startsWith(prefix)),
    } },
    events: { on: (event: string, handler: (payload: unknown) => unknown) => { const list = handlers.get(event) ?? []; list.push(handler); handlers.set(event, list); } },
    sdk: {
      environments: { get: async () => ({ id: 'bot-environment', projectId: 'bot-project', hostId: threadHost }) },
      threads: {
        get: async ({ threadId }: { threadId: string }) => { beforeGet?.(threadId); return saved.threads.get(threadId); },
        getPluginMetadata: async () => { throw new Error('Foreign metadata must never be read.'); },
        archive: async () => { throw new Error('Only retireCase may archive case conversations.'); },
        events: { list: async ({ threadId, afterSeq, limit, order, types }: { threadId: string; afterSeq?: string; limit: string; order: string; types?: string[] }) => {
          let rows = (saved.history.get(threadId) ?? []).filter(row => row.seq > Number(afterSeq ?? -1) && (!types || types.includes(row.type)));
          if (order === 'desc') rows = [...rows].reverse();
          return structuredClone(rows.slice(0, Number(limit)));
        } },
        send: async (input: Send) => {
          const persisted = [...saved.values.values()].some(value => typeof value === 'object' && value !== null && 'threadId' in value && value.threadId === input.threadId);
          assert.ok(persisted, 'case binding must be durable before every native send');
          await beforeSend?.(input);
          saved.sends.push(structuredClone(input));
          const requestId = `request-${saved.sends.length}`;
          append(input.threadId, 'client/turn/requested', {
            requestId, direction: 'outbound', initiator: 'user', senderThreadId: null, source: 'tell', target: { kind: 'new-turn' },
            request: { method: 'turn/start', params: {} }, execution: { model: 'acp-default', permissionMode: 'full', reasoningLevel: 'medium', serviceTier: 'default', source: 'client/turn/requested' }, input: input.input,
          });
          return { ok: true, delivery: 'sent' };
        },
      },
    },
  } as unknown as BbPluginApi;
  const routing = createCaseRouting({ bb, hermesChats, signal: controller.signal, selection: async () => current, canSend: input => sendAdmission(input), now: () => saved.clock, onChange: () => { changed++; } });
  function input(changes: Partial<CaseRoutingInput> = {}): CaseRoutingInput {
    const sourceThreadId = changes.sourceThreadId ?? 'source-a';
    if (!saved.threads.has(sourceThreadId)) saved.threads.set(sourceThreadId, makeThreadResponse({ id: sourceThreadId, projectId: changes.projectId ?? 'project-a' }));
    const text = changes.text ?? 'The source needs permission.';
    return { botKey: 'host:rocky', hostId: 'host', sourceThreadId, projectId: 'project-a', title: `Case ${sourceThreadId}`, text, selectionRevision: 1,
      stopId: 'stop', deliveryId: `${sourceThreadId}:${text}`, ...changes };
  }
  return {
    routing, saved, input, append, controller, hermesChats,
    select(value: typeof current) { current = value; },
    setHost(value: string) { threadHost = value; },
    failRpc(value: string | null) { rpcFailure = value; },
    beforeSend(callback: (input: Send) => Promise<void>) { beforeSend = callback; },
    beforeGet(callback: (threadId: string) => void) { beforeGet = callback; },
    changed: () => changed,
    canSend(callback: (input: CaseRoutingInput) => Promise<boolean>) { sendAdmission = callback; },
    async emit(event: string, threadId: string) { for (const handler of handlers.get(event) ?? []) await handler({ thread: saved.threads.get(threadId) }); },
    completeClose(threadId: string, status: 'completed' | 'failed' | 'interrupted' = 'completed', turnId = 'close-turn') {
      const request = [...(saved.history.get(threadId) ?? [])].reverse().find(row => row.type === 'client/turn/requested' && row.data.input[0]?.type === 'text' && row.data.input[0].text === CASE_CLOSE_TEXT);
      assert.ok(request?.type === 'client/turn/requested');
      append(threadId, 'turn/input/accepted', { clientRequestId: request.data.requestId, providerThreadId: 'hermes-session' }, turnId);
      append(threadId, 'turn/completed', { providerThreadId: 'hermes-session', status }, turnId);
    },
  };
}

// Advance microtasks until a durable state transition, never wait on a timer or real model.
async function until(predicate: () => boolean) {
  for (let index = 0; index < 1000; index++) { if (predicate()) return; await Promise.resolve(); }
  assert.fail('Expected durable case transition did not occur.');
}

test('case RPC client uses exact owner shapes and rejects incompatible replies without Bot Chat fallback', async () => {
  const calls: Array<{ pluginId: string; method: string; input: unknown }> = [];
  let response: unknown = { threadId: 'case', generation: 2 };
  const bb = { sdk: { plugins: { callRpc: async (args: { pluginId: string; method: string; input: unknown; outputSchema: { parse(value: unknown): unknown } }) => {
    calls.push({ pluginId: args.pluginId, method: args.method, input: args.input });
    return args.outputSchema.parse(response);
  } } } } as unknown as BbPluginApi;
  const client = createHermesChatsClient({ bb, signal: new AbortController().signal });
  const key = { key: 'host:rocky', caseKey: 'case:source' };
  assert.deepEqual(await client.openCase({ ...key, title: 'Source' }), response);
  assert.deepEqual(await client.findCase(key), response);
  response = null;
  assert.equal(await client.findCase(key), null);
  assert.equal(await client.retireCase(key), null);
  assert.deepEqual(calls, [
    { pluginId: 'hermes-chats', method: 'openCase', input: { ...key, title: 'Source' } },
    { pluginId: 'hermes-chats', method: 'findCase', input: key }, { pluginId: 'hermes-chats', method: 'findCase', input: key },
    { pluginId: 'hermes-chats', method: 'retireCase', input: key },
  ]);
  for (const generation of [0, -1, 1.5, '2', null]) {
    response = { threadId: 'case', generation };
    await assert.rejects(client.openCase({ ...key, title: 'Source' }));
  }
  response = {};
  await assert.rejects(client.retireCase(key));
  assert.ok(calls.every(call => call.method !== 'openThread'));
});

test('isolates bots/sources/projects, reuses active generations, and sends full untruncated text', async t => {
  const h = harness(); t.after(() => h.routing.dispose());
  await h.routing.initialize();
  assert.deepEqual(h.routing.bindings(), []);
  const text = 'untruncated obstacle '.repeat(2000);
  const first = await h.routing.send(h.input({ text }));
  const second = await h.routing.send(h.input({ text: 'A different obstacle on the same source.' }));
  const other = await h.routing.send(h.input({ sourceThreadId: 'source-b', projectId: 'project-b', text: 'Only source B.' }));
  assert.deepEqual(first, second);
  assert.notEqual(first.threadId, other.threadId);
  assert.equal(h.saved.sends[0]!.input[0]!.text, `sourceThreadId: source-a\nprojectId: project-a\n\n${text}`);
  assert.deepEqual(h.saved.sends[0]!.pluginSubmission, { pluginId: 'orchestrator', data: { kind: 'changed-blocker', selectionRevision: 1, caseKey: 'case:source-a', generation: 1 } });
  assert.ok(h.saved.sends.every(send => send.mode === 'queue-if-active'));
  assert.doesNotMatch(h.saved.sends[2]!.input[0]!.text, /source-a/);
  await assert.rejects(h.routing.send(h.input({ projectId: 'wrong-project' })), /project/);
  h.select({ botKey: 'host:other', hostId: 'host', revision: 2 });
  const otherBot = await h.routing.send(h.input({ botKey: 'host:other', selectionRevision: 2 }));
  assert.notEqual(first.threadId, otherBot.threadId);
  assert.equal(await h.routing.findAuthorizedCase('host:rocky', first.threadId), null);
  assert.equal((await h.routing.findAuthorizedCase('host:other', otherBot.threadId))?.sourceThreadId, 'source-a');
  assert.equal(await h.routing.findAuthorizedCase('host:other', 'bot-chat'), null);
  const copy = h.routing.bindings(); copy[0]!.phase = 'retired';
  assert.equal(h.routing.bindings()[0]!.phase, 'open');
});

test('persists before sends and authorization can run inside native submission without queue deadlock', async t => {
  const h = harness(); t.after(() => h.routing.dispose());
  h.beforeSend(async send => { assert.equal((await h.routing.findAuthorizedCase('host:rocky', send.threadId))?.threadId, send.threadId); });
  await h.routing.send(h.input());
});

test('closes only the exact accepted close request, not prior work or ordinary idle, then opens a prefaced new generation', async t => {
  const h = harness(); t.after(() => h.routing.dispose());
  const first = await h.routing.send(h.input());
  h.append(first.threadId, 'turn/started', { providerThreadId: 'session' }, 'existing-work');
  await h.routing.sourceFinished('source-a', new Date(h.saved.clock).toISOString());
  assert.equal(h.saved.sends[1]!.input[0]!.text, CASE_CLOSE_TEXT);
  assert.deepEqual(h.saved.sends[1]!.pluginSubmission.data, { kind: 'case-close', selectionRevision: 1, caseKey: 'case:source-a', generation: 1 });
  h.append(first.threadId, 'turn/completed', { status: 'completed', providerThreadId: 'session' }, 'existing-work');
  await h.emit('thread.idle', first.threadId);
  assert.deepEqual(h.saved.retired, []);
  // Even a close-looking turn without acceptance of our request is not evidence.
  h.append(first.threadId, 'turn/completed', { status: 'completed', providerThreadId: 'session' }, 'unrelated-close');
  await h.routing.refresh();
  assert.equal(h.routing.bindings()[0]!.phase, 'closing');
  h.completeClose(first.threadId);
  await h.emit('experimental_thread.events', first.threadId);
  assert.deepEqual(h.saved.retired, [first.threadId]);
  assert.equal(h.routing.bindings()[0]!.phase, 'retired');
  assert.equal(await h.routing.findAuthorizedCase('host:rocky', first.threadId), null);
  const second = await h.routing.send(h.input({ text: 'Stuck again.' }));
  assert.equal(second.generation, 2);
  assert.notEqual(second.threadId, first.threadId);
  assert.equal(h.saved.sends[2]!.input[0]!.text, 'Read your case note cases/source-a.md first.\n\nsourceThreadId: source-a\nprojectId: project-a\n\nStuck again.');
  await h.routing.send(h.input({ text: 'Changed again.' }));
  assert.doesNotMatch(h.saved.sends[3]!.input[0]!.text, /Read your case note/);
});

test('new obstacle racing a queued close survives durably and waits for note, retirement and next generation', async t => {
  const h = harness(); t.after(() => h.routing.dispose());
  const first = await h.routing.send(h.input());
  await h.routing.sourceFinished('source-a', new Date(h.saved.clock).toISOString());
  h.saved.clock++;
  const sent = h.routing.send(h.input({ text: 'New obstacle during the close.' }));
  await until(() => h.routing.bindings()[0]!.pending.length === 1);
  assert.equal(h.saved.sends.length, 2);
  assert.equal(h.routing.bindings()[0]!.pending[0]!.text, 'New obstacle during the close.');
  h.completeClose(first.threadId);
  await h.routing.refresh();
  const next = await sent;
  assert.equal(next.generation, 2);
  assert.equal(h.saved.sends[2]!.threadId, next.threadId);
  assert.deepEqual(h.saved.retired, [first.threadId]);
  assert.match(h.saved.sends[2]!.input[0]!.text, /New obstacle during the close\.$/);
});

test('restart recovers close request identity and persisted pending work without resending the close', async t => {
  const saved = state();
  const first = harness(saved);
  const initial = await first.routing.send(first.input());
  await first.routing.sourceFinished('source-a', new Date(saved.clock).toISOString());
  const pending = first.routing.send(first.input({ text: 'Persist me across restart.' }));
  const rejected = assert.rejects(pending, /disposed/);
  await until(() => first.routing.bindings()[0]!.pending.length === 1);
  await first.routing.dispose(); await rejected;
  const restarted = harness(saved); t.after(() => restarted.routing.dispose());
  await restarted.routing.initialize();
  assert.equal(restarted.routing.bindings()[0]!.close?.status, 'submitted');
  assert.equal(restarted.routing.bindings()[0]!.pending.length, 1);
  restarted.completeClose(initial.threadId);
  await restarted.routing.refresh();
  assert.equal(saved.sends.filter(send => send.input[0]!.text === CASE_CLOSE_TEXT).length, 1);
  assert.equal(restarted.routing.bindings()[0]!.generation, 2);
  assert.equal(restarted.routing.bindings()[0]!.pending.length, 0);
  assert.match(saved.sends[2]!.input[0]!.text, /Persist me across restart/);
});

test('failed or interrupted close turns remain explicitly non-retired across refresh and restart', async t => {
  for (const status of ['failed', 'interrupted'] as const) {
    const saved = state(); const h = harness(saved);
    const first = await h.routing.send(h.input());
    await h.routing.sourceFinished('source-a', new Date(saved.clock).toISOString());
    h.completeClose(first.threadId, status);
    await h.emit('thread.failed', first.threadId);
    assert.equal(h.routing.bindings()[0]!.phase, 'closing');
    assert.equal(h.routing.bindings()[0]!.close?.status, 'failed');
    assert.match(h.routing.bindings()[0]!.close!.error!, new RegExp(status));
    assert.deepEqual(saved.retired, []);
    await h.routing.dispose();
    const restarted = harness(saved); t.after(() => restarted.routing.dispose());
    await restarted.routing.refresh();
    assert.equal(restarted.routing.bindings()[0]!.close?.status, 'failed');
    assert.equal(saved.sends.length, 2);
    assert.deepEqual(saved.retired, []);
  }
});

test('close rejection and ambiguous close requests fail closed', async t => {
  for (const variant of ['rejection', 'ambiguous']) {
    const h = harness(); t.after(() => h.routing.dispose());
    const first = await h.routing.send(h.input());
    await h.routing.sourceFinished('source-a', new Date(h.saved.clock).toISOString());
    if (variant === 'rejection') h.append(first.threadId, 'client/turn/rejected', { requestId: 'request-2', reason: 'admission', message: 'Selection revoked.' });
    else {
      const row = h.saved.history.get(first.threadId)!.find(event => event.type === 'client/turn/requested' && event.data.requestId === 'request-2')!;
      h.append(first.threadId, 'client/turn/requested', { ...row.data, requestId: 'foreign-close-request' });
      h.completeClose(first.threadId);
    }
    await h.routing.refresh();
    assert.equal(h.routing.bindings()[0]!.close?.status, 'failed');
    assert.deepEqual(h.saved.retired, []);
  }
});

test('restart recovers a submitting close from public history after acknowledgement persistence was interrupted', async t => {
  const saved = state(); const h = harness(saved);
  const first = await h.routing.send(h.input());
  await h.routing.sourceFinished('source-a', new Date(saved.clock).toISOString());
  await h.routing.dispose();
  for (const [key, value] of saved.values) {
    const binding = structuredClone(value) as CaseBinding;
    binding.close!.status = 'submitting'; binding.close!.requestId = null; binding.close!.turnId = null;
    saved.values.set(key, binding);
  }
  const restarted = harness(saved); t.after(() => restarted.routing.dispose());
  restarted.completeClose(first.threadId);
  await restarted.routing.refresh();
  assert.deepEqual(saved.retired, [first.threadId]);
  assert.equal(saved.sends.length, 2);
});

test('history correlation paginates beyond one page and ignores accepted scopes for other requests', async t => {
  const h = harness(); t.after(() => h.routing.dispose());
  const first = await h.routing.send(h.input());
  await h.routing.sourceFinished('source-a', new Date(h.saved.clock).toISOString());
  for (let index = 0; index < 250; index++) h.append(first.threadId, 'turn/completed', { status: 'completed', providerThreadId: 'session' }, `other-${index}`);
  h.append(first.threadId, 'turn/input/accepted', { clientRequestId: 'different-request', providerThreadId: 'session' }, 'wrong-turn');
  h.append(first.threadId, 'turn/completed', { status: 'completed', providerThreadId: 'session' }, 'wrong-turn');
  await h.routing.refresh();
  assert.deepEqual(h.saved.retired, []);
  h.completeClose(first.threadId);
  await h.routing.refresh();
  assert.deepEqual(h.saved.retired, [first.threadId]);
});

test('selection revision, host and foreign generation checks reject delivery and tool authorization', async t => {
  const h = harness(); t.after(() => h.routing.dispose());
  await assert.rejects(h.routing.send(h.input({ selectionRevision: 0 })), /revision/);
  await assert.rejects(h.routing.send(h.input({ botKey: 'other' })), /selected/);
  assert.equal(h.saved.opens.length, 0);
  h.setHost('foreign-host');
  await assert.rejects(h.routing.send(h.input()), /host/);
  assert.equal(h.saved.sends.length, 0);
  h.setHost('host');
  const first = await h.routing.send(h.input());
  h.setHost('foreign-host');
  assert.equal(await h.routing.findAuthorizedCase('host:rocky', first.threadId), null);
  h.setHost('host');
  h.saved.cases.set('host:rocky/case:source-a', { threadId: first.threadId, generation: 99 });
  await assert.rejects(h.routing.send(h.input({ text: 'Do not send to a changed binding.' })), /generation/);
  assert.equal(await h.routing.findAuthorizedCase('host:rocky', first.threadId), null);
  assert.equal(h.saved.sends.length, 1);
});

test('selection changing during thread validation never sends old revision work', async t => {
  const h = harness(); t.after(() => h.routing.dispose());
  const first = await h.routing.send(h.input());
  h.beforeGet(threadId => { if (threadId === first.threadId) h.select({ botKey: 'host:other', hostId: 'host', revision: 2 }); });
  await assert.rejects(h.routing.send(h.input({ text: 'Stale revision must not reach this thread.' })), /selected|selection/);
  assert.equal(h.saved.sends.length, 1);
  assert.equal(h.routing.bindings()[0]!.pending.length, 1);
});

test('closure and retirement defer for unselected bot, then resume only its own work', async t => {
  const h = harness(); t.after(() => h.routing.dispose());
  const first = await h.routing.send(h.input());
  h.select(null);
  await h.routing.sourceFinished('source-a', new Date(h.saved.clock).toISOString());
  assert.equal(h.saved.sends.length, 1);
  assert.equal(h.routing.bindings()[0]!.close?.status, 'pending');
  h.select({ botKey: 'host:other', hostId: 'host', revision: 2 });
  await h.routing.refresh();
  assert.equal(h.saved.sends.length, 1);
  h.select({ botKey: 'host:rocky', hostId: 'host', revision: 3 });
  await h.routing.refresh();
  assert.equal(h.saved.sends[1]!.pluginSubmission.data.selectionRevision, 3);
  h.completeClose(first.threadId);
  h.select(null);
  await h.routing.refresh();
  assert.deepEqual(h.saved.retired, []);
  h.select({ botKey: 'host:rocky', hostId: 'host', revision: 4 });
  await h.routing.refresh();
  assert.deepEqual(h.saved.retired, [first.threadId]);
});

test('archives/deletes and seven days without a new obstacle request case notes, never unrelated chats', async t => {
  for (const reason of ['archived', 'deleted', 'inactive'] as const) {
    const h = harness(); t.after(() => h.routing.dispose());
    const first = await h.routing.send(h.input());
    if (reason === 'inactive') {
      h.saved.clock += CASE_IDLE_MS - 1;
      await h.routing.refresh(); assert.equal(h.saved.sends.length, 1);
      await h.routing.send(h.input({ text: 'New obstacle resets the inactivity deadline.' }));
      h.saved.clock += 2;
      await h.routing.refresh(); assert.equal(h.saved.sends.length, 2);
      h.saved.clock += CASE_IDLE_MS;
      await h.routing.refresh();
    } else {
      const source = h.saved.threads.get('source-a')!;
      h.saved.threads.set('source-a', { ...source, [reason === 'archived' ? 'archivedAt' : 'deletedAt']: h.saved.clock });
      await h.emit(`thread.${reason}`, 'source-a');
    }
    const binding = h.routing.bindings()[0]!;
    assert.equal(binding.close?.reason, reason);
    assert.equal(h.saved.sends[h.saved.sends.length - 1]!.input[0]!.text, CASE_CLOSE_TEXT);
    assert.deepEqual(h.saved.retired, []);
    h.completeClose(first.threadId);
    await h.routing.refresh();
    assert.deepEqual(h.saved.retired, [first.threadId]);
  }
});

test('retirement refuses owner replacement by a foreign generation', async t => {
  const h = harness(); t.after(() => h.routing.dispose());
  const first = await h.routing.send(h.input());
  await h.routing.sourceFinished('source-a', new Date(h.saved.clock).toISOString());
  h.completeClose(first.threadId);
  h.saved.cases.set('host:rocky/case:source-a', { threadId: 'unrelated-chat', generation: 2 });
  await h.routing.refresh();
  assert.deepEqual(h.saved.retired, []);
  assert.equal(h.routing.bindings()[0]!.phase, 'closing');
  assert.equal(h.routing.bindings()[0]!.close?.status, 'completed');
});

test('missing or incompatible case RPC fails closed, and disposal stops lifecycle observers', async t => {
  const h = harness(); t.after(() => h.routing.dispose());
  h.failRpc('Unknown RPC openCase');
  await assert.rejects(h.routing.send(h.input()), /Unknown RPC/);
  assert.deepEqual(h.saved.sends, []);
  h.failRpc(null);
  const openCase = h.hermesChats.openCase;
  Reflect.deleteProperty(h.hermesChats, 'openCase');
  await assert.rejects(h.routing.send(h.input()), /unavailable/);
  h.hermesChats.openCase = openCase;
  const first = await h.routing.send(h.input());
  await h.routing.sourceFinished('source-a', new Date(h.saved.clock).toISOString());
  await h.routing.dispose();
  h.completeClose(first.threadId);
  await h.emit('thread.idle', first.threadId);
  await h.emit('thread.archived', 'source-a');
  assert.deepEqual(h.saved.retired, []);
  await assert.rejects(h.routing.refresh(), /disposed/);
});

test('open bindings survive restart without creating or prefacing another generation', async t => {
  const saved = state(); const original = harness(saved);
  const first = await original.routing.send(original.input());
  await original.routing.dispose();
  const restarted = harness(saved); t.after(() => restarted.routing.dispose());
  await restarted.routing.initialize();
  assert.equal(restarted.routing.bindings()[0]!.threadId, first.threadId);
  const again = await restarted.routing.send(restarted.input({ text: 'Same case after restart.' }));
  assert.deepEqual(again, first);
  assert.equal(saved.opens.length, 1);
  assert.doesNotMatch(saved.sends[1]!.input[0]!.text, /Read your case note/);
});

test('provider, origin and established execution identity changes revoke case authorization', async t => {
  for (const change of [{ providerId: 'codex' }, { originPluginId: 'foreign-plugin' }, { environmentId: 'different-environment' }]) {
    const h = harness(); t.after(() => h.routing.dispose());
    const first = await h.routing.send(h.input());
    h.saved.threads.set(first.threadId, { ...h.saved.threads.get(first.threadId)!, ...change });
    assert.equal(await h.routing.findAuthorizedCase('host:rocky', first.threadId), null);
    await assert.rejects(h.routing.send(h.input({ text: 'Must not reach the changed execution.' })), /identity/);
    assert.equal(h.saved.sends.length, 1);
  }
});

test('archive reconciliation works after a missed event and abort makes observers inert', async t => {
  const h = harness(); t.after(() => h.routing.dispose());
  const first = await h.routing.send(h.input());
  h.saved.threads.set('source-a', { ...h.saved.threads.get('source-a')!, archivedAt: h.saved.clock });
  await h.routing.refresh();
  assert.equal(h.routing.bindings()[0]!.close?.reason, 'archived');
  h.controller.abort();
  h.completeClose(first.threadId);
  await h.emit('experimental_thread.events', first.threadId);
  assert.deepEqual(h.saved.retired, []);
});

test('operator retention adopts only a genuine existing findCase binding and never creates or sends', async t => {
  const h = harness(); t.after(() => h.routing.dispose());
  const { text: _text, stopId: _stopId, deliveryId: _deliveryId, ...input } = h.input();
  await assert.rejects(h.routing.retain(input), /no existing case/);
  assert.deepEqual(h.saved.opens, []);
  assert.deepEqual(h.saved.sends, []);
  assert.deepEqual(h.routing.bindings(), []);
  const ownerCase = await h.hermesChats.openCase({ key: input.botKey, caseKey: `case:${input.sourceThreadId}`, title: 'Owner-created case' });
  const openCount = h.saved.opens.length;
  assert.deepEqual(await h.routing.retain(input), ownerCase);
  assert.deepEqual(await h.routing.retain(input), ownerCase);
  assert.equal(h.saved.opens.length, openCount);
  assert.deepEqual(h.saved.sends, []);
  const [binding] = h.routing.bindings();
  assert.partialDeepStrictEqual(binding, { ...ownerCase, botKey: input.botKey, hostId: input.hostId, sourceThreadId: input.sourceThreadId,
    projectId: input.projectId, caseKey: `case:${input.sourceThreadId}`, environmentId: 'bot-environment', threadProjectId: 'bot-project',
    phase: 'open', firstMessageSentAt: null, sourceFinishedAt: null, close: null, pending: [] });
  assert.equal((await h.routing.findAuthorizedCase(input.botKey, ownerCase.threadId))?.generation, ownerCase.generation);
  assert.equal(h.saved.values.size, 1);
});

test('retention fences current selection, host, live thread origin and an existing active generation', async t => {
  const h = harness(); t.after(() => h.routing.dispose());
  const { text: _text, stopId: _stopId, deliveryId: _deliveryId, ...input } = h.input();
  const target = await h.hermesChats.openCase({ key: input.botKey, caseKey: `case:${input.sourceThreadId}`, title: input.title });
  await assert.rejects(h.routing.retain({ ...input, selectionRevision: 0 }), /revision/);
  h.setHost('another-host');
  await assert.rejects(h.routing.retain(input), /host/);
  h.setHost('host');
  const original = h.saved.threads.get(target.threadId)!;
  h.saved.threads.set(target.threadId, { ...original, originPluginId: 'foreign-plugin' });
  await assert.rejects(h.routing.retain(input), /identity/);
  h.saved.threads.set(target.threadId, original);
  await h.routing.retain(input);
  const binding = h.routing.bindings()[0]!;
  h.saved.cases.set(`${input.botKey}/${binding.caseKey}`, { ...target, generation: target.generation + 1 });
  await assert.rejects(h.routing.retain(input), /generation changed/);
  assert.deepEqual(h.routing.bindings()[0], binding);
  h.saved.cases.set(`${input.botKey}/${binding.caseKey}`, target);
  h.beforeGet(threadId => { if (threadId === target.threadId) h.select({ botKey: input.botKey, hostId: input.hostId, revision: 2 }); });
  await assert.rejects(h.routing.retain(input), /revision/);
  assert.deepEqual(h.saved.sends, []);
});

test('explicit operator close writes its case note before retiring and never marks source finished', async t => {
  const h = harness(); t.after(() => h.routing.dispose());
  const { text: _text, stopId: _stopId, deliveryId: _deliveryId, ...input } = h.input();
  const target = await h.hermesChats.openCase({ key: input.botKey, caseKey: `case:${input.sourceThreadId}`, title: input.title });
  await h.routing.retain(input);
  await assert.rejects(h.routing.close('not-retained'), /No retained case/);
  await h.routing.close(input.sourceThreadId);
  assert.equal(h.saved.sends.length, 1);
  assert.equal(h.saved.sends[0]!.threadId, target.threadId);
  assert.equal(h.saved.sends[0]!.input[0]!.text, CASE_CLOSE_TEXT);
  assert.partialDeepStrictEqual(h.routing.bindings()[0], { phase: 'closing', sourceFinishedAt: null, close: { reason: 'operator', status: 'submitted' } });
  assert.deepEqual(h.saved.retired, []);
  h.append(target.threadId, 'turn/completed', { status: 'completed', providerThreadId: 'session' }, 'not-the-close');
  await h.routing.refresh();
  assert.deepEqual(h.saved.retired, []);
  h.completeClose(target.threadId);
  await h.routing.refresh();
  assert.deepEqual(h.saved.retired, [target.threadId]);
  assert.partialDeepStrictEqual(h.routing.bindings()[0], { phase: 'retired', sourceFinishedAt: null, close: { reason: 'operator', status: 'completed' } });
  assert.equal(await h.routing.findAuthorizedCase(input.botKey, target.threadId), null);
  await h.routing.close(input.sourceThreadId);
  assert.equal(h.saved.sends.length, 1);
  assert.equal(h.saved.opens.length, 1, 'only the owner-created generation exists');
});

test('operator close refuses a changed selection before submitting the note', async t => {
  const h = harness(); t.after(() => h.routing.dispose());
  const target = await h.routing.send(h.input());
  h.beforeGet(threadId => { if (threadId === target.threadId) h.select({ botKey: 'host:rocky', hostId: 'host', revision: 2 }); });
  await assert.rejects(h.routing.close('source-a'), /revision/);
  assert.equal(h.saved.sends.length, 1);
  assert.equal(h.routing.bindings()[0]!.phase, 'open');
  assert.deepEqual(h.saved.retired, []);
});

test('deferred deliveries retain stop identity and cancel stale source roots before any native send', async t => {
  const h = harness(); t.after(() => h.routing.dispose());
  const first = await h.routing.send(h.input());
  await h.routing.sourceFinished('source-a', new Date(h.saved.clock).toISOString());
  const checked: CaseRoutingInput[] = [];
  h.canSend(async input => { checked.push(input); return false; });
  const request = h.input({ text: 'Queued while the previous note is closing.', stopId: 'root-before-user-reply', deliveryId: 'old-delivery' });
  const canceled = assert.rejects(h.routing.send(request), /canceled.*no native message was sent/);
  await until(() => h.routing.bindings()[0]!.pending.length === 1);
  assert.partialDeepStrictEqual(h.routing.bindings()[0]!.pending[0], { stopId: request.stopId, deliveryId: request.deliveryId });
  assert.equal(checked.length, 0, 'admission is checked after closure, not only when queuing');
  h.completeClose(first.threadId);
  await h.routing.refresh();
  await canceled;
  assert.equal(checked.length, 1);
  assert.partialDeepStrictEqual(checked[0], { sourceThreadId: 'source-a', stopId: request.stopId, deliveryId: request.deliveryId });
  assert.equal(h.saved.sends.length, 2, 'only the original obstacle and its closing note were submitted');
  assert.equal(h.routing.bindings()[0]!.pending.length, 0);
  await h.routing.refresh();
  assert.equal(checked.length, 1, 'canceled messages are not retried from durable pending state');
  assert.equal(h.saved.sends.length, 2);
});

test('a current deferred delivery passes its exact persisted stop and delivery to admission', async t => {
  const h = harness(); t.after(() => h.routing.dispose());
  const first = await h.routing.send(h.input());
  await h.routing.sourceFinished('source-a', new Date(h.saved.clock).toISOString());
  const request = h.input({ text: 'A genuinely current new obstacle.', stopId: 'new-root', deliveryId: 'new-delivery' });
  let checked = 0;
  h.canSend(async input => {
    assert.equal(input.stopId, request.stopId); assert.equal(input.deliveryId, request.deliveryId);
    assert.equal(h.saved.retired.length, 1);
    assert.equal(h.routing.bindings()[0]!.generation, 2);
    checked++;
    return true;
  });
  const sending = h.routing.send(request);
  await until(() => h.routing.bindings()[0]!.pending.length === 1);
  h.completeClose(first.threadId);
  await h.routing.refresh();
  assert.equal((await sending).generation, 2);
  assert.equal(checked, 1);
  assert.equal(h.saved.sends.length, 3);
});
