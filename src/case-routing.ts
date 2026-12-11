import type { BbPluginApi } from '@get-bb/plugin-sdk';
import { z } from 'zod';
import type { HermesChatsCase, HermesChatsClient } from './hermes-chats-client.js';
import { hermesChatsPluginId } from './hermes-chats-client.js';
import { createKvWriter } from './kv-writer.js';
import type { ThreadEventRow } from './bot-contract.js';

export const CASE_IDLE_MS = 7 * 86_400_000;
export const CASE_CLOSE_TEXT = 'Close this case: write your case note.';
const prefix = 'case-routing/binding/';
const selectedSchema = z.object({ botKey: z.string().min(1), hostId: z.string().min(1), revision: z.number().int().nonnegative() });
const messageSchema = z.object({
  id: z.string(), botKey: z.string().min(1), hostId: z.string().min(1), sourceThreadId: z.string().min(1),
  projectId: z.string().min(1), title: z.string(), text: z.string().min(1), selectionRevision: z.number().int().nonnegative(), observedAt: z.number(),
  stopId: z.string().min(1), deliveryId: z.string().min(1),
});
const retainSchema = messageSchema.omit({ id: true, text: true, observedAt: true, stopId: true, deliveryId: true });
const closeSchema = z.object({
  reason: z.enum(['finished', 'archived', 'deleted', 'inactive', 'operator']), requestedAt: z.number(),
  status: z.enum(['pending', 'submitting', 'submitted', 'completed', 'failed']),
  selectionRevision: z.number().int().nonnegative().nullable(), baselineSeq: z.number().int().nonnegative().nullable(),
  requestId: z.string().nullable(), turnId: z.string().nullable(), submittedAt: z.number().nullable(),
  completedAt: z.number().nullable(), error: z.string().nullable(),
});
const bindingSchema = z.object({
  botKey: z.string().min(1), sourceThreadId: z.string().min(1), projectId: z.string().min(1), caseKey: z.string().min(1),
  threadId: z.string().min(1), generation: z.number().int().positive(), hostId: z.string().min(1), environmentId: z.string().min(1), threadProjectId: z.string().min(1),
  phase: z.enum(['open', 'closing', 'retired']), title: z.string(), createdAt: z.number(), lastObstacleAt: z.number(),
  firstMessageSentAt: z.number().nullable(), sourceFinishedAt: z.string().nullable(), retiredAt: z.number().nullable(),
  close: closeSchema.nullable(), pending: z.array(messageSchema),
  lastStop: z.object({ stopId: z.string().min(1), deliveryId: z.string().min(1), requestText: z.string(), baselineSeq: z.number().int().nonnegative() }).strict().nullable().optional(),
});
/** The latest generation per bot/source. Retired records are tombstones, not authorized conversations. */
export type CaseBinding = z.infer<typeof bindingSchema>;
export interface CaseRoutingInput {
  botKey: string; hostId: string; sourceThreadId: string; projectId: string; title: string; text: string; selectionRevision: number; stopId: string; deliveryId: string;
}
export interface CaseRouting {
  initialize(): Promise<void>;
  /** Resolves on native submission, not model completion. A closing case waits for its note and next generation. */
  send(input: CaseRoutingInput): Promise<HermesChatsCase>;
  /** Explicit operator adoption of an existing Hermes Chats case. Never opens a case or sends a verification message. */
  retain(input: Omit<CaseRoutingInput, 'text' | 'stopId' | 'deliveryId'>): Promise<HermesChatsCase>;
  /** Requests the normal asynchronous note-before-retirement flow; refresh completes retirement after its exact turn. */
  close(sourceThreadId: string): Promise<void>;
  findAuthorizedCase(botKey: string, threadId: string): Promise<CaseBinding | null>;
  bindings(): CaseBinding[];
  /** Reconciles public history without waiting for any model turn to finish. */
  refresh(): Promise<void>;
  sourceFinished(sourceThreadId: string, atISO: string): Promise<void>;
  dispose(): Promise<void>;
}
interface Options {
  bb: BbPluginApi;
  hermesChats: Pick<HermesChatsClient, 'openCase' | 'findCase' | 'retireCase'>;
  signal: AbortSignal;
  selection(): Promise<z.infer<typeof selectedSchema> | null>;
  /** Rechecks the exact current source stop immediately before sending a deferred obstacle. False cancels it durably. */
  canSend?(input: CaseRoutingInput): Promise<boolean>;
  onChange?(): void;
  now?(): number;
}
type Pending = z.infer<typeof messageSchema>;
type Close = z.infer<typeof closeSchema>;
const identity = (botKey: string, sourceThreadId: string) => `${prefix}${encodeURIComponent(botKey)}/${encodeURIComponent(sourceThreadId)}`;

/** Pure control discovery: only well-formed, canonical Headquarters records count; no case RPCs or routing startup. */
export async function readCaseControlThreadIds(bb: BbPluginApi): Promise<string[]> {
  const threadIds = new Set<string>();
  for (const key of await bb.storage.kv.list(prefix)) {
    const parsed = bindingSchema.safeParse(await bb.storage.kv.get(key));
    if (!parsed.success) continue;
    const binding = parsed.data;
    if (binding.phase !== 'retired' && key === identity(binding.botKey, binding.sourceThreadId) && binding.caseKey === `case:${binding.sourceThreadId}`) threadIds.add(binding.threadId);
  }
  return [...threadIds];
}

const reference = (binding: CaseBinding) => ({ key: binding.botKey, caseKey: binding.caseKey });
const sameCase = (a: HermesChatsCase | null, b: HermesChatsCase) => a?.threadId === b.threadId && a.generation === b.generation;
const errorText = (cause: unknown) => cause instanceof Error ? cause.message : String(cause);

/**
 * Own durable bindings are the authority; foreign plugin metadata is neither read nor trusted. Each case has its
 * own mutation queue. History correlation and retirement never hold that queue across a model turn, so a queued
 * close cannot mistake the previously active turn's idle event for its own completion. Failed/ambiguous closes
 * stay visibly closing and require operator attention; they are never guessed successful or silently resubmitted.
 */
export function createCaseRouting({ bb, signal, hermesChats, selection, canSend, onChange, now = Date.now }: Options): CaseRouting {
  const records = new Map<string, CaseBinding>();
  const mutations = new Map<string, Promise<unknown>>();
  const waiting = new Map<string, Set<{ resolve(value: HermesChatsCase): void; reject(cause: unknown): void }>>();
  const kv = createKvWriter(bb.storage.kv);
  let initialized: Promise<void> | null = null;
  let disposed = false;
  let timer: NodeJS.Timeout | undefined;
  function live() { signal.throwIfAborted(); if (disposed) throw new Error('Case routing is disposed.'); }
  function compatible() {
    if (typeof hermesChats.openCase !== 'function' || typeof hermesChats.findCase !== 'function' || typeof hermesChats.retireCase !== 'function') throw new Error('Hermes Chats case RPCs are unavailable. No Bot Chat fallback is allowed.');
  }
  function serial<T>(key: string, operation: () => Promise<T>): Promise<T> {
    const result = (mutations.get(key) ?? Promise.resolve()).catch(() => undefined).then(() => { live(); return operation(); });
    mutations.set(key, result);
    void result.finally(() => { if (mutations.get(key) === result) mutations.delete(key); }).catch(() => undefined);
    return result;
  }
  async function save(binding: CaseBinding) {
    live();
    await kv.set(identity(binding.botKey, binding.sourceThreadId), binding);
    records.set(identity(binding.botKey, binding.sourceThreadId), binding);
    if (!disposed) onChange?.();
  }
  function warn(cause: unknown) { if (!disposed && !signal.aborted) bb.log.warn(`Case routing deferred: ${errorText(cause)}`); }
  async function selected(botKey: string, hostId: string, revision?: number) {
    live();
    const current = await selection();
    live();
    return current && current.botKey === botKey && current.hostId === hostId && (revision === undefined || current.revision === revision) ? current : null;
  }
  async function requireSelection(input: Pick<CaseRoutingInput, 'botKey' | 'hostId' | 'selectionRevision'>) {
    if (!await selected(input.botKey, input.hostId, input.selectionRevision)) throw new Error('The selected Headquarters bot or selection revision changed before case delivery.');
  }
  async function validateThread(target: HermesChatsCase, hostId: string, binding?: CaseBinding) {
    if (!target || !target.threadId || !Number.isSafeInteger(target.generation) || target.generation < 1) throw new Error('Hermes Chats returned an invalid case generation.');
    const thread = await bb.sdk.threads.get({ threadId: target.threadId });
    live();
    if (!thread || thread.id !== target.threadId || thread.providerId !== 'hermes-bot' || thread.originPluginId !== hermesChatsPluginId || thread.archivedAt !== null || thread.deletedAt !== null || thread.parentThreadId !== null || !thread.environmentId) throw new Error('Hermes Chats case thread identity is invalid or no longer live.');
    const environment = await bb.sdk.environments.get({ environmentId: thread.environmentId });
    live();
    if (environment.hostId !== hostId || environment.projectId !== thread.projectId) throw new Error('Hermes Chats case runs outside the selected bot host.');
    if (binding && (binding.environmentId !== thread.environmentId || binding.threadProjectId !== thread.projectId)) throw new Error('Hermes Chats case execution identity changed.');
    return { environmentId: thread.environmentId, threadProjectId: thread.projectId };
  }
  async function validateBinding(binding: CaseBinding) {
    compatible();
    const found = await hermesChats.findCase(reference(binding));
    live();
    if (!sameCase(found, binding)) throw new Error('Hermes Chats case binding or generation changed outside Headquarters.');
    await validateThread(binding, binding.hostId, binding);
  }
  function waiterKey(key: string, id: string) { return `${key}/${id}`; }
  function settle(key: string, id: string, result: HermesChatsCase | Error) {
    const name = waiterKey(key, id);
    for (const waiter of waiting.get(name) ?? []) result instanceof Error ? waiter.reject(result) : waiter.resolve(result);
    waiting.delete(name);
  }
  async function history(binding: CaseBinding, baseline: number): Promise<ThreadEventRow[]> {
    const result: ThreadEventRow[] = [];
    let afterSeq = baseline;
    for (;;) {
      const page = await bb.sdk.threads.events.list({ threadId: binding.threadId, afterSeq: String(afterSeq), order: 'asc', limit: '100', signal,
        types: ['client/turn/requested', 'client/turn/rejected', 'turn/input/accepted', 'turn/completed'] });
      live();
      const fresh = page.filter(row => row.seq > afterSeq).sort((a, b) => a.seq - b.seq);
      result.push(...fresh);
      if (page.length < 100) return result;
      if (!fresh.length) throw new Error('Case history did not advance beyond its stored baseline.');
      afterSeq = fresh[fresh.length - 1]!.seq;
    }
  }
  async function reconcileClose(binding: CaseBinding): Promise<CaseBinding> {
    const close = binding.close!;
    if (close.baselineSeq === null || close.status === 'pending' || close.status === 'failed' || close.status === 'completed') return binding;
    const rows = await history(binding, close.baselineSeq);
    const requests = rows.filter(row => row.type === 'client/turn/requested' && row.data.input.length === 1 && row.data.input[0]?.type === 'text' && row.data.input[0].text === CASE_CLOSE_TEXT);
    if (requests.length > 1) {
      binding = { ...binding, close: { ...close, status: 'failed', error: 'Multiple close requests after the stored baseline; exact close turn is ambiguous.' } };
    } else {
      const request = requests[0];
      if (request?.type !== 'client/turn/requested') return binding;
      if (close.requestId && close.requestId !== request.data.requestId) throw new Error('The recorded case close request identity changed.');
      const accepted = rows.find(row => row.type === 'turn/input/accepted' && row.seq > request.seq && row.data.clientRequestId === request.data.requestId && row.scope.kind === 'turn');
      const acceptedTurnId = accepted?.scope.kind === 'turn' ? accepted.scope.turnId : null;
      const completion = accepted && acceptedTurnId ? rows.find(row => row.type === 'turn/completed' && row.seq > accepted.seq && row.scope.kind === 'turn' && row.scope.turnId === acceptedTurnId) : undefined;
      const rejection = rows.find(row => row.type === 'client/turn/rejected' && row.seq > request.seq && row.data.requestId === request.data.requestId);
      const next: Close = { ...close, requestId: request.data.requestId, turnId: acceptedTurnId };
      if (rejection?.type === 'client/turn/rejected') { next.status = 'failed'; next.error = rejection.data.message; }
      else if (completion?.type === 'turn/completed') {
        next.status = completion.data.status === 'completed' ? 'completed' : 'failed';
        next.completedAt = completion.createdAt;
        next.error = completion.data.status === 'completed' ? null : completion.data.error?.message ?? `Case close turn ${completion.data.status}.`;
      }
      binding = { ...binding, close: next };
    }
    await save(binding);
    return binding;
  }
  async function beginClose(binding: CaseBinding, reason: Close['reason'], at = now()) {
    if (binding.phase !== 'open') return binding;
    const next: CaseBinding = { ...binding, phase: 'closing', close: { reason, requestedAt: at, status: 'pending', selectionRevision: null, baselineSeq: null, requestId: null, turnId: null, submittedAt: null, completedAt: null, error: null } };
    await save(next);
    return next;
  }
  async function closeCase(binding: CaseBinding): Promise<CaseBinding> {
    if (!binding.close) throw new Error('Closing case has no durable close bookkeeping.');
    binding = await reconcileClose(binding);
    if (binding.close!.status === 'failed') throw new Error(binding.close!.error ?? 'Case close failed.');
    const current = await selected(binding.botKey, binding.hostId);
    if (!current) return binding;
    if (binding.close!.status === 'pending') {
      await validateBinding(binding);
      const latest = await bb.sdk.threads.events.list({ threadId: binding.threadId, order: 'desc', limit: '1', signal });
      live();
      if (!await selected(binding.botKey, binding.hostId, current.revision)) return binding;
      binding = { ...binding, close: { ...binding.close!, status: 'submitting', selectionRevision: current.revision, baselineSeq: latest[0]?.seq ?? 0, submittedAt: now() } };
      // Durable before send: restart scans this baseline and never blindly duplicates an uncertain submission.
      await save(binding);
      if (!await selected(binding.botKey, binding.hostId, current.revision)) {
        binding = { ...binding, close: { ...binding.close!, status: 'pending', baselineSeq: null, submittedAt: null } };
        await save(binding);
        return binding;
      }
      try {
        await bb.sdk.threads.send({ threadId: binding.threadId, input: [{ type: 'text', text: CASE_CLOSE_TEXT, mentions: [] }], mode: 'queue-if-active',
          pluginSubmission: { pluginId: bb.pluginId, data: { kind: 'case-close', selectionRevision: current.revision, caseKey: binding.caseKey, generation: binding.generation } } });
        live();
        binding = { ...binding, close: { ...binding.close!, status: 'submitted' } };
        await save(binding);
      } catch (cause) {
        binding = { ...binding, close: { ...binding.close!, status: 'failed', error: errorText(cause) } };
        await save(binding);
        throw cause;
      }
      binding = await reconcileClose(binding);
    }
    if (binding.close!.status !== 'completed') return binding;
    // Retirement itself is deferred when deselected, and never applied to another owner's newer generation.
    const found = await hermesChats.findCase(reference(binding));
    live();
    if (found && !sameCase(found, binding)) throw new Error('Refusing to retire a foreign case generation.');
    if (found) {
      await validateThread(binding, binding.hostId, binding);
      if (!await selected(binding.botKey, binding.hostId, current.revision)) return binding;
      await hermesChats.retireCase(reference(binding));
      live();
    }
    binding = { ...binding, phase: 'retired', retiredAt: now() };
    await save(binding);
    return binding;
  }
  async function openCase(message: Pending, previous?: CaseBinding): Promise<CaseBinding> {
    compatible();
    await requireSelection(message);
    if (previous && previous.hostId !== message.hostId) throw new Error('The case bot host changed.');
    const caseKey = `case:${message.sourceThreadId}`;
    const target = await hermesChats.openCase({ key: message.botKey, caseKey, title: message.title });
    live();
    if (previous && (target.generation !== previous.generation + 1 || target.threadId === previous.threadId)) throw new Error('Hermes Chats did not open the next case generation after retirement.');
    if ([...records.values()].some(binding => binding.threadId === target.threadId)) throw new Error('Hermes Chats reused a thread already bound to another case generation.');
    const execution = await validateThread(target, message.hostId);
    const found = await hermesChats.findCase({ key: message.botKey, caseKey });
    if (!sameCase(found, target)) throw new Error('Hermes Chats returned a case not bound to this bot/source.');
    await requireSelection(message);
    const binding: CaseBinding = { botKey: message.botKey, sourceThreadId: message.sourceThreadId, projectId: message.projectId, caseKey,
      ...target, ...execution, hostId: message.hostId, phase: 'open', title: message.title, createdAt: now(), lastObstacleAt: message.observedAt,
      firstMessageSentAt: null, sourceFinishedAt: null, retiredAt: null, close: null, pending: previous?.pending ?? [message], lastStop: null };
    await save(binding);
    return binding;
  }
  async function drive(key: string) {
    let binding = records.get(key);
    if (!binding) return;
    if (binding.phase === 'closing') binding = await closeCase(binding);
    while (binding.pending.length) {
      const message: Pending = binding.pending[0]!;
      if (!await selected(message.botKey, message.hostId, message.selectionRevision)) return;
      if (binding.phase === 'closing') return;
      if (binding.phase === 'retired') binding = await openCase(message, binding);
      if (binding.hostId !== message.hostId || binding.projectId !== message.projectId) throw new Error('Case source project or bot host changed.');
      await validateBinding(binding);
      await requireSelection(message);
      const preface: string = binding.generation > 1 && binding.firstMessageSentAt === null ? `Read your case note cases/${binding.sourceThreadId}.md first.\n\n` : '';
      const text: string = `${preface}sourceThreadId: ${message.sourceThreadId}\nprojectId: ${message.projectId}\n\n${message.text}`;
      if (canSend && !await canSend(message)) {
        live();
        binding = { ...binding, pending: binding.pending.slice(1) };
        await save(binding);
        settle(key, message.id, new Error('Case delivery canceled: the source stop or delivery is no longer current; no native message was sent.'));
        continue;
      }
      live();
      const baselineSeq: number = (await bb.sdk.threads.events.list({ threadId: binding.threadId, order: 'desc', limit: '1', signal }))[0]?.seq ?? 0;
      binding = { ...binding, lastStop: { stopId: message.stopId, deliveryId: message.deliveryId, requestText: text, baselineSeq } };
      await save(binding);
      await bb.sdk.threads.send({ threadId: binding.threadId, input: [{ type: 'text', text, mentions: [] }], mode: 'queue-if-active',
        pluginSubmission: { pluginId: bb.pluginId, data: { kind: 'changed-blocker', selectionRevision: message.selectionRevision, caseKey: binding.caseKey, generation: binding.generation } } });
      live();
      binding = { ...binding, pending: binding.pending.slice(1), firstMessageSentAt: binding.firstMessageSentAt ?? now(), lastObstacleAt: Math.max(binding.lastObstacleAt, message.observedAt) };
      await save(binding);
      settle(key, message.id, { threadId: binding.threadId, generation: binding.generation });
    }
  }
  async function refreshRecords() {
    await Promise.all([...records.keys()].map(key => serial(key, async () => {
      let binding = records.get(key)!;
      try {
        if (binding.phase === 'open') {
          const source = await bb.sdk.threads.get({ threadId: binding.sourceThreadId });
          live();
          if (source?.deletedAt !== null && source?.deletedAt !== undefined) binding = await beginClose(binding, 'deleted');
          else if (source?.archivedAt !== null && source?.archivedAt !== undefined) binding = await beginClose(binding, 'archived');
          else if (!binding.pending.length && now() - binding.lastObstacleAt >= CASE_IDLE_MS) binding = await beginClose(binding, 'inactive');
        }
        await drive(key);
        binding = records.get(key)!;
        for (const message of binding.pending) if (!await selected(message.botKey, message.hostId, message.selectionRevision)) settle(key, message.id, new Error('Case delivery deferred until its bot and revision are selected again.'));
      } catch (cause) {
        for (const message of records.get(key)?.pending ?? []) settle(key, message.id, new Error(errorText(cause)));
        warn(cause);
      }
    })));
  }
  function wake() { if (!disposed && !signal.aborted) return refreshRecords().catch(warn); }
  function observeSource(sourceThreadId: string, reason: 'archived' | 'deleted') {
    return Promise.all([...records.entries()].filter(([, binding]) => binding.sourceThreadId === sourceThreadId && binding.phase === 'open').map(([key]) => serial(key, async () => {
      await beginClose(records.get(key)!, reason);
      await drive(key);
    }).catch(warn)));
  }
  async function initialize() {
    live();
    initialized ??= (async () => {
      for (const key of await bb.storage.kv.list(prefix)) {
        const raw = await bb.storage.kv.get(key);
        live();
        const binding = bindingSchema.parse(raw);
        if (key !== identity(binding.botKey, binding.sourceThreadId) || binding.caseKey !== `case:${binding.sourceThreadId}`) throw new Error('Stored case routing identity is inconsistent.');
        records.set(key, binding); kv.remember(key, raw);
      }
      live();
      for (const event of ['thread.idle', 'thread.failed', 'experimental_thread.events'] as const) bb.events.on(event, () => wake());
      bb.events.on('thread.archived', async ({ thread }) => { if (!disposed && !signal.aborted) await observeSource(thread.id, 'archived'); });
      bb.events.on('thread.deleted', async ({ thread }) => { if (!disposed && !signal.aborted) await observeSource(thread.id, 'deleted'); });
      timer = setInterval(() => { void wake(); }, 30_000); timer.unref();
    })();
    await initialized;
    live();
  }
  async function dispose() {
    if (disposed) return;
    disposed = true;
    clearInterval(timer);
    signal.removeEventListener('abort', abort);
    for (const entries of waiting.values()) for (const waiter of entries) waiter.reject(new Error('Case routing disposed before delivery.'));
    waiting.clear();
    await Promise.allSettled([...mutations.values()]);
  }
  const abort = () => { void dispose(); };
  signal.addEventListener('abort', abort, { once: true });
  return {
    initialize,
    async retain(input) {
      await initialize();
      compatible();
      const request = retainSchema.parse(input);
      await requireSelection(request);
      const key = identity(request.botKey, request.sourceThreadId);
      return serial(key, async () => {
        await requireSelection(request);
        const previous = records.get(key);
        if (previous && (previous.hostId !== request.hostId || previous.projectId !== request.projectId)) throw new Error('Case source project or bot host changed.');
        const caseKey = `case:${request.sourceThreadId}`;
        const found = await hermesChats.findCase({ key: request.botKey, caseKey });
        live();
        if (!found) throw new Error('Hermes Chats has no existing case for this selected bot and source. Retain never creates one.');
        if (previous && previous.phase !== 'retired' && !sameCase(found, previous)) throw new Error('The active retained case binding or generation changed outside Headquarters.');
        if (previous?.phase === 'retired' && (found.generation <= previous.generation || found.threadId === previous.threadId)) throw new Error('Hermes Chats did not return a newer case generation after retirement.');
        if ([...records.entries()].some(([otherKey, binding]) => otherKey !== key && binding.threadId === found.threadId)) throw new Error('Hermes Chats reused a thread already bound to another case.');
        const execution = await validateThread(found, request.hostId, previous?.phase !== 'retired' ? previous : undefined);
        await requireSelection(request);
        if (previous && previous.phase !== 'retired') return { threadId: previous.threadId, generation: previous.generation };
        const binding: CaseBinding = { botKey: request.botKey, sourceThreadId: request.sourceThreadId, projectId: request.projectId, caseKey,
          ...found, ...execution, hostId: request.hostId, phase: 'open', title: request.title, createdAt: now(), lastObstacleAt: now(),
          firstMessageSentAt: null, sourceFinishedAt: null, retiredAt: null, close: null, pending: [], lastStop: null };
        await save(binding);
        await requireSelection(request);
        return { threadId: binding.threadId, generation: binding.generation };
      });
    },
    async close(sourceThreadId) {
      await initialize();
      const current = await selection();
      live();
      if (!current) throw new Error('Select the case bot in Headquarters before requesting its close.');
      const key = identity(current.botKey, sourceThreadId);
      await serial(key, async () => {
        if (!await selected(current.botKey, current.hostId, current.revision)) throw new Error('The selected Headquarters bot or selection revision changed before case close.');
        const binding = records.get(key);
        if (!binding || binding.hostId !== current.hostId) throw new Error('No retained case belongs to this source and selected bot host.');
        if (binding.phase === 'retired') return;
        await validateBinding(binding);
        if (!await selected(current.botKey, current.hostId, current.revision)) throw new Error('The selected Headquarters bot or selection revision changed before case close.');
        await beginClose(binding, 'operator');
        await drive(key);
      });
    },
    async send(input) {
      await initialize();
      compatible();
      const message: Pending = messageSchema.parse({ ...input, id: input.deliveryId, observedAt: now() });
      await requireSelection(message);
      const key = identity(message.botKey, message.sourceThreadId);
      let resolve!: (value: HermesChatsCase) => void;
      let reject!: (cause: unknown) => void;
      const delivered = new Promise<HermesChatsCase>((yes, no) => { resolve = yes; reject = no; });
      // Attach before any asynchronous mutation can reject, including native sends and disposal.
      void delivered.catch(() => undefined);
      const name = waiterKey(key, message.id);
      const waiters = waiting.get(name) ?? new Set(); waiters.add({ resolve, reject }); waiting.set(name, waiters);
      try {
        await serial(key, async () => {
          await requireSelection(message);
          let binding = records.get(key);
          if (binding) {
            if (binding.hostId !== message.hostId || binding.projectId !== message.projectId) throw new Error('Case source project or bot host changed.');
            const pending = binding.pending.filter(item => item.id !== message.id);
            binding = { ...binding, pending: [...pending, message], lastObstacleAt: now(), sourceFinishedAt: null };
            await save(binding);
          } else binding = await openCase(message);
          await drive(key);
          if (!await selected(message.botKey, message.hostId, message.selectionRevision)) throw new Error('Case delivery deferred because Headquarters selection changed.');
        });
      } catch (cause) { settle(key, message.id, new Error(errorText(cause))); }
      return delivered;
    },
    async findAuthorizedCase(botKey, threadId) {
      await initialize();
      const binding = [...records.values()].find(item => item.botKey === botKey && item.threadId === threadId && item.phase !== 'retired');
      if (!binding) return null;
      try {
        const current = await selected(binding.botKey, binding.hostId);
        if (!current) return null;
        await validateBinding(binding);
        if (!await selected(binding.botKey, binding.hostId, current.revision) || records.get(identity(binding.botKey, binding.sourceThreadId)) !== binding) return null;
        return structuredClone(binding);
      } catch { return null; }
    },
    bindings: () => [...records.values()].map(binding => structuredClone(binding)),
    async refresh() { await initialize(); await refreshRecords(); },
    async sourceFinished(sourceThreadId, atISO) {
      await initialize();
      if (!Number.isFinite(Date.parse(atISO))) throw new Error('Source finish time must be a valid ISO timestamp.');
      await Promise.all([...records.entries()].filter(([, binding]) => binding.sourceThreadId === sourceThreadId && binding.phase === 'open').map(([key]) => serial(key, async () => {
        let binding = records.get(key)!;
        if (Date.parse(atISO) < binding.lastObstacleAt) return;
        binding = { ...binding, sourceFinishedAt: atISO }; await save(binding);
        await beginClose(binding, 'finished', Date.parse(atISO));
        await drive(key);
      })));
    },
    dispose,
  };
}
