import type { BbPluginApi, MessageDispatchHookContext, MessageDispatchHookDecision } from '@get-bb/plugin-sdk';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { envelopeSchema, executionScopeSchema, gateResponseSchema, inboundBridgeOpSchema, leoEventSchema, policySchema, replySchema, replyMetadataSchema, sendPageSchema, type CofounderPolicy, type CofounderReply, type ExecutionScope } from './cofounder-contract.js';
import type { ConversationRuntime } from './conversation-runtime.js';
import { botKeySchema, type BotSelection } from './conversation-contract.js';
import type { CaseBinding, CaseRouting } from './case-routing.js';
import type { BlockerRoutingService } from './blocker-routing.js';
import { hostContract } from './host-contract.js';
import type { ThreadEventRow } from './bot-contract.js';
import { screenCofounderText } from './cofounder-screen.js';
const root = 'cofounder/v1/';
const footer = "If this conflicts with anything the operator told you directly, stop and say so; the operator's instruction wins.";
const submissionSchema = z.object({ kind: z.literal('cofounder-reply'), nonce: z.uuid() }).strict();
const journalSchema = replyMetadataSchema.extend({ sequence: z.number().int().positive(), caseKey: z.string().min(1), generation: z.number().int().positive(), sourceThreadId: z.string().min(1), stopId: z.string().nullable(), sourceBaselineSeq: z.number().int().nonnegative(), exactText: z.string().max(32000), policyRevision: z.number().int().positive(), policyDate: policySchema.shape.policyDate, recordedAt: z.number().int().nonnegative(), sentAt: z.number().int().nonnegative().nullable(), result: z.enum(['reserved', 'success', 'uncertain']), bbMessageId: z.string().nullable(), requestId: z.string().nullable(), error: z.string().max(2000).nullable(), eventId: z.uuid().nullable() }).strict();
type Journal = z.infer<typeof journalSchema>;
const receiptSchema = z.object({ event: leoEventSchema, threadId: z.string().min(1), status: z.enum(['submitting', 'delivered', 'uncertain']), error: z.string().max(2000).nullable() }).strict();
type Receipt = z.infer<typeof receiptSchema>;
export interface CofounderReplyDenied {
  result: 'denied';
  code: 'COFOUNDER_OUTBOUND_DENIED';
  reason: string;
  decisionId: string;
  needsLeo: true;
}
export interface CofounderRuntime {
  initialize(): Promise<void>;
  reply(threadId: string, input: unknown, callSignal?: AbortSignal): Promise<Journal | CofounderReplyDenied>;
  bridge(input: unknown): Promise<unknown>;
  admitDispatch(context: MessageDispatchHookContext): Promise<MessageDispatchHookDecision | null>;
  drain(): Promise<void>;
}
type SelectedBot = BotSelection & { revision: number };
type CofounderOptions = { bb: BbPluginApi; bots: Pick<ConversationRuntime, 'state' | 'forCaller' | 'caseTurn' | 'revision'>; cases: Pick<CaseRouting, 'bindings'>; blockers: Pick<BlockerRoutingService, 'currentStop' | 'validateCurrentStop' | 'validateReplySource'>; configuredBotKey(): string | null; signal: AbortSignal; now?: () => number };
export function createCofounder({ bb, bots, cases, blockers, configuredBotKey, signal, now = Date.now }: CofounderOptions): CofounderRuntime {
  const host = bb.hosts.experimental_client({ contract: hostContract });
  let mutations: Promise<unknown> = Promise.resolve();
  let auditOwner: string | null = null;
  let unownedAudit = false;
  let policy: CofounderPolicy | null = null;
  let ready = false;
  let journal: Journal[] = [];
  const receipts = new Map<string, Receipt>();
  let initialized: Promise<void> | null = null;
  let permit: { nonce: string; sourceThreadId: string; text: string; expiresAt: number; used: boolean; validate(): Promise<void> } | null = null;
  function serial<T>(operation: () => Promise<T>): Promise<T> {
    const result = mutations.catch(() => undefined).then(() => { signal.throwIfAborted(); return operation(); });
    mutations = result;
    return result;
  }
  async function initialize() {
    initialized ??= (async () => {
      const owner = await bb.storage.kv.get(root + 'owner');
      if (owner != null) auditOwner = botKeySchema.parse(owner);
      const saved = await bb.storage.kv.get(root + 'policy');
      if (saved != null) policy = policySchema.parse(saved);
      const keys = (await bb.storage.kv.list(root + 'journal/')).sort();
      journal = await Promise.all(keys.map(async (key, index) => {
        const row = journalSchema.parse(await bb.storage.kv.get(key));
        if (row.sequence !== index + 1 || key !== root + 'journal/' + String(row.sequence).padStart(12, '0')) throw new Error('Immutable send journal sequence is inconsistent.');
        return row;
      }));
      for (const key of await bb.storage.kv.list(root + 'event/')) {
        const receipt = receiptSchema.parse(await bb.storage.kv.get(key));
        if (key !== root + 'event/' + receipt.event.eventId) throw new Error('Operator event identity is inconsistent.');
        receipts.set(receipt.event.eventId, receipt);
      }
      // A setting or selection is not evidence of who owns older audit data.
      // Keep reading historical reservations for the native dispatch replay guard.
      unownedAudit = auditOwner === null && (policy !== null || journal.length > 0 || receipts.size > 0);
      // Never restore a cached allow after reload. Every execution still requires its own authenticated fresh gate.
      ready = false;
    })();
    await initialized;
  }
  function configured() {
    const botKey = configuredBotKey();
    if (botKey === null) throw new Error('Cofounder bridge is not configured.');
    if (unownedAudit) throw new Error('Historical cofounder audit has no verified owner.');
    if (auditOwner !== null && auditOwner !== botKey) throw new Error('Cofounder audit belongs to a different bot.');
    return botKey;
  }
  function assertCurrent(selection: SelectedBot) {
    signal.throwIfAborted();
    if (configured() !== selection.botKey || bots.revision() !== selection.revision) throw new Error('Cofounder bot selection or configuration changed.');
  }
  async function selected(): Promise<SelectedBot> {
    const botKey = configured();
    const state = await bots.state();
    if (!state.valid || state.selected?.kind !== 'bot' || state.selected.botKey !== botKey) throw new Error('Select the configured, ready Hermes Chats bot before cofounder operations.');
    const selection = { ...state.selected, revision: state.revision };
    assertCurrent(selection);
    return selection;
  }
  async function resolveHome(selection: SelectedBot) {
    const resolved = await host.call('resolveProfile', { profile: selection.profile }, { hostId: selection.hostId, signal });
    if (resolved.name !== selection.profile) throw new Error('Cofounder profile identity changed.');
    return resolved.homePath;
  }
  async function claimAudit(selection: SelectedBot) {
    assertCurrent(selection);
    if (auditOwner === null) {
      await bb.storage.kv.set(root + 'owner', selection.botKey);
      auditOwner = selection.botKey;
      assertCurrent(selection);
    }
  }
  async function authenticate(envelope: z.infer<typeof envelopeSchema>, expectedOp: z.infer<typeof inboundBridgeOpSchema>) {
    const selection = await selected();
    if (selection.botKey !== envelope.botKey) throw new Error('Bridge bot binding changed');
    const homePath = await resolveHome(selection);
    assertCurrent(selection);
    const verified = await host.call('cofounderVerify', { profile: selection.profile, homePath, botKey: selection.botKey, expectedOp, envelope }, { hostId: selection.hostId, signal, timeoutMs: 10_000 });
    assertCurrent(selection);
    if (JSON.stringify(verified) !== JSON.stringify(envelope)) throw new Error('Bridge verification changed envelope');
    return selection;
  }
  async function gate(selection: SelectedBot, scope: ExecutionScope) {
    if (!policy) throw new Error('No authenticated cofounder policy has been published.');
    const homePath = await resolveHome(selection);
    assertCurrent(selection);
    const envelope = await host.call('cofounderGate', { profile: selection.profile, homePath, botKey: selection.botKey, policyRevision: policy.revision, scope }, { hostId: selection.hostId, signal, timeoutMs: 8000 });
    assertCurrent(selection);
    if (envelope.op !== 'gate.response' || envelope.botKey !== selection.botKey) throw new Error('Cofounder gate identity mismatch.');
    const response = gateResponseSchema.parse(envelope.body);
    if (JSON.stringify(response.scope) !== JSON.stringify(scope)) throw new Error('Fresh execution scope differs from the reply.');
    const current = response.policy;
    if (JSON.stringify(current) !== JSON.stringify(policy)) { ready = false; throw new Error('Fresh cofounder policy differs from Headquarters policy.'); }
    ready = true;
    if (current.stopped) throw new Error('Cofounder replies are stopped.');
    const date = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Rome', year: 'numeric', month: '2-digit', day: '2-digit' }).format(now());
    if (date !== current.policyDate) throw new Error('Cofounder policy belongs to another Rome date.');
    return { policy: current, scope: response.scope, expiresAt: Math.min(envelope.expiresAt, now() + 5000) };
  }
  async function binding(threadId: string): Promise<CaseBinding> {
    await bots.forCaller(threadId); // Revalidates live HC identity and current selection.
    const turn = bots.caseTurn(threadId);
    const found = cases.bindings().find(value => value.threadId === threadId && value.phase === 'open');
    if (!turn || !found || found.caseKey !== turn.caseKey || found.generation !== turn.generation || found.sourceThreadId !== turn.sourceThreadId) throw new Error('Reply authority requires a current retained case, never alignment or Bot Chat.');
    return found;
  }
  async function append(record: Omit<Journal, 'sequence'>) {
    const row: Journal = { ...record, sequence: journal.length + 1 };
    const key = root + 'journal/' + String(row.sequence).padStart(12, '0');
    if (await bb.storage.kv.get(key) != null) throw new Error('Immutable send journal collision');
    await bb.storage.kv.set(key, row);
    journal.push(row);
    return row;
  }
  async function noPending(sourceThreadId: string) {
    const thread = await bb.sdk.threads.get({ threadId: sourceThreadId });
    if (!await blockers.validateReplySource(sourceThreadId)) throw new Error('Source is a control/manager lineage thread or is no longer eligible for replies.');
    if (thread.archivedAt !== null || thread.deletedAt !== null || thread.queuedMessageCount > 0 || (await bb.sdk.threads.interactions.list({ threadId: sourceThreadId })).length) throw new Error('Source is closed, queued or has a native interaction. Cofounder replies never answer native forms, including user_question, as text.');
    return thread;
  }
  function relayReceipt(input: CofounderReply, retained: CaseBinding) {
    if (!('eventId' in input)) return undefined;
    const receipt = receipts.get(input.eventId);
    return receipt?.status === 'delivered' && receipt.threadId === retained.threadId
      && receipt.event.caseKey === retained.caseKey && receipt.event.generation === retained.generation
      && receipt.event.kind === (input.class === 'undo' ? 'undo' : 'leo-answer')
      && !journal.some(row => row.result === 'reserved' && row.eventId === input.eventId) ? receipt : undefined;
  }
  async function acceptedCaseStop(retained: CaseBinding) {
    if (!retained.lastStop) return false;
    const rows = await bb.sdk.threads.events.list({ threadId: retained.threadId, afterSeq: String(retained.lastStop.baselineSeq), order: 'desc', limit: '100', signal, types: ['client/turn/requested', 'turn/input/accepted', 'turn/started', 'turn/completed'] });
    const roots = rows.filter(row => row.type === 'turn/started' && row.scope.kind === 'turn' && !row.data.parentToolCallId).sort((a, b) => b.seq - a.seq);
    const rootTurn = roots[0]?.scope;
    if (!rootTurn || rootTurn.kind !== 'turn' || rows.some(row => row.type === 'turn/completed' && row.scope.kind === 'turn' && row.scope.turnId === rootTurn.turnId)) return false;
    const requests = rows.filter(row => row.type === 'client/turn/requested' && row.data.input.length === 1 && row.data.input[0]?.type === 'text' && row.data.input[0].text === retained.lastStop!.requestText);
    if (requests.length !== 1 || requests[0]?.type !== 'client/turn/requested') return false;
    const requestId = requests[0].data.requestId;
    return rows.some(row => row.type === 'turn/input/accepted' && row.data.clientRequestId === requestId && row.scope.kind === 'turn' && row.scope.turnId === rootTurn.turnId);
  }
  async function reply(threadId: string, raw: unknown, callSignal?: AbortSignal) {
    return serial(async () => {
      callSignal?.throwIfAborted();
      await initialize();
      const selection = await selected();
      const input = replySchema.parse(raw);
      const retained = await binding(threadId);
      assertCurrent(selection);
      if (retained.botKey !== selection.botKey) throw new Error('Cofounder case belongs to a different bot.');
      if (journal.some(row => row.decisionId === input.decisionId)) throw new Error('Decision already reserved; uncertain sends are never replayed.');
      const screeningText = 'message' in input ? `${input.message}\n${input.basis.map(item => item.ref).join('\n')}` : input.context;
      const denied = screeningText === undefined ? null : screenCofounderText(screeningText);
      if (denied) return { result: 'denied' as const, ...denied, decisionId: input.decisionId, needsLeo: true as const };
      const requestedScope = executionScopeSchema.parse({ sourceThreadId: retained.sourceThreadId, caseKey: retained.caseKey, generation: retained.generation, decisionId: input.decisionId, class: input.class });
      const { policy: current, scope: authorizedScope, expiresAt } = await gate(selection, requestedScope);
      if (!ready || !current.enabledClasses.includes(input.class)) throw new Error('Reply class is disabled.');
      const judgment = input.class === 'answer-from-sources' || input.class === 'unstick';
      const stop = await blockers.currentStop(retained.sourceThreadId);
      if (judgment && (!retained.lastStop || !stop || stop.stopId !== retained.lastStop.stopId || stop.deliveryId !== retained.lastStop.deliveryId)) throw new Error('Case is not bound to the current exact source stop.');
      if (judgment && journal.some(row => row.result === 'reserved' && row.sourceThreadId === retained.sourceThreadId && row.stopId === stop!.stopId)) throw new Error('This source stop already has a cofounder reply reservation.');
      if (judgment && journal.filter(row => row.result === 'reserved' && row.policyDate === current.policyDate
        && (row.class === 'answer-from-sources' || row.class === 'unstick')).length >= current.judgmentDailyCap) throw new Error('Daily judgment reply cap reached.');
      const receipt = judgment ? null : relayReceipt(input, retained);
      if (!judgment && !receipt) throw new Error('Relay requires an unused authenticated operator event bound to this case and kind.');
      if (!judgment && journal.filter(row => row.result === 'reserved' && row.recordedAt > now() - 60_000 && (row.class === 'relay-leo-answer' || row.class === 'undo')).length >= 10) throw new Error('Operator relay rate limit reached.');
      if (input.class === 'undo' && !journal.some(row => row.result === 'success' && row.decisionId === receipt!.event.itemId && row.sourceThreadId === retained.sourceThreadId)) throw new Error('Undo must reference the authenticated prior successful decision.');
      await noPending(retained.sourceThreadId);
      const basis = 'message' in input ? input.basis : [{ kind: 'leo-message' as const, ref: receipt!.event.telegramMessageId }];
      const body = 'message' in input ? input.message : receipt!.event.text;
      const context = 'context' in input && input.context !== undefined ? `\n\nCOFOUNDER CONTEXT (not the operator's text): ${input.context}` : '';
      const text = `COFOUNDER · decision ${input.decisionId} · ${input.class} · basis ${basis.map(b => `${b.kind}:${b.ref}`).join(', ')}\n\n${body}${context}\n\n${footer}`;
      const validate = async () => {
        assertCurrent(selection);
        callSignal?.throwIfAborted();
        if (now() > expiresAt) throw new Error('Fresh gate expired before native send.');
        const live = await binding(threadId);
        const liveScope = executionScopeSchema.parse({ sourceThreadId: live.sourceThreadId, caseKey: live.caseKey, generation: live.generation, decisionId: input.decisionId, class: input.class });
        if (JSON.stringify(liveScope) !== JSON.stringify(authorizedScope)) throw new Error('Authenticated execution scope changed before native send.');
        if (live.botKey !== selection.botKey || live.generation !== retained.generation || live.caseKey !== retained.caseKey || live.lastStop?.stopId !== retained.lastStop?.stopId || bots.revision() !== selection.revision) throw new Error('Case/selection changed during send.');
        await noPending(retained.sourceThreadId);
        if (judgment && !await blockers.validateCurrentStop(stop!)) throw new Error('Source stop changed during send.');
        if (judgment && !await acceptedCaseStop(live)) throw new Error('The current executing case turn has not accepted this exact obstacle.');
        assertCurrent(selection);
        if (now() > expiresAt) throw new Error('Fresh gate expired before native send.');
      };
      await validate();
      const baseline = (await bb.sdk.threads.events.list({ threadId: retained.sourceThreadId, order: 'desc', limit: '1' }))[0]?.seq ?? 0;
      await validate();
      const reservation = await append({ decisionId: input.decisionId, caseKey: retained.caseKey, generation: retained.generation, sourceThreadId: retained.sourceThreadId, stopId: stop?.stopId ?? null, sourceBaselineSeq: baseline, class: input.class, basis, exactText: text, policyRevision: current.revision, policyDate: current.policyDate, recordedAt: now(), sentAt: null, result: 'reserved', bbMessageId: null, requestId: null, error: null, eventId: receipt?.event.eventId ?? null });
      const nonce = randomUUID();
      permit = { nonce, sourceThreadId: retained.sourceThreadId, text, expiresAt: now() + 5000, used: false, validate };
      let result: Journal['result'] = 'uncertain', error: string | null = null, bbMessageId: string | null = null, requestId: string | null = null;
      let sentAt: number | null = null;
      try {
        const thread = await noPending(retained.sourceThreadId);
        const sent = await bb.sdk.threads.send({ threadId: retained.sourceThreadId, input: [{ type: 'text', text, mentions: [] }], mode: thread.status === 'active' ? 'steer' : 'start', pluginSubmission: { pluginId: bb.pluginId, data: { kind: 'cofounder-reply', nonce } } });
        if (sent.delivery === 'queued') {
          await bb.sdk.threads.queuedMessages.delete({ threadId: retained.sourceThreadId, queuedMessageId: sent.queuedMessage.id });
          throw new Error('Unexpected queued reply canceled; never replay.');
        }
        const rows: ThreadEventRow[] = [];
        let afterSeq = baseline;
        for (let attempt = 0; attempt < 6; attempt++) {
          const page = await bb.sdk.threads.events.list({ threadId: retained.sourceThreadId, afterSeq: String(afterSeq), order: 'asc', limit: '100', types: ['client/turn/requested', 'client/turn/rejected', 'turn/input/accepted'] });
          rows.push(...page);
          const requests = rows.filter(row => row.type === 'client/turn/requested' && row.data.input.length === 1 && row.data.input[0]?.type === 'text' && row.data.input[0].text === text);
          if (requests.length > 1) throw new Error('Native message receipt is ambiguous.');
          const request = requests[0];
          if (request?.type === 'client/turn/requested') {
            requestId = request.data.requestId; bbMessageId = `${retained.sourceThreadId}:${request.seq}`;
            if (rows.some(row => row.type === 'client/turn/rejected' && row.data.requestId === requestId)) throw new Error('Native input was rejected.');
            const accepted = rows.find(row => row.type === 'turn/input/accepted' && row.data.clientRequestId === requestId);
            if (accepted) { result = 'success'; sentAt = accepted.createdAt; break; }
          }
          if (attempt === 5) break;
          afterSeq = Math.max(afterSeq, ...page.map(row => row.seq));
          await bb.sdk.threads.events.wait({ threadId: retained.sourceThreadId, afterSeq: String(afterSeq), type: 'turn/input/accepted', waitMs: '1000', signal });
        }
        if (result !== 'success') throw new Error('Native input acceptance is unconfirmed after the bounded receipt wait.');
      } catch (cause) { error = (cause instanceof Error ? cause.message : String(cause)).slice(0, 2000); }
      finally { permit = null; }
      const outcome = await append({ ...reservation, recordedAt: now(), sentAt, result, bbMessageId, requestId, error });
      if (result !== 'success') throw new Error(`Reply uncertain; no retry: ${error}`);
      return outcome;
    });
  }
  async function bridge(raw: unknown) {
    return serial(async () => {
      await initialize();
      const envelope = envelopeSchema.parse(raw);
      const operation = inboundBridgeOpSchema.parse(envelope.op);
      const selection = await authenticate(envelope, operation);
      if (operation === 'policy.publish') {
        const next = policySchema.parse(envelope.body);
        if (policy && (next.revision < policy.revision || next.revision === policy.revision && JSON.stringify(next) !== JSON.stringify(policy))) throw new Error('Policy revision replay/conflict');
        await claimAudit(selection);
        assertCurrent(selection);
        await bb.storage.kv.set(root + 'policy', next); policy = next; ready = false;
        assertCurrent(selection);
        return { revision: next.revision, stopped: next.stopped };
      }
      if (operation === 'sends.read') {
        const page = sendPageSchema.parse(envelope.body);
        await claimAudit(selection);
        const decisions = new Set(journal.slice(page.offset, page.offset + page.limit).map(row => row.decisionId));
        for (const decisionId of decisions) {
          assertCurrent(selection);
          const latest = journal.findLast(row => row.decisionId === decisionId)!;
          if (latest.result === 'success') continue;
          let rows: ThreadEventRow[];
          try {
            rows = await bb.sdk.threads.events.list({ threadId: latest.sourceThreadId, afterSeq: String(latest.sourceBaselineSeq), order: 'asc', limit: '100', signal, types: ['client/turn/requested', 'client/turn/rejected', 'turn/input/accepted'] });
          } catch (cause) {
            // Source deletion cannot erase the immutable audit; it also cannot prove a successful send.
            if (cause && typeof cause === 'object' && 'status' in cause && cause.status === 404 && 'code' in cause && cause.code === 'thread_not_found') continue;
            throw cause;
          }
          const requests = rows.filter(row => row.type === 'client/turn/requested' && row.data.input.length === 1 && row.data.input[0]?.type === 'text' && row.data.input[0].text === latest.exactText);
          const request = requests.length === 1 ? requests[0] : undefined;
          if (request?.type !== 'client/turn/requested' || latest.requestId && latest.requestId !== request.data.requestId) continue;
          if (rows.some(row => row.type === 'client/turn/rejected' && row.data.requestId === request.data.requestId)) continue;
          const accepted = rows.find(row => row.type === 'turn/input/accepted' && row.data.clientRequestId === request.data.requestId);
          if (accepted) {
            assertCurrent(selection);
            await append({ ...latest, result: 'success', recordedAt: now(), sentAt: accepted.createdAt, requestId: request.data.requestId, bbMessageId: `${latest.sourceThreadId}:${request.seq}`, error: null });
          }
        }
        assertCurrent(selection);
        const records: Journal[] = [];
        let bytes = 0;
        for (const row of journal.slice(page.offset, page.offset + page.limit)) {
          const size = Buffer.byteLength(JSON.stringify(row));
          if (bytes + size > 480_000) break;
          records.push(row); bytes += size;
        }
        return { records, offset: page.offset, hasMore: page.offset + records.length < journal.length };
      }
      const event = leoEventSchema.parse(envelope.body);
      assertCurrent(selection);
      const existing = receipts.get(event.eventId);
      if (existing) { if (JSON.stringify(existing.event) !== JSON.stringify(event)) throw new Error('Immutable operator event conflict'); return existing; }
      const retained = cases.bindings().find(row => row.botKey === selection.botKey && row.caseKey === event.caseKey && row.generation === event.generation && row.phase === 'open');
      if (!retained) throw new Error('Operator event case/generation is no longer current.');
      await binding(retained.threadId);
      await claimAudit(selection);
      assertCurrent(selection);
      const receipt: Receipt = { event, threadId: retained.threadId, status: 'submitting', error: null };
      const key = root + 'event/' + event.eventId;
      await bb.storage.kv.set(key, receipt); receipts.set(event.eventId, receipt);
      try {
        assertCurrent(selection);
        const sent = await bb.sdk.threads.send({ threadId: retained.threadId, input: [{ type: 'text', text: `Authenticated operator ${event.kind === 'undo' ? 'undo' : 'answer'}. Receipt ${event.eventId}; item ${event.itemId}; telegramMessageId ${event.telegramMessageId}. Relay using class ${event.kind === 'undo' ? 'undo' : 'relay-leo-answer'} and eventId ${event.eventId}; do not supply message, basis or undo target. The tool retrieves the operator's verbatim body, Telegram basis and prior decision from this authenticated record. Only optional context is model-authored, a separate single screened line; never widen the operator's text.\n\n${event.text}`, mentions: [] }], mode: 'steer-if-active', pluginSubmission: { pluginId: bb.pluginId, data: { kind: 'cofounder-leo-event', selectionRevision: selection.revision, caseKey: retained.caseKey, generation: retained.generation, eventId: event.eventId } } });
        if (sent.delivery === 'queued') { await bb.sdk.threads.queuedMessages.delete({ threadId: retained.threadId, queuedMessageId: sent.queuedMessage.id }); throw new Error('Queued trusted operator turn canceled; receipt remains uncertain.'); }
        receipt.status = 'delivered';
      } catch (cause) { receipt.status = 'uncertain'; receipt.error = cause instanceof Error ? cause.message : String(cause); }
      await bb.storage.kv.set(key, receipt);
      assertCurrent(selection);
      return receipt;
    });
  }
  async function admitDispatch(context: MessageDispatchHookContext): Promise<MessageDispatchHookDecision | null> {
    await initialize();
    const data = submissionSchema.safeParse(context.experimental_submission?.data);
    const recordedInput = journal.some(row => row.result === 'reserved' && row.sourceThreadId === context.thread.id && (context.input.text.includes(row.exactText) || context.input.blocks.some(block => block.type === 'text' && block.text.includes(row.exactText)) || context.queuedMessages.some(message => message.content.some(block => block.type === 'text' && block.text.includes(row.exactText)))));
    if (!data.success) return recordedInput ? { action: 'reject', message: 'Journaled cofounder input cannot be replayed without its live single-use reservation.' } : null;
    const current = permit;
    if (context.experimental_submission?.pluginId !== bb.pluginId || !current || current.used || current.nonce !== data.data.nonce || current.sourceThreadId !== context.thread.id || current.expiresAt < now() || context.origin !== 'plugin' || context.queuedMessages.length || context.input.blocks.length !== 1 || context.input.blocks[0]?.type !== 'text' || context.input.blocks[0].text !== current.text) return { action: 'reject', message: 'No live cofounder send reservation.' };
    current.used = true;
    try { await current.validate(); return { action: 'proceed' }; } catch (cause) { return { action: 'reject', message: cause instanceof Error ? cause.message : String(cause) }; }
  }
  return { initialize, reply, bridge, admitDispatch, drain: () => mutations.then(() => undefined) };
}
