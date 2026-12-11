import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { BbPluginApi } from '@get-bb/plugin-sdk';
import type { GitHubTransport } from '../src/github.js';
import { createTelemetryService, WAITING_FOR_WORKFLOW } from '../src/telemetry.js';
import { telemetrySnapshotSchema, type MachineMetrics } from '../src/telemetry-contract.js';

function inventoryThread(id: string, changes: Record<string, unknown> = {}) {
  return { id, projectId: 'proj_fixture', providerId: 'provider-fixture', title: id, titleFallback: null, environmentHostId: 'host_fixture', runtime: { displayStatus: 'active' }, visibility: 'visible', parentThreadId: null, originPluginId: null, lifecycleOwnerThreadId: null, archivedAt: null, deletedAt: null, queuedWork: 'none', hasPendingInteraction: false, activity: { activeBackgroundAgentCount: 0, activeBackgroundCommandCount: 0, activeGoalCount: 0, activePlanModeCount: 0, activeWorkflowCount: 0 }, updatedAt: 1, ...changes };
}
function fixture(options: { list?: (input: Record<string, unknown>) => Promise<unknown[]>; hosts?: () => Promise<unknown[]>; usage?: () => Promise<unknown>; metrics?: (method: string, input: unknown, options: { signal?: AbortSignal }) => Promise<MachineMetrics>; queue?: () => Promise<unknown[]>; automations?: unknown } = {}) {
  return { pluginId: 'orchestrator-fixture', hosts: { experimental_client: () => ({ call: options.metrics ?? (async () => { throw new Error('No metric fixture'); }) }) }, sdk: { hosts: { list: options.hosts ?? (async () => []) }, projects: { list: async () => [{ id: 'proj_fixture', name: 'Fixture project' }] }, threads: { list: options.list ?? (async () => []), queuedMessages: { list: options.queue ?? (async () => []) } }, system: { usageLimits: options.usage ?? (async () => ({})) }, plugins: { list: async () => ({ plugins: options.automations ? [{ id: 'automations', name: 'Automations', status: 'running', schedules: [] }] : [] }), callRpc: async () => options.automations } } } as unknown as BbPluginApi;
}
const noGit: GitHubTransport = { async request() { throw new Error('Unconfirmed GitHub source must not be read'); } };

test('inventories every short page including hidden workers and controls without reading conversations', async () => {
  const calls: Record<string, unknown>[] = [];
  const service = createTelemetryService(fixture({ list: async input => {
    calls.push(input);
    if (input.offset === 0) return [inventoryThread('worker', { originPluginId: 'orchestrator-fixture' }), inventoryThread('control', { originPluginId: 'orchestrator-fixture' })];
    if (input.offset === 2) return [inventoryThread('hidden-child', { visibility: 'hidden', parentThreadId: 'worker' })];
    return [];
  } }), { github: noGit, controlThreadIds: () => ['control'] });
  const snapshot = telemetrySnapshotSchema.parse(await service.snapshot());
  assert.deepEqual(calls.map(call => call.offset), [0, 2, 3]);
  assert.ok(calls.every(call => call.archived === false && call.includeHidden === true));
  assert.deepEqual(snapshot.inventory.data?.agents.map(agent => agent.threadId), ['worker', 'control', 'hidden-child']);
  assert.deepEqual(snapshot.inventory.data?.workingAgents.map(agent => agent.threadId), ['worker', 'hidden-child']);
  assert.equal(snapshot.pushedCommits.data, null);
  assert.equal(snapshot.pushedCommits.freshness.status, 'unavailable');
  assert.equal(snapshot.gitActivity.data, null);
});

test('inventory refresh exposes later active chats despite stale runtime display and excludes control work', async () => {
  let rows = [
    inventoryThread('existing', { status: 'idle', runtime: { displayStatus: 'idle' } }),
    inventoryThread('hermes-control', { status: 'idle', runtime: { displayStatus: 'idle' } }),
  ];
  const service = createTelemetryService(fixture({ list: async input => input.offset === 0 ? rows : [] }), { github: noGit, controlThreadIds: () => ['hermes-control'] });
  const initial = await service.snapshot();
  assert.deepEqual(initial.inventory.data?.workingAgents, []);
  rows = [
    inventoryThread('existing', { status: 'active', runtime: { displayStatus: 'idle' } }),
    inventoryThread('hermes-control', { status: 'active', runtime: { displayStatus: 'idle' } }),
    inventoryThread('later-chat', { status: 'active' }),
  ];
  const current = await service.inventory();
  assert.deepEqual(current.data?.workingAgents.map(agent => agent.threadId), ['existing', 'later-chat']);
  assert.equal(current.data?.agents.find(agent => agent.threadId === 'existing')?.displayStatus, 'active');
  assert.equal(current.data?.agents.find(agent => agent.threadId === 'hermes-control')?.displayStatus, 'active');
  assert.equal(current.data?.agents.find(agent => agent.threadId === 'hermes-control')?.control, true);
});

test('an idle owner of a running workflow step is working and waiting; the steps fold into it', async () => {
  const step = (id: string, owner: string, status: string) => inventoryThread(id, { status, runtime: { displayStatus: status }, visibility: 'hidden', originPluginId: 'workflows', lifecycleOwnerThreadId: owner });
  const service = createTelemetryService(fixture({ list: async input => input.offset === 0 ? [
    inventoryThread('owner', { status: 'idle', runtime: { displayStatus: 'idle' } }),
    step('step-running', 'owner', 'active'),
    step('step-done', 'owner', 'idle'),
    inventoryThread('busy-owner', { status: 'active', runtime: { displayStatus: 'active' } }),
    step('busy-step', 'busy-owner', 'starting'),
    inventoryThread('finished-owner', { status: 'idle', runtime: { displayStatus: 'idle' } }),
    step('finished-step', 'finished-owner', 'idle'),
    step('orphan-step', 'archived-owner', 'active'),
    inventoryThread('plain', { status: 'idle', runtime: { displayStatus: 'idle' } }),
  ] : [] }), { github: noGit });
  const snapshot = telemetrySnapshotSchema.parse(await service.snapshot());
  const agent = (id: string) => snapshot.inventory.data?.agents.find(entry => entry.threadId === id);
  assert.deepEqual(snapshot.inventory.data?.workingAgents.map(entry => entry.threadId), ['owner', 'busy-owner', 'orphan-step']);
  assert.equal(agent('owner')?.displayStatus, WAITING_FOR_WORKFLOW);
  assert.equal(agent('busy-owner')?.displayStatus, 'active');
  assert.equal(agent('finished-owner')?.displayStatus, 'idle');
  assert.equal(agent('finished-owner')?.working, false);
  assert.equal(agent('plain')?.displayStatus, 'idle');
  assert.equal(agent('step-running')?.working, true);
  assert.equal(agent('step-running')?.lifecycleOwnerThreadId, 'owner');
  assert.equal(agent('step-done')?.working, false);
});

test('published commit pagination retains source timestamps, never invents push dates, and deduplicates branches', async () => {
  const at = new Date().toISOString();
  const requested: string[] = [];
  const transport: GitHubTransport = { async request(endpoint) {
    requested.push(endpoint);
    if (endpoint.includes('/branches')) return [{ name: 'main', commit: { sha: 'head-main' } }, { name: 'feature', commit: { sha: 'head-feature' } }];
    if (endpoint.includes('/commits')) {
      const page = new URL(`https://fixture.invalid/${endpoint}`).searchParams.get('page');
      const ids = page === '1' ? Array.from({ length: 100 }, (_, index) => index) : page === '2' ? [100] : [];
      return ids.map(index => ({ sha: `sha-${index}`, html_url: `https://github.com/fixture/project/commit/sha-${index}`, author: { login: 'fixture-author' }, commit: { message: `Commit ${index}\nDetails`, author: { name: 'Fixture author', date: at }, committer: { date: at } } }));
    }
    if (endpoint.includes('/milestones')) return [{ number: 7, title: 'Confirmed milestone', html_url: 'https://github.com/fixture/project/milestone/7', due_on: '2099-01-01T00:00:00Z', open_issues: 3, closed_issues: 2 }];
    return [];
  } };
  const snapshot = await createTelemetryService(fixture(), { github: transport, repositories: () => ['Fixture/Project'] }).snapshot();
  assert.equal(snapshot.pushedCommits.data?.length, 101);
  assert.equal(snapshot.pushedCommits.freshness.status, 'available');
  assert.ok(snapshot.pushedCommits.data?.every(commit => commit.pushedAt === null && commit.committedAt === at && commit.branches.length === 2));
  assert.equal(snapshot.gitActivity.data?.find(day => day.day === at.slice(0, 10))?.commits, 101);
  assert.equal(snapshot.milestones.data?.[0]?.repository, 'fixture/project');
  assert.deepEqual(snapshot.milestones.data?.[0]?.target, { kind: 'external', url: 'https://github.com/fixture/project/milestone/7' });
  assert.ok(requested.every(endpoint => endpoint.startsWith('repos/fixture/project/')));
  assert.ok(requested.some(endpoint => endpoint.includes('/commits') && endpoint.includes('page=2')));
});

test('source failures retain explicitly stale facts and removed confirmations expose no previous data', async () => {
  let fail = false; let confirmed = true;
  const at = new Date().toISOString();
  const transport: GitHubTransport = { async request(endpoint) {
    if (fail) throw new Error('GitHub unavailable');
    if (endpoint.includes('/branches')) return [{ name: 'main', commit: { sha: 'head-main' } }];
    if (endpoint.includes('/commits')) return [{ sha: 'known-sha', html_url: 'https://github.com/fixture/project/commit/known-sha', author: null, commit: { message: 'Known published fact', author: null, committer: { date: at } } }];
    return [];
  } };
  const service = createTelemetryService(fixture(), { github: transport, repositories: () => confirmed ? ['fixture/project'] : [] });
  const fresh = await service.snapshot(); fail = true;
  const stale = await service.snapshot();
  assert.equal(stale.pushedCommits.freshness.status, 'partial');
  assert.equal(stale.pushedCommits.freshness.lastSuccessfulAt, fresh.pushedCommits.freshness.lastSuccessfulAt);
  assert.equal(stale.pushedCommits.data?.[0]?.sha, 'known-sha');
  assert.ok(stale.gitActivity.data?.every(day => day.commits === null));
  confirmed = false;
  const removed = await service.snapshot();
  assert.equal(removed.pushedCommits.data, null);
  assert.equal(removed.pushedCommits.freshness.lastSuccessfulAt, null);
  assert.deepEqual(removed.repositories, []);
});

test('unchanged branch heads reuse retained commit history, moved heads are re-read, and closed pulls stop paging before the window', async () => {
  const at = new Date().toISOString();
  const old = '2000-01-01T00:00:00Z';
  let featureHead = 'head-a';
  const requested: string[] = [];
  const transport: GitHubTransport = { async request(endpoint) {
    requested.push(endpoint);
    if (endpoint.includes('/branches')) return [{ name: 'main', commit: { sha: 'head-main' } }, { name: 'mirror', commit: { sha: 'head-main' } }, { name: 'feature', commit: { sha: featureHead } }];
    if (endpoint.includes('/commits')) {
      const sha = new URL(`https://fixture.invalid/${endpoint}`).searchParams.get('sha');
      return [{ sha: `commit-${sha}`, html_url: `https://github.com/fixture/project/commit/commit-${sha}`, author: null, commit: { message: `On ${sha}`, author: null, committer: { date: at } } }];
    }
    if (endpoint.includes('/pulls')) return Array.from({ length: 100 }, (_, index) => ({ number: index + 1, title: `Pull ${index}`, html_url: `https://github.com/fixture/project/pull/${index + 1}`, updated_at: index === 0 ? at : old, closed_at: index === 0 ? at : old, merged_at: index === 0 ? at : null }));
    return [];
  } };
  const service = createTelemetryService(fixture(), { github: transport, repositories: () => ['fixture/project'] });
  const first = await service.snapshot();
  const commitReads = (from: number) => requested.slice(from).filter(endpoint => endpoint.includes('/commits')).map(endpoint => new URL(`https://fixture.invalid/${endpoint}`).searchParams.get('sha'));
  assert.deepEqual(commitReads(0).sort(), ['head-a', 'head-main']);
  assert.deepEqual(first.pushedCommits.data?.find(commit => commit.sha === 'commit-head-main')?.branches, ['main', 'mirror']);
  assert.equal(requested.filter(endpoint => endpoint.includes('/pulls')).length, 1);
  assert.deepEqual(first.recentDeliveries.data?.map(row => row.fact), ['pull-merged']);
  const afterFirst = requested.length;
  await service.snapshot();
  assert.deepEqual(commitReads(afterFirst), []);
  featureHead = 'head-b';
  const afterSecond = requested.length;
  const moved = await service.snapshot();
  assert.deepEqual(commitReads(afterSecond), ['head-b']);
  assert.deepEqual(moved.pushedCommits.data?.map(commit => commit.sha).sort(), ['commit-head-b', 'commit-head-main']);
  assert.equal(moved.pushedCommits.freshness.status, 'available');
});

test('usage preserves genuinely reported costs and exposes unsupported monetary values as null', async () => {
  const bb = fixture({ hosts: async () => [{ id: 'host_fixture', name: 'Enrolled fixture host', status: 'connected', lastSeenAt: 1 }], usage: async () => ({ codex: { status: 'ok', planLabel: 'Reported plan', accountEmail: null, windows: [{ label: 'Weekly', usedPercent: 25, resetsAt: null }] }, paid: { status: 'ok', planLabel: null, accountEmail: null, windows: [{ label: 'Provider budget', usedPercent: 12, resetsAt: null, cost: { usedUsdCents: 31, limitUsdCents: 250 } }] }, expired: { status: 'expired' } }) });
  const snapshot = await createTelemetryService(bb, { github: noGit }).snapshot();
  const windows = snapshot.budgetUsage.data!;
  assert.equal(windows.find(row => row.providerId === 'codex')?.windows[0]?.usedUsdCents, null);
  assert.match(windows.find(row => row.providerId === 'codex')?.windows[0]?.costReason ?? '', /does not report/);
  assert.equal(windows.find(row => row.providerId === 'paid')?.windows[0]?.usedUsdCents, 31);
  assert.equal(windows.find(row => row.providerId === 'expired')?.freshness.status, 'unavailable');
  assert.equal(snapshot.machines.data?.[0]?.metrics.data, null);
});

test('scheduled metadata uses real automation routes and excludes private queued message content', async () => {
  const bb = fixture({ list: async input => input.offset === 0 ? [inventoryThread('scheduled-thread', { queuedWork: 'waiting' })] : [], queue: async () => [{ id: 'queued-fixture', sendAt: 123000, failureReason: null, content: [{ text: 'PRIVATE QUEUE CONTENT', type: 'text' }] }], automations: { automations: [{ project: { id: 'proj_fixture', name: 'Fixture project' }, automation: { id: 'automation-fixture', projectId: 'proj_fixture', name: 'Observed automation', enabled: true, nextRunAt: 456000, lastRunAt: null, lastRunStatus: null, lastError: null, trigger: { triggerType: 'schedule', cron: '0 9 * * *', timezone: 'UTC' }, execution: { prompt: 'PRIVATE AUTOMATION PROMPT' } } }] } });
  const snapshot = telemetrySnapshotSchema.parse(await createTelemetryService(bb, { github: noGit }).snapshot());
  assert.deepEqual(snapshot.scheduledWork.data?.find(row => row.source === 'automation')?.target, { kind: 'route', path: '/plugins/automations/automations/proj_fixture/automation-fixture' });
  assert.equal(snapshot.scheduledWork.data?.find(row => row.source === 'scheduled-message')?.nextRunAt, '1970-01-01T00:02:03.000Z');
  assert.ok(!JSON.stringify(snapshot).includes('PRIVATE'));
});

test('stopping telemetry cancels the pending host RPC rather than publishing stale success or starting further reads', { timeout: 10000 }, async () => {
  const controller = new AbortController();
  const reason = new Error('Telemetry stopped');
  const started = Promise.withResolvers<void>();
  let cancelled = false; let usageReads = 0; let gitReads = 0;
  const bb = fixture({
    hosts: async () => [{ id: 'host_fixture', name: 'Fixture', status: 'connected', lastSeenAt: 1 }],
    metrics: async (_method, _input, { signal }) => {
      const pending = Promise.withResolvers<MachineMetrics>();
      const cancel = () => {
        signal!.removeEventListener('abort', cancel);
        cancelled = true;
        pending.reject(signal!.reason);
      };
      signal?.addEventListener('abort', cancel, { once: true });
      started.resolve();
      return pending.promise;
    },
    usage: async () => { usageReads++; return {}; },
  });
  const service = createTelemetryService(bb, {
    signal: controller.signal,
    repositories: () => ['fixture/project'],
    github: { async request() { gitReads++; return []; } },
  });
  const rejected = assert.rejects(service.snapshot(), error => error === reason);
  await started.promise;
  // Usage and GitHub reads run concurrently with the metrics RPC; abort must stop any further reads.
  const readsAtAbort = [usageReads, gitReads];
  controller.abort(reason);
  await rejected;
  assert.equal(cancelled, true);
  assert.deepEqual([usageReads, gitReads], readsAtAbort);
  await assert.rejects(service.snapshot(), error => error === reason);
  await assert.rejects(service.inventory(), error => error === reason);
});

test('a late inventory result after abort cannot start the next pagination request or publish inventory', async () => {
  const controller = new AbortController();
  const reason = new Error('Inventory stopped');
  const pending = Promise.withResolvers<unknown[]>();
  let reads = 0;
  const service = createTelemetryService(fixture({
    list: async () => { reads++; return pending.promise; },
  }), { github: noGit, signal: controller.signal });
  const rejected = assert.rejects(service.inventory(), error => error === reason);
  controller.abort(reason);
  pending.resolve([inventoryThread('late-worker')]);
  await rejected;
  assert.equal(reads, 1);
});

test('a late GitHub page after abort cannot create another source read or publish a snapshot', async () => {
  const controller = new AbortController();
  const reason = new Error('GitHub telemetry stopped');
  const started = Promise.withResolvers<void>();
  const pending = Promise.withResolvers<unknown>();
  const reads: string[] = [];
  const service = createTelemetryService(fixture(), {
    signal: controller.signal,
    repositories: () => ['fixture/project', 'fixture/second'],
    github: { async request(endpoint) {
      reads.push(endpoint);
      if (endpoint === 'repos/fixture/project/branches?per_page=100&page=1') { started.resolve(); return pending.promise; }
      return [];
    } },
  });
  const rejected = assert.rejects(service.snapshot(), error => error === reason);
  await started.promise;
  const beforeAbort = [...reads];
  controller.abort(reason);
  pending.resolve(Array.from({ length: 100 }, (_, index) => ({ name: `branch-${index}`, commit: { sha: `head-${index}` } })));
  await rejected;
  assert.deepEqual(reads, beforeAbort);
});

test('already-stopped telemetry refuses inventory and snapshot work', async () => {
  const controller = new AbortController();
  const reason = new Error('Already stopped');
  controller.abort(reason);
  let hostReads = 0; let threadReads = 0; let gitReads = 0;
  const service = createTelemetryService(fixture({
    hosts: async () => { hostReads++; return []; },
    list: async () => { threadReads++; return []; },
  }), {
    signal: controller.signal,
    repositories: () => ['fixture/project'],
    github: { async request() { gitReads++; return []; } },
  });
  await assert.rejects(service.inventory(), error => error === reason);
  await assert.rejects(service.snapshot(), error => error === reason);
  assert.deepEqual([hostReads, threadReads, gitReads], [0, 0, 0]);
});
