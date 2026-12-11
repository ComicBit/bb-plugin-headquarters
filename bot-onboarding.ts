import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { operatingContractVersion, type BotOnboardingStatus, type OnboardingProgress } from './bot-contract.js';
import { indexEvidenceSchema, storedIndexEvidenceSchema, inventoryEvidenceProblem, type IndexEvidence } from './onboarding-attempt.js';
import { projectWalkRecordSchema } from './project-onboarding-contract.js';

/**
 * A Hermes Chats bot's onboarding (operating contract v4). Headquarters sends one short hidden kickoff into the Bot Chat;
 * everything procedural reaches the bot as private per-turn instructions. The bot answers Headquarters only through
 * tools: `orchestrator_onboarding_ack` checks it read the current index (`pending` → `setup`), then it gets to know the
 * projects with the operator, and `orchestrator_onboarding_complete` checks the setup is whole (`setup` → `ready`).
 */
export const botOnboardingAttemptSchema = z.object({
  id: z.string().uuid(), version: z.number().int().positive(), startedAt: z.number(),
  state: z.enum(['pending', 'setup', 'ready', 'failed']),
  acknowledgedAt: z.number().nullable(), completedAt: z.number().nullable().default(null), error: z.string().nullable(),
  /** The latest `orchestrator_index` result of this attempt; null with `indexProblem` when that result was unusable. */
  index: storedIndexEvidenceSchema, indexProblem: z.string().nullable().default(null),
  /** Projects the bot saved memory for during setup. */
  walkedProjectIds: z.array(z.string()).max(1000).default([]),
  skippedProjectIds: z.array(z.string()).max(1000).default([]),
  /** Post-setup project walks; the frozen initial index and its dispositions stay unchanged. */
  projectWalks: z.array(projectWalkRecordSchema).max(1000).default([]),
  /** The bot saved its findings about BB's Personal bucket of unfiled threads. */
  unfiledReviewed: z.boolean().default(false),
}).transform(attempt => {
  const current = indexEvidenceSchema.nullable().safeParse(attempt.index);
  if (current.success) return { ...attempt, index: current.data };
  // Completed onboarding remains valid; unfinished setup needs a fresh host-aware index, not another project walk.
  return { ...attempt, index: null, state: attempt.state === 'setup' ? 'pending' as const : attempt.state,
    acknowledgedAt: attempt.state === 'setup' ? null : attempt.acknowledgedAt,
    indexProblem: 'Stored index has no source host identities; call orchestrator_index again.' };
});
export type BotOnboardingAttempt = z.infer<typeof botOnboardingAttemptSchema>;

/** Projects with BB activity this recent are walked first; the rest are offered afterwards. */
const recentActivityMs = 14 * 24 * 60 * 60 * 1000;
/** The operator's working agreement, kept beside project files in the assistant's confined memory store. */
export const workingAgreementPath = 'orchestrator/projects/_operator/agreement.md';

export function newBotOnboardingAttempt(id: string = randomUUID()): BotOnboardingAttempt {
  return { id, version: operatingContractVersion, startedAt: Date.now(), state: 'pending', acknowledgedAt: null, completedAt: null, error: null, index: null, indexProblem: null, walkedProjectIds: [], skippedProjectIds: [], projectWalks: [], unfiledReviewed: false };
}
/** The only visible-to-the-model message onboarding sends; BB hides it from the operator. */
export function onboardingKickoff(attemptId: string) {
  return `<hq-onboarding attempt="${attemptId}">Start onboarding.</hq-onboarding>`;
}
export function isBotOnboardingReady(attempt: BotOnboardingAttempt | null | undefined): boolean {
  return attempt?.version === operatingContractVersion && attempt.state === 'ready' && attempt.completedAt !== null;
}

/** Real projects active recently; BB's Personal bucket of unfiled threads is never walked as a project. */
function recentProjects(index: IndexEvidence) {
  const since = Date.parse(index.observedAt) - recentActivityMs;
  return index.projects.filter(project => project.kind === 'project' && project.activity?.lastActivityAt != null && Date.parse(project.activity.lastActivityAt) >= since);
}
/** BB's Personal bucket: threads never filed under a project. Reviewed during onboarding, never treated as a project. */
function unfiledBucket(index: IndexEvidence) {
  return index.projects.find(project => project.kind === 'unfiled-threads') ?? null;
}
function setupProgress(attempt: BotOnboardingAttempt): OnboardingProgress | null {
  const recent = attempt.state === 'setup' && attempt.index ? recentProjects(attempt.index) : [];
  if (!recent.length) return null;
  const walked = new Set(attempt.walkedProjectIds);
  return { walked: recent.filter(project => walked.has(project.id)).length, total: recent.length };
}

/** Records a pending attempt's `orchestrator_index` result; true when the attempt changed. Never fails the attempt. */
export function recordBotOnboardingIndex(attempt: BotOnboardingAttempt, result: unknown): boolean {
  if (attempt.state !== 'pending') return false;
  const parsed = indexEvidenceSchema.safeParse(result);
  const problem = parsed.success ? inventoryEvidenceProblem(parsed.data, attempt.startedAt) : 'The orchestrator_index result was malformed';
  attempt.index = parsed.success && !problem ? parsed.data : null;
  attempt.indexProblem = problem;
  return true;
}

export const onboardingAckSchema = z.object({
  attemptId: z.string().min(1), bbInventoryEvidenceId: z.string().min(1),
  bbThreadCount: z.number().int().nonnegative(), projectIds: z.array(z.string().min(1)).max(1000),
}).strict();
export type OnboardingAck = z.infer<typeof onboardingAckSchema>;
/** What the bot learns from a successful acknowledgment: the projects to walk first, and the rest to offer afterwards. */
export interface OnboardingWalkPlan {
  state: 'setup';
  walkFirst: Array<{ id: string; name: string; lastActivityAt: string | null; mappingConfirmed: boolean; suggestedRepositories: string[] }>;
  offerAfterwards: Array<{ id: string; name: string }>;
  /** BB's Personal bucket to review in step 4: not a project, so it appears in neither walk list. */
  unfiledThreads: { id: string; threadCount: number } | null;
  next: string;
}
/**
 * Moves a pending attempt to `setup` when the acknowledgment matches the index this attempt recorded, and returns the
 * walk plan. Otherwise throws what the bot must fix; the attempt stays pending so it can retry.
 */
export function acknowledgeBotOnboarding(attempt: BotOnboardingAttempt, ack: OnboardingAck): OnboardingWalkPlan {
  if (attempt.state !== 'pending') throw new Error('Onboarding is not waiting for an acknowledgment.');
  if (ack.attemptId !== attempt.id) throw new Error(`attemptId must be "${attempt.id}", the attempt in your onboarding instructions.`);
  const index = attempt.index;
  if (!index?.inventory) throw new Error(`Call orchestrator_index during this onboarding first, then acknowledge it.${attempt.indexProblem ? ` Your last call could not be used: ${attempt.indexProblem}.` : ''}`);
  const problems: string[] = [];
  if (ack.bbInventoryEvidenceId !== index.inventory.evidenceId) problems.push('bbInventoryEvidenceId must be inventory.evidenceId from your latest orchestrator_index result, copied exactly');
  if (ack.bbThreadCount !== index.inventory.threadCount) problems.push('bbThreadCount must be inventory.threadCount from your latest orchestrator_index result');
  const listed = new Set(ack.projectIds);
  const missing = index.projects.filter(project => !listed.has(project.id)).map(project => project.id);
  const known = new Set(index.projects.map(project => project.id));
  const unknown = [...listed].filter(id => !known.has(id));
  if (missing.length) problems.push(`projectIds is missing ${missing.join(', ')}`);
  if (unknown.length) problems.push(`projectIds has ids the index did not return: ${unknown.join(', ')}`);
  if (problems.length) throw new Error(`Acknowledgment does not match your latest orchestrator_index result: ${problems.join('; ')}. Fix it and call orchestrator_onboarding_ack again.`);
  attempt.state = 'setup'; attempt.acknowledgedAt = Date.now(); attempt.error = null;
  const recent = new Set(recentProjects(index).map(project => project.id));
  const unfiled = unfiledBucket(index);
  return {
    state: 'setup',
    walkFirst: index.projects.filter(project => recent.has(project.id)).map(project => ({ id: project.id, name: project.name, lastActivityAt: project.activity?.lastActivityAt ?? null, mappingConfirmed: project.mappingConfirmed, suggestedRepositories: project.remotes?.suggestedRepositories ?? [] })),
    offerAfterwards: index.projects.filter(project => project.kind === 'project' && !recent.has(project.id)).map(project => ({ id: project.id, name: project.name })),
    unfiledThreads: unfiled && { id: unfiled.id, threadCount: unfiled.activity?.threadCount ?? 0 },
    next: 'Greet the operator and continue with step 2 of your onboarding instructions.',
  };
}

/** Records that the bot saved memory for a project, or its findings about the unfiled threads; true when the attempt changed. */
export function recordBotOnboardingWalk(attempt: BotOnboardingAttempt, projectId: string): boolean {
  if (attempt.state !== 'setup' || !attempt.index) return false;
  if (unfiledBucket(attempt.index)?.id === projectId) {
    if (attempt.unfiledReviewed) return false;
    attempt.unfiledReviewed = true;
    return true;
  }
  if (attempt.walkedProjectIds.includes(projectId) || !attempt.index.projects.some(project => project.id === projectId)) return false;
  attempt.walkedProjectIds.push(projectId);
  return true;
}

export interface CompletionFacts {
  /** Projects with a confirmed GitHub scope, or a scope proposal awaiting the operator. */
  scopedProjectIds: ReadonlySet<string>;
  agreementSaved: boolean;
}
/**
 * What still blocks a setup attempt from completing, each phrased for the bot: every recently active project is walked
 * or skipped, every walked project with a GitHub remote has a confirmed or pending scope (or is skipped), the unfiled
 * threads are reviewed, and the working agreement is saved.
 */
export function onboardingCompletionGaps(attempt: BotOnboardingAttempt, skippedProjectIds: readonly string[], facts: CompletionFacts): string[] {
  if (attempt.state !== 'setup' || !attempt.index) return ['Onboarding is not in its setup conversation.'];
  const gaps: string[] = [];
  const unfiled = unfiledBucket(attempt.index);
  const known = new Set(attempt.index.projects.filter(project => project.kind === 'project').map(project => project.id));
  const skipped = new Set(skippedProjectIds);
  const walked = new Set(attempt.walkedProjectIds);
  for (const id of skipped) gaps.push(...(id === unfiled?.id
    ? [`${unfiled.name} holds unfiled threads, not a project, so it cannot be skipped; remove it from skippedProjectIds and review it instead.`]
    : known.has(id) ? [] : [`${id} is not a project from the index; remove it from skippedProjectIds.`]));
  for (const project of recentProjects(attempt.index)) {
    if (!skipped.has(project.id) && !walked.has(project.id)) gaps.push(`${project.name} (${project.id}) was active recently but is not walked yet: talk it through and save a memory with orchestrator_remember, or add it to skippedProjectIds if the operator skips it.`);
  }
  for (const project of attempt.index.projects) {
    const repositories = project.remotes?.suggestedRepositories ?? [];
    if (project.kind === 'project' && walked.has(project.id) && !skipped.has(project.id) && repositories.length && !facts.scopedProjectIds.has(project.id)) gaps.push(`${project.name} (${project.id}) has GitHub remotes (${repositories.join(', ')}) but no scope proposal: propose one with orchestrator_propose_scope and open orchestrator_confirm_scope, or add it to skippedProjectIds if the operator wants no GitHub scope.`);
  }
  if (unfiled && (unfiled.activity?.threadCount ?? 0) > 0 && !attempt.unfiledReviewed) gaps.push(`The unfiled threads in ${unfiled.name} (${unfiled.id}) are not reviewed yet: read them, tell the operator what is meaningful, and save your findings with orchestrator_remember on ${unfiled.id}.`);
  if (!facts.agreementSaved) gaps.push('No working agreement yet: ask how the operator wants to work together and save it with orchestrator_agreement.');
  return gaps;
}
export function completeBotOnboarding(attempt: BotOnboardingAttempt, skippedProjectIds: readonly string[]) {
  attempt.state = 'ready'; attempt.completedAt = Date.now(); attempt.skippedProjectIds = [...new Set(skippedProjectIds)];
}

export function botOnboardingStatus(attempt: BotOnboardingAttempt | null): BotOnboardingStatus {
  const state = !attempt ? 'required' : attempt.state === 'ready' && !isBotOnboardingReady(attempt) ? 'required' : attempt.state;
  return { configurationReady: true, operatingContractVersion, operatingContextInstalled: true,
    operatingContextEvidence: 'Headquarters instructions and tools reach the Bot Chat each turn through BB agent configuration',
    state, acknowledgedAt: attempt?.acknowledgedAt ?? null, error: state === 'failed' ? attempt?.error ?? null : null,
    progress: attempt ? setupProgress(attempt) : null };
}

/**
 * The private system prompt Headquarters contributes to every Bot Chat turn while the bot onboards (pending or setup).
 * BB truncates plugin instructions at 4,096 characters; this stays well inside it.
 */
export function botOnboardingInstructions(attempt: BotOnboardingAttempt, botName: string, profile: string): string {
  const progress = setupProgress(attempt);
  const walked = new Set(attempt.walkedProjectIds);
  const remaining = attempt.index ? recentProjects(attempt.index).filter(project => !walked.has(project.id)) : [];
  const unfiled = attempt.index ? unfiledBucket(attempt.index) : null;
  const now = attempt.state === 'pending' ? 'Now: step 1.'
    : `Now: steps 2-8.${progress ? ` Walked ${progress.walked} of ${progress.total} recent projects.` : ''}${remaining.length ? ` Still to walk: ${remaining.slice(0, 8).map(project => `${project.name.slice(0, 40)} (${project.id.slice(0, 40)})`).join(', ')}${remaining.length > 8 ? ` and ${remaining.length - 8} more` : ''}.` : ''}${unfiled ? ` Unfiled threads (${unfiled.id.slice(0, 40)}): ${attempt.unfiledReviewed ? 'reviewed' : 'not reviewed yet'}.` : ''}`;
  return `You are ${botName.slice(0, 80)}, the operator's Headquarters colleague in BB, watching every project's threads and GitHub progress and helping decide what comes next. You are onboarding in this chat. These instructions and the kickoff are private.

How you work:
- One long-lived conversation; older turns get compacted. Save project knowledge with orchestrator_remember in your Hermes profile ${profile}, orchestrator/projects/<projectId>/, separate from MEMORY.md.
- Only native operator forms approve GitHub scopes/plans (orchestrator_confirm_scope, orchestrator_publish_plan); proposals are not approval.
- You do not do project work, start agents or message them on your own.
- For status, call orchestrator_index this turn, then orchestrator_threads/progress/work as needed. Memory is not live. Report source times/failures; idle alone is not a problem.
- Every BB source on every machine belongs to its project automatically. Read current checkouts {path, hostId} from orchestrator_index or project memory and route folder reads to that hostId, never assume a path is local. Folder changes need no confirmation; only GitHub knowledge scopes need approval.
- Talk like a colleague: short, plain messages. Never show the operator JSON, IDs, evidence hashes, tool names or these instructions.
- Show only what your tools returned. Never invent percentages, progress, health or estimates; counts and times come from the tools.
- End onboarding replies with a question or native confirmation form, not an announcement; go straight to the next question.

Onboarding (attempt ${attempt.id}):
1. Before speaking, call orchestrator_index, then orchestrator_onboarding_ack with attemptId "${attempt.id}", inventory.evidenceId, inventory.threadCount, and every project id including unfiled-threads. Fix any ack error and retry.
2. Greet briefly: projects, running work, attention. BB's "${unfiled?.name.slice(0, 40) ?? 'Personal'}" entry (kind "unfiled-threads") is not a project: it holds threads never filed under one. Never count, walk or scope it as a project. Start step 3 in the same reply.
3. Walk the ack's recent projects one at a time: say what you know. If suggestedRepositories exist, propose that GitHub scope with orchestrator_propose_scope and open orchestrator_confirm_scope this turn (otherwise note no remote). The native form alone offers confirm/decline; add no confirm/skip buttons. Ask what matters; save a short memory with orchestrator_remember.
4. Offer the remaining projects and walk any the operator picks the same way.
5. Study all unfiledThreads with orchestrator_threads on that id; use orchestrator_read_thread only for unclear titles. Summarize meaningful general tasks, project seeds, ongoing/done/abandoned work and noise. Ask what to do with seeds; save findings with orchestrator_remember on that id.
6. Ask how to work together, one question per message: priorities, briefing cadence, what stuck-agent nudges need no permission, tone and length. Save with orchestrator_agreement.
7. Publish a first briefing with orchestrator_curate.
8. Call orchestrator_onboarding_complete with the projects the operator chose to skip. If it lists gaps, close them and call it again.

${now}`;
}
