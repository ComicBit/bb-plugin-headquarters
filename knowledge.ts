import type { BbPluginApi } from '@get-bb/plugin-sdk';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { BotProfile, BotRuntime } from './bot-contract.js';
import { workingAgreementPath } from './bot-onboarding.js';
import { createGitHubService, canonicalItemId, mappingSources, parseIssueId, sourceVersion, type GitHubTransport } from './github.js';
import { mappingSchema, checkoutSchema, projectCheckouts, curatedSchema, planSchema, operatorReceiptSchema, proposalStateSchema, proposalResultSchema, mappingProposalSchema, planProposalSchema, workItemSchema, sourceMetadataSchema, changeIndexSchema, blockerSignalSchema, type ProjectMapping, type ProjectFailure, type ProjectResponse, type SourceObservation, type WorkItem, type WorkAssignment, type Proposal, type PlanInput, type CuratedContribution, type OperatorConfirmation, type OperatorReceipt, type BlockerSignal, type EvidenceRequest, type WorkDelta, type ChangeIndex, type KnowledgeService } from './knowledge-contract.js';
import type { ConfirmationRow } from './confirmation-contract.js';

/** What the operator reads in the native confirmation form; the exact proposal stays folded beneath it. */
export interface ConfirmationSummary { title: string; intro: string; rows: ConfirmationRow[] }
export function mappingConfirmation(mapping: ProjectMapping, projectName: string): ConfirmationSummary {
  const rows: ConfirmationRow[] = mapping.scopes.map(scope => scope.kind === 'repository'
    ? { label: 'Repository', value: [scope.repository, scope.milestone === null ? null : `milestone #${scope.milestone}`, scope.labels.length ? `labels ${scope.labels.join(', ')}` : null].filter(Boolean).join(' · ') }
    : { label: 'GitHub Project', value: scope.projectId });
  if (!rows.length) rows.push({ label: 'Repository', value: 'None' });
  for (const [label, items] of [['Always include', mapping.include], ['Always exclude', mapping.exclude], ['Shared with other projects', mapping.shared]] as const) {
    if (items.length) rows.push({ label, value: items.join('\n') });
  }
  return { title: `Connect ${projectName} to GitHub`, intro: 'Headquarters will follow commits, pull requests and milestones from these GitHub sources for this project. Nothing on GitHub changes, and no agents start.', rows };
}
export function planConfirmation(plan: PlanInput, projectName: string): ConfirmationSummary {
  return { title: `Publish "${plan.title}" to GitHub`, intro: `Approving publishes these issue changes to GitHub for ${projectName}. It never starts project agents.`,
    rows: plan.changes.map(change => change.kind === 'create'
      ? { label: `New issue in ${change.repository}`, value: change.fields.title }
      : { label: `Edit ${change.itemId.replace(/^https:\/\/github\.com\//, '')}`, value: `Changes ${Object.keys(change.fields).join(', ')}` }) };
}

export function mappingContains(mapping: ProjectMapping, item: WorkItem): boolean {
  const ids = [canonicalItemId(item.id), ...item.projectItems.map(entry => `github-project:${entry.projectId}:${entry.itemId}`)];
  if (mapping.exclude.some(value => ids.includes(canonicalItemId(value)))) return false;
  if (mapping.include.some(value => ids.includes(canonicalItemId(value)))) return true;
  return mapping.scopes.some(scope => scope.kind === 'project'
    ? item.projectIds.includes(scope.projectId)
    : item.repository === scope.repository && (scope.milestone === null || item.milestone === scope.milestone) && scope.labels.every(label => item.labels.includes(label)));
}
export function assignWork(mappings: ProjectMapping[], items: WorkItem[]): WorkAssignment[] {
  return items.map(item => {
    const matched = mappings.filter(mapping => mappingContains(mapping, item));
    const ids = [canonicalItemId(item.id), ...item.projectItems.map(entry => `github-project:${entry.projectId}:${entry.itemId}`)];
    const shared = matched.length > 1 && matched.every(mapping => mapping.shared.some(id => ids.includes(canonicalItemId(id))));
    return { item, version: issueVersion(item), projectIds: matched.map(mapping => mapping.projectId).sort(), resolution: matched.length === 1 ? 'assigned' : shared ? 'shared' : 'unresolved' };
  });
}
export function issueVersion(item: WorkItem): string {
  return sourceVersion({ ...item, projectIds: [], projectItems: [] });
}
interface ActiveMapping { mapping: unknown; receipt: OperatorReceipt; digest: string; callerThreadId: string }
interface ProposalAuthority { digest: string; botId: string; projectId: string; callerThreadId: string; kind: 'mapping' | 'plan'; state: Proposal<unknown>['state']; approval: OperatorReceipt | null; results: Proposal<unknown>['results'] }
const activeMappingSchema: z.ZodType<ActiveMapping> = z.object({
  mapping: z.unknown(), receipt: operatorReceiptSchema, digest: z.string().min(1), callerThreadId: z.string().min(1),
}).strict();
// Legacy receipts cover checkoutPaths too. Validate and verify that exact payload before projecting GitHub knowledge.
const legacyMappingSchema = mappingSchema.extend({ checkoutPaths: z.array(z.string().min(1)).max(100) }).strict();
const signedMappingSchema = z.union([mappingSchema, legacyMappingSchema]);
const legacyMappingProposalSchema = mappingProposalSchema.extend({ content: legacyMappingSchema });
const listedMappingProposalSchema = z.union([mappingProposalSchema, legacyMappingProposalSchema]);
function projectMapping(mapping: z.infer<typeof signedMappingSchema>): ProjectMapping {
  if ('checkoutPaths' in mapping) {
    const { checkoutPaths: _checkoutPaths, ...knowledge } = mapping;
    return knowledge;
  }
  return mapping;
}
const proposalAuthoritySchema: z.ZodType<ProposalAuthority> = z.object({
  digest: z.string().min(1), botId: z.string().min(1), projectId: z.string().min(1),
  callerThreadId: z.string().min(1), kind: z.enum(['mapping', 'plan']),
  state: proposalStateSchema, approval: operatorReceiptSchema.nullable(), results: z.array(proposalResultSchema).max(100),
}).strict();
const pendingConfirmationPrefix = 'knowledge/confirmation/';
const confirmationProfileSchema = z.object({
  id: z.string().min(1), name: z.string(), threadId: z.string().min(1), hostId: z.string().min(1),
  homePath: z.string().min(1), providerId: z.string().min(1),
  kind: z.enum(['native', 'hermes-profile', 'hermes-bot']).optional(),
  selectionRevision: z.number().int().nonnegative().optional(),
}).strict();
/** Operation intent precedes native UI. Lifetime interruption retains it; terminal outcomes and changed authority never reopen. */
const pendingConfirmationSchema = z.object({
  proposalId: z.string().uuid(), kind: z.enum(['mapping', 'plan']), digest: z.string().min(1),
  proposalDigest: z.string().min(1), botId: z.string().min(1), callerThreadId: z.string().min(1),
  threadId: z.string().min(1), profile: confirmationProfileSchema, createdAt: z.string().datetime(),
  state: z.enum(['pending', 'accepted', 'completed', 'cancelled', 'blocked', 'uncertain']),
  receipt: operatorReceiptSchema.nullable(), error: z.string().nullable(),
}).strict();
type PendingConfirmation = z.infer<typeof pendingConfirmationSchema>;
export interface KnowledgeServiceOptions {
  confirmation: OperatorConfirmation;
  github?: GitHubTransport;
  /** The plugin lifetime, distinct from an individual tool's explicit cancellation. */
  signal?: AbortSignal;
  /** Called once before each retained native request reopens, under its unchanged selection authority; not called for accepted receipts. */
  onConfirmationReopened?(input: { botId: string; threadId: string; proposalId: string; kind: 'mapping' | 'plan' }): Promise<void>;
}
class OperatorNotConfirmedError extends Error {
  constructor() { super('Operator did not confirm this exact proposal'); }
}
export const evidenceSchema = z.object({ projectId: z.string().min(1), threadId: z.string().min(1), reason: z.string().min(1).max(2000), afterSeq: z.number().int().nonnegative().optional(), beforeSeq: z.number().int().positive().optional(), limit: z.number().int().min(1).max(100).default(30), eventSeq: z.number().int().positive().optional(), excerptOffset: z.number().int().nonnegative().optional() }).strict();
export const memorySchema = z.object({ projectId: z.string().min(1), text: z.string().min(1).max(48000), evidence: z.array(z.string().min(1)).min(1).max(100) }).strict();
const memoryMetadataSchema = memorySchema.extend({ reviewedAt: z.string(), callerThreadId: z.string() });
const storedMemorySchema = z.union([
  memoryMetadataSchema.extend({ checkouts: z.array(checkoutSchema) }).strict(),
  memoryMetadataSchema.extend({ checkoutPaths: z.array(z.string()) }).strict(),
]);
const storedCuratedSchema = curatedSchema.extend({ reviewedAt: z.string(), callerThreadId: z.string() });
const blockerHistoryPrefix = 'knowledge/blocker-history/';
/** Cleared blockers' bookkeeping is kept this long. */
export const BLOCKER_HISTORY_RETENTION_MS = 7 * 86_400_000;
/** Maps in input order with at most `limit` operations in flight. */
async function mapConcurrent<T, R>(items: readonly T[], operation: (item: T) => Promise<R>, limit = 8): Promise<R[]> {
  const result: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) { const index = next++; result[index] = await operation(items[index]); }
  }));
  return result;
}
export function createKnowledgeService(bb: BbPluginApi, bots: BotRuntime, options: KnowledgeServiceOptions): KnowledgeService {
  const github = createGitHubService(options.github);
  const locks = new Map<string, Promise<unknown>>();
  let historyPrunedAt = -Infinity;
  const activeConfirmations = new Set<string>();
  async function exclusive<T>(botId: string, operation: () => Promise<T>): Promise<T> {
    const previous = locks.get(botId) ?? Promise.resolve();
    const pending = previous.catch(() => undefined).then(operation);
    locks.set(botId, pending);
    try { return await pending; } finally { if (locks.get(botId) === pending) locks.delete(botId); }
  }
  function projectPath(projectId: string): string { return `orchestrator/projects/${encodeURIComponent(projectId)}`; }
  function mappingPath(projectId: string): string { return `${projectPath(projectId)}/mapping.json`; }
  function authorityKey(id: string): string { return `knowledge/proposal/${id}`; }
  async function project(projectId: string) {
    const projects = await bb.sdk.projects.list({ includePersonal: true });
    const selected = projects.find(value => value.id === projectId);
    if (!selected) throw new Error('Unknown BB project');
    return selected;
  }
  async function activeMappings(bot: BotProfile) {
    const projects = await bb.sdk.projects.list({ includePersonal: true });
    return verifyMappings(bot, projects, await bots.readFiles(bot, projects.map(row => mappingPath(row.id))));
  }
  /** `texts[i]` belongs to `projects[i]`; malformed or unconfirmed files pause only that project. */
  async function verifyMappings(bot: BotProfile, projects: ProjectResponse[], texts: Array<string | null>) {
    const outcomes = await Promise.allSettled(projects.map(async (row, index) => {
      const text = texts[index];
      if (!text) return null;
      const saved = activeMappingSchema.parse(JSON.parse(text));
      const signedMapping = signedMappingSchema.parse(saved.mapping);
      if (signedMapping.projectId !== row.id || sourceVersion(saved.mapping) !== saved.digest || !await mappingConfirmed(bot, row.id, saved)) throw new Error(`Unconfirmed or changed project mapping: ${row.id}`);
      return projectMapping(signedMapping);
    }));
    const mappings: ProjectMapping[] = [];
    const projectFailures: ProjectFailure[] = [];
    for (const [index, outcome] of outcomes.entries()) {
      if (outcome.status === 'rejected') projectFailures.push({ projectId: projects[index].id, reason: String(outcome.reason) });
      else if (outcome.value) mappings.push(outcome.value);
    }
    // A changed bot/profile scope is operation-wide, not a project-local mapping failure.
    const result = { mappings, projectFailures };
    return bots.withAuthority ? bots.withAuthority(bot, async () => result, 'read') : result;
  }
  /**
   * A thread assistant's mapping must have been confirmed in that same thread. A Hermes Chats bot keeps its profile id
   * across Bot Chat rebinds, so its mapping may carry an earlier Bot Chat's receipt: the operator's receipt proves the
   * approval in that chat, and the published proposal authority proves the proposal was this bot's.
   */
  async function mappingConfirmed(bot: BotProfile, projectId: string, saved: ActiveMapping): Promise<boolean> {
    if (bot.kind !== 'hermes-bot') return saved.callerThreadId === bot.threadId && options.confirmation.verify(saved.receipt, { threadId: bot.threadId, digest: saved.digest, proposalId: saved.receipt.proposalId });
    if (!z.string().uuid().safeParse(saved.receipt.proposalId).success) return false;
    const raw = await bb.storage.kv.get(authorityKey(saved.receipt.proposalId));
    const authority = raw == null ? null : proposalAuthoritySchema.safeParse(raw).data;
    return authority?.botId === bot.id && authority.kind === 'mapping' && authority.projectId === projectId && authority.state === 'published' && authority.approval?.id === saved.receipt.id
      && options.confirmation.verify(saved.receipt, { threadId: saved.callerThreadId, digest: saved.digest, proposalId: saved.receipt.proposalId });
  }
  /** Failed source observations remain current failures until that source successfully refreshes. */
  function refreshFailures(mappings: ProjectMapping[], sources: SourceObservation[]): ProjectFailure[] {
    const failures = new Map(sources.filter(source => !source.complete).map(source => [source.source, source.error ?? 'Source coverage is incomplete']));
    return mappings.flatMap(mapping => {
      const reasons = mappingSources(mapping).flatMap(source => failures.has(source) ? [`${source}: ${failures.get(source)}`] : []);
      return reasons.length ? [{ projectId: mapping.projectId, reason: `GitHub refresh failed: ${reasons.join('; ')}` }] : [];
    });
  }
  function requireHealthyProject(projectId: string, failures: ProjectFailure[]): void {
    const failure = failures.find(value => value.projectId === projectId);
    if (failure) throw new Error(`Project ${projectId} is paused: ${failure.reason}`);
  }
  async function saveProposalAuthority(bot: BotProfile, id: string, authority: ProposalAuthority): Promise<void> {
    const commit = () => bb.storage.kv.set(authorityKey(id), authority);
    if (bots.withAuthority) await bots.withAuthority(bot, commit);
    else await commit();
  }
  async function saveProposal<T>(bot: BotProfile, callerThreadId: string, kind: 'mapping' | 'plan', projectId: string, content: T, baseMappingDigest: string | null): Promise<Proposal<T>> {
    const proposal: Proposal<T> = { id: randomUUID(), botId: bot.id, projectId, callerThreadId, createdAt: new Date().toISOString(), digest: sourceVersion(content), baseMappingDigest, content, state: 'draft', results: [], approval: null };
    await bots.writeFile(bot, `${projectPath(projectId)}/proposals/${proposal.id}.json`, JSON.stringify(proposal));
    await saveProposalAuthority(bot, proposal.id, { digest: sourceVersion(proposal), botId: bot.id, projectId, callerThreadId, kind, state: 'draft', approval: null, results: [] });
    return proposal;
  }
  function loadProposal(bot: BotProfile, callerThreadId: string, id: string, kind: 'mapping', receipt?: OperatorReceipt | null): Promise<{ proposal: Proposal<ProjectMapping>; authority: ProposalAuthority }>;
  function loadProposal(bot: BotProfile, callerThreadId: string, id: string, kind: 'plan', receipt?: OperatorReceipt | null): Promise<{ proposal: Proposal<PlanInput>; authority: ProposalAuthority }>;
  async function loadProposal(bot: BotProfile, callerThreadId: string, id: string, kind: 'mapping' | 'plan', receipt?: OperatorReceipt | null) {
    z.string().uuid().parse(id);
    const savedAuthority = await bb.storage.kv.get(authorityKey(id));
    const authority = savedAuthority == null ? null : proposalAuthoritySchema.parse(savedAuthority);
    // A bot's draft may come from an earlier Bot Chat of the same bot; thread assistants keep their own thread's drafts.
    const sameCaller = (recorded: string) => bot.kind === 'hermes-bot' || recorded === callerThreadId;
    if (!authority || authority.botId !== bot.id || !sameCaller(authority.callerThreadId) || authority.kind !== kind) throw new Error('Foreign or unknown proposal');
    const accepted = authority.state === 'approved' && receipt && authority.approval && sourceVersion(authority.approval) === sourceVersion(receipt)
      && await options.confirmation.verify(receipt, { threadId: bot.threadId, digest: receipt.digest, proposalId: id });
    if (authority.state !== 'draft' && !accepted) throw new Error(`Proposal is ${authority.state}; do not retry uncertain writes`);
    if ((!accepted && authority.approval !== null) || authority.results.length !== 0) throw new Error('Draft proposal authority contains prior approval or writes');
    const [raw] = await bots.readFiles(bot, [`${projectPath(authority.projectId)}/proposals/${id}.json`]);
    if (!raw) throw new Error('Proposal is missing');
    const saved: unknown = JSON.parse(raw);
    if (sourceVersion(saved) !== authority.digest) throw new Error('Proposal changed; draft and confirm a new proposal');
    const proposal = kind === 'mapping' ? mappingProposalSchema.parse(saved) : planProposalSchema.parse(saved);
    if (proposal.id !== id || proposal.botId !== bot.id || proposal.projectId !== authority.projectId || proposal.content.projectId !== proposal.projectId || !sameCaller(proposal.callerThreadId) || sourceVersion(proposal.content) !== proposal.digest) throw new Error('Proposal changed; draft and confirm a new proposal');
    return { proposal, authority };
  }
  async function confirm<T>(bot: BotProfile, proposal: Proposal<T>, summary: ConfirmationSummary, operation: PendingConfirmation, signal?: AbortSignal, recovering = false): Promise<OperatorReceipt> {
    const receipt = operation.receipt ?? await options.confirmation.confirm({
      threadId: bot.threadId, proposalId: proposal.id, digest: proposal.digest, ...summary,
      details: JSON.stringify({ proposalId: proposal.id, content: proposal.content, baseMappingDigest: proposal.baseMappingDigest }, null, 2),
      signal, lifetimeSignal: options.signal,
      onReopen: recovering ? () => notifyReopened(bot, operation, signal) : undefined,
    });
    if (!receipt || receipt.threadId !== bot.threadId || receipt.proposalId !== proposal.id || receipt.digest !== proposal.digest || !await options.confirmation.verify(receipt, { threadId: bot.threadId, digest: proposal.digest, proposalId: proposal.id })) throw new OperatorNotConfirmedError();
    operation.state = 'accepted'; operation.receipt = receipt;
    await saveConfirmation(bot, operation);
    signal?.throwIfAborted();
    return receipt;
  }
  async function saveConfirmation(bot: BotProfile, operation: PendingConfirmation): Promise<void> {
    const commit = () => bb.storage.kv.set(`${pendingConfirmationPrefix}${operation.proposalId}`, operation);
    if (bots.withAuthority) await bots.withAuthority(bot, commit);
    else await commit();
  }
  function assertConfirmation(operation: PendingConfirmation, bot: BotProfile, callerThreadId: string, kind: 'mapping' | 'plan'): void {
    if (operation.botId !== bot.id || operation.threadId !== bot.threadId || operation.callerThreadId !== callerThreadId || operation.kind !== kind || sourceVersion(operation.profile) !== sourceVersion(confirmationProfileSchema.parse(bot))) throw new Error('Pending confirmation belongs to a revoked Headquarters selection or caller');
    if (operation.state !== 'pending' && operation.state !== 'accepted') throw new Error(`Proposal is ${operation.state === 'completed' ? 'published' : operation.state}; do not retry this confirmation: ${operation.error ?? 'do not reopen'}`);
  }
  async function notifyReopened(bot: BotProfile, operation: PendingConfirmation, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    assertConfirmation(operation, await bots.forCaller(operation.callerThreadId), operation.callerThreadId, operation.kind);
    const notify = async () => { signal?.throwIfAborted(); await options.onConfirmationReopened?.({ botId: bot.id, threadId: bot.threadId, proposalId: operation.proposalId, kind: operation.kind }); };
    if (bots.withAuthority) await bots.withAuthority(bot, notify);
    else await notify();
  }
  async function withConfirmation<T>(callerThreadId: string, id: string, kind: 'mapping' | 'plan', call: { signal?: AbortSignal }, publish: (bot: BotProfile, operation: PendingConfirmation | null, signal: AbortSignal | undefined) => Promise<T>): Promise<T> {
    if (activeConfirmations.has(id)) throw new Error('This exact proposal already has a confirmation operation');
    activeConfirmations.add(id);
    const signals = [options.signal, call.signal].filter((signal): signal is AbortSignal => !!signal);
    const signal = signals.length ? AbortSignal.any(signals) : undefined;
    try {
      signal?.throwIfAborted();
      const bot = await bots.forCaller(callerThreadId);
      return await exclusive(bot.id, async () => {
        const saved = await bb.storage.kv.get(`${pendingConfirmationPrefix}${id}`);
        const operation = saved == null ? null : pendingConfirmationSchema.parse(saved);
        if (operation) assertConfirmation(operation, bot, callerThreadId, kind);
        return publish(bot, operation, signal);
      });
    } catch (error) {
      if (!options.signal?.aborted) {
        const saved = pendingConfirmationSchema.safeParse(await bb.storage.kv.get(`${pendingConfirmationPrefix}${id}`));
        if (saved.success && (saved.data.state === 'pending' || saved.data.state === 'accepted')) {
          const operation = saved.data;
          const authority = proposalAuthoritySchema.safeParse(await bb.storage.kv.get(authorityKey(id)));
          operation.state = authority.success && (authority.data.state === 'publishing' || authority.data.state === 'uncertain') ? 'uncertain'
            : signal?.aborted || error instanceof OperatorNotConfirmedError ? 'cancelled' : 'blocked';
          operation.error = String(error);
          // Revocation must remain explicit even when bot-home authority no longer permits writes.
          await bb.storage.kv.set(`${pendingConfirmationPrefix}${id}`, operation);
        }
      }
      throw error;
    } finally { activeConfirmations.delete(id); }
  }
  async function beginConfirmation(bot: BotProfile, callerThreadId: string, kind: 'mapping' | 'plan', proposal: Proposal<unknown>, authority: ProposalAuthority, existing: PendingConfirmation | null): Promise<PendingConfirmation> {
    if (existing) {
      if (existing.proposalDigest !== authority.digest || existing.digest !== proposal.digest) throw new Error('Pending confirmation proposal digest changed');
      return existing;
    }
    const operation: PendingConfirmation = { proposalId: proposal.id, kind, digest: proposal.digest, proposalDigest: authority.digest, botId: bot.id, callerThreadId, threadId: bot.threadId, profile: confirmationProfileSchema.parse(bot), createdAt: new Date().toISOString(), state: 'pending', receipt: null, error: null };
    await saveConfirmation(bot, operation);
    return operation;
  }
  async function proposeMapping(callerThreadId: string, input: unknown) {
    const bot = await bots.forCaller(callerThreadId); const mapping = mappingSchema.parse(input);
    return exclusive(bot.id, async () => {
      await project(mapping.projectId);
      const { mappings, projectFailures } = await activeMappings(bot);
      requireHealthyProject(mapping.projectId, projectFailures);
      const current = mappings.find(value => value.projectId === mapping.projectId);
      return saveProposal(bot, callerThreadId, 'mapping', mapping.projectId, mapping, current ? sourceVersion(current) : null);
    });
  }
  async function validateMapping(bot: BotProfile, proposal: Proposal<ProjectMapping>, receipt?: OperatorReceipt | null): Promise<boolean> {
    if (receipt && await options.confirmation.verify(receipt, { threadId: bot.threadId, digest: proposal.digest, proposalId: proposal.id })) {
      const [raw] = await bots.readFiles(bot, [mappingPath(proposal.projectId)]);
      const saved = raw ? activeMappingSchema.safeParse(JSON.parse(raw)) : null;
      if (saved?.success && saved.data.callerThreadId === receipt.threadId && saved.data.digest === proposal.digest && sourceVersion(saved.data.mapping) === proposal.digest && sourceVersion(saved.data.receipt) === sourceVersion(receipt)) return true;
    }
    const { mappings, projectFailures } = await activeMappings(bot);
    requireHealthyProject(proposal.projectId, projectFailures);
    const current = mappings.find(value => value.projectId === proposal.projectId);
    if ((current ? sourceVersion(current) : null) !== proposal.baseMappingDigest) throw new Error('Mapping proposal is stale');
    return false;
  }
  async function confirmMapping(callerThreadId: string, id: string, call: { signal?: AbortSignal } = {}, recovering = false) {
    return withConfirmation(callerThreadId, id, 'mapping', call, async (bot, existing, signal) => {
      const { proposal, authority } = await loadProposal(bot, callerThreadId, id, 'mapping', existing?.receipt);
      const mapping = mappingSchema.parse(proposal.content);
      await validateMapping(bot, proposal, existing?.receipt);
      const operation = await beginConfirmation(bot, callerThreadId, 'mapping', proposal, authority, existing);
      const receipt = await confirm(bot, proposal, mappingConfirmation(mapping, (await project(mapping.projectId)).name), operation, signal, recovering || existing !== null);
      await loadProposal(bot, callerThreadId, id, 'mapping', receipt);
      const alreadyWritten = await validateMapping(bot, proposal, receipt);
      signal?.throwIfAborted();
      if (!alreadyWritten) await bots.writeFile(bot, mappingPath(proposal.projectId), JSON.stringify({ mapping, digest: proposal.digest, receipt, callerThreadId: receipt.threadId } satisfies ActiveMapping));
      authority.state = 'published'; authority.approval = receipt; await saveProposalAuthority(bot, id, authority);
      operation.state = 'completed'; await saveConfirmation(bot, operation);
      return { ...proposal, state: 'published' as const, approval: receipt };
    });
  }
  async function observations(botId: string): Promise<SourceObservation[]> {
    const keys = await bb.storage.kv.list(`knowledge/source/${botId}/`);
    const result = await mapConcurrent(keys, async key => {
      const saved = await bb.storage.kv.get(key);
      if (saved == null) return null;
      const metadata = sourceMetadataSchema.parse(saved);
      const chunks = await mapConcurrent(Array.from({ length: metadata.chunks }, (_, index) => index), async index => {
        const raw = await bb.storage.kv.get(`knowledge/items/${metadata.generation}/${index}`);
        const chunk = raw == null ? null : z.array(workItemSchema).parse(raw);
        if (!chunk) throw new Error(`Source projection changed during read or is unavailable: ${metadata.source}`);
        return chunk;
      });
      return { source: metadata.source, attemptedAt: metadata.attemptedAt, succeededAt: metadata.succeededAt, error: metadata.error, complete: metadata.complete, version: metadata.version, items: chunks.flat() } satisfies SourceObservation;
    });
    return result.filter(value => value !== null);
  }
  async function sync(botId: string) {
    const bot = await bots.get(botId);
    return exclusive(bot.id, async () => {
      const { mappings, projectFailures } = await activeMappings(bot);
      const fresh = await github.synchronize(mappings);
      const previous = await observations(bot.id);
      const deltas: WorkDelta[] = [];
      for (const observation of fresh) {
        if (!observation.complete) continue;
        const oldItems = new Map((previous.find(value => value.source === observation.source)?.items ?? []).map(item => [item.id, item]));
        const newItems = new Map(observation.items.map(item => [item.id, item]));
        for (const itemId of new Set([...oldItems.keys(), ...newItems.keys()])) {
          const before = oldItems.get(itemId); const after = newItems.get(itemId);
          const beforeVersion = before ? sourceVersion(before) : null; const afterVersion = after ? sourceVersion(after) : null;
          if (beforeVersion === afterVersion) continue;
          const beforeFields = new Map(Object.entries(before ?? {}));
          const changedFields = before && after ? Object.entries(after).filter(([key, value]) => sourceVersion({ value: beforeFields.get(key) }) !== sourceVersion({ value })).map(([key]) => key) : ['membership'];
          deltas.push({ source: observation.source, itemId, beforeVersion, afterVersion, changedFields, observedAt: observation.succeededAt ?? observation.attemptedAt, url: after?.url ?? before?.url ?? null });
        }
      }
      for (const observation of fresh) {
        const key = `knowledge/source/${bot.id}/${encodeURIComponent(observation.source)}`;
        const saved = await bb.storage.kv.get(key);
        const old = saved == null ? null : sourceMetadataSchema.parse(saved);
        const { items: _items, ...metadata } = observation;
        let next: z.infer<typeof sourceMetadataSchema>;
        if (!observation.complete && old) next = { ...old, attemptedAt: observation.attemptedAt, error: observation.error, complete: false };
        // Unchanged items keep their stored chunks; only the attempt metadata moves.
        else if (old && sourceVersion(observation.items) === sourceVersion(previous.find(value => value.source === observation.source)?.items ?? null)) next = { ...metadata, generation: old.generation, chunks: old.chunks };
        else {
          const generation = randomUUID(); let chunks = 0; let batch: WorkItem[] = []; let bytes = 2;
          for (const item of observation.items) {
            const size = Buffer.byteLength(JSON.stringify(item));
            if (size > 240000) throw new Error(`Source item exceeds storage limit: ${item.id}`);
            if (bytes + size > 240000) { await bb.storage.kv.set(`knowledge/items/${generation}/${chunks++}`, batch); batch = []; bytes = 2; }
            batch.push(item); bytes += size + 1;
          }
          if (batch.length) await bb.storage.kv.set(`knowledge/items/${generation}/${chunks++}`, batch);
          next = { ...metadata, generation, chunks };
        }
        if (!old || sourceVersion(old) !== sourceVersion(next)) await bb.storage.kv.set(key, next);
        if (old && old.generation !== next.generation) for (let index = 0; index < old.chunks; index++) await bb.storage.kv.delete(`knowledge/items/${old.generation}/${index}`);
      }
      const allowed = new Set(fresh.map(value => value.source));
      // An invalid mapping cannot authoritatively withdraw its previously observed sources.
      for (const old of previous) if (!allowed.has(old.source) && !projectFailures.length) {
        const key = `knowledge/source/${bot.id}/${encodeURIComponent(old.source)}`;
        const saved = await bb.storage.kv.get(key);
        const meta = saved == null ? null : sourceMetadataSchema.parse(saved);
        await bb.storage.kv.delete(key);
        if (meta) for (let index = 0; index < meta.chunks; index++) await bb.storage.kv.delete(`knowledge/items/${meta.generation}/${index}`);
      }
      if (deltas.length) {
        const oldIndex = changeIndexSchema.parse(await bb.storage.kv.get(`knowledge/changes/${bot.id}`) ?? { entries: [], omitted: 0 });
        const entries = [...oldIndex.entries, ...deltas];
        await bb.storage.kv.set(`knowledge/changes/${bot.id}`, { entries: entries.slice(-500), omitted: oldIndex.omitted + Math.max(0, entries.length - 500) } satisfies ChangeIndex);
      }
      return snapshot(botId);
    });
  }
  async function listThreads() {
    const threads = await bb.sdk.threads.list({ archived: false, includeHidden: true, limit: 100, offset: 0 });
    if (threads.length === 100) for (let offset = 100; ; offset += 100) {
      const page = await bb.sdk.threads.list({ archived: false, includeHidden: true, limit: 100, offset });
      threads.push(...page); if (page.length < 100) break;
    }
    return threads;
  }
  async function blockerSignals() {
    const saved = await mapConcurrent(await bb.storage.kv.list('knowledge/blocker/'), key => bb.storage.kv.get(key));
    return saved.filter(blocker => blocker != null).map(blocker => blockerSignalSchema.parse(blocker));
  }
  const curatedKinds = ['briefing', 'attention', 'joint-plan'] as const;
  // Per-project files read by a snapshot, in this order: mapping, curated kinds, memory.
  function projectFiles(projectId: string): string[] {
    return [mappingPath(projectId), ...curatedKinds.map(kind => `${projectPath(projectId)}/curated/${kind}.json`), `${projectPath(projectId)}/memory.json`];
  }
  async function snapshot(botId: string, originatingProfile?: BotProfile, projectId?: string) {
    // Retain the caller's operation authority across inventory/source awaits.
    if (originatingProfile && originatingProfile.id !== botId) throw new Error('Snapshot profile does not match the requested bot.');
    const [bot, allProjects, allThreads, allProposals, allBlockers] = await Promise.all([originatingProfile ?? bots.get(botId), bb.sdk.projects.list({ includePersonal: true }), listThreads(), proposalAuthorities(botId), blockerSignals()]);
    const projects = projectId === undefined ? allProjects : allProjects.filter(row => row.id === projectId);
    if (projectId !== undefined && !projects.length) throw new Error('Unknown BB project');
    const threads = projectId === undefined ? allThreads : allThreads.filter(row => row.projectId === projectId);
    const proposalEntries = projectId === undefined ? allProposals : allProposals.filter(entry => entry.authority.projectId === projectId);
    const blockers = projectId === undefined ? allBlockers : allBlockers.filter(row => row.projectId === projectId);
    const paths = projects.flatMap(row => projectFiles(row.id));
    const [texts, sources, savedChanges] = await Promise.all([
      bots.readFiles(bot, [...paths, ...proposalEntries.map(entry => entry.path), ...(projectId === undefined ? [workingAgreementPath] : [])]), observations(bot.id), bb.storage.kv.get(`knowledge/changes/${bot.id}`),
    ]);
    const stride = curatedKinds.length + 2;
    const { mappings, projectFailures } = await verifyMappings(bot, projects, projects.map((_, index) => texts[index * stride]));
    const allowedSources = new Set(mappings.flatMap(mappingSources));
    const scopedSources = sources.filter(source => allowedSources.has(source.source));
    projectFailures.push(...refreshFailures(mappings, scopedSources));
    const merged = new Map<string, WorkItem>();
    for (const source of scopedSources) for (const item of source.items) {
      const previous = merged.get(item.id);
      merged.set(item.id, previous ? { ...item, projectIds: [...new Set([...previous.projectIds, ...item.projectIds])].sort(), projectItems: [...previous.projectItems, ...item.projectItems].filter((entry, index, all) => all.findIndex(value => value.itemId === entry.itemId) === index) } : item);
    }
    const curated: CuratedContribution[] = [];
    const memories = [];
    for (let index = 0; index < projects.length; index++) for (let kind = 0; kind < curatedKinds.length; kind++) {
      const raw = texts[index * stride + 1 + kind];
      if (raw) curated.push(storedCuratedSchema.parse(JSON.parse(raw)));
    }
    for (let index = 0; index < projects.length; index++) {
      const raw = texts[index * stride + stride - 1];
      if (raw) {
        const saved = storedMemorySchema.parse(JSON.parse(raw));
        memories.push({ projectId: saved.projectId, text: saved.text, evidence: saved.evidence, reviewedAt: saved.reviewedAt, callerThreadId: saved.callerThreadId, checkouts: projectCheckouts(projects[index]) });
      }
    }
    const proposals = assembleProposals(proposalEntries, texts.slice(paths.length, projectId === undefined ? -1 : undefined));
    const storedChanges = changeIndexSchema.parse(savedChanges ?? { entries: [], omitted: 0 });
    const work = assignWork(mappings, [...merged.values()]).filter(row => projectId === undefined || row.projectIds.includes(projectId));
    const itemIds = new Set(work.map(row => row.item.id));
    const changes = projectId === undefined ? storedChanges : { entries: storedChanges.entries.filter(row => itemIds.has(row.itemId)), omitted: 0 };
    return { botId, projects, threads, mappings, projectFailures, sources: scopedSources.map(({ items: _items, ...metadata }) => metadata), work, curated, memories, proposals, blockers, changes, agreement: projectId === undefined ? texts.at(-1) ?? null : null, observedAt: new Date().toISOString() };
  }
  async function proposalAuthorities(botId: string): Promise<Array<{ authority: ProposalAuthority; path: string }>> {
    const keys = await bb.storage.kv.list('knowledge/proposal/');
    const saved = await mapConcurrent(keys, key => bb.storage.kv.get(key));
    const result: Array<{ authority: ProposalAuthority; path: string }> = [];
    for (const [index, key] of keys.entries()) {
      if (saved[index] == null) continue;
      const authority = proposalAuthoritySchema.parse(saved[index]);
      if (authority.botId !== botId) continue;
      result.push({ authority, path: `${projectPath(authority.projectId)}/proposals/${key.slice('knowledge/proposal/'.length)}.json` });
    }
    return result;
  }
  /** `texts[i]` is the stored proposal file for `entries[i]`. */
  function assembleProposals(entries: Array<{ authority: ProposalAuthority }>, texts: Array<string | null>) {
    const result: Array<Proposal<ProjectMapping | PlanInput> & { kind: 'mapping' | 'plan'; changed: boolean }> = [];
    for (const [index, { authority }] of entries.entries()) {
      const raw = texts[index];
      if (!raw) continue;
      const rawProposal: unknown = JSON.parse(raw);
      const changed = sourceVersion(rawProposal) !== authority.digest;
      if (authority.kind === 'mapping') {
        const saved = listedMappingProposalSchema.parse(rawProposal);
        // Legacy drafts cannot be confirmed under the new contract; preserve original digest/receipt integrity in listings.
        result.push({ ...saved, content: projectMapping(saved.content), state: authority.state, approval: authority.approval, results: authority.results, kind: authority.kind, changed });
      } else {
        const saved = planProposalSchema.parse(rawProposal);
        result.push({ ...saved, state: authority.state, approval: authority.approval, results: authority.results, kind: authority.kind, changed });
      }
    }
    return result;
  }
  async function listProposals(botId: string, originatingProfile?: BotProfile, projectId?: string) {
    if (originatingProfile && originatingProfile.id !== botId) throw new Error('Proposal profile does not match the requested bot.');
    const [bot, allEntries] = await Promise.all([originatingProfile ?? bots.get(botId), proposalAuthorities(botId)]);
    const entries = projectId === undefined ? allEntries : allEntries.filter(entry => entry.authority.projectId === projectId);
    return assembleProposals(entries, await bots.readFiles(bot, entries.map(entry => entry.path)));
  }
  async function publishCurated(callerThreadId: string, input: unknown) {
    const bot = await bots.forCaller(callerThreadId); const parsed = curatedSchema.parse(input); await project(parsed.projectId);
    const contribution: CuratedContribution = { ...parsed, reviewedAt: new Date().toISOString(), callerThreadId };
    await bots.writeFile(bot, `${projectPath(parsed.projectId)}/curated/${parsed.kind}.json`, JSON.stringify(contribution));
    return contribution;
  }
  async function writeMemory(callerThreadId: string, input: unknown) {
    const bot = await bots.forCaller(callerThreadId); const parsed = memorySchema.parse(input); const selected = await project(parsed.projectId);
    const memory = { ...parsed, checkouts: projectCheckouts(selected), reviewedAt: new Date().toISOString(), callerThreadId };
    await bots.writeFile(bot, `${projectPath(parsed.projectId)}/memory.json`, JSON.stringify(memory));
    return memory;
  }
  async function validatePlan(bot: BotProfile, plan: PlanInput, expectedMappingDigest?: string | null) {
    const { mappings, projectFailures } = await activeMappings(bot);
    requireHealthyProject(plan.projectId, [...projectFailures, ...refreshFailures(mappings, await observations(bot.id))]);
    const mapping = mappings.find(value => value.projectId === plan.projectId);
    if (!mapping || (expectedMappingDigest !== undefined && sourceVersion(mapping) !== expectedMappingDigest)) throw new Error('Missing or changed confirmed source boundary');
    const targets = new Set<string>();
    for (const change of plan.changes) {
      if (change.kind === 'create') {
        const synthetic: WorkItem = { id: `new:${randomUUID()}`, nodeId: '', kind: 'issue', repository: change.repository, number: null, url: null, title: change.fields.title, state: 'open', updatedAt: null, labels: change.fields.labels, assignees: change.fields.assignees, milestone: change.fields.milestone, projectIds: [], projectItems: [], pull: null };
        const assignment = assignWork(mappings, [synthetic])[0];
        if (assignment.resolution === 'unresolved' || !assignment.projectIds.includes(plan.projectId)) throw new Error('Created issue would be outside or ambiguous within confirmed scopes');
      } else {
        const targetId = canonicalItemId(change.itemId);
        if (targets.has(targetId)) throw new Error('A plan cannot edit the same issue more than once');
        targets.add(targetId); parseIssueId(targetId);
        const actual = await github.readScopedItem(targetId, mappings);
        if (actual.kind !== 'issue' || issueVersion(actual) !== change.expectedVersion) throw new Error('Issue changed or is not an issue; refresh and agree a new proposal');
        const assignment = assignWork(mappings, [actual])[0];
        if (assignment.resolution === 'unresolved' || !assignment.projectIds.includes(plan.projectId)) throw new Error('Issue target is foreign or ambiguous');
        const edited: WorkItem = { ...actual, ...change.fields, milestone: change.fields.milestone === undefined ? actual.milestone : change.fields.milestone };
        const editedAssignment = assignWork(mappings, [edited])[0];
        if (editedAssignment.resolution === 'unresolved' || !editedAssignment.projectIds.includes(plan.projectId)) throw new Error('Edited issue would be outside or ambiguous within confirmed scopes');
      }
    }
    return mapping;
  }
  async function draftPlan(callerThreadId: string, input: unknown) {
    const bot = await bots.forCaller(callerThreadId); const plan = planSchema.parse(input);
    for (const change of plan.changes) if (change.kind === 'create' && !change.fields.body.trimEnd().endsWith('> AGENT GENERATED')) change.fields.body = `${change.fields.body.trimEnd()}\n\n> AGENT GENERATED`;
    return exclusive(bot.id, async () => {
      await project(plan.projectId); const mapping = await validatePlan(bot, plan);
      return saveProposal(bot, callerThreadId, 'plan', plan.projectId, plan, sourceVersion(mapping));
    });
  }
  async function approveAndPublish(callerThreadId: string, id: string, call: { signal?: AbortSignal } = {}, recovering = false) {
    return withConfirmation(callerThreadId, id, 'plan', call, async (bot, existing, signal) => {
      const { proposal, authority } = await loadProposal(bot, callerThreadId, id, 'plan', existing?.receipt);
      const plan = planSchema.parse(proposal.content); await validatePlan(bot, plan, proposal.baseMappingDigest);
      const operation = await beginConfirmation(bot, callerThreadId, 'plan', proposal, authority, existing);
      const receipt = await confirm(bot, proposal, planConfirmation(plan, (await project(plan.projectId)).name), operation, signal, recovering || existing !== null);
      await loadProposal(bot, callerThreadId, id, 'plan', receipt); await validatePlan(bot, plan, proposal.baseMappingDigest);
      signal?.throwIfAborted();
      authority.approval = receipt; authority.state = 'approved'; await saveProposalAuthority(bot, id, authority);
      for (const [index, change] of plan.changes.entries()) {
        signal?.throwIfAborted();
        authority.state = 'publishing'; authority.results.push({ index, itemId: null, state: 'uncertain', error: null });
        await saveProposalAuthority(bot, id, authority);
        try {
          if (change.kind === 'edit') {
            const actual = await github.readItem(change.itemId);
            if (issueVersion(actual) !== change.expectedVersion) throw new Error('Issue changed immediately before write');
          }
          const write = async () => { signal?.throwIfAborted(); return github.writeIssue(change); };
          const item = bots.withAuthority ? await bots.withAuthority(bot, write) : await write();
          authority.results[index] = { index, itemId: item.id, state: 'written', error: null };
          await saveProposalAuthority(bot, id, authority);
        } catch (error) {
          authority.state = 'uncertain'; authority.results[index].error = String(error);
          await saveProposalAuthority(bot, id, authority);
          operation.state = 'uncertain'; operation.error = String(error); await saveConfirmation(bot, operation);
          return { ...proposal, state: authority.state, approval: receipt, results: authority.results };
        }
      }
      authority.state = 'published'; await saveProposalAuthority(bot, id, authority);
      operation.state = 'completed'; await saveConfirmation(bot, operation);
      return { ...proposal, state: authority.state, approval: receipt, results: authority.results };
    });
  }
  async function readEvidence(callerThreadId: string, input: EvidenceRequest) {
    await bots.forCaller(callerThreadId); const request = evidenceSchema.parse(input); await project(request.projectId);
    const thread = await bb.sdk.threads.get({ threadId: request.threadId });
    if (thread.projectId !== request.projectId) throw new Error('Evidence thread does not belong to selected BB project');
    if (request.eventSeq !== undefined) {
      const rows = await bb.sdk.threads.events.list({ threadId: request.threadId, afterSeq: String(request.eventSeq - 1), beforeSeq: String(request.eventSeq + 1), limit: '1', order: 'asc' });
      const row = rows.find(value => value.seq === request.eventSeq);
      if (!row) throw new Error('Requested evidence event is unavailable');
      const text = JSON.stringify(row); const offset = request.excerptOffset ?? 0;
      if (offset > text.length) throw new Error('Evidence excerpt offset is beyond the record');
      const excerpt = text.slice(offset, offset + 64000); const hasMore = offset + excerpt.length < text.length;
      return { source: `bb:thread:${request.threadId}`, reason: request.reason, events: [{ seq: row.seq, event: offset === 0 && !hasMore ? row : null, excerpt, truncated: offset !== 0 || hasMore, fullLength: text.length }], range: { afterSeq: row.seq - 1, beforeSeq: row.seq + 1 }, hasMore, omittedContent: offset !== 0 || hasMore, next: hasMore ? { eventSeq: row.seq, excerptOffset: offset + excerpt.length } : null, observedAt: new Date().toISOString() };
    }
    const descending = request.afterSeq === undefined;
    const rows = await bb.sdk.threads.events.list({ threadId: request.threadId, limit: String(Math.min(100, request.limit + 1)), order: descending ? 'desc' : 'asc', ...(request.afterSeq === undefined ? {} : { afterSeq: String(request.afterSeq) }), ...(request.beforeSeq === undefined ? {} : { beforeSeq: String(request.beforeSeq) }) });
    // The public history endpoint caps each request at 100. Probe the next
    // boundary only when a full-size page leaves no room for a lookahead row.
    const boundary = rows.at(-1)?.seq;
    const extra = request.limit === 100 && rows.length === 100 && boundary !== undefined
      ? await bb.sdk.threads.events.list({ threadId: request.threadId, limit: '1', order: descending ? 'desc' : 'asc', ...(descending ? { beforeSeq: String(boundary) } : { afterSeq: String(boundary), ...(request.beforeSeq === undefined ? {} : { beforeSeq: String(request.beforeSeq) }) }) })
      : [];
    const selected = rows.slice(0, request.limit); let remaining = 64000;
    const events = selected.map(row => {
      const json = JSON.stringify(row);
      const retained = json.slice(0, Math.max(0, remaining));
      remaining -= retained.length;
      return { seq: row.seq, event: retained.length === json.length ? row : null, excerpt: retained.length === json.length ? null : retained, truncated: retained.length !== json.length, fullLength: json.length, expand: retained.length === json.length ? null : { eventSeq: row.seq, excerptOffset: retained.length } };
    });
    const hasMore = rows.length > request.limit || extra.length > 0;
    return { source: `bb:thread:${request.threadId}`, reason: request.reason, events, range: { afterSeq: request.afterSeq ?? null, beforeSeq: request.beforeSeq ?? null }, hasMore, omittedContent: events.some(row => row.truncated), next: hasMore && selected.length ? { ...(request.afterSeq === undefined ? { beforeSeq: selected[selected.length - 1].seq } : { afterSeq: selected[selected.length - 1].seq }) } : null, observedAt: new Date().toISOString() };
  }
  async function recordBlocker(signal: BlockerSignal) {
    const parsed = blockerSignalSchema.parse(signal);
    return exclusive(`blocker:${parsed.id}`, async () => {
      const key = `knowledge/blocker/${encodeURIComponent(parsed.id)}`;
      const saved = await bb.storage.kv.get(key);
      const previous = saved == null ? null : blockerSignalSchema.parse(saved);
      const changed = !previous || previous.text !== parsed.text || previous.threadId !== parsed.threadId || previous.projectId !== parsed.projectId || previous.source !== parsed.source;
      // Every refresh re-reports open obstacles; an identical one costs this read, not a write.
      if (!previous || sourceVersion(previous) !== sourceVersion(parsed)) await bb.storage.kv.set(key, parsed);
      return changed;
    });
  }
  async function clearBlocker(id: string): Promise<boolean> {
    const parsed = z.string().min(1).max(256).parse(id);
    const cleared = await exclusive(`blocker:${parsed}`, async () => {
      const key = `knowledge/blocker/${encodeURIComponent(parsed)}`;
      const saved = await bb.storage.kv.get(key);
      const previous = saved == null ? null : blockerSignalSchema.parse(saved);
      if (!previous) return false;
      await bb.storage.kv.set(`${blockerHistoryPrefix}${encodeURIComponent(parsed)}`, { signal: previous, clearedAt: new Date().toISOString() });
      await bb.storage.kv.delete(key);
      return true;
    });
    if (cleared) await pruneBlockerHistory();
    return cleared;
  }
  /** Cleared-blocker bookkeeping is shown nowhere; entries past the retention go, checked at most hourly. */
  async function pruneBlockerHistory(): Promise<void> {
    const now = Date.now();
    if (now - historyPrunedAt < 3_600_000) return;
    historyPrunedAt = now;
    try {
      for (const key of await bb.storage.kv.list(blockerHistoryPrefix)) {
        await exclusive(`blocker:${decodeURIComponent(key.slice(blockerHistoryPrefix.length))}`, async () => {
          const saved = z.object({ clearedAt: z.string() }).safeParse(await bb.storage.kv.get(key));
          if (saved.success && now - Date.parse(saved.data.clearedAt) > BLOCKER_HISTORY_RETENTION_MS) await bb.storage.kv.delete(key);
        });
      }
    } catch (caught) { bb.log.warn(`Blocker history pruning deferred: ${String(caught)}`); }
  }
  const scheduledRecoveries = new Set<string>();
  async function resumePendingConfirmations(): Promise<void> {
    options.signal?.throwIfAborted();
    for (const key of await bb.storage.kv.list(pendingConfirmationPrefix)) {
      const saved = await bb.storage.kv.get(key);
      if (saved == null) continue;
      const operation = pendingConfirmationSchema.parse(saved);
      if (operation.state !== 'pending' && operation.state !== 'accepted') continue;
      if (key !== `${pendingConfirmationPrefix}${operation.proposalId}`) throw new Error('Pending confirmation key does not match its proposal');
      if (activeConfirmations.has(operation.proposalId) || scheduledRecoveries.has(operation.proposalId)) continue;
      scheduledRecoveries.add(operation.proposalId);
      // Own the whole promise through its lifetime; native requests still receive the plugin's cancellation signal.
      void (async () => {
        const authority = proposalAuthoritySchema.parse(await bb.storage.kv.get(authorityKey(operation.proposalId)));
        if (authority.digest !== operation.proposalDigest || authority.botId !== operation.botId || authority.kind !== operation.kind) throw new Error('Pending confirmation proposal authority changed');
        if (authority.state === 'publishing' || authority.state === 'uncertain') {
          operation.state = 'uncertain'; operation.error = 'Publication may already have reached GitHub; do not retry uncertain writes';
          await bb.storage.kv.set(key, operation);
          bb.log.warn(`Pending ${operation.kind} ${operation.proposalId}: ${operation.error}`);
          return;
        }
        if (authority.state === 'published') {
          if (!operation.receipt || !authority.approval || sourceVersion(operation.receipt) !== sourceVersion(authority.approval) || !await options.confirmation.verify(operation.receipt, { threadId: operation.threadId, proposalId: operation.proposalId, digest: operation.digest })) throw new Error('Published confirmation has no matching durable receipt');
          operation.state = 'completed'; await bb.storage.kv.set(key, operation);
          return;
        }
        if (operation.kind === 'mapping') await confirmMapping(operation.callerThreadId, operation.proposalId, {}, true);
        else await approveAndPublish(operation.callerThreadId, operation.proposalId, {}, true);
      })().catch(async error => {
        if (!options.signal?.aborted) {
          try {
            const current = pendingConfirmationSchema.parse(await bb.storage.kv.get(key));
            if (current.state === 'pending' || current.state === 'accepted') {
              current.state = 'blocked'; current.error = String(error); await bb.storage.kv.set(key, current);
            }
          } catch (storageError) {
            if (options.signal?.aborted) return;
            bb.log.warn(`Could not record confirmation recovery failure for ${operation.proposalId}: ${String(storageError)}`);
          }
          bb.log.warn(`Pending ${operation.kind} ${operation.proposalId} was not reopened: ${String(error)}`);
        }
      }).finally(() => { scheduledRecoveries.delete(operation.proposalId); });
    }
  }
  return { snapshot, sync, proposeMapping, confirmMapping, publishCurated, writeMemory, listProposals, draftPlan, approveAndPublish, resumePendingConfirmations, readEvidence, recordBlocker, clearBlocker, sourceVersion };
}
