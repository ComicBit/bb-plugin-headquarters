import assert from 'node:assert/strict';
import test from 'node:test';
import { createFakePluginHost, makeThreadResponse } from '@get-bb/plugin-sdk/testing';
import { z } from 'zod';
import type { NativeConversationThread, ThreadEventRow } from '../src/bot-contract.js';
import { alignmentKeySchema, createAlignmentRouting, readAlignmentControlThreadIds, type AlignmentSelection } from '../src/alignment-routing.js';
import { createHermesChatsClient, type HermesChatsClient } from '../src/hermes-chats-client.js';

const slotA = 'alignment:2026-10-23-0900';
const slotB = 'alignment:2026-10-23-1800';
function fixture() {
  const threads = new Map<string, NativeConversationThread>();
  const mappings = new Map<string, { threadId: string; generation: number }>();
  const history = new Map<string, ThreadEventRow[]>();
  const retired: string[] = [];
  const opens: string[] = [];
  let current: AlignmentSelection | null = { botKey: 'host:assistant', hostId: 'host', revision: 1 };
  let failSend = false;
  let queueSend = false;
  const canceled: string[] = [];
  let threadHost = 'host';
  let accepted = 0;
  function append(threadId: string, type: ThreadEventRow['type'], data: unknown, turnId?: string) {
    const rows = history.get(threadId) ?? [];
    const seq = (rows.at(-1)?.seq ?? 0) + 1;
    rows.push({ id: `${threadId}:${seq}`, threadId, seq, createdAt: seq, scope: turnId ? { kind: 'turn', turnId } : { kind: 'thread' }, type, data } as ThreadEventRow);
    history.set(threadId, rows);
  }
  const { bb, harness } = createFakePluginHost({ pluginId: 'orchestrator', sdk: {
    environments: { get: async () => ({ id: 'env', projectId: 'project', hostId: threadHost, status: 'ready' }) },
    threads: {
      get: async ({ threadId }) => { const thread = threads.get(threadId); if (!thread) throw new Error('Missing thread'); return thread; },
      queuedMessages: { delete: async ({ queuedMessageId }) => { canceled.push(queuedMessageId); return { ok: true }; } },
      events: { list: async ({ threadId, afterSeq, order, limit, types }) => {
        const rows = (history.get(threadId) ?? []).filter(row => row.seq > Number(afterSeq ?? -1) && (!types || types.includes(row.type)));
        return (order === 'desc' ? rows.reverse() : rows).slice(0, Number(limit ?? 100));
      } },
      send: async input => {
        const records = await bb.storage.kv.list('alignment-routing/binding/');
        assert.ok(records.length, 'retained mapping must precede send');
        const binding = await bb.storage.kv.get<{ phase: string }>(records[records.length - 1]!);
        assert.ok(binding, 'submission state is durable');
        if (queueSend) return { delivery: 'queued', queuedMessage: { id: 'fixture-queued' } };
        accepted++;
        append(input.threadId, 'client/turn/requested', { requestId: `request-${accepted}`, input: input.input });
        if (failSend) throw new Error('Transport lost after native acceptance');
        return { delivery: 'sent' };
      },
    },
  } });
  const hermesChats: Pick<HermesChatsClient, 'openAlignment' | 'findAlignment' | 'retireAlignment'> = {
    openAlignment: async ({ key, alignmentKey }) => {
      opens.push(alignmentKey);
      const identity = `${key}/${alignmentKey}`;
      if (retired.includes(identity)) throw new Error('Retired slot');
      let found = mappings.get(identity);
      if (!found) {
        found = { threadId: `hidden-${alignmentKey}`, generation: 1 };
        threads.set(found.threadId, makeThreadResponse({ id: found.threadId, providerId: 'hermes-bot', originPluginId: 'hermes-chats', projectId: 'project', environmentId: 'env', visibility: 'hidden', status: 'idle', parentThreadId: null }));
        mappings.set(identity, found);
      }
      return { ...found };
    },
    findAlignment: async ({ key, alignmentKey }) => mappings.get(`${key}/${alignmentKey}`) ?? null,
    retireAlignment: async ({ key, alignmentKey }) => { const identity = `${key}/${alignmentKey}`; retired.push(identity); mappings.delete(identity); return null; },
  };
  const controller = new AbortController();
  const options = { bb, signal: controller.signal, hermesChats, selection: async () => current };
  const routing = createAlignmentRouting(options);
  return { bb, harness, routing, options, threads, mappings, retired, opens, append, canceled, queueSend: () => { queueSend = true; },
    failSend: () => { failSend = true; }, setHost: (host: string) => { threadHost = host; }, select: (value: AlignmentSelection | null) => { current = value; },
    complete(threadId: string, output = '{"schema":"rocky-alignment/v2","standing":"Quiet","standingEvidence":[],"needLeo":[],"decided":[],"worry":[],"backlog":[]}') {
      const request = history.get(threadId)!.find(row => row.type === 'client/turn/requested');
      assert.ok(request?.type === 'client/turn/requested');
      append(threadId, 'turn/input/accepted', { clientRequestId: request.data.requestId, providerThreadId: 'session' }, 'alignment-turn');
      append(threadId, 'item/completed', { providerThreadId: 'session', item: { id: 'answer', type: 'agentMessage', text: output } }, 'alignment-turn');
      append(threadId, 'turn/completed', { providerThreadId: 'session', status: 'completed' }, 'alignment-turn');
    },
  };
}

test('alignment keys require an exact Gregorian date and Hermes Chats slot label or private nonce', () => {
  const local = (suffix: string) => `alignment:2026-10-23-${suffix}`;
  const nonce = 'a'.repeat(32);
  for (const key of [
    slotA, slotB, local(`private-${nonce}`), 'alignment:2000-02-29-0900', 'alignment:0001-01-01-1800',
  ]) assert.equal(alignmentKeySchema.safeParse(key).success, true, key);
  for (const key of [
    local('0000'), local('0850'), local('2359'), local('09:00'), local('0900Z'), `${slotA}\n`,
    'alignment:1900-02-29-0900', 'alignment:2026-02-29-0900', 'alignment:2026-04-31-0900',
    'alignment:0000-01-01-0900', 'alignment:2026-00-01-0900', 'alignment:2026-01-00-1800', 'alignment:2026-1-01-0900',
    `alignment:2026-02-29-private-${nonce}`, local(`private-${nonce.slice(1)}`), local(`private-${nonce}a`),
    local(`private-${nonce.toUpperCase()}`), local(`private-${nonce}\n`), local(`0900-private-${nonce}`),
  ]) assert.equal(alignmentKeySchema.safeParse(key).success, false, key);
});

test('one durable send per bot/date/slot survives concurrent retry and reload; different slots are distinct', async t => {
  const h = fixture(); t.after(() => h.harness.dispose());
  const [first, retry] = await Promise.all([h.routing.trigger({ alignmentKey: slotA }), h.routing.trigger({ alignmentKey: slotA, context: 'must not replace first request' })]);
  assert.equal(first.threadId, retry.threadId);
  assert.equal(h.harness.sdk.callsTo('threads.send').length, 1);
  const reloaded = createAlignmentRouting(h.options);
  assert.equal((await reloaded.trigger({ alignmentKey: slotA })).requestToken, first.requestToken);
  assert.equal(h.harness.sdk.callsTo('threads.send').length, 1);
  const second = await reloaded.trigger({ alignmentKey: slotB });
  assert.notEqual(first.threadId, second.threadId);
  assert.equal(h.harness.sdk.callsTo('threads.send').length, 2);
  assert.deepEqual(new Set(await readAlignmentControlThreadIds(h.bb)), new Set([first.threadId, second.threadId]));
});

test('private nonce slots remain distinct from scheduled slots and retired private keys never reopen', async t => {
  const h = fixture(); t.after(() => h.harness.dispose());
  const key = 'alignment:2026-10-23-private-' + 'a'.repeat(32);
  const otherKey = 'alignment:2026-10-23-private-' + 'b'.repeat(32);
  const first = await h.routing.trigger({ alignmentKey: key });
  h.complete(first.threadId!);
  const completed = await h.routing.result(key);
  assert.equal(completed!.phase, 'completed');
  assert.equal((await h.routing.retire(key)).phase, 'retired');
  const reloaded = createAlignmentRouting(h.options);
  assert.equal((await reloaded.trigger({ alignmentKey: key })).phase, 'retired');
  const other = await reloaded.trigger({ alignmentKey: otherKey });
  const scheduled = await reloaded.trigger({ alignmentKey: slotA });
  assert.equal(new Set([first.threadId, other.threadId, scheduled.threadId]).size, 3);
  assert.equal(h.harness.sdk.callsTo('threads.send').length, 3);
});

test('maximum caller context remains a valid retained request and oversized context never opens a slot', async t => {
  const h = fixture(); t.after(() => h.harness.dispose());
  await assert.rejects(h.routing.trigger({ alignmentKey: slotB, context: 'x'.repeat(16_001) }));
  assert.equal(h.opens.length, 0);
  const first = await h.routing.trigger({ alignmentKey: slotA, context: 'x'.repeat(16_000) });
  const reloaded = createAlignmentRouting(h.options);
  const retained = await reloaded.find(slotA);
  assert.equal(retained!.requestToken, first.requestToken);
  assert.equal(h.harness.sdk.callsTo('threads.send').length, 1);
});

test('first trigger waits for the same HC thread environment attachment before its single submission', async t => {
  const h = fixture(); t.after(() => h.harness.dispose());
  let reads = 0;
  h.harness.sdk.stub('threads.get', async ({ threadId }) => {
    const thread = h.threads.get(threadId);
    assert.ok(thread);
    reads++;
    return reads === 1 ? { ...thread, environmentId: null } : thread;
  });
  const result = await h.routing.trigger({ alignmentKey: slotA });
  assert.equal(result.phase, 'submitted');
  assert.equal(result.environmentId, 'env');
  assert.equal(result.threadId, h.mappings.get(`host:assistant/${slotA}`)!.threadId);
  assert.equal(h.opens.length, 1);
  assert.equal(h.harness.sdk.callsTo('threads.send').length, 1);
});

test('first trigger waits for HC bootstrap work before starting its own turn', async t => {
  const h = fixture(); t.after(() => h.harness.dispose());
  let first = true;
  h.harness.sdk.stub('threads.get', async ({ threadId }) => {
    const thread = h.threads.get(threadId);
    assert.ok(thread);
    if (first) { first = false; return { ...thread, status: 'active', runtime: { displayStatus: 'active' } }; }
    return thread;
  });
  const result = await h.routing.trigger({ alignmentKey: slotA });
  assert.equal(result.phase, 'submitted');
  assert.equal(h.harness.sdk.callsTo('threads.send').length, 1);
});

test('unexpected queued initial input is canceled, cannot replay, and retires without claiming output', async t => {
  const h = fixture(); t.after(() => h.harness.dispose()); h.queueSend();
  const result = await h.routing.trigger({ alignmentKey: slotA });
  assert.equal(result.phase, 'failed');
  assert.deepEqual(h.canceled, ['fixture-queued']);
  await h.routing.trigger({ alignmentKey: slotA });
  assert.equal(h.harness.sdk.callsTo('threads.send').length, 1);
  const retired = await h.routing.retire(slotA);
  assert.equal(retired.phase, 'retired'); assert.equal(retired.output, null); assert.equal(retired.turnId, null);
});

test('explicit retirement fences an unstarted ambiguous request without inventing completion', async t => {
  const h = fixture(); t.after(() => h.harness.dispose());
  h.harness.sdk.stub('threads.send', async () => { throw new Error('Transport failed before any native request'); });
  const uncertain = await h.routing.trigger({ alignmentKey: slotA });
  assert.equal(uncertain.phase, 'submitting');
  const retired = await h.routing.retire(slotA);
  assert.equal(retired.phase, 'retired'); assert.equal(retired.output, null); assert.equal(retired.completedAt, null);
  assert.match(retired.error!, /no successful completion/);
});

test('transport ambiguity retains submitting state and recovers only the exact accepted completed output', async t => {
  const h = fixture(); t.after(() => h.harness.dispose());
  h.failSend();
  const first = await h.routing.trigger({ alignmentKey: slotA });
  assert.equal(first.phase, 'submitting');
  const reloaded = createAlignmentRouting(h.options);
  await reloaded.trigger({ alignmentKey: slotA });
  h.append(first.threadId!, 'turn/completed', { providerThreadId: 'session', status: 'completed' }, 'unrelated-turn');
  assert.equal((await reloaded.result(slotA))!.phase, 'submitting');
  await assert.rejects(reloaded.retire(slotA), /exact completed turn/);
  const output = JSON.stringify({ schema: 'rocky-alignment/v2', standing: 'The release is waiting for a choice about its scope.', standingEvidence: [{ source: 'bb:thread:thr_source#msg=42', quote: 'Which option?' }], needLeo: ['backlog:forward:stop-1'], decided: ['R-unsent'], worry: [], backlog: [{ id: 'forward:stop-1', kind: 'need-leo', summary: 'Choose the documented option', details: { question: 'Which option?', options: [{ id: 'A', label: 'Wait', consequence: 'No change' }, { id: 'B', label: 'Investigate', consequence: 'Read more evidence' }], pick: 'A', why: 'Evidence remains incomplete', deadline: '2026-10-24T14:00:00Z', default: 'Wait' }, evidence: [{ messageId: '@thread:thr_source#msg=42', quote: 'Which option?' }] }] });
  h.complete(first.threadId!, output);
  const result = await reloaded.result(slotA);
  assert.equal(result!.phase, 'completed');
  assert.equal(result!.requestId, 'request-1');
  assert.equal(result!.turnId, 'alignment-turn');
  assert.equal(result!.output, output);
  assert.equal(h.harness.sdk.callsTo('threads.send').length, 1);
});

test('retirement refuses active and queued work, preserves output and prevents reopening a slot', async t => {
  const h = fixture(); t.after(() => h.harness.dispose());
  const first = await h.routing.trigger({ alignmentKey: slotA });
  h.complete(first.threadId!);
  await h.routing.result(slotA);
  const thread = h.threads.get(first.threadId!)!;
  for (const change of [{ status: 'active' as const }, { queuedMessageCount: 1 }, { activeBackgroundAgentCount: 1 }]) {
    h.threads.set(thread.id, { ...thread, ...change });
    await assert.rejects(h.routing.retire(slotA), /active or queued/);
    assert.deepEqual(h.retired, []);
  }
  h.threads.set(thread.id, thread);
  assert.equal((await h.routing.retire(slotA)).phase, 'retired');
  const retained = await createAlignmentRouting(h.options).trigger({ alignmentKey: slotA });
  assert.equal(retained.phase, 'retired');
  assert.match(retained.output!, /Quiet/);
  assert.equal(h.opens.length, 1);
  assert.equal(h.harness.sdk.callsTo('threads.send').length, 1);
});

test('live alignment mapping, native identity and selected bot are revalidated before tool authority', async t => {
  const h = fixture(); t.after(() => h.harness.dispose());
  const first = await h.routing.trigger({ alignmentKey: slotA });
  assert.ok(await h.routing.findAuthorizedAlignment('host:assistant', first.threadId!));
  h.mappings.set(`host:assistant/${slotA}`, { threadId: first.threadId!, generation: 2 });
  await assert.rejects(h.routing.findAuthorizedAlignment('host:assistant', first.threadId!), /generation changed/);
  h.mappings.set(`host:assistant/${slotA}`, { threadId: first.threadId!, generation: 1 });
  h.setHost('foreign');
  await assert.rejects(h.routing.findAuthorizedAlignment('host:assistant', first.threadId!), /environment/);
  h.setHost('host');
  h.select(null);
  await assert.rejects(h.routing.findAuthorizedAlignment('host:assistant', first.threadId!), /ready selected/);
  assert.equal(h.harness.sdk.callsTo('threads.send').length, 1);
});

test('completed output is bounded and never inferred from another turn or idle notification', async t => {
  const h = fixture(); t.after(() => h.harness.dispose());
  const first = await h.routing.trigger({ alignmentKey: slotA });
  h.append(first.threadId!, 'item/completed', { providerThreadId: 'session', item: { id: 'foreign', type: 'agentMessage', text: 'not our result' } }, 'foreign');
  h.complete(first.threadId!, 'x'.repeat(48_001));
  const result = await h.routing.result(slotA);
  assert.equal(result!.phase, 'failed');
  assert.equal(result!.output, null);
});

test('HC alignment RPC client has no case or Bot Chat fallback', async t => {
  const { bb, harness } = createFakePluginHost({ pluginId: 'orchestrator', sdk: { plugins: { callRpc: async ({ method, outputSchema }) => outputSchema!.parse(method === 'retireAlignment' ? null : { threadId: 'alignment', generation: 1 }) } } });
  t.after(() => harness.dispose());
  const client = createHermesChatsClient({ bb, signal: new AbortController().signal });
  const input = { key: 'host:assistant', alignmentKey: slotA };
  assert.deepEqual(await client.openAlignment(input), { threadId: 'alignment', generation: 1 });
  assert.deepEqual(await client.findAlignment(input), { threadId: 'alignment', generation: 1 });
  assert.equal(await client.retireAlignment(input), null);
  assert.deepEqual(harness.sdk.callsTo('plugins.callRpc').map(args => z.object({ method: z.string() }).parse(args[0]).method), ['openAlignment', 'findAlignment', 'retireAlignment']);
});

test('interrupted HC creation resumes the same native slot without duplicating its initial turn', async t => {
  const h = fixture(); t.after(() => h.harness.dispose());
  const open = h.options.hermesChats.openAlignment;
  let interrupted = true;
  h.options.hermesChats.openAlignment = async input => {
    const target = await open(input);
    if (interrupted) { interrupted = false; throw new Error('Disconnected after HC persisted its native slot'); }
    return target;
  };
  await assert.rejects(h.routing.trigger({ alignmentKey: slotA }), /Disconnected/);
  assert.equal((await h.routing.find(slotA))!.phase, 'opening');
  assert.equal(h.harness.sdk.callsTo('threads.send').length, 0);
  const resumed = await createAlignmentRouting(h.options).trigger({ alignmentKey: slotA });
  assert.equal(resumed.phase, 'submitted');
  assert.equal(h.mappings.size, 1);
  assert.equal(h.harness.sdk.callsTo('threads.send').length, 1);
});

test('native thread reuse across slots or with a reserved Bot Chat/case is rejected before send', async t => {
  const h = fixture(); t.after(() => h.harness.dispose());
  const first = await h.routing.trigger({ alignmentKey: slotA });
  h.options.hermesChats.openAlignment = async () => ({ threadId: first.threadId!, generation: first.generation! });
  await assert.rejects(h.routing.trigger({ alignmentKey: slotB }), /reused another alignment/);
  assert.equal(h.harness.sdk.callsTo('threads.send').length, 1);
  const other = fixture(); t.after(() => other.harness.dispose());
  const reserved = createAlignmentRouting({ ...other.options, isReservedThread: () => true });
  await assert.rejects(reserved.trigger({ alignmentKey: slotA }), /cannot reuse Bot Chat/);
  assert.equal(other.harness.sdk.callsTo('threads.send').length, 0);
});
