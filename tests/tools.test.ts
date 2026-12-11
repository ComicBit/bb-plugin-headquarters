import assert from 'node:assert/strict';
import test from 'node:test';
import type { PluginAgentToolContext, BbPluginApi } from '@get-bb/plugin-sdk';
import type { KnowledgeService, ListedProposal, ProjectMapping, Proposal } from '../src/knowledge-contract.js';
import type { AgentObservation, TelemetrySnapshot } from '../src/telemetry-contract.js';
import type { GitHubTelemetry } from '../src/telemetry.js';
import { createMainTools, registerMainTools, type LiveSourceReader, type MainToolRuntime } from '../src/tools.js';
import type { CaseBinding } from '../src/case-routing.js';
import { createFakePluginHost, makePluginAgentConfigurationContext } from '@get-bb/plugin-sdk/testing';
import { replySchema } from '../src/cofounder-contract.js';
import type { ProjectFileReader } from '../src/project-file-read.js';

function fixture() {
  const calls: string[] = [];
  const freshness = { source: 'bb:inventory', status: 'available' as const, attemptedAt: new Date().toISOString(), lastSuccessfulAt: new Date().toISOString(), reason: null };
  const threads = Array.from({ length: 105 }, (_, i) => ({ threadId: `thread-${i}`, projectId: i % 2 ? 'unmapped' : 'mapped', projectName: i % 2 ? 'Unmapped' : 'Mapped', title: `Conversation ${i}`, hostId: `host-${i % 3}`, hostName: null, providerId: i % 2 ? 'acp' : 'omp', displayStatus: i === 0 ? 'active' : 'idle', visibility: i === 1 ? 'hidden' : 'visible', parentThreadId: null, originPluginId: i === 2 ? 'another-plugin' : null, lifecycleOwnerThreadId: null, queuedWork: 'none', hasPendingInteraction: i === 1, activity: { activeBackgroundAgentCount: 0, activeBackgroundCommandCount: 0, activeGoalCount: 0, activePlanModeCount: 0, activeWorkflowCount: 0 }, updatedAt: new Date(Date.now() - i * 3600_000).toISOString(), working: i === 0, control: false, target: { kind: 'thread', threadId: `thread-${i}`, projectId: i % 2 ? 'unmapped' : 'mapped' } })) as AgentObservation[];
  const inventory: TelemetrySnapshot['inventory'] = { freshness, data: { projects: [{ id: 'mapped', name: 'Mapped' }, { id: 'unmapped', name: 'Unmapped' }], agents: threads, workingAgents: [threads[0]!] } };
  const githubFreshness = { ...freshness, source: 'github:published-commits', status: 'partial' as const, reason: 'repo failed; retaining explicitly stale last successful data' };
  const progress = { repositories: ['owner/repo'], period: { since: '2026-10-03T00:00:00Z', until: new Date().toISOString(), timeZone: 'UTC', basis: 'remote-branch-commit-timestamps' }, pushedCommits: { freshness: githubFreshness, data: [{ repository: 'owner/repo', sha: 'sha', title: 'Commit', url: 'https://github.com/owner/repo/commit/sha', authorName: null, authorLogin: null, committedAt: '2026-10-08T00:00:00Z', pushedAt: null, pushTimeReason: 'No exact push time', branches: ['main'], target: { kind: 'external', url: 'https://github.com/owner/repo/commit/sha' } }] }, gitActivity: { freshness: githubFreshness, data: [] }, milestones: { freshness: githubFreshness, data: [] }, recentDeliveries: { freshness: githubFreshness, data: [] }, githubSources: [githubFreshness] } as GitHubTelemetry;
  const knowledge = { snapshot: async () => { calls.push('snapshot'); return { observedAt: 'old-snapshot-time', projects: [{ id: 'mapped', name: 'Mapped', sources: [{ path: '/checkout', hostId: 'host-a' }, { path: '/checkout', hostId: 'host-b' }, { path: '/other', hostId: 'host-b' }] }, { id: 'unmapped', name: 'Unmapped', sources: [] }], mappings: [{ projectId: 'mapped' }], projectFailures: [], sources: [], changes: { entries: [], omitted: 0 }, work: [], memories: [], curated: [] }; } } as unknown as KnowledgeService;
  const bots = { forCaller: async () => ({ id: 'bot' }) } as unknown as MainToolRuntime;
  const remotes = Array.from({ length: 12 }, (_, i) => ({ hostId: 'host', path: `/checkout-${i}`, url: 'git@github.com:Owner/Repo.git', repository: 'Owner/Repo', source: 'checkout' as const, error: null }));
  const live: LiveSourceReader = { inventory: async () => { calls.push('inventory'); return inventory; }, progress: async () => { calls.push('progress'); return progress; }, refreshWork: async () => { calls.push('refreshWork'); return null; }, remotes: async () => [{ projectId: 'mapped', remotes, suggestedRepositories: ['Owner/Repo'] }] };
  const tools = createMainTools(knowledge, bots, () => {}, live);
  const context = { threadId: 'orchestrator', signal: new AbortController().signal } as PluginAgentToolContext;
  return { calls, inventory, progress, tools, context, live, knowledge, bots };
}

test('shadow cases never expose reply authority and stale invocations deny every send class', async t => {
  const { bb, harness } = createFakePluginHost({ pluginId: 'orchestrator' });
  t.after(() => harness.lifecycle.dispose());
  const h = fixture();
  let executions = 0;
  h.tools.push({ name: 'orchestrator_reply_to_agent', description: 'Inactive source reply capability', parameters: replySchema, inputSchema: {}, execute: async () => { executions++; throw new Error('Source send must never execute in shadow'); } });
  const bound = { sourceThreadId: 'source-thread', projectId: 'source-project', caseKey: 'case:source-thread', generation: 3 };
  const bots = {
    isRegistered: () => true, isOnboarding: () => false, forCaller: async () => ({ id: 'bot' }),
    onboardingTurn: () => null, caseTurn: (threadId: string) => threadId === 'case' ? bound : null,
    isReadOnlyAlignment: (threadId: string) => threadId === 'alignment',
    recordOnboardingIndex: async () => {}, recordOnboardingMemory: async () => {},
  } as unknown as MainToolRuntime;
  registerMainTools(bb, h.tools, bots);
  for (const threadId of ['case', 'bot-chat', 'alignment']) {
    const configured = harness.registrations.agentConfigurationProvider!(makePluginAgentConfigurationContext({ thread: { id: threadId } }));
    assert.equal(configured.tools?.includes('orchestrator_reply_to_agent'), false);
    assert.ok(configured.tools?.includes('orchestrator_read_thread'), 'shadow retains its source-evidence reads');
  }
  const stale = harness.registrations.agentTools.find(tool => tool.name === 'orchestrator_reply_to_agent')!;
  const eventId = '11111111-1111-4111-8111-111111111111';
  for (const input of [
    { decisionId: 'R-answer', class: 'answer-from-sources', message: 'Inspect the local assertion.', basis: [{ kind: 'file', ref: 'README.md' }] },
    { decisionId: 'R-unstick', class: 'unstick', message: 'Inspect the local assertion.', basis: [{ kind: 'file', ref: 'README.md' }] },
    { decisionId: 'R-relay', class: 'relay-leo-answer', eventId },
    { decisionId: 'R-undo', class: 'undo', eventId },
  ]) {
    const result = await stale.execute(input, { ...h.context, threadId: 'case' });
    assert.ok(typeof result === 'string');
    assert.partialDeepStrictEqual(JSON.parse(result), { result: 'denied', code: 'COFOUNDER_SHADOW_MODE' });
  }
  assert.equal(executions, 0);
  assert.equal(harness.sdk.callsTo('threads.send').length, 0);
});

test('status index refreshes BB and GitHub at invocation and includes unmapped all-client activity without transcripts', async () => {
  const h = fixture();
  const index = await h.tools.find(tool => tool.name === 'orchestrator_index')!.execute({}, h.context) as { projects: Array<{ id: string; mappingConfirmed: boolean; activity: { threadCount: number; pendingInteractionCount: number } }>; inventory: { threadCount: number; evidenceId: string }; github: { commits: { freshness: { status: string } } } };
  assert.deepEqual(h.calls.slice(0, 2), ['inventory', 'refreshWork']);
  assert.ok(h.calls.includes('progress'));
  assert.equal(index.inventory.threadCount, 105);
  assert.match(index.inventory.evidenceId, /^[a-f0-9]{64}$/);
  assert.equal(index.projects.find(project => project.id === 'unmapped')!.mappingConfirmed, false);
  assert.equal(index.projects.find(project => project.id === 'unmapped')!.activity.pendingInteractionCount, 1);
  assert.equal(index.github.commits.freshness.status, 'partial');
  assert.equal(JSON.stringify(index).includes('Conversation'), false);
});

test('index includes every source host-path pair and refreshes folder membership without confirmation', async () => {
  const h = fixture();
  const snapshot = await h.knowledge.snapshot('bot');
  h.knowledge.snapshot = async () => snapshot;
  const read = async () => h.tools.find(tool => tool.name === 'orchestrator_index')!.execute({}, h.context) as Promise<{ projects: Array<{ id: string; checkouts: Array<{ path: string; hostId: string }> }> }>;
  const before = (await read()).projects.find(project => project.id === 'mapped')!;
  assert.deepEqual(before.checkouts, [{ path: '/checkout', hostId: 'host-a' }, { path: '/checkout', hostId: 'host-b' }, { path: '/other', hostId: 'host-b' }]);
  assert.equal('checkoutPaths' in before, false);
  snapshot.projects[0]!.sources.splice(0, 1);
  assert.deepEqual((await read()).projects.find(project => project.id === 'mapped')!.checkouts, before.checkouts.slice(1));
});

test('large retained work changes cannot spill the status index beyond Hermes readable output', async () => {
  const h = fixture();
  const snapshot = await h.knowledge.snapshot('bot');
  snapshot.changes = { entries: Array.from({ length: 500 }, (_, i) => ({
    source: 'github:owner/repo', itemId: `github:owner/repo:issue:${i}`, beforeVersion: null,
    afterVersion: 'version', changedFields: ['state', 'labels'], observedAt: '2026-10-09T00:00:00Z',
    url: `https://github.com/owner/repo/issues/${i}`,
  })), omitted: 7 };
  h.knowledge.snapshot = async () => snapshot;
  const index = await h.tools.find(tool => tool.name === 'orchestrator_index')!.execute({}, h.context) as {
    inventory: { threadCount: number }; changes: typeof snapshot.changes;
  };
  assert.ok(Buffer.byteLength(JSON.stringify(index)) < 50_000, 'inventory evidence must remain readable without prohibited spillover file access');
  assert.equal(index.inventory.threadCount, 105);
  assert.equal(index.changes.omitted, 497);
  assert.deepEqual(index.changes.entries.map(entry => entry.itemId), snapshot.changes.entries.slice(-10).map(entry => entry.itemId));
});

test('status index carries bounded checkout remotes and survives a remote read failure', async () => {
  const h = fixture(); const tool = h.tools.find(tool => tool.name === 'orchestrator_index')!;
  type Index = { projects: Array<{ id: string; remotes: { remotes: unknown[]; omittedRemotes: number; suggestedRepositories: string[] } | null }>; remotesError: string | null };
  const index = await tool.execute({}, h.context) as Index;
  const mapped = index.projects.find(project => project.id === 'mapped')!.remotes!;
  assert.equal(mapped.remotes.length, 10); assert.equal(mapped.omittedRemotes, 2);
  assert.deepEqual(mapped.suggestedRepositories, ['Owner/Repo']);
  assert.equal(index.projects.find(project => project.id === 'unmapped')!.remotes, null);
  assert.equal(index.remotesError, null);
  h.live.remotes = async () => { throw new Error('hosts unavailable'); };
  const degraded = await tool.execute({}, h.context) as Index;
  assert.ok(degraded.projects.every(project => project.remotes === null));
  assert.equal(degraded.remotesError, 'hosts unavailable');
});

test('thread metadata is bounded, includes hidden and foreign clients, and distinguishes unavailable from zero', async () => {
  const h = fixture(); const tool = h.tools.find(tool => tool.name === 'orchestrator_threads')!;
  const first = await tool.execute({ projectId: null, limit: 100 }, h.context) as { threads: AgentObservation[]; total: number; hasMore: boolean };
  assert.equal(first.total, 105); assert.equal(first.threads.length, 100); assert.equal(first.hasMore, true);
  assert.ok(first.threads.some(thread => thread.visibility === 'hidden'));
  assert.ok(first.threads.some(thread => thread.originPluginId === 'another-plugin'));
  const next = await tool.execute({ projectId: null, offset: 100, limit: 100 }, h.context) as typeof first;
  assert.equal(next.threads.length, 5); assert.equal(next.hasMore, false);
  await assert.rejects(tool.execute({ projectId: null, limit: 101 }, h.context));
  h.inventory.data = null; h.inventory.freshness.status = 'unavailable';
  const failed = await tool.execute({ projectId: null }, h.context) as typeof first;
  assert.equal(failed.total, null); assert.deepEqual(failed.threads, []);
});

test('GitHub progress preserves partial freshness and push-time limitations in bounded evidence', async () => {
  const h = fixture();
  const result = await h.tools.find(tool => tool.name === 'orchestrator_progress')!.execute({ kind: 'commits', limit: 1 }, h.context) as { facts: Array<{ pushedAt: string | null; pushTimeReason: string }>; freshness: { status: string; reason: string } };
  assert.equal(result.freshness.status, 'partial'); assert.match(result.freshness.reason, /retaining/);
  assert.equal(result.facts[0]!.pushedAt, null); assert.equal(result.facts[0]!.pushTimeReason, 'No exact push time');
  assert.deepEqual(h.calls, ['progress']);
});

test('work reads await source refresh before snapshot and retain whole-sync errors', async () => {
  const h = fixture();
  h.live.refreshWork = async () => { h.calls.push('refreshWork'); return 'Transport unavailable; previous source facts retained'; };
  const result = await h.tools.find(tool => tool.name === 'orchestrator_work')!.execute({ projectId: null }, h.context) as { workRefreshError: string };
  assert.deepEqual(h.calls, ['refreshWork', 'snapshot']); assert.match(result.workRefreshError, /Transport unavailable/);
});

/** Registers the tools for a conversation in the given onboarding stage; `readOnly` mirrors `isOnboarding`. */
function registered(stage: 'pending' | 'setup' | null, readOnly: boolean, caseTurn: Pick<CaseBinding, 'sourceThreadId' | 'projectId' | 'caseKey' | 'generation'> | null = null) {
  const h = fixture();
  let authorized = true;
  let configure: ((context: { thread: { id: string } }) => { tools: string[]; instructions: string }) | undefined;
  const executes = new Map<string, (input: unknown, context: PluginAgentToolContext) => Promise<unknown>>();
  const bb = { agents: { registerTool: (tool: { name: string; execute: (input: unknown, context: PluginAgentToolContext) => Promise<unknown> }) => { executes.set(tool.name, tool.execute); }, configure: (fn: typeof configure) => { configure = fn; } } } as unknown as BbPluginApi;
  const bots = { isRegistered: () => true, isOnboarding: () => readOnly, forCaller: async () => { if (!authorized) throw new Error('The live case generation was revoked.'); return { id: 'bot' }; }, onboardingTurn: () => stage && { stage, instructions: `${stage} onboarding procedure` }, caseTurn: () => caseTurn, recordOnboardingIndex: async () => {}, recordOnboardingMemory: async () => {}, memoryDescription: () => 'Memory note.' } as unknown as MainToolRuntime;
  registerMainTools(bb, h.tools, bots);
  return { configured: configure!({ thread: { id: 'orchestrator' } }), execute: (name: string) => executes.get(name)!({}, h.context), revoke: () => { authorized = false; } };
}
const readOnlyTools = ['orchestrator_index', 'orchestrator_progress', 'orchestrator_proposals', 'orchestrator_threads', 'orchestrator_work'];

test('a legacy read-only onboarding exposes metadata/progress but not history or mutations', () => {
  const { configured } = registered(null, true);
  assert.deepEqual(configured.tools.sort(), readOnlyTools);
});

test('a pending bot sees the setup tools for its acknowledging turn, but calls stay read-only until the acknowledgment', async () => {
  // BB fixes a turn's tool list at turn start and the bot acknowledges mid-turn, so the setup tools are listed up front.
  const pending = registered('pending', true);
  assert.ok(['orchestrator_onboarding_ack', 'orchestrator_propose_scope', 'orchestrator_confirm_scope', 'orchestrator_remember', ...readOnlyTools].every(name => pending.configured.tools.includes(name)));
  assert.match(JSON.stringify(await pending.execute('orchestrator_remember')), /read-only until it is acknowledged/);
  assert.match(JSON.stringify(await pending.execute('orchestrator_propose_scope')), /read-only until it is acknowledged/);
  assert.match(JSON.stringify(await pending.execute('orchestrator_onboarding_complete')), /No onboarding step is waiting/);
  // Setup: every Headquarters tool, completion instead of the acknowledgment, and the procedure still in the instructions.
  const setup = registered('setup', false);
  assert.ok(setup.configured.tools.includes('orchestrator_remember') && setup.configured.tools.includes('orchestrator_propose_scope') && setup.configured.tools.includes('orchestrator_agreement') && setup.configured.tools.includes('orchestrator_onboarding_complete'));
  assert.equal(setup.configured.tools.includes('orchestrator_onboarding_ack'), false);
  assert.match(JSON.stringify(await setup.execute('orchestrator_onboarding_ack')), /No onboarding step is waiting/);
  // Ready: no onboarding tools and no procedure.
  const ready = registered(null, false);
  assert.equal(ready.configured.tools.some(name => name.startsWith('orchestrator_onboarding_')), false);
  assert.ok(ready.configured.tools.includes('orchestrator_remember') && ready.configured.tools.includes('orchestrator_agreement'));
});

test('ready cases receive private bound source context and all read tools without a fresh onboarding', async () => {
  const bound = { sourceThreadId: 'source-thread', projectId: 'source-project', caseKey: 'case:source-thread', generation: 3 };
  const current = registered(null, false, bound);
  for (const name of [...readOnlyTools, 'orchestrator_read_thread', 'orchestrator_remember']) assert.ok(current.configured.tools.includes(name));
  assert.equal(current.configured.tools.some(name => name.startsWith('orchestrator_onboarding_')), false);
  current.revoke();
  assert.match(JSON.stringify(await current.execute('orchestrator_read_thread')), /live case generation was revoked/);
  assert.match(JSON.stringify(await current.execute('orchestrator_remember')), /live case generation was revoked/);
});

function assertToolError(value: unknown) {
  assert.ok(value && typeof value === 'object' && 'isError' in value);
  assert.equal(value.isError, true);
}

function projectWalkFixture() {
  const h = fixture();
  const bound = { projectId: 'mapped', onboardingKey: 'onboarding:mapped', generation: 2 };
  const effects = { initialIndex: 0, remembered: [] as string[], writes: [] as string[], confirmed: [] as string[], proposed: [] as string[], fileReads: [] as string[] };
  const scopedReads: Array<{ kind: string; projectId: string | undefined }> = [];
  let authorized = true;
  let retained = true;
  let scopeReview = false;
  const snapshot = h.knowledge.snapshot;
  h.knowledge.snapshot = async (botId, profile, projectId) => {
    scopedReads.push({ kind: 'snapshot', projectId });
    const result = await snapshot(botId, profile);
    return { ...result, projects: result.projects.filter(project => projectId === undefined || project.id === projectId) };
  };
  const ownProposal = '11111111-1111-4111-8111-111111111111';
  const otherProposal = '22222222-2222-4222-8222-222222222222';
  const proposals = [
    { id: otherProposal, projectId: 'unmapped', kind: 'mapping', content: { projectId: 'unmapped' } },
    { id: ownProposal, projectId: 'mapped', kind: 'mapping', content: { projectId: 'mapped' } },
  ] as unknown as ListedProposal[];
  h.knowledge.listProposals = async (_botId, _profile, projectId) => { scopedReads.push({ kind: 'proposals', projectId }); return proposals; };
  h.knowledge.writeMemory = async (_threadId, input) => {
    const memory = input as { projectId: string; text: string; evidence: string[] }; effects.writes.push(memory.projectId);
    return { ...memory, checkouts: [], reviewedAt: new Date().toISOString(), callerThreadId: 'orchestrator' };
  };
  h.knowledge.proposeMapping = async (_threadId, input) => {
    // The tool schema has already validated this in-process fixture input.
    const mapping = input as ProjectMapping;
    effects.proposed.push(mapping.projectId); return proposals[1] as Proposal<ProjectMapping>;
  };
  h.knowledge.confirmMapping = async (_threadId, proposalId) => { effects.confirmed.push(proposalId); return proposals.find(proposal => proposal.id === proposalId) as Proposal<ProjectMapping>; };
  Object.assign(h.bots, {
    isRegistered: () => authorized && retained, isOnboarding: () => false,
    forCaller: async () => { if (!authorized || !retained) throw new Error('Project-walk native binding was revoked.'); return { id: 'bot' }; },
    onboardingTurn: () => null, projectOnboardingTurn: () => authorized && retained ? bound : null,
    projectOnboardingOffer: () => authorized ? { ...bound, generation: retained ? bound.generation : null } : null,
    authorizeProjectTool: async (_threadId: string, toolName: string, input: unknown) => {
      if (!authorized) throw new Error('Project-walk native binding was revoked.');
      if (toolName === 'orchestrator_remember' && scopeReview) throw new Error('Scope review cannot rewrite existing project memory.');
      if (toolName === 'orchestrator_confirm_scope') {
        assert.ok(input && typeof input === 'object' && 'proposalId' in input);
        if (proposals.find(proposal => proposal.id === input.proposalId)?.projectId !== bound.projectId) throw new Error('The persisted proposal belongs to another project.');
      }
    },
    recordOnboardingIndex: async () => { effects.initialIndex++; },
    recordOnboardingMemory: async (_threadId: string, projectId: string) => { effects.remembered.push(projectId); },
  });
  const projectFiles: ProjectFileReader = { read: async input => {
    effects.fileReads.push(input.projectId);
    return { ...input, path: `${input.checkoutPath}/${input.relativePath}`, observedAt: new Date().toISOString(), status: 'available', content: 'Actual checkout evidence', reason: null, totalCharacters: 24, omittedCharacters: 0, truncated: false, sha256: 'file-sha' };
  } };
  const tools = createMainTools(h.knowledge, h.bots, () => {}, h.live, projectFiles);
  let configure: ((context: { thread: { id: string } }) => { tools: string[]; instructions: string }) | undefined;
  const executes = new Map<string, (input: unknown, context: PluginAgentToolContext) => Promise<unknown>>();
  const bb = { agents: { registerTool: (tool: { name: string; execute: (input: unknown, context: PluginAgentToolContext) => Promise<unknown> }) => { executes.set(tool.name, tool.execute); }, configure: (fn: typeof configure) => { configure = fn; } } } as unknown as BbPluginApi;
  registerMainTools(bb, tools, h.bots);
  return { ...h, tools, effects, scopedReads, ownProposal, otherProposal, configured: () => configure!({ thread: { id: 'orchestrator' } }), execute: (name: string, input: unknown = {}) => executes.get(name)!(input, h.context), revoke: () => { authorized = false; }, scopeReview: () => { scopeReview = true; }, opening: () => { retained = false; }, retain: () => { retained = true; } };
}

test('project walks expose only bounded project reads and the three scoped onboarding mutations', async () => {
  const h = projectWalkFixture();
  assert.deepEqual(h.configured().tools.sort(), ['orchestrator_confirm_scope', 'orchestrator_index', 'orchestrator_proposals', 'orchestrator_propose_scope', 'orchestrator_read_project_file', 'orchestrator_read_thread', 'orchestrator_remember', 'orchestrator_threads', 'orchestrator_work']);
  for (const name of ['orchestrator_progress', 'orchestrator_curate', 'orchestrator_draft_plan', 'orchestrator_publish_plan', 'orchestrator_agreement', 'orchestrator_onboarding_ack', 'orchestrator_onboarding_complete']) {
    const result = await h.execute(name, {});
    assertToolError(result);
  }
  assert.deepEqual(h.effects.writes, []);
  assert.deepEqual(h.calls, []);
});

test('an exact opening offer exposes the retained walk procedure without granting early execution authority', async () => {
  const h = projectWalkFixture();
  const retained = h.configured();
  h.opening();
  const opening = h.configured();
  assert.deepEqual(opening.tools, retained.tools);
  assert.equal(opening.tools.length, 9);
  assert.equal(opening.instructions, retained.instructions.replace('"generation":2', '"generation":null'));
  assert.ok(opening.instructions.length <= 4096);
  for (const name of opening.tools) assertToolError(await h.execute(name, { projectId: 'mapped' }));
  assert.deepEqual(h.calls, []);
  assert.deepEqual(h.effects.writes, []);
  assert.deepEqual(h.effects.fileReads, []);
  h.retain();
  const memory = { projectId: 'mapped', text: 'Source-linked project state.', evidence: ['bb:project:mapped'] };
  assert.equal(typeof await h.execute('orchestrator_remember', memory), 'string');
  assert.deepEqual(h.effects.writes, ['mapped']);
  assertToolError(await h.execute('orchestrator_remember', { ...memory, projectId: 'unmapped' }));
  h.revoke();
  assert.deepEqual(h.configured().tools, []);
  assertToolError(await h.execute('orchestrator_remember', memory));
  assert.deepEqual(h.effects.writes, ['mapped']);
});

test('project-walk index returns only its project and does not acknowledge the initial onboarding index', async () => {
  const h = projectWalkFixture();
  const result = JSON.parse(await h.execute('orchestrator_index') as string);
  assert.deepEqual(result.projects.map((project: { id: string }) => project.id), ['mapped']);
  assert.equal(result.inventory.threadCount, 53);
  assert.equal(result.inventory.projectId, 'mapped');
  assert.equal(JSON.stringify(result).includes('unmapped'), false);
  assert.equal('github' in result, false);
  assert.equal('sources' in result, false);
  assert.equal('changes' in result, false);
  assert.equal(h.calls.includes('progress'), false);
  assert.equal(h.effects.initialIndex, 0);
  assert.deepEqual(h.scopedReads, [{ kind: 'snapshot', projectId: 'mapped' }]);
});

test('project reads reject omitted, null and other project inputs before reading any source', async () => {
  const h = projectWalkFixture();
  for (const toolName of ['orchestrator_threads', 'orchestrator_work', 'orchestrator_read_thread', 'orchestrator_read_project_file']) {
    for (const projectId of [undefined, null, 'unmapped']) {
      const result = await h.execute(toolName, { projectId, threadId: 'thread-1', reason: 'Necessary evidence' });
      assertToolError(result);
    }
  }
  assert.deepEqual(h.calls, []); assert.deepEqual(h.effects.fileReads, []);
  const threads = JSON.parse(await h.execute('orchestrator_threads', { projectId: 'mapped', limit: 100 }) as string);
  assert.equal(threads.total, 53);
  assert.ok(threads.threads.every((thread: AgentObservation) => thread.projectId === 'mapped'));
});

test('project proposal pages filter before pagination and pass project scope to confined knowledge reads', async () => {
  const h = projectWalkFixture();
  const proposals = JSON.parse(await h.execute('orchestrator_proposals', { limit: 1 }) as string);
  assert.equal(proposals.total, 1); assert.equal(proposals.hasMore, false);
  assert.deepEqual(proposals.proposals.map((proposal: ListedProposal) => proposal.id), [h.ownProposal]);
  assert.deepEqual(h.scopedReads, [{ kind: 'proposals', projectId: 'mapped' }]);
  await h.execute('orchestrator_work', { projectId: 'mapped', includeMemory: true });
  assert.deepEqual(h.scopedReads.at(-1), { kind: 'snapshot', projectId: 'mapped' });
});

test('project mutations require the bound project and proposal confirmation resolves persisted ownership', async () => {
  const h = projectWalkFixture();
  const memory = { projectId: 'mapped', text: 'Source-linked project state.', evidence: ['bb:project:mapped'] };
  const mapping = { projectId: 'mapped', scopes: [], include: [], exclude: [], shared: [], evidence: ['bb:project:mapped'] };
  for (const toolName of ['orchestrator_remember', 'orchestrator_propose_scope']) {
    const input = toolName === 'orchestrator_remember' ? memory : mapping;
    const denied = await h.execute(toolName, { ...input, projectId: 'unmapped' });
    assertToolError(denied);
    await h.execute(toolName, input);
  }
  const deniedProposal = await h.execute('orchestrator_confirm_scope', { proposalId: h.otherProposal });
  assertToolError(deniedProposal);
  const modelProjectCannotOverrideProposal = await h.execute('orchestrator_confirm_scope', { proposalId: h.otherProposal, projectId: 'mapped' });
  assertToolError(modelProjectCannotOverrideProposal);
  await h.execute('orchestrator_confirm_scope', { proposalId: h.ownProposal });
  assert.deepEqual(h.effects.writes, ['mapped']);
  assert.deepEqual(h.effects.remembered, ['mapped']);
  assert.deepEqual(h.effects.proposed, ['mapped']);
  assert.deepEqual(h.effects.confirmed, [h.ownProposal]);
});

test('cached project tools lose every read and mutation when the native generation is revoked', async () => {
  const h = projectWalkFixture();
  const cachedTools = h.configured().tools;
  assert.ok(cachedTools.includes('orchestrator_read_project_file'));
  h.revoke();
  for (const name of cachedTools) {
    const result = await h.execute(name, {});
    assertToolError(result);
  }
  assert.deepEqual(h.calls, []); assert.deepEqual(h.effects.writes, []); assert.deepEqual(h.effects.fileReads, []);
});

test('scope-review authorization rejects memory before any write or completion proof', async () => {
  const h = projectWalkFixture(); h.scopeReview();
  const result = await h.execute('orchestrator_remember', { projectId: 'mapped', text: 'Must not overwrite existing memory', evidence: ['bb:project:mapped'] });
  assertToolError(result);
  assert.deepEqual(h.effects.writes, []); assert.deepEqual(h.effects.remembered, []);
});

test('project documentation tool is unavailable outside bound walks and stale invocations cannot escape', async () => {
  for (const current of [registered(null, false), registered('setup', false), registered(null, true)]) {
    assert.equal(current.configured.tools.includes('orchestrator_read_project_file'), false);
    const result = await current.execute('orchestrator_read_project_file');
    assertToolError(result);
  }
  const h = projectWalkFixture();
  const file = JSON.parse(await h.execute('orchestrator_read_project_file', { projectId: 'mapped', hostId: 'host-a', checkoutPath: '/checkout', relativePath: 'README.md' }) as string);
  assert.equal(file.content, 'Actual checkout evidence');
  assert.deepEqual(h.effects.fileReads, ['mapped']);
});

test('a bound project walk fails closed when its runtime authorization guard is unavailable', async () => {
  const h = projectWalkFixture();
  delete h.bots.authorizeProjectTool;
  const result = await h.execute('orchestrator_index');
  assertToolError(result);
  assert.deepEqual(h.calls, []);
});

test('project work excludes other projects and strips shared BB assignment identities', async () => {
  const h = projectWalkFixture();
  const snapshot = h.knowledge.snapshot;
  h.knowledge.snapshot = async (botId, profile, projectId) => {
    const result = await snapshot(botId, profile, projectId);
    return { ...result, work: [
      { item: { id: 'shared-item' }, version: 'version-a', projectIds: ['mapped', 'unmapped'], resolution: 'shared' },
      { item: { id: 'other-item' }, version: 'version-b', projectIds: ['unmapped'], resolution: 'assigned' },
    ] as typeof result.work };
  };
  const result = JSON.parse(await h.execute('orchestrator_work', { projectId: 'mapped' }) as string);
  assert.equal(result.total, 1);
  assert.equal(result.work[0].item.id, 'shared-item');
  assert.deepEqual(result.work[0].projectIds, ['mapped']);
  assert.equal(JSON.stringify(result).includes('unmapped'), false);
});
