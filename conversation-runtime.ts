import type { BbPluginApi, MessageDispatchHookContext, MessageDispatchHookDecision, PluginAgentConfigurationContext } from '@get-bb/plugin-sdk';
import type { ProjectDescription } from './project-descriptions.js';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { operatingContractVersion, type BotOnboardingStatus, type BotProfile, type BotRuntime, type NativeConversationThread, type ObstacleDelivery } from './bot-contract.js';
import { acknowledgeBotOnboarding, botOnboardingAttemptSchema, botOnboardingInstructions, botOnboardingStatus, completeBotOnboarding, isBotOnboardingReady, newBotOnboardingAttempt, onboardingCompletionGaps, onboardingKickoff, recordBotOnboardingIndex, recordBotOnboardingWalk, type BotOnboardingAttempt, type CompletionFacts, type OnboardingAck, type OnboardingWalkPlan } from './bot-onboarding.js';
import type { OrchestratorBotRuntime } from './bots.js';
import { botSelectionSchema, conversationChoiceSchema, type BotSelection, type ConversationChoice, type ConversationIdentity, type ConversationState, type ThreadSelection } from './conversation-contract.js';
import { hermesChatsPluginId, type HermesChatsClient } from './hermes-chats-client.js';
import { redactedOnboardingError } from './onboarding-attempt.js';
import { botFileBatchLimit, hostContract } from './host-contract.js';
import { CASE_CLOSE_TEXT, readCaseControlThreadIds, type CaseBinding, type CaseRouting } from './case-routing.js';
import { createAlignmentRouting, readAlignmentControlThreadIds, type AlignmentBinding, type AlignmentRouting } from './alignment-routing.js';
import { createProjectOnboarding, projectOnboardingOpeningTitle, type ProjectOnboarding } from './project-onboarding.js';
import type { ProjectOnboardingAction, ProjectOnboardingPage, ProjectWalkRecord } from './project-onboarding-contract.js';
import type { ProjectRemotes } from './repo-remotes.js';

const selectionKey = 'conversation/selection-v1';
export const legacyRegistryKey = 'bots/registered-hermes-agent-v1';
/** Thread selections saved before bots could be chosen carry no kind. */
const storedThreadSchema = conversationChoiceSchema.extend({ kind: z.literal('thread').default('thread') }).strict();
const storedSchema = z.object({ revision: z.number().int().nonnegative(), selected: z.union([botSelectionSchema, storedThreadSchema]).nullable() }).strict();
type StoredSelection = z.infer<typeof storedSchema>['selected'];
const legacyProfilesSchema = z.array(z.object({ bot: z.object({ id: z.string(), name: z.string(), hostId: z.string(), homePath: z.string(), providerId: z.string(), threadId: z.string() }) }));
/** Hermes Chats' provider for bot threads. */
const botProviderId = 'hermes-bot';
/** The selected bot's latest onboarding, tied to the Bot Chat thread it ran in. */
const botOnboardingSchema = z.object({ threadId: z.string().min(1), attempt: botOnboardingAttemptSchema }).strict();
type BotOnboarding = z.infer<typeof botOnboardingSchema>;
const botOnboardingKey = (botKey: string) => `conversation/bot-onboarding-v1/${encodeURIComponent(botKey)}`;
/** The bot is listed by Hermes Chats but has no Bot Chat yet; the operator can open one explicitly. */
class BotChatClosed extends Error {}
/**
 * One memory entry, in plugin KV or a bot's Hermes profile, is limited to 100,000 characters for every assistant kind,
 * well inside the host's 1 MB per-file cap; the legacy registered profile keeps only the host cap.
 */
const memoryEntryLimit = 100_000;
/** The original registered bb_orchestrator profile; its durable registrations carry no kind. */
const isLegacyProfile = (profile: BotProfile) => profile.kind === undefined || profile.kind === 'hermes-profile';

/** Public control discovery reads only plugin KV; it never waits for dashboard, inventory, or Nudger startup. */
export async function readHeadquartersControlThreadIds(bb: BbPluginApi): Promise<string[]> {
  const [rawSelection, rawRegistry, caseIds, alignmentIds] = await Promise.all([bb.storage.kv.get<unknown>(selectionKey), bb.storage.kv.get<unknown>(legacyRegistryKey), readCaseControlThreadIds(bb), readAlignmentControlThreadIds(bb)]);
  const selected = rawSelection == null ? null : storedSchema.parse(rawSelection).selected;
  const threadIds = new Set(legacyProfilesSchema.parse(rawRegistry ?? []).map(entry => entry.bot.threadId));
  for (const threadId of caseIds) threadIds.add(threadId);
  for (const threadId of alignmentIds) threadIds.add(threadId);
  if (selected?.kind === 'thread') threadIds.add(selected.threadId);
  // A bot's live Bot Chat is known only to Hermes Chats; its onboarded thread is the last one Headquarters bound.
  const onboarded = selected?.kind === 'bot' ? botOnboardingSchema.safeParse(await bb.storage.kv.get<unknown>(botOnboardingKey(selected.botKey))) : null;
  if (onboarded?.success) threadIds.add(onboarded.data.threadId);
  for (const key of await bb.storage.kv.list('conversation/bot-onboarding-v1/')) {
    const parsed = botOnboardingSchema.safeParse(await bb.storage.kv.get(key));
    if (!parsed.success) continue;
    for (const walk of parsed.data.attempt.projectWalks) if (walk.threadId) threadIds.add(walk.threadId);
  }
  return [...threadIds];
}
export interface ConversationRuntime extends BotRuntime {
  initialize(): Promise<void>;
  refreshLegacy(): Promise<void>;
  selectBot(selection: Omit<BotSelection, 'kind'>, expectedRevision: number): Promise<ConversationState>;
  /** Asks Hermes Chats to open the selected bot's Bot Chat thread; an explicit operator action only. */
  openBotChat(expectedRevision: number): Promise<ConversationState>;
  /** Starts (or with `repair`, restarts) the selected bot's onboarding with a hidden kickoff in its Bot Chat. */
  onboardBot(expectedRevision: number, repair: boolean): Promise<ConversationState>;
  /** Fails a pending bot onboarding whose Bot Chat failed before acknowledging it; a no-op for any other thread. */
  failBotOnboarding(threadId: string, error: string | null): Promise<void>;
  /** The selected bot's onboarding as the dashboard reports it; null without a bound bot selection. */
  botOnboardingStatus(): BotOnboardingStatus | null;
  revision(): number;
  state(): Promise<ConversationState>;
  choices(input: { search: string; offset: number; limit: number }): Promise<{ choices: ConversationChoice[]; offset: number; hasMore: boolean }>;
  select(selection: ConversationIdentity | null, expectedRevision: number): Promise<ConversationState>;
  isRegistered(threadId: string): boolean;
  authorized(threadId: string): Promise<boolean>;
  /** Retained alignment identities are read-only, even after revocation. Filter writes at registration AND execution. */
  isReadOnlyAlignment(threadId: string): boolean;
  alignmentTurn(threadId: string): Pick<AlignmentBinding, 'alignmentKey' | 'generation'> | null;
  triggerAlignment(input: Parameters<AlignmentRouting['trigger']>[0]): Promise<AlignmentBinding>;
  findAlignment(alignmentKey: string): Promise<AlignmentBinding | null>;
  alignmentResult(alignmentKey: string): Promise<AlignmentBinding | null>;
  retireAlignment(alignmentKey: string): Promise<AlignmentBinding>;
  projectOnboardingList(includeSkipped?: boolean, includeCompleted?: boolean): Promise<ProjectOnboardingPage>;
  projectOnboardingAction(input: ProjectOnboardingAction): Promise<ProjectOnboardingPage>;
  projectOnboardingResult(projectId: string): Promise<ProjectWalkRecord | null>;
  refreshProjectScopes(): Promise<void>;
  projectOnboardingTurn(threadId: string): Pick<ProjectWalkRecord, 'projectId' | 'onboardingKey'> & { generation: number } | null;
  /** Schema/instruction exposure only; opening offers do not grant retained execution authority. */
  projectOnboardingOffer(context: PluginAgentConfigurationContext): Pick<ProjectWalkRecord, 'projectId' | 'onboardingKey' | 'generation'> | null;
  authorizeProjectTool(threadId: string, toolName: string, input: unknown): Promise<void>;
  matchesConfiguration(context: PluginAgentConfigurationContext): boolean;
  admitDispatch(context: MessageDispatchHookContext): Promise<MessageDispatchHookDecision>;
  controlThreadIds(): Promise<string[]>;
  routeBlocker(botId: string, obstacle: ObstacleDelivery, expectedRevision?: number): Promise<{ caseGeneration: number | null }>;
  /** True only while the selected bot's onboarding waits for its acknowledgment (or a legacy profile's read-only exchange runs). */
  isOnboarding(threadId: string): boolean;
  recordOnboardingIndex(threadId: string, result: unknown): Promise<void>;
  /** The bot's onboarding stage and private instructions for this turn; null outside a pending or setup onboarding. */
  onboardingTurn(threadId: string): { stage: 'pending' | 'setup'; instructions: string } | null;
  /** Retained source context for a ready selected bot's case, never derived from thread titles or metadata. */
  caseTurn(threadId: string): Pick<CaseBinding, 'sourceThreadId' | 'projectId' | 'caseKey' | 'generation'> | null;
  acknowledgeOnboarding(threadId: string, ack: OnboardingAck): Promise<OnboardingWalkPlan>;
  /** Counts a project as walked when the bot saves its memory during setup. */
  recordOnboardingMemory(threadId: string, projectId: string): Promise<void>;
  /** Completes setup when nothing is missing; otherwise throws the gaps for the bot to close. */
  completeOnboarding(threadId: string, skippedProjectIds: string[], facts: () => Promise<CompletionFacts>): Promise<{ state: 'ready' }>;
  memoryDescription(): string;
}
export function createConversationRuntime({ bb, signal, legacy, hermesChats, cases, onChange, onOnboardingChange, projectOnboarding }: {
  bb: BbPluginApi; signal: AbortSignal; legacy(): Promise<OrchestratorBotRuntime | null>; hermesChats: HermesChatsClient; onChange(): void;
  /** Initialize retained bindings before configuring turns; tool execution always revalidates the live generation. */
  cases?: Pick<CaseRouting, 'bindings' | 'findAuthorizedCase' | 'send'>;
  /** The selected bot's onboarding state or progress changed (not its selection). */
  onOnboardingChange?(): void;
  projectOnboarding?: {
    remotes(): Promise<ProjectRemotes[]>;
    describe?(projectId: string): Promise<ProjectDescription>;
    completion(projectId: string): Promise<{ memoryWritten: boolean; scope: 'none' | 'proposed' | 'confirmed' }>;
    proposalProject(threadId: string, proposalId: string): Promise<string | null>;
  };
}): ConversationRuntime {
  let stored: z.infer<typeof storedSchema> = { revision: 0, selected: null };
  let initialized: Promise<void> | null = null;
  let initializationComplete = false;
  let selectionStored = false;
  let selectionChanging = false;
  let changes: Promise<unknown> = Promise.resolve();
  let legacyRuntime: OrchestratorBotRuntime | null = null;
  let legacyProfiles: BotProfile[] = [];
  const host = bb.hosts.experimental_client({ contract: hostContract });
  /** The selected bot's Hermes profile home as its host last resolved it, per selection revision. Failures are not kept. */
  let botHomeCache: { revision: number; botKey: string; home: Promise<string> } | null = null;
  const legacyIds = new Set<string>();
  /** The selected bot's current Bot Chat; cases retain a separate execution identity and share only its profile authority. */
  let botBinding: { threadId: string; projectId: string; environmentId: string } | null = null;
  let botOnboarding: BotOnboarding | null = null;
  let botOnboardingFor: string | null = null;
  let botOnboardingStart: Promise<ConversationState> | null = null;
  const projectWalks: ProjectOnboarding | null = projectOnboarding ? createProjectOnboarding({
    bb, signal, hermesChats,
    selection: async () => {
      const current = await active(false);
      const selection = stored.selected;
      if (selectionChanging || selection?.kind !== 'bot' || !isBotOnboardingReady(currentBotAttempt())) throw new Error('Project walks require the unchanged ready selected bot.');
      return { botKey: selection.botKey, hostId: selection.hostId, revision: current.revision };
    },
    records: async () => { await active(false); return currentBotAttempt()?.projectWalks ?? []; },
    save: records => serializeChange(async () => {
      const attempt = currentBotAttempt();
      const record = botOnboarding;
      const selection = stored.selected;
      if (!attempt || !record || selection?.kind !== 'bot' || selectionChanging
        || records.some(row => row.botKey !== selection.botKey || row.hostId !== selection.hostId)) throw new Error('Selected project walk authority changed before persistence.');
      attempt.projectWalks = records;
      await saveBotOnboarding(record, botOnboardingKey(selection.botKey));
    }),
    initial: async () => {
      await active(false);
      const attempt = currentBotAttempt();
      if (!attempt) throw new Error('The selected assistant has no completed onboarding state.');
      return { walkedProjectIds: attempt.walkedProjectIds, skippedProjectIds: attempt.skippedProjectIds };
    },
    remotes: projectOnboarding.remotes, completion: projectOnboarding.completion, describe: projectOnboarding.describe,
    isReservedThread: threadId => threadId === selectedId() || alignments.hasThread(threadId) || (cases?.bindings().some(row => row.threadId === threadId) ?? false),
    onChange: onOnboardingChange,
  }) : null;
  const alignments = createAlignmentRouting({ bb, signal, hermesChats,
    isReservedThread: threadId => threadId === selectedId() || projectWalks?.bindingForThread(threadId) != null || (cases?.bindings().some(binding => binding.threadId === threadId) ?? false),
    selection: async () => {
      const current = await active(false);
      const selection = stored.selected;
      return selection?.kind === 'bot' && !selectionChanging && isBotOnboardingReady(currentBotAttempt())
        ? { botKey: selection.botKey, hostId: selection.hostId, revision: current.revision } : null;
    },
  });
  const identity = (thread: Pick<NativeConversationThread, 'id' | 'providerId' | 'projectId' | 'environmentId'>, hostId: string | null): ConversationIdentity => ({ threadId: thread.id, providerId: thread.providerId, projectId: thread.projectId, environmentId: thread.environmentId, hostId });
  const sameIdentity = (a: ConversationIdentity, b: ConversationIdentity) => a.threadId === b.threadId && a.providerId === b.providerId && a.projectId === b.projectId && a.environmentId === b.environmentId && a.hostId === b.hostId;
  function eligible(thread: Pick<NativeConversationThread, 'deletedAt' | 'archivedAt' | 'visibility' | 'parentThreadId' | 'environmentId'>) {
    if (thread.deletedAt !== null || thread.archivedAt !== null || thread.visibility !== 'visible' || thread.parentThreadId !== null) throw new Error('This conversation is deleted, archived, hidden, or a child thread. Choose an existing visible top-level conversation in Headquarters settings.');
    if (!thread.environmentId) throw new Error('This conversation has no established native environment. Open it in BB first, then choose it in Headquarters settings.');
  }
  async function readLegacyRegistry() {
    const registry = legacyProfilesSchema.safeParse(await bb.storage.kv.get<unknown>(legacyRegistryKey) ?? []);
    signal.throwIfAborted();
    if (!registry.success) throw new Error('The original Hermes registry is unreadable. Its home and mappings have not been changed.');
    legacyProfiles = registry.data.map(entry => entry.bot);
    legacyIds.clear();
    for (const profile of legacyProfiles) legacyIds.add(profile.threadId);
  }
  async function initialize() {
    initialized ??= (async () => {
      const raw = await bb.storage.kv.get<unknown>(selectionKey);
      signal.throwIfAborted();
      if (raw !== undefined && raw !== null) { stored = storedSchema.parse(raw); selectionStored = true; }
      // Reading the registry does not touch a host or launch a native session.
      await readLegacyRegistry();
      await alignments.initialize();
      initializationComplete = true;
    })();
    await initialized;
    signal.throwIfAborted();
  }
  function selectedThread(): ThreadSelection | null { return stored.selected?.kind === 'thread' ? stored.selected : null; }
  function selectedId() {
    if (!selectionStored) return legacyProfiles[0]?.threadId ?? null;
    return stored.selected?.kind === 'bot' ? botBinding?.threadId ?? null : selectedThread()?.threadId ?? null;
  }
  /** The selected bot's current-version onboarding attempt in its current Bot Chat, or null when it has none there. */
  function currentBotAttempt(): BotOnboardingAttempt | null {
    return stored.selected?.kind === 'bot' && botBinding && botOnboardingFor === stored.selected.botKey && botOnboarding?.threadId === botBinding.threadId && botOnboarding.attempt.version === operatingContractVersion ? botOnboarding.attempt : null;
  }
  /** The selected bot's attempt when `threadId` is its current Bot Chat; throws for any other caller. */
  function callerBotAttempt(threadId: string) {
    const attempt = currentBotAttempt();
    const record = botOnboarding;
    if (stored.selected?.kind !== 'bot' || !attempt || !record || botBinding?.threadId !== threadId) throw new Error('Onboarding tools belong to the selected bot\'s onboarding in its current Bot Chat.');
    return { attempt, record, key: botOnboardingKey(stored.selected.botKey) };
  }
  /** Persists a changed attempt that is still the selected bot's, and reports the change. */
  async function saveBotOnboarding(record: BotOnboarding, key: string) {
    if (botOnboarding !== record) return;
    await bb.storage.kv.set(key, record);
    onOnboardingChange?.();
  }
  /** The bot acknowledged onboarding in this Bot Chat: its memory and blocker routing open from setup on. */
  function botAcknowledged(threadId: string) {
    const attempt = currentBotAttempt();
    return botBinding?.threadId === threadId && (attempt?.state === 'setup' || isBotOnboardingReady(attempt));
  }
  function retainedCase(threadId: string) {
    if (alignments.hasThread(threadId)) return null;
    const selection = stored.selected;
    if (signal.aborted || selectionChanging || selection?.kind !== 'bot' || !isBotOnboardingReady(currentBotAttempt())) return null;
    return cases?.bindings().find(binding => binding.threadId === threadId && binding.botKey === selection.botKey && binding.hostId === selection.hostId && binding.phase !== 'retired' && binding.caseKey === `case:${binding.sourceThreadId}`) ?? null;
  }
  /** A retained generation and the live Hermes Chats mapping must agree, without minting a case-owned BotProfile. */
  async function authorizeCase(threadId: string, revision: number) {
    const binding = retainedCase(threadId);
    if (!binding || !cases) throw new Error('Only the selected Headquarters conversation or its ready bot cases may use project tools.');
    const live = await cases.findAuthorizedCase(binding.botKey, threadId);
    signal.throwIfAborted();
    const retained = retainedCase(threadId);
    if (revision !== stored.revision || !retained || !live || live.phase === 'retired'
      || [live, retained].some(current => current.botKey !== binding.botKey || current.threadId !== binding.threadId || current.caseKey !== binding.caseKey || current.generation !== binding.generation
        || current.hostId !== binding.hostId || current.environmentId !== binding.environmentId || current.threadProjectId !== binding.threadProjectId
        || current.sourceThreadId !== binding.sourceThreadId || current.projectId !== binding.projectId)) throw new Error('The selected Headquarters case binding or generation changed during authorization.');
    return retained;
  }
  function retainedAlignment(threadId: string) {
    const selection = stored.selected;
    if (signal.aborted || selectionChanging || selection?.kind !== 'bot' || !isBotOnboardingReady(currentBotAttempt())) return null;
    const binding = alignments.bindingForThread(threadId);
    return binding && binding.botKey === selection.botKey && binding.hostId === selection.hostId && ['open', 'submitting', 'submitted'].includes(binding.phase) ? binding : null;
  }
  async function authorizeAlignment(threadId: string, revision: number) {
    const binding = retainedAlignment(threadId);
    if (!binding) throw new Error('Only the ready selected bot has read-only alignment authority.');
    const live = await alignments.findAuthorizedAlignment(binding.botKey, threadId);
    signal.throwIfAborted();
    const retained = retainedAlignment(threadId);
    if (revision !== stored.revision || !live || !retained || JSON.stringify(live) !== JSON.stringify(retained)
      || live.generation !== binding.generation || live.environmentId !== binding.environmentId || live.threadProjectId !== binding.threadProjectId) throw new Error('The selected alignment binding changed during authorization.');
    return retained;
  }
  function retainedProjectWalk(threadId: string) {
    const selection = stored.selected;
    if (signal.aborted || selectionChanging || selection?.kind !== 'bot' || !isBotOnboardingReady(currentBotAttempt())) return null;
    const binding = projectWalks?.bindingForThread(threadId);
    return binding && binding.botKey === selection.botKey && binding.hostId === selection.hostId
      && ['open', 'submitting', 'submitted', 'walked'].includes(binding.phase) ? binding : null;
  }
  async function authorizeProjectWalk(threadId: string, revision: number) {
    const binding = retainedProjectWalk(threadId);
    if (!binding || !projectWalks) throw new Error('Project walk authority requires an exact retained onboarding conversation.');
    const live = await projectWalks.authorize(threadId, revision);
    if (revision !== stored.revision || live.projectId !== binding.projectId || live.generation !== binding.generation
      || live.environmentId !== binding.environmentId || live.threadProjectId !== binding.threadProjectId) throw new Error('Project onboarding identity changed.');
    return live;
  }
  /**
   * The selected Hermes Chats bot's live Bot Chat: the thread Hermes Chats currently binds to the bot's stable key,
   * on the hermes-bot provider, created by Hermes Chats, on the bot's machine. Records it as the binding, or clears
   * the binding and throws why the bot cannot be reached.
   */
  async function resolveBotSelection(selection: BotSelection) {
    const revision = stored.revision;
    const unbind = () => { if (revision === stored.revision && botBinding) { botBinding = null; onChange(); } };
    try {
      const reading = await hermesChats.read();
      signal.throwIfAborted();
      if (!reading.available) throw new Error(`${selection.name} needs the Hermes Chats plugin. ${reading.reason}`);
      const view = reading.bots.find(bot => bot.key === selection.botKey);
      if (!view) throw new Error(`Hermes Chats no longer lists ${selection.name}. Choose another assistant in Headquarters settings.`);
      if (view.hostId !== selection.hostId || view.profile !== selection.profile) throw new Error(`${selection.name}'s machine or Hermes profile changed. Choose it again in Headquarters settings.`);
      if (!view.threadId) throw new BotChatClosed(`Open ${selection.name}'s bot chat to continue.`);
      const thread = await bb.sdk.threads.get({ threadId: view.threadId });
      if (thread.id !== view.threadId || thread.providerId !== botProviderId || thread.originPluginId !== hermesChatsPluginId || thread.deletedAt !== null || thread.archivedAt !== null || thread.parentThreadId !== null || !thread.environmentId) throw new Error(`${selection.name}'s Hermes Chats thread is not its current Bot Chat. Open the bot chat again.`);
      const environment = await bb.sdk.environments.get({ environmentId: thread.environmentId });
      if (environment.hostId !== selection.hostId || environment.projectId !== thread.projectId) throw new Error(`${selection.name}'s Bot Chat runs outside the bot's machine. Open the bot chat again.`);
      if (botOnboardingFor !== selection.botKey) {
        const record = botOnboardingSchema.safeParse(await bb.storage.kv.get<unknown>(botOnboardingKey(selection.botKey)));
        if (revision === stored.revision) { botOnboarding = record.success ? record.data : null; botOnboardingFor = selection.botKey; }
      }
      signal.throwIfAborted();
      if (revision !== stored.revision) throw new Error('Headquarters assistant changed while its bot chat was loading.');
      if (botBinding?.threadId !== thread.id || botBinding.environmentId !== thread.environmentId) { botBinding = { threadId: thread.id, projectId: thread.projectId, environmentId: thread.environmentId }; onChange(); }
      return { thread, environment, view };
    } catch (cause) { unbind(); throw cause; }
  }
  async function choice(thread: NativeConversationThread, hostId: string): Promise<ThreadSelection> {
    const projects = await bb.sdk.projects.list({ includePersonal: true });
    const providers = await bb.sdk.providers.catalog();
    return { kind: 'thread', ...identity(thread, hostId), title: (thread.title || 'Untitled conversation').slice(0, 2000), projectName: (projects.find(project => project.id === thread.projectId)?.name ?? thread.projectId).slice(0, 2000), providerName: (providers.find(provider => provider.id === thread.providerId)?.displayName ?? thread.providerId).slice(0, 2000), legacy: legacyProfiles.some(profile => profile.threadId === thread.id && profile.providerId === thread.providerId) };
  }
  /** A native-memory profile for a selected conversation; memory is namespaced by its thread. */
  function nativeProfile(thread: Pick<NativeConversationThread, 'id' | 'providerId'>, name: string, hostId: string): BotProfile {
    return { id: 'native-' + createHash('sha256').update(thread.id).digest('hex').slice(0, 24), name, hostId, homePath: `Headquarters plugin KV: conversation/memory/${encodeURIComponent(thread.id)}/`, providerId: thread.providerId, threadId: thread.id, kind: 'native' };
  }
  /**
   * A Hermes Chats bot's profile: its id follows the stable bot key, so memory and confirmed mappings survive Hermes Chats
   * rebinding it to a new Bot Chat; project files live in the bot's own Hermes profile home on its machine.
   */
  function hermesBotProfile(selection: BotSelection, threadId: string, homePath: string): BotProfile {
    return { id: 'bot-' + createHash('sha256').update(selection.botKey).digest('hex').slice(0, 24), name: selection.name || selection.profile, hostId: selection.hostId, homePath, providerId: botProviderId, threadId, kind: 'hermes-bot' };
  }
  /** Asks the bot's machine where Hermes keeps its profile; `hostName` only words the failure. */
  async function botHome(selection: BotSelection, hostName: string, revision: number): Promise<string> {
    let entry = botHomeCache;
    if (!entry || entry.revision !== revision || entry.botKey !== selection.botKey) {
      const resolving = { revision, botKey: selection.botKey, home: (async () => {
        const resolved = await host.call('resolveProfile', { profile: selection.profile }, { hostId: selection.hostId, timeoutMs: 45_000, signal });
        if (resolved.name !== selection.profile) throw new Error(`Hermes resolved profile ${resolved.name} instead of ${selection.profile}`);
        return resolved.homePath;
      })() };
      resolving.home.catch(() => { if (botHomeCache === resolving) botHomeCache = null; });
      botHomeCache = entry = resolving;
    }
    try { return await entry.home; }
    catch (cause) {
      signal.throwIfAborted();
      bb.log.warn(`Hermes profile ${selection.profile} on ${selection.hostId} did not resolve: ${cause instanceof Error ? cause.message : String(cause)}`);
      throw new Error(`Could not reach ${selection.name || selection.profile}'s Hermes profile on ${hostName}.`);
    }
  }
  /**
   * The selected assistant. Without `memory`, a bot's Hermes profile home is not resolved (its `homePath` is empty):
   * such a profile serves admission, authorization and listing only; memory operations compare against the resolved
   * profile, so it can never read or write.
   */
  async function active(memory = true) {
    const expectedRevision = initializationComplete ? stored.revision : null;
    await initialize();
    if (expectedRevision !== null && expectedRevision !== stored.revision) throw new Error('Headquarters conversation changed while this request was initializing.');
    if (selectionChanging) throw new Error('Headquarters conversation selection is being saved. Try again after settings finish saving.');
    if (selectionStored && stored.selected?.kind === 'bot') {
      const selection = stored.selected;
      const revision = stored.revision;
      const { thread, view } = await resolveBotSelection(selection);
      if (revision !== stored.revision || selectionChanging) throw new Error('Headquarters assistant changed while its bot chat was loading.');
      const homePath = memory ? await botHome(selection, view.hostName, revision) : '';
      if (revision !== stored.revision || selectionChanging) throw new Error('Headquarters assistant changed while its Hermes profile was loading.');
      const profile = hermesBotProfile(selection, thread.id, homePath);
      return { thread, profile: { ...profile, selectionRevision: revision }, durableProfile: profile, revision, hermesProfile: selection.profile, hostName: view.hostName };
    }
    const id = selectedId();
    if (!id) throw new Error('Choose an existing conversation in Headquarters settings to use chat and project tools. The dashboard works without one.');
    const revision = stored.revision;
    const thread = await bb.sdk.threads.get({ threadId: id });
    eligible(thread);
    const environment = await bb.sdk.environments.get({ environmentId: thread.environmentId! });
    const selected = selectedThread();
    if (selectionStored && (!selected || !sameIdentity(selected, identity(thread, environment.hostId)))) throw new Error('The selected conversation provider, project, host, or environment changed. Explicitly replace it in Headquarters settings.');
    if (environment.projectId !== thread.projectId || environment.status !== 'ready') throw new Error('The selected conversation environment is unavailable or changed. Open or replace it in Headquarters settings.');
    signal.throwIfAborted();
    if (revision !== stored.revision || id !== selectedId()) throw new Error('Headquarters conversation changed while this request was loading. Try the selected conversation again.');
    let profile: BotProfile;
    const original = legacyProfiles.find(profile => profile.threadId === id);
    const usesLegacy = original?.providerId === thread.providerId;
    if (original && !usesLegacy && !selectionStored) throw new Error('The original registered conversation changed provider. Explicitly replace it in Headquarters settings; its original home remains separate.');
    if (usesLegacy) {
      legacyRuntime ??= await legacy();
      if (!legacyRuntime) throw new Error('The registered Hermes conversation needs its original enrolled host and environment. Its home and mappings have not been copied.');
      profile = await legacyRuntime.forCaller(id);
    } else {
      profile = nativeProfile(thread, thread.title || 'Headquarters', environment.hostId);
    }
    if (revision !== stored.revision || id !== selectedId()) throw new Error('Headquarters conversation changed during authorization.');
    return { thread, profile: { ...profile, selectionRevision: revision }, durableProfile: profile, revision, hermesProfile: null, hostName: null };
  }
  async function caller(threadId: string, memory = true) {
    await initialize();
    const revision = stored.revision;
    const selection = stored.selected;
    const boundCase = selection?.kind === 'bot' && cases?.bindings().some(binding => binding.threadId === threadId && binding.botKey === selection.botKey && binding.hostId === selection.hostId && binding.phase !== 'retired');
    const boundAlignment = alignments.hasThread(threadId);
    const boundWalk = projectWalks?.bindingForThread(threadId) != null;
    if (threadId !== selectedId() && !boundCase && !boundAlignment && !boundWalk) throw new Error('Only retained Headquarters conversations may use project tools.');
    const current = await active(memory);
    if (threadId !== current.thread.id) {
      if (boundWalk) await authorizeProjectWalk(threadId, current.revision);
      else if (boundAlignment) await authorizeAlignment(threadId, current.revision);
      else await authorizeCase(threadId, current.revision);
    }
    if (revision !== current.revision || current.revision !== stored.revision || current.thread.id !== selectedId()) throw new Error('Headquarters conversation changed during caller authorization.');
    return boundAlignment || boundWalk ? { ...current.profile, threadId } : current.profile;
  }
  async function authorized(threadId: string) {
    try { await caller(threadId, false); return true; } catch { return false; }
  }
  function memoryPath(profile: BotProfile, relativePath: string) {
    if (!/^orchestrator\/projects\/[A-Za-z0-9_%.-]+\/[A-Za-z0-9_./%-]+$/.test(relativePath) || relativePath.split('/').some(part => part === '.' || part === '..')) throw new Error('Project memory path must stay inside the selected conversation namespace.');
    return `conversation/memory/${encodeURIComponent(profile.threadId)}/${relativePath}`;
  }
  async function verifyProfile(profile: BotProfile) {
    if (profile.selectionRevision !== stored.revision) throw new Error('The requested memory operation belongs to a revoked Headquarters selection.');
    const current = await active();
    if (projectWalks?.bindingForThread(profile.threadId)) {
      await authorizeProjectWalk(profile.threadId, current.revision);
      if (JSON.stringify({ ...current.profile, threadId: profile.threadId }) !== JSON.stringify(profile)) throw new Error('Project walk memory belongs to a different selected bot.');
      return current;
    }
    if (alignments.hasThread(profile.threadId)) {
      await authorizeAlignment(profile.threadId, current.revision);
      if (JSON.stringify({ ...current.profile, threadId: profile.threadId }) !== JSON.stringify(profile)) throw new Error('The requested alignment memory belongs to a different selected bot.');
      return current;
    }
    if (JSON.stringify(current.profile) !== JSON.stringify(profile)) throw new Error('The requested memory belongs to a different selected conversation.');
    return current;
  }
  function serializeChange<T>(operation: () => Promise<T>): Promise<T> {
    const pending = changes.catch(() => undefined).then(operation);
    changes = pending;
    return pending;
  }
  function commitSelection(expectedRevision: number, resolve: () => Promise<StoredSelection>): Promise<ConversationState> {
    return serializeChange(async () => {
      await initialize();
      if (stored.revision !== expectedRevision) throw new Error('Conversation settings changed elsewhere. Reload the selection before saving.');
      const next = { revision: stored.revision + 1, selected: await resolve() };
      signal.throwIfAborted();
      // Invalidate authority before persistence yields; in-flight old-thread requests fail closed.
      const previous = stored; const previousExplicit = selectionStored;
      stored = next; selectionStored = true; selectionChanging = true;
      botBinding = null; botOnboarding = null; botOnboardingFor = null;
      try { await bb.storage.kv.set(selectionKey, next); }
      catch (cause) { stored = previous; selectionStored = previousExplicit; throw cause; }
      finally { selectionChanging = false; }
      onChange();
      return runtime.state();
    });
  }
  const runtime: ConversationRuntime = {
    initialize,
    async refreshLegacy() {
      await initialize();
      await readLegacyRegistry();
      onChange();
    },
    revision: () => stored.revision,
    async state() {
      await initialize();
      const revision = stored.revision;
      if (stored.selected?.kind === 'bot') {
        const selection = stored.selected;
        try {
          const current = await active(false);
          if (revision !== stored.revision) return runtime.state();
          const memory = await botHome(selection, current.hostName ?? selection.hostId, revision).catch(() => `Hermes profile ${selection.profile} (not reachable)`);
          if (revision !== stored.revision) return runtime.state();
          const status = runtime.botOnboardingStatus();
          return { revision, selected: selection, valid: true, error: null, memory,
            bot: { threadId: current.thread.id, needsOpen: false, onboarding: status && { state: status.state, error: status.error, acknowledgedAt: status.acknowledgedAt, progress: status.progress } } };
        } catch (cause) {
          if (revision !== stored.revision) return runtime.state();
          return { revision, selected: selection, valid: false, error: cause instanceof Error ? cause.message : String(cause), memory: null, bot: { threadId: null, needsOpen: cause instanceof BotChatClosed, onboarding: null } };
        }
      }
      let selected = selectedThread();
      if (!selectedId()) return { revision, selected: null, valid: false, error: null, memory: null, bot: null };
      try {
        const original = !selected ? legacyProfiles.find(profile => profile.threadId === selectedId()) : undefined;
        if (original) selected = await choice(await bb.sdk.threads.get({ threadId: original.threadId }), original.hostId);
        const current = await active();
        selected ??= await choice(current.thread, current.profile.hostId);
        if (revision !== stored.revision || current.thread.id !== selectedId()) return runtime.state();
        selected = { ...selected, title: (current.thread.title || 'Untitled conversation').slice(0, 2000) };
        return { revision, selected, valid: true, error: null, memory: current.profile.homePath, bot: null };
      } catch (cause) {
        if (revision !== stored.revision) return runtime.state();
        return { revision, selected, valid: false, error: cause instanceof Error ? cause.message : String(cause), memory: selected?.legacy ? legacyProfiles.find(profile => profile.threadId === selected?.threadId)?.homePath ?? 'Original registered Hermes home (not copied)' : selected ? `Headquarters plugin KV: conversation/memory/${encodeURIComponent(selected.threadId)}/` : null, bot: null };
      }
    },
    async choices({ search, offset, limit }) {
      await initialize();
      const projects = await bb.sdk.projects.list({ includePersonal: true });
      const providers = await bb.sdk.providers.catalog();
      const query = search.trim().toLocaleLowerCase();
      const choices: ConversationChoice[] = [];
      let matched = 0;
      for (let nativeOffset = 0; ; nativeOffset += 100) {
        const page = await bb.sdk.threads.list({ archived: false, includeHidden: false, hasParent: false, offset: nativeOffset, limit: 100, signal });
        for (const thread of page) {
          try { eligible(thread); } catch { continue; }
          if (!thread.environmentHostId) continue;
          const row = { ...identity(thread, thread.environmentHostId), title: (thread.title || 'Untitled conversation').slice(0, 2000), projectName: (projects.find(project => project.id === thread.projectId)?.name ?? thread.projectId).slice(0, 2000), providerName: (providers.find(provider => provider.id === thread.providerId)?.displayName ?? thread.providerId).slice(0, 2000), legacy: legacyProfiles.some(profile => profile.threadId === thread.id && profile.providerId === thread.providerId) };
          if (query && !`${row.title} ${row.providerName} ${row.providerId} ${row.projectName}`.toLocaleLowerCase().includes(query)) continue;
          if (matched++ < offset) continue;
          if (choices.length === limit) return { choices, offset, hasMore: true };
          choices.push(row);
        }
        if (page.length < 100) return { choices, offset, hasMore: false };
      }
    },
    select(selection, expectedRevision) {
      return commitSelection(expectedRevision, async () => {
        if (!selection) return null;
        const thread = await bb.sdk.threads.get({ threadId: selection.threadId });
        eligible(thread);
        const environment = await bb.sdk.environments.get({ environmentId: thread.environmentId! });
        if (!sameIdentity(selection, identity(thread, environment.hostId))) throw new Error('This conversation changed since it was listed. Search again before saving.');
        if (environment.status !== 'ready' || environment.projectId !== thread.projectId) throw new Error('This conversation environment is not ready or its identity changed.');
        return choice(thread, environment.hostId);
      });
    },
    selectBot(selection, expectedRevision) {
      return commitSelection(expectedRevision, async () => {
        if (selection.botKey !== `${selection.hostId}:${selection.profile}`) throw new Error('This bot key does not match its machine and Hermes profile.');
        return botSelectionSchema.parse({ kind: 'bot', ...selection });
      });
    },
    async openBotChat(expectedRevision) {
      await initialize();
      if (stored.revision !== expectedRevision) throw new Error('Conversation settings changed elsewhere. Reload the selection before saving.');
      const selection = stored.selected;
      if (selection?.kind !== 'bot') throw new Error('Opening a bot chat needs a selected Hermes Chats bot.');
      await hermesChats.openThread(selection.botKey);
      signal.throwIfAborted();
      return runtime.state();
    },
    onboardBot(expectedRevision, repair) {
      botOnboardingStart ??= (async () => {
        await initialize();
        if (stored.revision !== expectedRevision) throw new Error('Conversation settings changed elsewhere. Reload the selection before onboarding.');
        const selection = stored.selected;
        if (selection?.kind !== 'bot') throw new Error('Onboarding is for a selected Hermes Chats bot; selected threads need none.');
        const current = await active(false);
        const existing = currentBotAttempt();
        if (!repair && (existing?.state === 'pending' || existing?.state === 'setup' || isBotOnboardingReady(existing))) return runtime.state();
        const providers = await bb.sdk.providers.catalog();
        // The least privilege the bot's provider declares; Hermes Chats' hermes-bot declares only full.
        const modes = providers.find(provider => provider.id === current.thread.providerId)?.info?.capabilities.permissionModes ?? [];
        const permissionMode = modes.includes('accept-edits') ? 'accept-edits' : modes[0];
        if (!permissionMode) throw new Error(`${selection.name}'s provider declares no permission mode for onboarding.`);
        signal.throwIfAborted();
        if (current.revision !== stored.revision || botBinding?.threadId !== current.thread.id) throw new Error('Headquarters assistant changed before onboarding started.');
        const record: BotOnboarding = { threadId: current.thread.id, attempt: newBotOnboardingAttempt() };
        const key = botOnboardingKey(selection.botKey);
        await bb.storage.kv.set(key, record);
        botOnboarding = record; botOnboardingFor = selection.botKey;
        try {
          // The operator never sees the kickoff; the procedure reaches the bot as private per-turn instructions.
          // A just-opened Bot Chat is still running its attach turn, so the kickoff queues behind it.
          await bb.sdk.threads.send({ threadId: record.threadId, input: [{ type: 'text', text: onboardingKickoff(record.attempt.id), mentions: [], visibility: 'agent-only' }], mode: 'queue-if-active', permissionMode, pluginSubmission: { pluginId: bb.pluginId, data: { kind: 'operating-contract-onboarding', selectionRevision: current.revision, attemptId: record.attempt.id } } });
        } catch (cause) {
          record.attempt.state = 'failed'; record.attempt.error = redactedOnboardingError(`Headquarters could not start onboarding in the bot chat: ${cause instanceof Error ? cause.message : String(cause)}`);
          await bb.storage.kv.set(key, record);
          throw cause;
        }
        return runtime.state();
      })().finally(() => { botOnboardingStart = null; });
      return botOnboardingStart;
    },
    async failBotOnboarding(threadId, error) {
      await initialize();
      const attempt = currentBotAttempt();
      const record = botOnboarding;
      if (stored.selected?.kind !== 'bot' || !record || attempt?.state !== 'pending' || record.threadId !== threadId) return;
      attempt.state = 'failed';
      attempt.error = redactedOnboardingError(`The bot chat failed before acknowledging onboarding${error ? `: ${error}` : '.'}`);
      await saveBotOnboarding(record, botOnboardingKey(stored.selected.botKey));
    },
    botOnboardingStatus() {
      if (stored.selected?.kind !== 'bot' || !botBinding) return null;
      return botOnboardingStatus(currentBotAttempt());
    },
    isRegistered: threadId => !signal.aborted && !selectionChanging && (selectedId() === threadId || retainedCase(threadId) !== null || retainedAlignment(threadId) !== null || retainedProjectWalk(threadId) !== null),
    isReadOnlyAlignment: threadId => alignments.hasThread(threadId),
    alignmentTurn(threadId) {
      const binding = retainedAlignment(threadId);
      return binding ? { alignmentKey: binding.alignmentKey, generation: binding.generation } : null;
    },
    triggerAlignment: input => alignments.trigger(input),
    findAlignment: alignmentKey => alignments.find(alignmentKey),
    alignmentResult: alignmentKey => alignments.result(alignmentKey),
    retireAlignment: alignmentKey => alignments.retire(alignmentKey),
    async projectOnboardingList(includeSkipped = false, includeCompleted = false) {
      if (!projectWalks) throw new Error('Project onboarding is unavailable.');
      return projectWalks.list(includeSkipped, includeCompleted);
    },
    async projectOnboardingAction(input) {
      if (!projectWalks) throw new Error('Project onboarding is unavailable.');
      return projectWalks.act(input);
    },
    async projectOnboardingResult(projectId) {
      if (!projectWalks) throw new Error('Project onboarding is unavailable.');
      return projectWalks.result(projectId);
    },
    async refreshProjectScopes() {
      if (projectWalks) await projectWalks.refreshScopes();
    },
    projectOnboardingTurn(threadId) {
      const binding = retainedProjectWalk(threadId);
      return binding?.generation ? { projectId: binding.projectId, onboardingKey: binding.onboardingKey, generation: binding.generation } : null;
    },
    projectOnboardingOffer(context) {
      const selection = stored.selected;
      const attempt = currentBotAttempt();
      if (!projectWalks || signal.aborted || selectionChanging || selection?.kind !== 'bot' || !isBotOnboardingReady(attempt)) return null;
      const retained = retainedProjectWalk(context.thread.id);
      if (retained) return retained.selectionRevision === stored.revision && runtime.matchesConfiguration(context)
        ? { projectId: retained.projectId, onboardingKey: retained.onboardingKey, generation: retained.generation } : null;
      if (context.provider.id !== botProviderId || context.origin.pluginId !== hermesChatsPluginId || context.origin.kind !== null
        || context.host.id !== selection.hostId || context.thread.parentThreadId !== null || context.thread.sourceThreadId !== null) return null;
      const pending = attempt?.projectWalks.find(record => record.phase === 'opening' && record.threadId === null
        && record.botKey === selection.botKey && record.hostId === selection.hostId && record.selectionRevision === stored.revision
        && context.thread.title === projectOnboardingOpeningTitle(record));
      return pending ? { projectId: pending.projectId, onboardingKey: pending.onboardingKey, generation: pending.generation } : null;
    },
    async authorizeProjectTool(threadId, toolName, input) {
      if (!projectWalks?.bindingForThread(threadId)) return;
      const binding = await authorizeProjectWalk(threadId, stored.revision);
      const args = input as Record<string, unknown>;
      if (toolName === 'orchestrator_remember' && binding.mode === 'scope-review') throw new Error('A scope review cannot replace existing project memory.');
      if (toolName === 'orchestrator_confirm_scope') {
        const actual = typeof args.proposalId === 'string' ? await projectOnboarding?.proposalProject(threadId, args.proposalId) : null;
        if (actual !== binding.projectId) throw new Error('Scope confirmation must belong to this project walk.');
      } else if (toolName !== 'orchestrator_index' && toolName !== 'orchestrator_proposals' && args.projectId !== binding.projectId) {
        throw new Error('This onboarding tool is confined to its exact project.');
      }
    },
    authorized,
    matchesConfiguration(context) {
      if (signal.aborted || selectionChanging || context.thread.parentThreadId !== null) return false;
      if (context.thread.id !== selectedId()) {
        const binding = retainedProjectWalk(context.thread.id) ?? retainedAlignment(context.thread.id) ?? retainedCase(context.thread.id);
        return binding !== null && context.provider.id === botProviderId && context.origin.pluginId === hermesChatsPluginId
          && context.host.id === binding.hostId && context.project.id === binding.threadProjectId && context.environment.id === binding.environmentId;
      }
      if (stored.selected?.kind === 'bot') {
        const attempt = currentBotAttempt();
        // Headquarters tools and instructions reach the bot only once onboarding started: pending, setup or ready.
        return botBinding !== null && (attempt?.state === 'pending' || attempt?.state === 'setup' || isBotOnboardingReady(attempt)) && context.provider.id === botProviderId && context.host.id === stored.selected.hostId && context.project.id === botBinding.projectId && context.environment.id === botBinding.environmentId;
      }
      const selected = selectedThread();
      if (!selectionStored) return legacyProfiles.some(profile => profile.threadId === context.thread.id && profile.providerId === context.provider.id && profile.hostId === context.host.id);
      return selected !== null && context.provider.id === selected.providerId && context.project.id === selected.projectId && context.environment.id === selected.environmentId && context.host.id === selected.hostId;
    },
    async admitDispatch(context) {
      await initialize();
      if (projectWalks && stored.selected?.kind === 'bot' && isBotOnboardingReady(currentBotAttempt())) await projectWalks.initialize();
      if (projectWalks?.bindingForThread(context.thread.id)) {
        try {
          const current = await active(false);
          const binding = await authorizeProjectWalk(context.thread.id, current.revision);
          const submission = z.object({ kind: z.literal('project-onboarding-initial'), mode: z.enum(['walk', 'scope-review']), selectionRevision: z.number().int().nonnegative(), projectId: z.string(), onboardingKey: z.string(), generation: z.number().int().positive(), requestToken: z.string().uuid() }).strict().parse(context.experimental_submission?.data);
          if (context.experimental_submission?.pluginId !== bb.pluginId || submission.selectionRevision !== current.revision
            || submission.mode !== binding.mode || submission.projectId !== binding.projectId || submission.onboardingKey !== binding.onboardingKey || submission.generation !== binding.generation
            || submission.requestToken !== binding.requestToken || !['submitting', 'submitted'].includes(binding.phase) || context.input.text !== binding.text) throw new Error('Project walk dispatch must match its exact retained submission.');
          if (context.thread.providerId !== botProviderId || context.thread.originPluginId !== hermesChatsPluginId || context.thread.parentThreadId !== null
            || context.thread.visibility !== 'hidden' || context.thread.archivedAt !== null || context.thread.deletedAt !== null
            || context.thread.projectId !== binding.threadProjectId || context.thread.environmentId !== binding.environmentId
            || context.requestedExecution.providerId !== botProviderId || context.project.id !== binding.threadProjectId || context.environment?.id !== binding.environmentId || context.host?.id !== binding.hostId) throw new Error('Project walk native execution identity changed.');
          return { action: 'proceed' };
        } catch (cause) { return { action: 'reject', message: cause instanceof Error ? cause.message : String(cause) }; }
      }
      // Alignment turns have a dedicated admission path: no user/chat/case fallback, even when revoked.
      if (runtime.isReadOnlyAlignment(context.thread.id)) {
        try {
          const current = await active(false);
          const binding = await authorizeAlignment(context.thread.id, current.revision);
          const submission = z.object({ kind: z.literal('alignment-initial'), selectionRevision: z.number().int().nonnegative(), alignmentKey: z.string(), generation: z.number().int().positive(), requestToken: z.string().uuid() }).strict().parse(context.experimental_submission?.data);
          if (context.experimental_submission?.pluginId !== bb.pluginId || submission.selectionRevision !== current.revision
            || submission.alignmentKey !== binding.alignmentKey || submission.generation !== binding.generation || submission.requestToken !== binding.requestToken
            || !['submitting', 'submitted'].includes(binding.phase) || context.input.text !== binding.text) throw new Error('Alignment dispatch must be its exact retained initial submission.');
          if (context.thread.providerId !== botProviderId || context.thread.originPluginId !== hermesChatsPluginId || context.thread.visibility !== 'hidden'
            || context.thread.parentThreadId !== null || context.thread.archivedAt !== null || context.thread.deletedAt !== null
            || context.thread.projectId !== binding.threadProjectId || context.thread.environmentId !== binding.environmentId
            || context.requestedExecution.providerId !== botProviderId || context.project.id !== binding.threadProjectId || context.environment?.id !== binding.environmentId || context.host?.id !== binding.hostId) throw new Error('Alignment dispatch native execution identity changed.');
          return { action: 'proceed' };
        } catch (cause) { return { action: 'reject', message: cause instanceof Error ? cause.message : String(cause) }; }
      }
      const rootOrigin = context.origin === 'plugin' && context.originPluginId === bb.pluginId;
      const admissionRevision = stored.revision;
      let submittedRevision: number | null = null;
      const ownSend = context.experimental_submission?.pluginId === bb.pluginId || rootOrigin;
      const submission = ownSend ? z.object({ kind: z.enum(['headquarters-chat', 'changed-blocker', 'operating-contract-onboarding', 'case-close', 'confirmation-reopened', 'cofounder-leo-event']), selectionRevision: z.number().int().nonnegative(),
        attemptId: z.string().optional(), caseKey: z.string().min(1).optional(), generation: z.number().int().positive().optional(), proposalId: z.string().uuid().optional(), eventId: z.string().min(1).max(200).optional() }).safeParse(context.experimental_submission?.data) : null;
      if (ownSend) {
        // Before selection existed, dashboard user packets carried no submission data. Only the unchanged original registry may admit them.
        const originalUserPacket = rootOrigin && context.experimental_submission?.data == null && !selectionStored && stored.revision === 0 && context.thread.id === selectedId() && legacyProfiles.some(profile => profile.threadId === context.thread.id && profile.providerId === context.thread.providerId);
        if (submission?.success ? submission.data.selectionRevision !== stored.revision : !originalUserPacket) return { action: 'reject', message: 'Headquarters selection changed before this send was admitted.' };
        submittedRevision = submission?.success ? submission.data.selectionRevision : 0;
        if (submission?.success && submission.data.kind === 'confirmation-reopened' && !submission.data.proposalId) return { action: 'reject', message: 'A reopened confirmation notification must name its exact proposal.' };
        if (submission?.success && submission.data.kind === 'cofounder-leo-event') {
          const trusted = z.object({ kind: z.literal('cofounder-leo-event'), selectionRevision: z.number().int().nonnegative(), caseKey: z.string().min(1), generation: z.number().int().positive(), eventId: z.string().min(1).max(200) }).strict().safeParse(context.experimental_submission?.data);
          if (!trusted.success || context.experimental_submission?.pluginId !== bb.pluginId) return { action: 'reject', message: 'Trusted operator events require an exact case submission from Headquarters.' };
        }
        if (submission?.success && submission.data.kind === 'operating-contract-onboarding') {
          const attempt = currentBotAttempt();
          if (stored.selected?.kind !== 'bot' || context.thread.id !== botBinding?.threadId || attempt?.state !== 'pending' || attempt.id !== submission.data.attemptId || context.input.text !== onboardingKickoff(attempt.id)) return { action: 'reject', message: 'Onboarding does not match the selected bot\'s pending onboarding kickoff.' };
        }
      }
      // After a restart the bot's Bot Chat is learned again on its first dispatch.
      if (selectionStored && stored.selected?.kind === 'bot' && context.thread.providerId === botProviderId && context.thread.id !== selectedId()) await resolveBotSelection(stored.selected).catch(() => undefined);
      if (context.thread.id !== selectedId() && !retainedCase(context.thread.id)) {
        if (ownSend) return { action: 'reject', message: 'Headquarters conversation selection changed. This old-thread send is no longer authorized.' };
        if (legacyProfiles.some(profile => profile.threadId === context.thread.id && profile.providerId === context.thread.providerId)) {
          legacyRuntime ??= await legacy();
          return legacyRuntime ? legacyRuntime.admitDispatch(context) : { action: 'reject', message: 'The registered Hermes profile is unavailable; its original home is preserved.' };
        }
        return { action: 'proceed' };
      }
      try {
        const current = await active(false);
        if (context.thread.id !== current.thread.id) {
          const binding = await authorizeCase(context.thread.id, current.revision);
          if (context.thread.providerId !== botProviderId || context.thread.originPluginId !== hermesChatsPluginId || context.thread.parentThreadId !== null
            || context.thread.archivedAt !== null || context.thread.deletedAt !== null || context.thread.projectId !== binding.threadProjectId || context.thread.environmentId !== binding.environmentId
            || context.requestedExecution.providerId !== botProviderId || context.project.id !== binding.threadProjectId || context.environment?.id !== binding.environmentId || context.host?.id !== binding.hostId) throw new Error('The case execution identity no longer matches its retained binding.');
          if (ownSend && (!submission?.success || submission.data.kind !== 'changed-blocker' && submission.data.kind !== 'case-close' && submission.data.kind !== 'confirmation-reopened' && submission.data.kind !== 'cofounder-leo-event'
            || submission.data.caseKey !== binding.caseKey || submission.data.generation !== binding.generation)) throw new Error('Headquarters case sends require the exact retained case key and generation.');
          if (submission?.success && submission.data.kind === 'case-close' && (binding.phase !== 'closing' || context.input.text !== CASE_CLOSE_TEXT)) throw new Error('The case close does not match this case\'s requested closing turn.');
        } else {
          if (submission?.success && (submission.data.kind === 'case-close' || submission.data.kind === 'cofounder-leo-event' || submission.data.caseKey !== undefined || submission.data.generation !== undefined)) throw new Error('A case send must stay in its own case conversation, never Bot Chat.');
          if (context.requestedExecution.providerId !== current.profile.providerId || context.project.id !== current.thread.projectId || context.environment?.id !== current.thread.environmentId || context.host?.id !== current.profile.hostId) throw new Error('Selected conversation execution identity changed. Replace it explicitly in Headquarters settings.');
        }
        const decision = isLegacyProfile(current.profile) && legacyRuntime ? await legacyRuntime.admitDispatch(context) : { action: 'proceed' as const };
        if (admissionRevision !== current.revision || submittedRevision !== null && submittedRevision !== current.revision || current.revision !== stored.revision || current.thread.id !== selectedId()) throw new Error('Headquarters conversation changed before native dispatch admission completed.');
        return decision;
      } catch (cause) {
        // A Hermes Chats bot's own chat is never blocked by Headquarters; without a valid binding it just gets no Headquarters tools.
        if (!ownSend && stored.selected?.kind === 'bot') return { action: 'proceed' };
        return { action: 'reject', message: cause instanceof Error ? cause.message : String(cause) };
      }
    },
    async controlThreadIds() {
      await initialize();
      if (projectWalks && stored.selected?.kind === 'bot') await projectWalks.initialize().catch(() => undefined);
      return [...new Set([...legacyIds, ...selectedId() ? [selectedId()!] : [], ...await readCaseControlThreadIds(bb), ...await readAlignmentControlThreadIds(bb), ...(projectWalks?.bindings().flatMap(row => row.threadId ? [row.threadId] : []) ?? [])])];
    },
    async list() {
      await initialize();
      if (!selectedId() && stored.selected?.kind !== 'bot') return [];
      if (legacyIds.has(selectedId()!) && (!selectionStored || selectedThread()?.legacy)) {
        try { eligible(await bb.sdk.threads.get({ threadId: selectedId()! })); return legacyProfiles.filter(profile => profile.threadId === selectedId()).map(profile => ({ ...profile, selectionRevision: stored.revision })); } catch { return []; }
      }
      try { return [(await active()).profile]; }
      catch {
        // A bot whose Hermes profile is unreachable still chats; its knowledge reports the failure.
        if (stored.selected?.kind !== 'bot') return [];
        try { return [(await active(false)).profile]; } catch { return []; }
      }
    },
    async get(botId) { const current = await active(); if (current.profile.id !== botId) throw new Error('Only the currently selected Headquarters conversation is authorized.'); return current.profile; },
    forCaller: caller,
    caseTurn(threadId) {
      const binding = retainedCase(threadId);
      return binding ? { sourceThreadId: binding.sourceThreadId, projectId: binding.projectId, caseKey: binding.caseKey, generation: binding.generation } : null;
    },
    async readFiles(profile, relativePaths) {
      const current = await verifyProfile(profile);
      const walk = retainedProjectWalk(profile.threadId);
      if (walk && relativePaths.some(path => !path.startsWith(`orchestrator/projects/${encodeURIComponent(walk.projectId)}/`))) throw new Error('Project walk reads are confined to its project memory.');
      let contents: Array<string | null>;
      if (isLegacyProfile(profile) && legacyRuntime) contents = await legacyRuntime.readFiles(current.durableProfile, relativePaths);
      else if (profile.kind === 'hermes-bot') {
        const batches: string[][] = [];
        for (let index = 0; index < relativePaths.length; index += botFileBatchLimit) batches.push(relativePaths.slice(index, index + botFileBatchLimit));
        const results: Array<Array<string | null>> = new Array(batches.length);
        let next = 0;
        // At most four helper processes per read on the bot's machine; typical snapshots fit in one batch.
        await Promise.all(Array.from({ length: Math.min(4, batches.length) }, async () => {
          while (next < batches.length) {
            const index = next++;
            const result = (await host.call('readProfileFiles', { profile: current.hermesProfile!, homePath: current.durableProfile.homePath, relativePaths: batches[index]! }, { hostId: current.durableProfile.hostId, timeoutMs: 45_000, signal })).contents;
            if (result.length !== batches[index]!.length) throw new Error('Host returned a mismatched memory batch');
            results[index] = result;
          }
        }));
        contents = results.flat();
      } else contents = await Promise.all(relativePaths.map(async path => await bb.storage.kv.get<string>(memoryPath(profile, path)) ?? null));
      if (current.revision !== stored.revision) throw new Error('Headquarters selection changed during the memory read.');
      return contents;
    },
    withAuthority(profile, commit, access = 'write') {
      if (access !== 'read' && runtime.isReadOnlyAlignment(profile.threadId)) throw new Error('Alignment project authority is read-only.');
      return serializeChange(async () => {
        await verifyProfile(profile);
        return commit();
      });
    },
    async writeFile(profile, relativePath, content) {
      if (runtime.isReadOnlyAlignment(profile.threadId)) throw new Error('Alignment project memory is read-only.');
      return serializeChange(async () => {
        const current = await verifyProfile(profile);
        const walk = retainedProjectWalk(profile.threadId);
        if (walk && (!relativePath.startsWith(`orchestrator/projects/${encodeURIComponent(walk.projectId)}/`) || walk.mode === 'scope-review' && relativePath.endsWith('/memory.json'))) throw new Error('Project walk writes are confined to the current project and walk mode.');
        if (isLegacyProfile(profile) && legacyRuntime) return legacyRuntime.writeFile(current.durableProfile, relativePath, content);
        if (content.length > memoryEntryLimit) throw new Error('Project memory is limited to 100,000 characters per entry.');
        if (profile.kind === 'hermes-bot') {
          if (!botAcknowledged(current.thread.id)) throw new Error('Project memory stays read-only until the bot acknowledges onboarding in this Bot Chat.');
          await host.call('writeProfileFile', { profile: current.hermesProfile!, homePath: current.durableProfile.homePath, relativePath, content }, { hostId: current.durableProfile.hostId, timeoutMs: 45_000, signal });
          return;
        }
        // Selection commits use this same queue, including the persistence await.
        await bb.storage.kv.set(memoryPath(profile, relativePath), content);
      });
    },
    async routeBlocker(botId, obstacle, expectedRevision = stored.revision) {
      const current = await active(false);
      if (current.revision !== expectedRevision) throw new Error('Headquarters selection changed before blocker delivery.');
      if (current.profile.id !== botId || !obstacle.text.trim()) throw new Error('Blocker reporting requires the current selected conversation and source text.');
      if (isLegacyProfile(current.profile) && legacyRuntime) {
        if (legacyRuntime.isOnboarding(current.thread.id)) throw new Error('Read-only Hermes onboarding cannot receive project blocker work.');
        const status = await legacyRuntime.status(botId);
        if (!status.ready) throw new Error(status.reason ?? 'The selected Hermes profile policy is not ready.');
      }
      if (stored.selected?.kind === 'bot' && !isBotOnboardingReady(currentBotAttempt())) throw new Error('Onboard the selected bot before it receives project blocker work.');
      signal.throwIfAborted();
      if (current.revision !== stored.revision || current.thread.id !== selectedId()) throw new Error('Headquarters selection changed before blocker delivery.');
      if (stored.selected?.kind === 'bot') {
        if (!cases) throw new Error('Hermes case routing is unavailable. Project obstacles cannot be sent to Bot Chat.');
        const selection = stored.selected;
        const sourceThread = await bb.sdk.threads.get({ threadId: obstacle.sourceThreadId });
        signal.throwIfAborted();
        if (sourceThread.projectId !== obstacle.projectId) throw new Error('The obstacle source thread no longer belongs to its attributed project.');
        if (current.revision !== stored.revision || stored.selected !== selection || current.thread.id !== selectedId()) throw new Error('Headquarters selection changed before case delivery.');
        const target = await cases.send({ botKey: selection.botKey, hostId: selection.hostId, sourceThreadId: obstacle.sourceThreadId, projectId: obstacle.projectId,
          title: sourceThread.title || obstacle.sourceThreadId, text: `Source: ${obstacle.source}\n\n${obstacle.text}`, selectionRevision: current.revision, stopId: obstacle.stopId, deliveryId: obstacle.id });
        return { caseGeneration: target.generation };
      }
      const text = `sourceThreadId: ${obstacle.sourceThreadId}\nprojectId: ${obstacle.projectId}\nSource: ${obstacle.source}\n\n${obstacle.text}`;
      await bb.sdk.threads.send({ threadId: current.thread.id, input: [{ type: 'text', text, mentions: [] }], mode: 'queue-if-active', pluginSubmission: { pluginId: bb.pluginId, data: { kind: 'changed-blocker', botId, selectionRevision: current.revision } } });
      return { caseGeneration: null };
    },
    isOnboarding: threadId => stored.selected?.kind === 'bot'
      ? botBinding?.threadId === threadId && currentBotAttempt()?.state === 'pending'
      : (!selectionStored || selectedThread()?.legacy === true) && (legacyRuntime?.isOnboarding(threadId) ?? false),
    async recordOnboardingIndex(threadId, result) {
      if (stored.selected?.kind !== 'bot') {
        if (runtime.isOnboarding(threadId)) await legacyRuntime?.recordOnboardingIndex(threadId, result);
        return;
      }
      const record = botOnboarding;
      const attempt = currentBotAttempt();
      if (record && attempt && botBinding?.threadId === threadId && recordBotOnboardingIndex(attempt, result)) await saveBotOnboarding(record, botOnboardingKey(stored.selected.botKey));
    },
    onboardingTurn(threadId) {
      const selection = stored.selected;
      const attempt = currentBotAttempt();
      if (selection?.kind !== 'bot' || botBinding?.threadId !== threadId || !attempt || attempt.state !== 'pending' && attempt.state !== 'setup') return null;
      return { stage: attempt.state, instructions: botOnboardingInstructions(attempt, selection.name || selection.profile, selection.profile) };
    },
    async acknowledgeOnboarding(threadId, ack) {
      const { attempt, record, key } = callerBotAttempt(threadId);
      const plan = acknowledgeBotOnboarding(attempt, ack);
      await saveBotOnboarding(record, key);
      return plan;
    },
    async recordOnboardingMemory(threadId, projectId) {
      if (projectWalks?.bindingForThread(threadId)) { await projectWalks.recordMemory(threadId, projectId); return; }
      if (stored.selected?.kind !== 'bot' || botBinding?.threadId !== threadId) return;
      const record = botOnboarding;
      const attempt = currentBotAttempt();
      if (record && attempt && recordBotOnboardingWalk(attempt, projectId)) await saveBotOnboarding(record, botOnboardingKey(stored.selected.botKey));
    },
    async completeOnboarding(threadId, skippedProjectIds, facts) {
      const { attempt, record, key } = callerBotAttempt(threadId);
      if (attempt.state !== 'setup') throw new Error(attempt.state === 'pending' ? 'Acknowledge onboarding with orchestrator_onboarding_ack first.' : 'Onboarding is not in its setup conversation.');
      const gaps = onboardingCompletionGaps(attempt, skippedProjectIds, await facts());
      if (currentBotAttempt() !== attempt) throw new Error('Onboarding restarted meanwhile; follow the current onboarding instructions.');
      if (gaps.length) throw new Error(`Onboarding is not complete yet:\n- ${gaps.join('\n- ')}`);
      completeBotOnboarding(attempt, skippedProjectIds);
      await saveBotOnboarding(record, key);
      return { state: 'ready' };
    },
    memoryDescription: () => stored.selected?.kind === 'bot'
      ? `Headquarters project files (orchestrator/projects/) live in your own Hermes profile ${stored.selected.profile}, written only through these tools; your Hermes MEMORY.md stays separate and untouched. Provider credentials and model are untouched.`
      : selectedThread()?.legacy || !selectionStored && legacyProfiles.length > 0 ? 'Memory remains in the original registered Hermes home. No mappings or files are copied.' : 'Project memory is confined to Headquarters plugin KV, separately namespaced by the selected thread. Provider credentials, model, home, and existing memory are untouched.',
  };
  return runtime;
}
