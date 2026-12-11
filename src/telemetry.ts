import type { BbPluginApi } from '@get-bb/plugin-sdk';
import { z } from 'zod';
import { concurrencyLimiter, createGhTransport, type GitHubTransport } from './github.js';
import { repositorySchema } from './knowledge-contract.js';
import { hostTelemetryContract, type AgentObservation, type Freshness, type Observation, type PushedCommit, type TelemetrySnapshot } from './telemetry-contract.js';
import { workflowOwner, workflowStepRunning } from './workflow-steps.js';

/** Display status of a thread that is idle only because its workflow steps are still running. */
export const WAITING_FOR_WORKFLOW = 'Waiting for its workflow';

export interface TelemetryOptions {
  /** Only fullnames from operator-confirmed active repository scopes. Never inferred from checkouts. */
  repositories?: () => readonly string[];
  github?: GitHubTransport;
  controlThreadIds?: () => readonly string[];
  signal?: AbortSignal;
}
/** GitHub facts for the confirmed repositories; read on their own cadence, apart from BB's local sources. */
export type GitHubTelemetry = Pick<TelemetrySnapshot, 'repositories' | 'period' | 'pushedCommits' | 'gitActivity' | 'milestones' | 'recentDeliveries' | 'githubSources'>;
/** Each source reads on its own; `snapshot()` reads them all. */
export interface TelemetryService {
  snapshot(): Promise<TelemetrySnapshot>;
  inventory(): Promise<TelemetrySnapshot['inventory']>;
  machines(): Promise<TelemetrySnapshot['machines']>;
  budgetUsage(): Promise<TelemetrySnapshot['budgetUsage']>;
  /** Reuses the last inventory's thread list for scheduled messages when there is one. */
  scheduledWork(): Promise<TelemetrySnapshot['scheduledWork']>;
  github(): Promise<GitHubTelemetry>;
}
export const COST_POLICY = 'Only provider-reported window costs are shown. Costs are not estimated from model prices or token counts. Receipts getUsage mixes provider-reported/model-priced costs and scans server-local logs without host identity; it is not a cross-host actual-cost source and is not invoked. Closed issues and merged pulls are source facts, not proof that a final-chat delivery claim is verified.';
const iso = (value: number | null) => value === null ? null : new Date(value).toISOString();
const external = (url: string) => ({ kind: 'external' as const, url });
const branchesSchema = z.array(z.object({ name: z.string(), commit: z.object({ sha: z.string() }) }));
const commitsSchema = z.array(z.object({ sha: z.string(), html_url: z.string().url(), author: z.object({ login: z.string() }).nullable(), commit: z.object({ message: z.string(), committer: z.object({ date: z.string() }).nullable(), author: z.object({ name: z.string(), date: z.string() }).nullable() }) }));
type BranchCommit = z.infer<typeof commitsSchema>[number];
const milestonesSchema = z.array(z.object({ number: z.number(), title: z.string(), html_url: z.string().url(), due_on: z.string().nullable(), open_issues: z.number(), closed_issues: z.number() }));
const closedIssuesSchema = z.array(z.object({ number: z.number(), title: z.string(), html_url: z.string().url(), closed_at: z.string().nullable(), pull_request: z.unknown().optional() }));
const closedPullsSchema = z.array(z.object({ number: z.number(), title: z.string(), html_url: z.string().url(), updated_at: z.string(), closed_at: z.string().nullable(), merged_at: z.string().nullable() }));
const QUEUED_MESSAGE_CONCURRENCY = 8;
// A narrow read projection of desktop-v0.45.0 Automations' automations_overview contract.
// Prompt/script text is neither requested through detail endpoints nor retained.
const automationSchema = z.object({ id: z.string(), projectId: z.string(), name: z.string(), enabled: z.boolean().optional(), nextRunAt: z.number().nullable().optional(), lastRunAt: z.number().nullable().optional(), lastRunStatus: z.string().nullable().optional(), lastError: z.string().nullable().optional(), problem: z.string().optional(), trigger: z.object({ triggerType: z.string(), cron: z.string().optional(), timezone: z.string().optional(), runAt: z.number().optional() }).passthrough().optional() });
const automationsSchema = z.object({ automations: z.array(z.object({ automation: automationSchema, project: z.object({ id: z.string(), name: z.string() }) })) });
/** A thread with queued work, as the scheduled-messages read needs it. */
interface QueuedThread { id: string; name: string; projectId: string; projectName: string | null }

/** Read-only source module. No transcript reads, model inference, dispatch, or configuration writes. */
export function createTelemetryService(bb: BbPluginApi, options: TelemetryOptions = {}): TelemetryService {
  const signal = options.signal;
  const github = options.github ?? createGhTransport({ signal });
  const host = bb.hosts.experimental_client({ contract: hostTelemetryContract });
  const cache = new Map<string, Observation<unknown>>();
  let inFlight: Promise<TelemetrySnapshot> | null = null;
  /**
   * Threads with queued work as of the last inventory read (null when that read was incomplete, undefined before the first);
   * scheduled messages reuse it instead of listing every thread again.
   */
  let queuedThreads: QueuedThread[] | null | undefined;
  let repositoryKey: string | null = null;
  // Commits reachable from a fixed head SHA with committer date >= since never change, so a branch
  // history read is reused until that branch head moves, the window start rolls, or scope changes.
  // repository -> `${headSha}:${sinceIso}` -> commits as returned by GitHub (until is applied locally).
  const commitHistory = new Map<string, Map<string, BranchCommit[]>>();
  async function observe<T>(source: string, load: () => Promise<T>): Promise<Observation<T>> {
    signal?.throwIfAborted();
    const attemptedAt = new Date().toISOString();
    try {
      const data = await load();
      signal?.throwIfAborted();
      const result: Observation<T> = { data, freshness: { source, status: 'available', attemptedAt, lastSuccessfulAt: new Date().toISOString(), reason: null } };
      cache.set(source, result); return result;
    } catch (error) {
      signal?.throwIfAborted();
      const previous = cache.get(source) as Observation<T> | undefined;
      return { data: previous?.data ?? null, freshness: { source, status: previous?.data === undefined || previous.data === null ? 'unavailable' : 'partial', attemptedAt, lastSuccessfulAt: previous?.freshness.lastSuccessfulAt ?? null, reason: `${String(error)}${previous?.data != null ? '; retaining explicitly stale last successful data' : ''}` } };
    }
  }
  function combine<T>(source: string, inputs: Observation<unknown>[], data: T, emptyReason?: string): Observation<T> {
    signal?.throwIfAborted();
    const failures = inputs.filter(input => input.freshness.status !== 'available');
    const complete = inputs.length > 0 && failures.length === 0;
    const result: Observation<T> = { data: inputs.some(input => input.data !== null) ? data : null, freshness: { source, status: complete ? 'available' : inputs.some(input => input.data !== null) ? 'partial' : 'unavailable', attemptedAt: new Date().toISOString(), lastSuccessfulAt: complete ? inputs.map(input => input.freshness.lastSuccessfulAt!).sort()[0]! : cache.get(source)?.freshness.lastSuccessfulAt ?? null, reason: complete ? null : failures.map(input => `${input.freshness.source}: ${input.freshness.reason}`).join('; ') || emptyReason || 'Source unavailable' } };
    if (complete) cache.set(source, result);
    return result;
  }
  async function pages<T>(endpoint: string, schema: z.ZodType<T[]>, done: (batch: T[]) => boolean = () => false): Promise<T[]> {
    const result: T[] = [];
    for (let page = 1; ; page++) {
      signal?.throwIfAborted();
      const batch = schema.parse(await github.request(`${endpoint}${endpoint.includes('?') ? '&' : '?'}per_page=100&page=${page}`));
      signal?.throwIfAborted();
      result.push(...batch); if (batch.length < 100 || done(batch)) return result;
    }
  }
  async function readInventory() {
    const [hosts, projects, threads] = await Promise.all([
      readHosts(),
      observe('bb:projects:include-personal', () => bb.sdk.projects.list({ includePersonal: true, signal })),
      observe('bb:threads:all-unarchived-include-hidden', async () => {
        const rows = await bb.sdk.threads.list({ archived: false, includeHidden: true, limit: 100, offset: 0, signal });
        const seen = new Set(rows.map(thread => thread.id));
        for (let offset = rows.length; ; ) {
          signal?.throwIfAborted();
          const batch = await bb.sdk.threads.list({ archived: false, includeHidden: true, limit: 100, offset, signal });
          signal?.throwIfAborted();
          if (batch.length === 0) return rows;
          let added = 0;
          for (const thread of batch) if (!seen.has(thread.id)) { seen.add(thread.id); rows.push(thread); added++; }
          if (added === 0) throw new Error('BB inventory pagination made no progress; completeness unavailable');
          offset += batch.length;
        }
      }),
    ]);
    const controls = new Set(options.controlThreadIds?.() ?? []);
    const projectNames = new Map((projects.data ?? []).map(project => [project.id, project.name]));
    const hostNames = new Map((hosts.data ?? []).map(machine => [machine.id, machine.name]));
    const threadRows = threads.data ?? [];
    // Hidden workflow steps keep their owner working while BB reports the owner idle.
    const runningSteps = new Map<string, number>();
    for (const thread of threadRows) {
      const owner = workflowOwner(thread);
      if (owner !== null && workflowStepRunning(thread)) runningSteps.set(owner, (runningSteps.get(owner) ?? 0) + 1);
    }
    const agents: AgentObservation[] = threadRows.map(thread => {
      const control = controls.has(thread.id);
      const { activeBackgroundAgentCount, activeBackgroundCommandCount, activeGoalCount, activePlanModeCount, activeWorkflowCount } = thread.activity;
      const ownStatus = thread.status === 'active' && thread.runtime.displayStatus === 'idle' ? 'active' : thread.runtime.displayStatus;
      const waiting = runningSteps.has(thread.id);
      const status = waiting && ownStatus === 'idle' && !thread.hasPendingInteraction ? WAITING_FOR_WORKFLOW : ownStatus;
      const stepRunning = workflowOwner(thread) !== null && workflowStepRunning(thread);
      const working = !control && (ownStatus === 'active' || ownStatus === 'starting' || ownStatus === 'stopping' || ownStatus === 'provisioning' || activeBackgroundAgentCount > 0 || activeBackgroundCommandCount > 0 || activeGoalCount > 0 || activePlanModeCount > 0 || activeWorkflowCount > 0 || waiting || stepRunning);
      return { threadId: thread.id, projectId: thread.projectId, projectName: projectNames.get(thread.projectId) ?? null, title: thread.title ?? thread.titleFallback, hostId: thread.environmentHostId, hostName: thread.environmentHostId === null ? null : hostNames.get(thread.environmentHostId) ?? null, providerId: thread.providerId, displayStatus: status, visibility: thread.visibility, parentThreadId: thread.parentThreadId, originPluginId: thread.originPluginId, lifecycleOwnerThreadId: thread.lifecycleOwnerThreadId, queuedWork: thread.queuedWork, hasPendingInteraction: thread.hasPendingInteraction, activity: thread.activity, updatedAt: iso(thread.updatedAt)!, working, control, target: { kind: 'thread', threadId: thread.id, projectId: thread.projectId } };
    });
    // A step is part of its owner's work, not a separate working entry; a step whose owner is not listed still shows.
    const listed = new Set(agents.map(agent => agent.threadId));
    const workingAgents = agents.filter(agent => {
      const owner = workflowOwner(agent);
      return agent.working && (owner === null || !listed.has(owner));
    });
    const inventory = combine('bb:inventory', [threads, projects, hosts], { projects: (projects.data ?? []).map(({ id, name }) => ({ id, name })), agents, workingAgents });
    queuedThreads = threads.data && threads.freshness.status === 'available' ? threads.data.filter(thread => thread.queuedWork !== 'none').map(thread => ({ id: thread.id, name: thread.title ?? thread.titleFallback ?? thread.id, projectId: thread.projectId, projectName: projectNames.get(thread.projectId) ?? null })) : null;
    return inventory;
  }
  const readHosts = () => observe('bb:hosts', () => bb.sdk.hosts.list({ includeCreating: true, signal }));
  async function readMachines() {
    const hosts = await readHosts();
    const machinesData = await Promise.all((hosts.data ?? []).map(async machine => ({ hostId: machine.id, name: machine.name, connection: machine.status, lastSeenAt: iso(machine.lastSeenAt), metrics: await observe(`host:${machine.id}:metrics`, async () => {
      if (machine.status !== 'connected') throw new Error(`Enrolled host ${machine.name} is disconnected`);
      const metrics = await host.call('machineMetrics', {}, { hostId: machine.id, timeoutMs: 10000, signal });
      signal?.throwIfAborted();
      const previous = cache.get(`host:${machine.id}:metrics`)?.data as typeof metrics | undefined;
      for (const key of ['cpuCount', 'cpuUtilizationPercent', 'ramTotalBytes', 'ramAvailableBytes'] as const) if (metrics[key].data === null) metrics[key].freshness.lastSuccessfulAt = previous?.[key].freshness.lastSuccessfulAt ?? null;
      for (const key of ['totalBytes', 'availableBytes'] as const) if (metrics.storage[key].data === null) metrics.storage[key].freshness.lastSuccessfulAt = previous?.storage[key].freshness.lastSuccessfulAt ?? null;
      return metrics;
    }) })));
    signal?.throwIfAborted();
    return combine('bb:machines', [hosts, ...machinesData.flatMap(machine => machine.metrics.data ? [machine.metrics, machine.metrics.data.cpuCount, machine.metrics.data.cpuUtilizationPercent, machine.metrics.data.ramTotalBytes, machine.metrics.data.ramAvailableBytes, machine.metrics.data.storage.totalBytes, machine.metrics.data.storage.availableBytes] : [machine.metrics])], machinesData);
  }
  async function readBudgetUsage() {
    const hosts = await readHosts();
    const budgetInputs = await Promise.all((hosts.data ?? []).map(machine => observe(`host:${machine.id}:provider-usage`, async () => {
      if (machine.status !== 'connected') throw new Error(`Enrolled host ${machine.name} is disconnected`);
      return bb.sdk.system.usageLimits({ hostId: machine.id, signal });
    })));
    signal?.throwIfAborted();
    const budgetData: NonNullable<TelemetrySnapshot['budgetUsage']['data']> = [];
    budgetInputs.forEach((input, index) => {
      const machine = hosts.data![index]!;
      for (const [providerId, usage] of Object.entries(input.data ?? {})) {
        const success = usage.status === 'ok' && usage.windows.length > 0 && input.freshness.status === 'available';
        const key = `host:${machine.id}:provider:${providerId}`;
        const freshness: Freshness = { ...input.freshness, source: key, status: success ? 'available' : input.freshness.status === 'partial' && usage.status === 'ok' && usage.windows.length > 0 ? 'partial' : 'unavailable', lastSuccessfulAt: success ? input.freshness.lastSuccessfulAt : cache.get(key)?.freshness.lastSuccessfulAt ?? null, reason: usage.status === 'ok' ? usage.windows.length ? input.freshness.reason : 'Provider reports no usage windows' : usage.status === 'error' ? usage.message : `Provider reports ${usage.status}` };
        if (success) cache.set(key, { data: true, freshness });
        budgetData.push({ hostId: machine.id, hostName: machine.name, providerId, planLabel: usage.status === 'ok' || usage.status === 'error' ? usage.planLabel : null, freshness, windows: usage.status === 'ok' ? usage.windows.map(window => ({ label: window.label, usedPercent: window.usedPercent, resetsAt: window.resetsAt, usedUsdCents: window.cost?.usedUsdCents ?? null, limitUsdCents: window.cost?.limitUsdCents ?? null, costReason: window.cost ? null : 'Provider does not report monetary usage or a monetary budget for this window' })) : [] });
      }
    });
    const priorBudgetSuccess = cache.get('bb:provider-reported-usage')?.freshness.lastSuccessfulAt ?? null;
    const budgetUsage = combine('bb:provider-reported-usage', [hosts, ...budgetInputs, ...budgetData.map(row => ({ data: row.freshness.status === 'unavailable' ? null : row, freshness: row.freshness }))], budgetData);
    if (!budgetData.length) { budgetUsage.freshness.status = 'unavailable'; budgetUsage.freshness.reason = `No provider-reported usage windows are available for enrolled hosts${budgetUsage.freshness.reason ? `; ${budgetUsage.freshness.reason}` : ''}`; budgetUsage.freshness.lastSuccessfulAt = priorBudgetSuccess; budgetUsage.data = null; }
    return budgetUsage;
  }
  async function readScheduledWork() {
    if (queuedThreads === undefined) await readInventory();
    const queued = queuedThreads ?? null;
    const plugins = await observe('bb:plugins', () => bb.sdk.plugins.list({ signal }));
    const [automations, scheduledMessages] = await Promise.all([
      observe('bb:automations:overview', async () => {
        const plugin = plugins.data?.plugins.find(plugin => plugin.id === 'automations');
        if (!plugin || plugin.status !== 'running') throw new Error('Native Automations plugin is not running');
        return bb.sdk.plugins.callRpc({ pluginId: plugin.id, method: 'automations_overview', input: null, outputSchema: automationsSchema, signal });
      }),
      observe('bb:scheduled-message-metadata', async () => {
        if (!queued) throw new Error('Complete thread inventory is unavailable for scheduled message coverage');
        const queueSlot = concurrencyLimiter(QUEUED_MESSAGE_CONCURRENCY);
        const perThread = await Promise.all(queued.map(thread => queueSlot(async () => {
          signal?.throwIfAborted();
          // Only queue scheduling metadata is projected. Message content is never retained or interpreted.
          const messages = await bb.sdk.threads.queuedMessages.list({ threadId: thread.id, signal });
          signal?.throwIfAborted();
          return messages.filter(message => message.sendAt !== null).map(message => ({ id: message.id, source: 'scheduled-message' as const, name: thread.name, projectId: thread.projectId, projectName: thread.projectName, enabled: true, nextRunAt: iso(message.sendAt), lastRunAt: null, lastStatus: null, reason: message.failureReason, schedule: null, target: { kind: 'thread' as const, threadId: thread.id, projectId: thread.projectId } }));
        })));
        return perThread.flat();
      }),
    ]);
    signal?.throwIfAborted();
    const scheduleData: NonNullable<TelemetrySnapshot['scheduledWork']['data']> = (automations.data?.automations ?? []).map(({ automation, project }) => ({ id: automation.id, source: 'automation', name: automation.name, projectId: project.id, projectName: project.name, enabled: automation.enabled ?? null, nextRunAt: iso(automation.nextRunAt ?? null), lastRunAt: iso(automation.lastRunAt ?? null), lastStatus: automation.lastRunStatus ?? null, reason: automation.problem ?? automation.lastError ?? null, schedule: automation.trigger ? JSON.stringify(automation.trigger) : null, target: { kind: 'route', path: `/plugins/automations/automations/${encodeURIComponent(project.id)}/${encodeURIComponent(automation.id)}` } }));
    for (const plugin of plugins.data?.plugins ?? []) for (const schedule of plugin.schedules) scheduleData.push({ id: `${plugin.id}:${schedule.name}`, source: 'plugin-cron', name: `${plugin.name}: ${schedule.name}`, projectId: null, projectName: null, enabled: plugin.status === 'running', nextRunAt: iso(schedule.nextRunAt), lastRunAt: iso(schedule.lastRunAt), lastStatus: schedule.lastStatus, reason: schedule.lastError, schedule: schedule.cron, target: { kind: 'route', path: `/plugins/${encodeURIComponent(plugin.id)}` } });
    scheduleData.push(...scheduledMessages.data ?? []);
    scheduleData.sort((a, b) => (a.nextRunAt ?? '~').localeCompare(b.nextRunAt ?? '~'));
    return combine('bb:scheduled-work', [plugins, automations, scheduledMessages], scheduleData);
  }
  /** Repositories, and the sources within each, are read concurrently; the `gh` transport caps concurrent subprocesses process-wide. */
  async function readGitHubFacts(repositories: readonly string[], since: Date, until: Date) {
    const sinceIso = since.toISOString();
    const day = sinceIso.slice(0, 10);
    const perRepository = await Promise.all(repositories.map(repository => Promise.all([
      observe(`github:${repository}:published-commits:${day}`, async () => {
        const branches = await pages(`repos/${repository}/branches`, branchesSchema);
        const history = commitHistory.get(repository) ?? new Map<string, BranchCommit[]>();
        commitHistory.set(repository, history);
        // Branches sharing a head SHA share one read; unchanged heads reuse the retained read.
        // Reading by SHA (not branch name) keeps the read consistent with the listed head and the cache key.
        const reads = new Map<string, Promise<BranchCommit[]>>();
        const branchCommits = await Promise.all(branches.map(branch => {
          const key = `${branch.commit.sha}:${sinceIso}`;
          let read = reads.get(key);
          if (!read) {
            const retained = history.get(key);
            read = retained ? Promise.resolve(retained) : pages(`repos/${repository}/commits?sha=${encodeURIComponent(branch.commit.sha)}&since=${encodeURIComponent(sinceIso)}`, commitsSchema).then(commits => { history.set(key, commits); return commits; });
            reads.set(key, read);
          }
          return read;
        }));
        for (const key of history.keys()) if (!reads.has(key)) history.delete(key);
        const bySha = new Map<string, PushedCommit>();
        branches.forEach((branch, index) => {
          for (const commit of branchCommits[index]!) {
            const timestamp = commit.commit.committer?.date;
            if (!timestamp) throw new Error(`Commit ${commit.sha} has no committer timestamp`);
            if (Date.parse(timestamp) > until.getTime()) continue;
            const committedAt = new Date(timestamp).toISOString();
            const previous = bySha.get(commit.sha);
            if (previous) previous.branches.push(branch.name);
            else bySha.set(commit.sha, { repository, sha: commit.sha, title: commit.commit.message.split('\n')[0]!, url: commit.html_url, authorName: commit.commit.author?.name ?? null, authorLogin: commit.author?.login ?? null, committedAt, pushedAt: null, pushTimeReason: 'GitHub remote branch membership proves publication, but commit history does not expose push time or prove publication occurred in this seven-day window', branches: [branch.name], target: external(commit.html_url) });
          }
        });
        return [...bySha.values()].sort((a, b) => b.committedAt.localeCompare(a.committedAt));
      }),
      observe(`github:${repository}:milestones`, async () => (await pages(`repos/${repository}/milestones?state=open&sort=due_on&direction=asc`, milestonesSchema)).filter(milestone => milestone.due_on !== null && Date.parse(milestone.due_on) >= until.getTime()).map(milestone => ({ repository, number: milestone.number, title: milestone.title, dueAt: milestone.due_on!, openIssues: milestone.open_issues, closedIssues: milestone.closed_issues, target: external(milestone.html_url) }))),
      observe(`github:${repository}:deliveries:${day}`, async () => {
        // Pulls are sorted by updated_at desc and closing/merging updates a pull, so paging stops at the first page that reaches before the window.
        const [issues, pulls] = await Promise.all([pages(`repos/${repository}/issues?state=closed&since=${encodeURIComponent(sinceIso)}&sort=updated&direction=desc`, closedIssuesSchema), pages(`repos/${repository}/pulls?state=closed&sort=updated&direction=desc`, closedPullsSchema, batch => Date.parse(batch.at(-1)!.updated_at) < since.getTime())]);
        return [...issues.filter(issue => !issue.pull_request && issue.closed_at && Date.parse(issue.closed_at) >= since.getTime() && Date.parse(issue.closed_at) <= until.getTime()).map(issue => ({ repository, number: issue.number, title: issue.title, fact: 'issue-closed' as const, occurredAt: issue.closed_at!, target: external(issue.html_url) })), ...pulls.filter(pull => (pull.merged_at ?? pull.closed_at) && Date.parse((pull.merged_at ?? pull.closed_at)!) >= since.getTime() && Date.parse((pull.merged_at ?? pull.closed_at)!) <= until.getTime()).map(pull => ({ repository, number: pull.number, title: pull.title, fact: pull.merged_at ? 'pull-merged' as const : 'pull-closed-unmerged' as const, occurredAt: (pull.merged_at ?? pull.closed_at)!, target: external(pull.html_url) }))];
      }),
    ])));
    return {
      gitSources: perRepository.map(([commits]) => commits),
      milestoneSources: perRepository.map(([, milestones]) => milestones),
      deliverySources: perRepository.map(([, , deliveries]) => deliveries),
    };
  }
  async function readGitHub(): Promise<GitHubTelemetry> {
    signal?.throwIfAborted();
    const until = new Date(); const since = new Date(until); since.setUTCHours(0, 0, 0, 0); since.setUTCDate(since.getUTCDate() - 6);
    const repositories = [...new Set((options.repositories?.() ?? []).map(value => repositorySchema.parse(value)))].sort();
    // Source-boundary changes invalidate all old GitHub aggregates and retained facts.
    const nextRepositoryKey = repositories.join('\n');
    if (repositoryKey !== nextRepositoryKey) {
      for (const key of cache.keys()) if (key.startsWith('github:')) cache.delete(key);
      commitHistory.clear();
      repositoryKey = nextRepositoryKey;
    }
    const { gitSources, milestoneSources, deliverySources } = await readGitHubFacts(repositories, since, until);
    const noScope = 'No confirmed repository scopes. Confirm source mappings before GitHub telemetry can be read.';
    const commitData = gitSources.flatMap(source => source.data ?? []).sort((a, b) => b.committedAt.localeCompare(a.committedAt));
    const pushedCommits = combine('github:published-commits', gitSources, commitData, noScope);
    const dailyCounts = new Map<string, number>();
    for (const commit of commitData) {
      const day = commit.committedAt.slice(0, 10);
      dailyCounts.set(day, (dailyCounts.get(day) ?? 0) + 1);
    }
    const activityData = Array.from({ length: 7 }, (_, index) => { const date = new Date(since); date.setUTCDate(date.getUTCDate() + index); const day = date.toISOString().slice(0, 10); return { day, commits: pushedCommits.freshness.status === 'available' ? dailyCounts.get(day) ?? 0 : null }; });
    const gitActivity = combine('github:seven-day-git-activity', gitSources, activityData, noScope);
    const milestones = combine('github:upcoming-milestones', milestoneSources, milestoneSources.flatMap(source => source.data ?? []).sort((a, b) => a.dueAt.localeCompare(b.dueAt)), noScope);
    const recentDeliveries = combine('github:recent-delivery-facts', deliverySources, deliverySources.flatMap(source => source.data ?? []).sort((a, b) => b.occurredAt.localeCompare(a.occurredAt)), noScope);
    return { period: { since: since.toISOString(), until: until.toISOString(), timeZone: 'UTC', basis: 'remote-branch-commit-timestamps' }, repositories, pushedCommits, gitActivity, milestones, recentDeliveries, githubSources: [...gitSources, ...milestoneSources, ...deliverySources].map(source => source.freshness) };
  }
  async function readSnapshot(): Promise<TelemetrySnapshot> {
    signal?.throwIfAborted();
    const observedAt = new Date().toISOString();
    // BB sources and GitHub sources are independent: all start now and each keeps its own freshness.
    // Scheduled work follows the inventory so it reuses that thread list.
    const [scheduled, machines, budgetUsage, github] = await Promise.all([readInventory().then(async inventory => ({ inventory, scheduledWork: await readScheduledWork() })), readMachines(), readBudgetUsage(), readGitHub()]);
    return { observedAt, ...github, ...scheduled, machines, budgetUsage, costPolicy: COST_POLICY };
  }
  /** Rejects once stopped, so a read that outlived the signal never publishes. */
  async function settled<T>(read: Promise<T>): Promise<T> {
    const value = await read;
    signal?.throwIfAborted();
    return value;
  }
  return {
    inventory: () => settled(readInventory()),
    machines: () => settled(readMachines()),
    budgetUsage: () => settled(readBudgetUsage()),
    scheduledWork: () => settled(readScheduledWork()),
    github: () => settled(readGitHub()),
    snapshot(): Promise<TelemetrySnapshot> {
      if (signal?.aborted) return Promise.reject(signal.reason);
      inFlight ??= settled(readSnapshot()).finally(() => { inFlight = null; });
      return inFlight;
    },
  };
}
