import type { BbPluginApi } from '@get-bb/plugin-sdk';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { legacyOperatingContractVersion as operatingContractVersion, type ThreadEventRow } from './bot-contract.js';
import { freshnessSchema } from './telemetry-contract.js';
import { checkoutSchema } from './knowledge-contract.js';

/** One project as the server observed it in an `orchestrator_index` result. */
const indexProjectSchema = z.object({
  id: z.string().min(1), name: z.string(), checkouts: z.array(checkoutSchema), mappingConfirmed: z.boolean(),
  /** `unfiled-threads` is BB's Personal bucket of threads never filed under a project; older results predate the field. */
  kind: z.enum(['project', 'unfiled-threads']).default('project'),
  // Older durable attempts predate per-project activity and checkout remotes.
  activity: z.object({ threadCount: z.number().int().nonnegative().default(0), lastActivityAt: z.string().nullable() }).nullable().default(null),
  remotes: z.object({ suggestedRepositories: z.array(z.string()).max(1000) }).nullable().default(null),
});
/**
 * The server-observed `orchestrator_index` result an onboarding records. The rest of this module is the legacy
 * bb_orchestrator (ACP profile, contract v3) exchange: an attempt-correlated read-only prompt, the recorded index, and
 * the attempt-correlated final JSON acknowledgment. Readiness needs all three; nothing the model says alone implies it.
 * Hermes Chats bots onboard through bot-onboarding.ts instead.
 */
export const indexEvidenceSchema = z.object({
  observedAt: z.string().min(1), projects: z.array(indexProjectSchema).max(1000),
  sources: z.array(z.object({ source: z.string(), succeededAt: z.string().nullable(), error: z.string().nullable(), complete: z.boolean(), version: z.string().nullable() })).max(1000),
  workRefreshError: z.string().nullable().default(null),
  // Nullable only so older durable attempts remain readable and require same-bot repair.
  inventory: z.object({ freshness: freshnessSchema, evidenceId: z.string().regex(/^[a-f0-9]{64}$/),
    scope: z.literal('all-unarchived-all-clients-including-hidden'), threadCount: z.number().int().nonnegative().nullable(),
    workingCount: z.number().int().nonnegative().nullable(), pendingInteractionCount: z.number().int().nonnegative().nullable(),
    errorCount: z.number().int().nonnegative().nullable(), idleCount: z.number().int().nonnegative().nullable(),
    lastActivityAt: z.string().nullable(), oldestIdleUpdatedAt: z.string().nullable() }).nullable().default(null),
});
/** Read old durable evidence only to retire its hostless folder authority, never as current source locations. */
export const storedIndexEvidenceSchema = z.union([indexEvidenceSchema, indexEvidenceSchema.extend({
  projects: z.array(indexProjectSchema.omit({ checkouts: true }).extend({ checkoutPaths: z.array(z.string()) })).max(1000),
})]).nullable();
const acknowledgmentSchema = z.object({
  operatingContractVersion: z.literal(operatingContractVersion), attemptId: z.string().uuid(),
  role: z.literal('orchestrator'), projectIds: z.array(z.string().min(1)).max(1000),
  bbInventoryEvidenceId: z.string().regex(/^[a-f0-9]{64}$/), bbThreadCount: z.number().int().nonnegative(),
  statusReads: z.literal('fresh-tools-at-request-time'),
  memoryRoot: z.literal('orchestrator/projects/<projectId>/'), githubScopes: z.literal('operator-confirmed-only'),
  semanticWakes: z.tuple([z.literal('operator-request'), z.literal('changed-blocker'), z.literal('setup')]),
  slapper: z.literal('separate-final-only-classifier'), autonomousProjectWork: z.literal(false),
  planPublication: z.literal('exact-native-approval-no-agent-launch'), shellAndDelegation: z.literal(false),
  understanding: z.string().min(100).max(3000), missingScopeProjectIds: z.array(z.string()).max(1000),
  prerequisites: z.array(z.string().min(1).max(500)).max(30),
}).strict();
export const onboardingAttemptSchema = z.object({
  id: z.string().uuid(), version: z.number().int().positive(), prompt: z.string().min(1),
  afterSeq: z.number().int().nonnegative(), startedAt: z.number(),
  state: z.enum(['pending', 'ready', 'failed']), acknowledgedAt: z.number().nullable(),
  error: z.string().nullable(), index: storedIndexEvidenceSchema,
  /** Retains a previously verified legacy acknowledgment after retiring its hostless index. */
  legacyInventoryAcknowledged: z.boolean().optional(),
  evidence: z.object({ requestId: z.string(), turnId: z.string(), finalItemId: z.string(), completionSeq: z.number() }).nullable(),
}).transform(attempt => {
  const current = indexEvidenceSchema.nullable().safeParse(attempt.index);
  if (current.success) return { ...attempt, index: current.data };
  return { ...attempt, index: null,
    legacyInventoryAcknowledged: attempt.legacyInventoryAcknowledged || (attempt.state === 'ready' && attempt.index?.inventory != null) };
});
export type OnboardingAttempt = z.infer<typeof onboardingAttemptSchema>;

/** `subject` names the conversation being onboarded, e.g. "existing bb_orchestrator conversation". */
export function onboardingPrompt(attemptId: string, subject: string) {
  return `<bb-orchestrator-onboarding version="${operatingContractVersion}" attempt="${attemptId}" readonly="true">\nRepair/onboard THIS ${subject} to operating contract v${operatingContractVersion}; attempt ${attemptId}. Authorized bounded READ-ONLY setup, never project work. Call orchestrator_index once. Understand ALL project IDs/names/checkouts/mapping status, all-client unarchived BB thread inventory, per-project working/idle/error/pending activity and recent/stale update times. Every current BB source on every machine belongs to its project automatically. Checkouts are {path, hostId}; any folder read must route to that hostId, never assume local. Folder changes need no confirmation and do not change GitHub approvals. GitHub confirmation does NOT limit BB thread visibility. Necessary bounded reads may use orchestrator_threads, orchestrator_progress, orchestrator_work and orchestrator_proposals. No transcripts, memory/scope mutation, publishing, shell, delegation, worker messages/recovery or replacement profile/thread. Preserve confirmed mappings and selected-profile memory. Explain your persistent identity in ONE long-lived Hermes conversation (Hermes compacts older turns; selectively retrieve archived detail later, no daily reset), per-project home-owned memory, native operator GitHub scope/plan approval, ask/changed-blocker/setup-only semantic wakes and separate final-only Slapper. Explicit status requests MUST call fresh tools during that turn, not rely on memory or start-trigger asynchronous refresh. Source timestamps and partial errors remain explicit; idle/stale alone is not a blocker. End with ONE JSON object, no Markdown/surrounding text, containing exactly: operatingContractVersion:${operatingContractVersion}, attemptId:"${attemptId}", role:"orchestrator", projectIds:[ALL exact index IDs], bbInventoryEvidenceId:"exact inventory.evidenceId returned by index", bbThreadCount:inventory.threadCount, statusReads:"fresh-tools-at-request-time", memoryRoot:"orchestrator/projects/<projectId>/", githubScopes:"operator-confirmed-only", semanticWakes:["operator-request","changed-blocker","setup"], slapper:"separate-final-only-classifier", autonomousProjectWork:false, planPublication:"exact-native-approval-no-agent-launch", shellAndDelegation:false, understanding:"100-3000 characters explaining boundaries, observed projects and current BB activity", missingScopeProjectIds:[exact IDs with mappingConfirmed false], prerequisites:[honest missing setup; do not change current continuation configuration]. Readiness acknowledges role and live source awareness, NOT completion of unconfirmed per-project setup. Then stop.\n</bb-orchestrator-onboarding>`;
}
export function newOnboardingAttempt(subject: string, id: string = randomUUID(), afterSeq = 0): OnboardingAttempt {
  return { id, version: operatingContractVersion, prompt: onboardingPrompt(id, subject), afterSeq, startedAt: Date.now(), state: 'pending', acknowledgedAt: null, error: null, index: null, evidence: null };
}
export function hasAcknowledgment(attempt: OnboardingAttempt | null | undefined): boolean {
  return attempt?.version === operatingContractVersion && attempt.state === 'ready' && attempt.acknowledgedAt !== null && attempt.evidence !== null && (attempt.index?.inventory != null || attempt.legacyInventoryAcknowledged === true);
}

/** A transport error as onboarding status shows it: credentials redacted, bounded. */
export function redactedOnboardingError(text: string) {
  return text.replace(/((?:Bearer\s+|(?:token|api[_-]?key|authorization|secret)\s*[:=]\s*))\S+/gi, '$1<REDACTED>').slice(0, 1200);
}
export type IndexEvidence = z.infer<typeof indexEvidenceSchema>;
/** Why an index result is not current all-client BB inventory evidence for an attempt started at `startedAt`, or null. */
export function inventoryEvidenceProblem(index: IndexEvidence, startedAt: number): string | null {
  if (new Set(index.projects.map(project => project.id)).size !== index.projects.length) return 'Onboarding index contains duplicate project identities';
  const inventory = index.inventory;
  if (!inventory || inventory.freshness.status !== 'available' || inventory.freshness.source !== 'bb:inventory'
      || inventory.threadCount === null || !inventory.freshness.lastSuccessfulAt || !Number.isFinite(Date.parse(inventory.freshness.attemptedAt))
      || Date.parse(inventory.freshness.attemptedAt) < startedAt) return 'Current all-client BB inventory evidence is unavailable/incomplete or predates this onboarding attempt';
  return null;
}

/** Applies a pending attempt's `orchestrator_index` result; true when the attempt changed and must be saved. */
export function applyOnboardingIndex(attempt: OnboardingAttempt, result: unknown): boolean {
  if (attempt.state !== 'pending' || attempt.version !== operatingContractVersion) return false;
  const index = indexEvidenceSchema.parse(result);
  const problem = inventoryEvidenceProblem(index, attempt.startedAt);
  if (problem) {
    attempt.state = 'failed'; attempt.error = problem;
    return true;
  }
  if (index.workRefreshError) {
    attempt.state = 'failed'; attempt.error = 'Current GitHub work refresh failed: ' + index.workRefreshError;
    return true;
  }
  const unavailable = index.sources.filter(source => source.error !== null || !source.complete || source.succeededAt === null || source.version === null);
  if (unavailable.length) {
    attempt.state = 'failed'; attempt.error = 'Index source evidence is unavailable/incomplete: ' + unavailable.map(source => source.source).join(', ');
    return true;
  }
  if (attempt.index) return false;
  attempt.index = index;
  return true;
}

/**
 * Settles a pending attempt from the thread's native events after its turn ends: the turn that accepted this
 * attempt's exact prompt must complete with a final JSON acknowledgment matching the attempt and its recorded index.
 * `beforeReady` re-checks anything else readiness depends on and returns why it cannot settle ready, or null.
 * True when the attempt changed and must be saved.
 */
export async function settleOnboardingAttempt({ bb, threadId, attempt, signal, beforeReady }: {
  bb: BbPluginApi; threadId: string; attempt: OnboardingAttempt; signal?: AbortSignal; beforeReady(): Promise<string | null>;
}): Promise<boolean> {
  if (attempt.state !== 'pending' || attempt.version !== operatingContractVersion) return false;
  const rows: ThreadEventRow[] = [];
  let afterSeq = attempt.afterSeq;
  for (let page = 0; page < 4; page++) {
    const batch = await bb.sdk.threads.events.list({ threadId, afterSeq: String(afterSeq), order: 'asc', limit: '100', types: ['client/turn/requested', 'turn/input/accepted', 'turn/started', 'turn/completed', 'item/completed', 'system/error'] });
    signal?.throwIfAborted();
    rows.push(...batch);
    if (batch.length < 100) break;
    afterSeq = batch[batch.length - 1]!.seq;
    if (page === 3) {
      attempt.state = 'failed'; attempt.error = 'Bounded onboarding evidence window exhausted; explicit repair is required';
      return true;
    }
  }
  const requests = new Set(rows.filter(row => row.type === 'client/turn/requested' && row.data.input.filter(block => block.type === 'text').map(block => block.text).join('\n') === attempt.prompt).map(row => row.type === 'client/turn/requested' ? row.data.requestId : ''));
  const roots = new Set(rows.filter(row => row.type === 'turn/started' && !row.data.parentToolCallId && row.scope.kind === 'turn').map(row => row.scope.kind === 'turn' ? row.scope.turnId : ''));
  const accepted = rows.filter(row => row.type === 'turn/input/accepted' && requests.has(row.data.clientRequestId) && row.scope.kind === 'turn');
  const completion = rows.findLast(row => row.type === 'turn/completed' && row.scope.kind === 'turn' && roots.has(row.scope.turnId) && accepted.some(input => input.scope.kind === 'turn' && row.scope.kind === 'turn' && input.scope.turnId === row.scope.turnId));
  if (!completion || completion.type !== 'turn/completed' || completion.scope.kind !== 'turn') {
    const request = rows.findLast(row => row.type === 'client/turn/requested' && requests.has(row.data.requestId));
    const failure = request ? rows.findLast(row => row.type === 'system/error' && row.seq > request.seq) : null;
    const failedThread = failure?.type === 'system/error' ? await bb.sdk.threads.get({ threadId }) : null;
    signal?.throwIfAborted();
    if (failure?.type !== 'system/error' || failedThread?.status !== 'error') return false;
    const detail = typeof failure.data.detail === 'string' ? failure.data.detail : failure.data.message;
    attempt.state = 'failed';
    attempt.error = redactedOnboardingError(`Native onboarding transport failed: ${detail}`);
    return true;
  }
  const turnId = completion.scope.turnId;
  const final = rows.findLast(row => row.type === 'item/completed' && row.scope.kind === 'turn' && row.scope.turnId === turnId && row.data.item.type === 'agentMessage' && !row.data.item.parentToolCallId);
  let acknowledged: z.infer<typeof acknowledgmentSchema> | null = null;
  if (final?.type === 'item/completed' && final.data.item.type === 'agentMessage' && final.data.item.text.length <= 16000) {
    try { acknowledged = acknowledgmentSchema.parse(JSON.parse(final.data.item.text.trim())); } catch { /* Invalid acknowledgment never implies readiness. */ }
  }
  const expectedIds = attempt.index?.projects.map(project => project.id).sort();
  const expectedMissing = attempt.index?.projects.filter(project => !project.mappingConfirmed).map(project => project.id).sort();
  if (completion.data.status !== 'completed' || !attempt.index?.inventory || !acknowledged || acknowledged.attemptId !== attempt.id || acknowledged.bbInventoryEvidenceId !== attempt.index.inventory.evidenceId || acknowledged.bbThreadCount !== attempt.index.inventory.threadCount || JSON.stringify([...acknowledged.projectIds].sort()) !== JSON.stringify(expectedIds) || JSON.stringify([...acknowledged.missingScopeProjectIds].sort()) !== JSON.stringify(expectedMissing)) {
    attempt.state = 'failed';
    attempt.error = completion.data.status !== 'completed' ? `Native onboarding turn ${completion.data.status}; explicit repair is required` : 'Completed turn lacks current-version, attempt-correlated operating acknowledgment and verified all-project/all-client BB inventory evidence; explicit repair is required';
    return true;
  }
  const input = accepted.find(row => row.type === 'turn/input/accepted' && row.scope.kind === 'turn' && row.scope.turnId === turnId);
  if (!input || input.type !== 'turn/input/accepted' || final?.type !== 'item/completed') return false;
  const blocked = await beforeReady();
  signal?.throwIfAborted();
  if (blocked) {
    attempt.state = 'failed'; attempt.error = blocked;
    return true;
  }
  attempt.state = 'ready'; attempt.acknowledgedAt = completion.createdAt; attempt.error = null;
  attempt.evidence = { requestId: input.data.clientRequestId, turnId, finalItemId: final.data.item.id, completionSeq: completion.seq };
  return true;
}
