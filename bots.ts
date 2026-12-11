import type { BbPluginApi, ExperimentalPluginProviderEnvContext, ExperimentalPluginProviderEnvEntry, MessageDispatchHookContext } from '@get-bb/plugin-sdk';
import { createHash, randomUUID } from 'node:crypto';
import { isAbsolute } from 'node:path';
import { z } from 'zod';
import { legacyOperatingContractVersion as operatingContractVersion, type BotOnboardingStatus, type BotProfile, type BotRuntime } from './bot-contract.js';
import { hostContract, botFileBatchLimit, discoveredProfileSchema, bindingSchema, profileNameSchema, type DiscoveredProfile, type HostBotBinding, type ProfileStatus } from './host-contract.js';
import { applyOnboardingIndex, hasAcknowledgment, newOnboardingAttempt, onboardingAttemptSchema, onboardingPrompt, settleOnboardingAttempt, type OnboardingAttempt } from './onboarding-attempt.js';

/** BB's built-in stock Hermes Agent provider (`hermes acp`); HERMES_HOME selects the bb_orchestrator profile. */
export const hermesAgentProviderId = 'acp-hermes-agent';
// Registrations bound to the retired plugin-owned provider live under older keys; they are ignored, never migrated.
const registryKey = 'bots/registered-hermes-agent-v1';
const ticketKey = 'bots/onboarding-ticket-hermes-agent-v1';
/**
 * Whether a Hermes Agent thread belongs to Orchestrator without a live runtime: this plugin created it
 * (onboarding) or the durable registry names it. Every other Hermes Agent thread is foreign.
 */
export async function claimsOrchestratorThread(bb: BbPluginApi, thread: { id: string; originPluginId: string | null }): Promise<boolean> {
  if (thread.originPluginId === bb.pluginId) return true;
  const registry = z.array(z.object({ bot: z.object({ threadId: z.string() }) })).safeParse(await bb.storage.kv.get<unknown>(registryKey) ?? []);
  return registry.success && registry.data.some(entry => entry.bot.threadId === thread.id);
}
export interface BotRuntimeOptions { bb: BbPluginApi; legacyHostId: string; projectId: string; environmentId: string; signal?: AbortSignal }
const legacySubject = 'existing bb_orchestrator conversation';
interface RegisteredBot { bot: BotProfile; binding: HostBotBinding; bindingDir: string; onboarding: boolean; onboardingAttempt: OnboardingAttempt | null }
const registeredBotSchema = z.object({
  bot: z.object({ id: z.string().min(1), name: profileNameSchema, hostId: z.string().min(1), homePath: z.string().min(1), providerId: z.string().min(1), threadId: z.string().min(1) }),
  binding: bindingSchema, bindingDir: z.string(), onboarding: z.boolean().default(false), onboardingAttempt: onboardingAttemptSchema.nullable().default(null),
});
const ticketSchema = z.object({ token: z.string().uuid(), profile: discoveredProfileSchema, cwd: z.string(), threadId: z.string().nullable() });
export interface BotPreparation { profile: DiscoveredProfile; status: ProfileStatus; bot: BotProfile | null }
export interface OrchestratorBotRuntime extends BotRuntime {
  discover(): Promise<DiscoveredProfile[]>;
  sourceInfo(): Promise<{ machineName: string; sourceRevision: string; bindingDir: string; profiles: DiscoveredProfile[] }>;
  profileStatus(name: string): Promise<ProfileStatus>;
  prepare(name?: string): Promise<BotPreparation>;
  attachExisting(threadId: string): Promise<BotPreparation>;
  onboard(options?: { resumeRejected?: boolean; repair?: boolean }): Promise<BotPreparation>;
  onboardingStatus(botId: string): Promise<BotOnboardingStatus>;
  recordOnboardingIndex(threadId: string, result: unknown): Promise<void>;
  admitDispatch(context: MessageDispatchHookContext): Promise<{ action: 'proceed' } | { action: 'reject'; message: string }>;
  isOnboarding(threadId: string): boolean;
  isRegistered(threadId: string): boolean;
  finishOnboarding(threadId: string): Promise<void>;
  /** HERMES_HOME for the registered/onboarding conversation; [] for every other Hermes Agent thread. */
  hermesEnvironment(context: ExperimentalPluginProviderEnvContext): Promise<ExperimentalPluginProviderEnvEntry[]>;
  status(botId: string): Promise<ProfileStatus>;
}

export function createBotRuntime({ bb, legacyHostId, projectId, environmentId, signal }: BotRuntimeOptions): OrchestratorBotRuntime {
  const host = bb.hosts.experimental_client({ contract: hostContract });
  const callOptions = { hostId: legacyHostId, timeoutMs: 45_000, signal };
  const records = new Map<string, RegisteredBot>();
  const botId = 'hermes-' + createHash('sha256').update(legacyHostId + ':bb_orchestrator').digest('hex').slice(0, 24);
  let loading: Promise<void> | undefined;
  let onboarding: Promise<BotPreparation> | undefined;
  const byThread = (threadId: string) => [...records.values()].find(entry => entry.bot.threadId === threadId);
  const save = () => { signal?.throwIfAborted(); return bb.storage.kv.set(registryKey, [...records.values()]); };
  // Read-only checks run concurrently but are judged in their original order, so failures stay deterministic.
  const fulfilled = <T>(result: PromiseSettledResult<T>): T => { if (result.status === 'rejected') throw result.reason; return result.value; };
  function validateEnvironment(machineResult: PromiseSettledResult<{ id: string; name: string }>, environmentResult: PromiseSettledResult<{ id: string; hostId: string; projectId: string; path?: string | null }>) {
    const machine = fulfilled(machineResult);
    if (machine.id !== legacyHostId) throw new Error('Headquarters profile operations require the configured enrolled host');
    const environment = fulfilled(environmentResult);
    if (environment.id !== environmentId || environment.hostId !== legacyHostId || environment.projectId !== projectId || !environment.path || !isAbsolute(environment.path)) throw new Error('The Headquarters environment must belong to its project on the configured host with an absolute checkout path');
    return environment as typeof environment & { path: string };
  }
  async function validateHostEnvironment() {
    signal?.throwIfAborted();
    const [machine, environment] = await Promise.allSettled([bb.sdk.hosts.get({ hostId: legacyHostId }), bb.sdk.environments.get({ environmentId })]);
    signal?.throwIfAborted();
    return validateEnvironment(machine, environment);
  }
  async function load() {
    signal?.throwIfAborted();
    loading ??= (async () => {
      const stored = z.array(registeredBotSchema).parse(await bb.storage.kv.get<unknown>(registryKey) ?? []);
      signal?.throwIfAborted();
      for (const entry of stored) {
        const binding = entry.binding;
        if (binding.hostId !== legacyHostId || binding.projectId !== projectId || binding.environmentId !== environmentId) continue;
        if (entry.bot.id !== botId || entry.bot.threadId !== binding.threadId || entry.bot.hostId !== binding.hostId || entry.bot.homePath !== binding.homePath || entry.bot.providerId !== hermesAgentProviderId || binding.providerId !== hermesAgentProviderId || entry.bot.name !== binding.profileName) throw new Error('Stored bot identity is inconsistent');
        if (records.size) throw new Error('Only one bb_orchestrator conversation may be registered');
        entry.onboarding = !hasAcknowledgment(entry.onboardingAttempt);
        records.set(entry.bot.id, entry);
      }
    })();
    await loading;
    signal?.throwIfAborted();
  }
  function validateThread(thread: { id: string; providerId: string; projectId: string; environmentId: string | null; parentThreadId: string | null; visibility: string; deletedAt: number | null; archivedAt: number | null }, expectedId: string, pendingReuse = false) {
    signal?.throwIfAborted();
    if (thread.id !== expectedId || thread.providerId !== hermesAgentProviderId || thread.projectId !== projectId || (thread.environmentId !== environmentId && !(pendingReuse && thread.environmentId === null)) || thread.parentThreadId !== null || thread.visibility !== 'visible' || thread.deletedAt !== null || thread.archivedAt !== null) throw new Error('Bot caller is not the registered visible top-level ACP conversation');
  }
  async function registered(id: string): Promise<RegisteredBot> {
    await load();
    const record = records.get(id); if (!record) throw new Error('Unknown registered orchestrator bot');
    signal?.throwIfAborted();
    const [machine, environmentResult, thread, profileResult] = await Promise.allSettled([
      bb.sdk.hosts.get({ hostId: legacyHostId }), bb.sdk.environments.get({ environmentId }),
      bb.sdk.threads.get({ threadId: record.bot.threadId }), host.call('prepareProfile', { name: 'bb_orchestrator' }, callOptions),
    ]);
    signal?.throwIfAborted();
    const environment = validateEnvironment(machine, environmentResult);
    validateThread(fulfilled(thread), record.bot.threadId);
    const profile = fulfilled(profileResult);
    if (profile.homePath !== record.bot.homePath) throw new Error('Registered Hermes profile home changed');
    if (environment.path !== record.binding.cwd) throw new Error('Registered bot environment checkout changed');
    // The binding write stays strictly after every identity check above.
    const registration = await host.call('registerBot', record.binding, callOptions);
    signal?.throwIfAborted();
    if (record.bindingDir !== registration.bindingDir) { record.bindingDir = registration.bindingDir; await save(); }
    return record;
  }
  function bind(threadId: string, profile: DiscoveredProfile, cwd: string, isOnboarding: boolean) {
    signal?.throwIfAborted();
    const existing = records.get(botId);
    if (existing && existing.bot.threadId !== threadId) throw new Error('Cannot create or attach a second bb_orchestrator conversation');
    if (existing) return existing;
    const bot: BotProfile = { id: botId, name: 'bb_orchestrator', hostId: legacyHostId, homePath: profile.homePath, providerId: hermesAgentProviderId, threadId };
    const record: RegisteredBot = { bot, binding: { profileName: 'bb_orchestrator' as const, homePath: profile.homePath, providerId: hermesAgentProviderId, threadId, hostId: legacyHostId, environmentId, projectId, cwd }, bindingDir: '', onboarding: isOnboarding, onboardingAttempt: null };
    records.set(botId, record); return record;
  }
  async function prepare(name = 'bb_orchestrator'): Promise<BotPreparation> {
    if (name !== 'bb_orchestrator') throw new Error('Headquarters only onboards the existing bb_orchestrator profile');
    await validateHostEnvironment(); await load();
    const profile = await host.call('prepareProfile', { name: 'bb_orchestrator' }, callOptions);
    signal?.throwIfAborted();
    const status = await host.call('profileStatus', { name: 'bb_orchestrator' }, callOptions);
    signal?.throwIfAborted();
    return { profile, status, bot: records.has(botId) ? { ...(await registered(botId)).bot } : null };
  }
  return {
    prepare,
    async discover() { await validateHostEnvironment(); const result = await host.call('discoverProfiles', {}, callOptions); return result.profiles.map(profile => discoveredProfileSchema.parse(profile)); },
    async sourceInfo() { await validateHostEnvironment(); return host.call('discoverProfiles', {}, callOptions); },
    async profileStatus(name) { profileNameSchema.parse(name); await validateHostEnvironment(); return host.call('profileStatus', { name: 'bb_orchestrator' }, callOptions); },
    async attachExisting(threadId) {
      const prepared = await prepare();
      if (prepared.bot && prepared.bot.threadId !== threadId) throw new Error('Cannot attach a second bb_orchestrator conversation');
      if (!prepared.bot && await bb.storage.kv.get(ticketKey)) throw new Error('Authorized onboarding is pending; cannot attach another conversation');
      if (!prepared.status.ready) throw new Error(prepared.status.reason ?? 'Selected-profile ACP policy is not configured');
      const environment = await validateHostEnvironment();
      const thread = await bb.sdk.threads.get({ threadId });
      validateThread(thread, threadId);
      bind(threadId, prepared.profile, environment.path!, true); await save();
      return { ...prepared, bot: { ...(await registered(botId)).bot } };
    },
    async onboard({ resumeRejected = false, repair = false } = {}) {
      signal?.throwIfAborted();
      if (onboarding) return onboarding;
      onboarding = (async () => {
        const prepared = await prepare();
        if (!prepared.status.ready) throw new Error(prepared.status.reason ?? 'Selected-profile ACP policy is not configured');
        if (!prepared.status.operatingContextInstalled || prepared.status.operatingContractVersion !== operatingContractVersion) throw new Error('Current native Headquarters operating context is not installed; install the selected-profile bb-orchestrator plugin before onboarding');
        if (prepared.bot) {
          const record = await registered(prepared.bot.id);
          if (record.onboardingAttempt?.state === 'pending' && record.onboardingAttempt.version === operatingContractVersion) return prepared;
          if (hasAcknowledgment(record.onboardingAttempt) && !repair) return prepared;
          const latest = await bb.sdk.threads.events.list({ threadId: record.bot.threadId, order: 'desc', limit: '1' });
          signal?.throwIfAborted();
          record.onboardingAttempt = newOnboardingAttempt(legacySubject, randomUUID(), latest[0]?.seq ?? 0);
          record.onboarding = true; await save();
          try {
            signal?.throwIfAborted();
            await bb.sdk.threads.send({ threadId: record.bot.threadId, input: [{ type: 'text', text: record.onboardingAttempt.prompt, mentions: [] }], mode: 'start', permissionMode: 'accept-edits', pluginSubmission: { pluginId: bb.pluginId, data: { kind: 'operating-contract-onboarding', version: operatingContractVersion, attemptId: record.onboardingAttempt.id } } });
            signal?.throwIfAborted();
          } catch (cause) {
            signal?.throwIfAborted();
            record.onboardingAttempt.state = 'failed';
            record.onboardingAttempt.error = cause instanceof Error ? cause.message : String(cause);
            await save(); throw cause;
          }
          return prepared;
        }
        if (repair) throw new Error('Repair onboarding requires the existing registered conversation');
        // Unknown/crashed creation remains blocked. An operator may explicitly continue a
        // confirmed rejected request, preserving its original intent rather than minting another.
        const rawTicket = await bb.storage.kv.get<unknown>(ticketKey);
        signal?.throwIfAborted();
        if (rawTicket && !resumeRejected) throw new Error('An authorized onboarding is already pending; resolve its existing BB conversation instead of spawning another');
        const environment = await validateHostEnvironment();
        const ticket = rawTicket ? ticketSchema.parse(rawTicket) : { token: randomUUID(), profile: prepared.profile, cwd: environment.path!, threadId: null as string | null };
        if (rawTicket) {
          if (ticket.threadId !== null) throw new Error('Onboarding is already bound; resume that conversation, never create another');
          if (ticket.profile.name !== prepared.profile.name || ticket.profile.homePath !== prepared.profile.homePath || ticket.cwd !== environment.path) throw new Error('Rejected onboarding identity changed; its intent cannot be retargeted');
          // Only onboarding creates plugin-origin Hermes Agent threads, so any such thread means creation already happened.
          for (const archived of [false, true]) {
            for (let offset = 0; ; ) {
              const page = await bb.sdk.threads.list({ originPluginId: bb.pluginId, archived, includeHidden: true, limit: 100, offset });
              signal?.throwIfAborted();
              if (page.some(thread => thread.providerId === hermesAgentProviderId)) throw new Error('A Headquarters conversation already exists; cannot repeat creation');
              if (page.length < 100) break;
              offset += page.length;
            }
          }
        } else {
          await bb.storage.kv.set(ticketKey, ticket);
        }
        signal?.throwIfAborted();
        const thread = await bb.sdk.threads.spawn({ projectId, providerId: hermesAgentProviderId, model: 'acp-default', title: 'Headquarters · bb_orchestrator', input: [{ type: 'text', text: onboardingPrompt(ticket.token, legacySubject), mentions: [] }], permissionMode: 'accept-edits', origin: 'plugin', originPluginId: bb.pluginId, visibility: 'visible', environment: { type: 'reuse', environmentId }, pluginMetadata: { onboardingTicket: ticket.token } });
        signal?.throwIfAborted();
        const record = records.get(botId);
        if (!record || record.bot.threadId !== thread.id) throw new Error('Onboarding was not admitted by the registered stock dispatch hook');
        return { ...prepared, bot: { ...(await registered(botId)).bot } };
      })();
      try { return await onboarding; } finally { onboarding = undefined; }
    },
    async admitDispatch(context) {
      if (context.requestedExecution.providerId !== hermesAgentProviderId) return { action: 'proceed' };
      signal?.throwIfAborted();
      await load();
      const existing = byThread(context.thread.id);
      if (existing) {
        const pendingReuse = existing.onboarding && context.environment === null && context.environmentIntent?.kind === 'environment' && context.environmentIntent.environmentId === environmentId;
        validateThread(context.thread, context.thread.id, pendingReuse);
        const environment = context.environment ?? (pendingReuse ? await bb.sdk.environments.get({ environmentId }) : null);
        if (signal?.aborted) return { action: 'reject', message: 'Headquarters runtime has stopped' };
        if (context.host?.id !== legacyHostId || environment?.id !== environmentId || environment.hostId !== legacyHostId || environment.projectId !== projectId || environment.path !== existing.binding.cwd || context.project.id !== projectId) {
          return { action: 'reject', message: 'Registered ACP conversation execution identity changed' };
        }
        return { action: 'proceed' };
      }
      // Every Hermes Agent thread this plugin did not create belongs to someone else and proceeds untouched.
      if (context.thread.originPluginId !== bb.pluginId) return { action: 'proceed' };
      const raw = await bb.storage.kv.get<unknown>(ticketKey);
      if (signal?.aborted) return { action: 'reject', message: 'Headquarters runtime has stopped' };
      if (!raw) return { action: 'reject', message: 'Headquarters creates a Hermes Agent conversation only through its explicitly authorized onboarding exchange' };
      const ticket = ticketSchema.parse(raw);
      const metadata = z.object({ onboardingTicket: z.string() }).safeParse(await bb.sdk.threads.getPluginMetadata({ threadId: context.thread.id }));
      const pendingReuse = context.environment === null && context.environmentIntent?.kind === 'environment' && context.environmentIntent.environmentId === environmentId;
      const environment = context.environment ?? (pendingReuse ? await bb.sdk.environments.get({ environmentId }) : null);
      if (signal?.aborted) return { action: 'reject', message: 'Headquarters runtime has stopped' };
      if (!metadata.success || metadata.data.onboardingTicket !== ticket.token || (ticket.threadId !== null && ticket.threadId !== context.thread.id) || context.input.text !== onboardingPrompt(ticket.token, legacySubject) || context.origin !== 'plugin' || context.originPluginId !== bb.pluginId || context.host?.id !== legacyHostId || environment?.id !== environmentId || environment.hostId !== legacyHostId || environment.projectId !== projectId || environment.path !== ticket.cwd || context.project.id !== projectId || context.requestedExecution.permissionMode !== 'accept-edits') return { action: 'reject', message: 'Onboarding does not match its preauthorized operating-contract exchange' };
      validateThread(context.thread, context.thread.id, pendingReuse);
      ticket.threadId = context.thread.id; await bb.storage.kv.set(ticketKey, ticket);
      signal?.throwIfAborted();
      const record = bind(context.thread.id, ticket.profile, ticket.cwd, true);
      record.onboardingAttempt = newOnboardingAttempt(legacySubject, ticket.token); await save();
      if (signal?.aborted) return { action: 'reject', message: 'Headquarters runtime has stopped' };
      return { action: 'proceed' };
    },
    isRegistered: threadId => !signal?.aborted && Boolean(byThread(threadId)),
    isOnboarding: threadId => !signal?.aborted && (byThread(threadId)?.onboarding ?? false),
    async onboardingStatus(id) {
      const record = await registered(id);
      const status = await host.call('profileStatus', { name: 'bb_orchestrator' }, callOptions);
      signal?.throwIfAborted();
      const installed = status.operatingContextInstalled && status.operatingContractVersion === operatingContractVersion;
      const current = record.onboardingAttempt?.version === operatingContractVersion ? record.onboardingAttempt : null;
      return {
        configurationReady: status.ready, operatingContractVersion,
        operatingContextInstalled: installed,
        operatingContextEvidence: installed ? 'Source-matched selected-profile native prompt section and current native request context' : null,
        state: installed && status.ready && hasAcknowledgment(record.onboardingAttempt) ? 'ready' : current?.state === 'ready' ? 'required' : current?.state ?? 'required',
        acknowledgedAt: hasAcknowledgment(record.onboardingAttempt) ? current?.acknowledgedAt ?? null : null,
        error: !status.ready ? status.reason : !installed ? 'Current native operating context is not installed' : current?.error ?? null, progress: null,
      };
    },
    async recordOnboardingIndex(threadId, result) {
      await load();
      const record = byThread(threadId);
      if (record?.onboardingAttempt && applyOnboardingIndex(record.onboardingAttempt, result)) await save();
    },
    async finishOnboarding(threadId) {
      await load();
      const record = byThread(threadId);
      if (!record?.onboardingAttempt) return;
      const changed = await settleOnboardingAttempt({ bb, threadId, attempt: record.onboardingAttempt, signal, async beforeReady() {
        const status = await host.call('profileStatus', { name: 'bb_orchestrator' }, callOptions);
        return !status.ready || !status.operatingContextInstalled || status.operatingContractVersion !== operatingContractVersion ? 'Native configuration/operating context changed before acknowledgment settlement' : null;
      } });
      if (!changed) return;
      if (record.onboardingAttempt.state === 'ready') record.onboarding = false;
      await save();
    },
    async hermesEnvironment(context) {
      signal?.throwIfAborted();
      await load();
      const record = byThread(context.threadId);
      if (!record) return [];
      if (context.hostId !== legacyHostId || context.projectId !== projectId) throw new Error('Registered Headquarters conversation execution identity changed');
      validateThread(await bb.sdk.threads.get({ threadId: context.threadId }), context.threadId, record.onboarding);
      return [{ name: 'HERMES_HOME', value: record.bot.homePath, reason: 'Pin the registered Headquarters conversation to the existing bb_orchestrator Hermes profile.' }];
    },
    async list() { await load(); const result: BotProfile[] = []; for (const id of records.keys()) result.push({ ...(await registered(id)).bot }); return result; },
    async get(id) { return { ...(await registered(id)).bot }; },
    async forCaller(threadId) { await load(); const record = byThread(threadId); if (!record) throw new Error('Only a registered dedicated bot conversation may use orchestrator tools'); return { ...(await registered(record.bot.id)).bot }; },
    async status(id) { await registered(id); return host.call('profileStatus', { name: 'bb_orchestrator' }, callOptions); },
    async readFiles(bot, relativePaths) {
      if (!relativePaths.length) return [];
      const record = await registered(bot.id); if (JSON.stringify(bot) !== JSON.stringify(record.bot)) throw new Error('Caller-supplied bot identity does not match registration');
      const batches: string[][] = [];
      for (let index = 0; index < relativePaths.length; index += botFileBatchLimit) batches.push(relativePaths.slice(index, index + botFileBatchLimit));
      const contents: Array<Array<string | null>> = new Array(batches.length);
      let next = 0;
      // At most four helper processes per read; typical snapshots fit in one batch.
      await Promise.all(Array.from({ length: Math.min(4, batches.length) }, async () => {
        while (next < batches.length) {
          const index = next++;
          const result = (await host.call('readBotFiles', { threadId: record.bot.threadId, relativePaths: batches[index] }, callOptions)).contents;
          if (result.length !== batches[index].length) throw new Error('Host returned a mismatched memory batch');
          contents[index] = result;
        }
      }));
      return contents.flat();
    },
    async writeFile(bot, relativePath, content) { const record = await registered(bot.id); if (JSON.stringify(bot) !== JSON.stringify(record.bot)) throw new Error('Caller-supplied bot identity does not match registration'); if (record.onboarding) throw new Error('Read-only onboarding cannot write project memory'); await host.call('writeBotFile', { threadId: record.bot.threadId, relativePath, content }, callOptions); },
  };
}
