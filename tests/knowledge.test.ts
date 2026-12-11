import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { BbPluginApi } from '@get-bb/plugin-sdk';
import { createFakePluginHost, type FakePluginHost } from '@get-bb/plugin-sdk/testing';
import { setImmediate } from 'node:timers/promises';
import { createOperatorConfirmation } from '../src/confirmation.js';
import { confirmationPayloadSchema } from '../src/confirmation-contract.js';
import { z } from 'zod';
import { createKnowledgeService, assignWork, mappingContains, issueVersion, BLOCKER_HISTORY_RETENTION_MS } from '../src/knowledge.js';
import { sourceVersion, type GitHubTransport } from '../src/github.js';
import type { BotRuntime, BotProfile } from '../src/bot-contract.js';
import { mappingSchema, projectCheckouts, type ProjectMapping, type ProjectResponse, type WorkItem, type OperatorReceipt, type OperatorConfirmation, type KnowledgeService } from '../src/knowledge-contract.js';

function item(repository = 'exampleorg/repo', number = 1): WorkItem {
  return { id: `https://github.com/${repository}/issues/${number}`, nodeId: `I_${number}`, kind: 'issue', repository, number, url: `https://github.com/${repository}/issues/${number}`, title: 'Work', state: 'open', updatedAt: '2026-10-07T00:00:00Z', labels: ['sprint'], assignees: [], milestone: 2, projectIds: [], projectItems: [], pull: null };
}
function mapping(projectId = 'p1'): ProjectMapping {
  return { projectId, scopes: [{ kind: 'repository', repository: 'exampleorg/repo', milestone: 2, labels: ['sprint'] }], include: [], exclude: [], shared: [], evidence: ['Operator-selected scope'] };
}
function harness(kind?: BotProfile['kind']) {
  const files = new Map<string, string>(); const values = new Map<string, unknown>(); const receipts = new Map<string, OperatorReceipt>();
  const bot: BotProfile = { id: 'bot1', name: 'Hermes', threadId: 'main', hostId: 'build-host', homePath: '/hermes/profile', providerId: 'hermes', kind };
  const projects: ProjectResponse[] = [{ id: 'p1', name: 'Project', kind: 'standard', createdAt: 1, updatedAt: 1, gitRemoteUrl: null, sources: [{ id: 'source1', projectId: 'p1', type: 'local_path', isDefault: true, createdAt: 1, updatedAt: 1, path: '/checkout', hostId: 'build-host' }] }];
  let confirmed = true; let forged = false; let failWrite = false; let failRead = false; let replay = false; let lastReceipt: OperatorReceipt | null = null; let issue = item(); let writes = 0;
  const failedRepositories = new Set<string>();
  const reads: string[] = [];
  const bots: BotRuntime = {
    list: async () => [bot], get: async id => { if (id !== bot.id) throw new Error('Unknown bot'); return bot; },
    forCaller: async threadId => { if (threadId !== bot.threadId) throw new Error('Unauthorized caller'); return bot; },
    readFiles: async (_bot, paths) => paths.map(path => files.get(path) ?? null),
    writeFile: async (_bot, path, text) => { assert.ok(path.startsWith('orchestrator/projects/')); files.set(path, text); },
  };
  const bb = {
    storage: { kv: { get: async (key: string) => structuredClone(values.get(key)), set: async (key: string, value: unknown) => { values.set(key, structuredClone(value)); }, delete: async (key: string) => { values.delete(key); }, list: async (prefix = '') => [...values.keys()].filter(key => key.startsWith(prefix)) } },
    sdk: { projects: { list: async () => structuredClone(projects) }, threads: { list: async () => [], get: async () => ({ projectId: 'p1' }), events: { list: async () => [] } } },
  } as unknown as BbPluginApi;
  const confirmation: OperatorConfirmation = {
    confirm: async input => {
      if (!confirmed) return null;
      if (replay) return lastReceipt;
      const receipt = { id: 'receipt-' + input.proposalId, proposalId: input.proposalId, threadId: input.threadId, digest: input.digest, approvedAt: new Date().toISOString() };
      if (!forged) receipts.set(receipt.id, receipt);
      lastReceipt = receipt;
      return receipt;
    },
    verify: async (receipt, input) => { const actual = receipts.get(receipt.id); return !!actual && actual.proposalId === input.proposalId && actual.threadId === input.threadId && actual.digest === input.digest && sourceVersion(actual) === sourceVersion(receipt); },
  };
  const github: GitHubTransport = { request: async (endpoint, method = 'GET', body) => {
    reads.push(endpoint);
    const repository = /^repos\/([^/]+\/[^/]+)\//.exec(endpoint)?.[1];
    if (method === 'GET' && (failRead || (repository && failedRepositories.has(repository)))) throw new Error('Source offline');
    if (method !== 'GET') {
      writes++;
      if (failWrite) throw new Error('Connection lost after dispatch');
      const fields = body as { title?: string };
      issue = { ...issue, title: fields.title ?? issue.title, updatedAt: '2026-10-07T01:00:00Z' };
    }
    const observed = repository && repository !== issue.repository ? { ...item(repository), title: issue.title } : issue;
    const raw = { node_id: observed.nodeId, number: observed.number, html_url: observed.url, title: observed.title, state: observed.state, updated_at: observed.updatedAt, labels: observed.labels.map(name => ({ name })), assignees: [], milestone: { number: observed.milestone } };
    return endpoint.includes('state=all') ? [raw] : raw;
  } };
  const service = createKnowledgeService(bb, bots, { confirmation, github });
  return { service, bb, bots, github, confirmation, files, values, receipts, bot, projects, failedRepositories, reads, setConfirmed: (value: boolean) => { confirmed = value; }, setForged: (value: boolean) => { forged = value; }, setFailWrite: (value: boolean) => { failWrite = value; }, setFailRead: (value: boolean) => { failRead = value; }, replayLastReceipt: () => { replay = true; }, mutateIssue: () => { issue = { ...issue, title: 'Changed remotely' }; }, writes: () => writes, issue: () => issue };
}
async function activate(h: { service: { proposeMapping(thread: string, input: unknown): Promise<{ id: string }>; confirmMapping(thread: string, id: string): Promise<unknown> } }) {
  const proposal = await h.service.proposeMapping('main', mapping());
  await h.service.confirmMapping('main', proposal.id);
}
function legacyActivation(h: { bot: BotProfile; receipts: Map<string, OperatorReceipt>; values: Map<string, unknown>; files: Map<string, string> }, callerThreadId = 'main') {
  const content = { ...mapping(), checkoutPaths: ['/historic-checkout'] };
  const proposal = { id: '11111111-1111-4111-8111-111111111111', botId: h.bot.id, projectId: 'p1', callerThreadId, createdAt: '2026-10-01', digest: sourceVersion(content), baseMappingDigest: null, content, state: 'draft', results: [], approval: null };
  const receipt = { id: 'legacy-receipt', proposalId: proposal.id, threadId: callerThreadId, digest: proposal.digest, approvedAt: '2026-10-01' };
  h.receipts.set(receipt.id, receipt);
  h.values.set(`knowledge/proposal/${proposal.id}`, { digest: sourceVersion(proposal), botId: h.bot.id, projectId: 'p1', callerThreadId, kind: 'mapping', state: 'published', approval: receipt, results: [] });
  h.files.set(`orchestrator/projects/p1/proposals/${proposal.id}.json`, JSON.stringify(proposal));
  const raw = JSON.stringify({ mapping: content, receipt, digest: proposal.digest, callerThreadId });
  h.files.set('orchestrator/projects/p1/mapping.json', raw);
  return { raw, proposal, receipt };
}

test('new mappings are project-scoped GitHub knowledge, not checkout inventories', () => {
  assert.deepEqual(mappingSchema.parse(mapping()), mapping());
  assert.equal(mappingSchema.safeParse({ ...mapping(), checkoutPaths: ['/checkout'] }).success, false);
  assert.equal(mappingSchema.safeParse({ ...mapping(), checkouts: [{ path: '/checkout', hostId: 'build-host' }] }).success, false);
});

for (const kind of ['native', 'hermes-bot'] as const) test(`legacy confirmed mapping retains its original receipt and bytes for ${kind} authority`, async () => {
  const h = harness(kind);
  const legacy = legacyActivation(h, kind === 'hermes-bot' ? 'earlier-bot-chat' : 'main');
  h.projects[0].sources.push({ ...h.projects[0].sources[0], id: 'source2', hostId: 'travel-host' });
  const snapshot = await h.service.snapshot('bot1');
  assert.deepEqual(snapshot.mappings, [mapping()]);
  assert.equal('checkoutPaths' in snapshot.mappings[0], false);
  assert.equal(snapshot.proposals[0].approval?.id, legacy.receipt.id);
  assert.equal(snapshot.proposals[0].digest, legacy.proposal.digest);
  assert.equal(snapshot.proposals[0].changed, false);
  assert.equal('checkoutPaths' in snapshot.proposals[0].content, false);
  const synced = await h.service.sync('bot1');
  assert.deepEqual(synced.mappings, [mapping()]);
  const plan = await h.service.draftPlan('main', { projectId: 'p1', title: 'After migration', changes: [create] });
  assert.equal(plan.baseMappingDigest, sourceVersion(mapping()));
  assert.notEqual(plan.baseMappingDigest, legacy.proposal.digest);
  assert.equal(h.files.get('orchestrator/projects/p1/mapping.json'), legacy.raw);
});

for (const kind of ['native', 'hermes-bot'] as const) test(`legacy ${kind} mapping verification covers original checkout paths and unnormalized payload before projection`, async () => {
  for (const tamper of ['paths', 'repository-case', 'rehash', 'receipt'] as const) {
    const h = harness(kind); legacyActivation(h);
    const path = 'orchestrator/projects/p1/mapping.json';
    const saved = JSON.parse(h.files.get(path)!);
    if (tamper === 'receipt') saved.receipt.id = 'forged-receipt';
    else if (tamper === 'repository-case') saved.mapping.scopes[0].repository = 'ExampleOrg/repo';
    else {
      saved.mapping.checkoutPaths = ['/tampered-checkout'];
      if (tamper === 'rehash') saved.digest = sourceVersion(saved.mapping);
    }
    h.files.set(path, JSON.stringify(saved));
    for (const result of [await h.service.snapshot('bot1'), await h.service.sync('bot1')]) {
      assert.deepEqual(result.mappings, []);
      assert.equal(result.projectFailures.length, 1);
      assert.equal(result.projectFailures[0].projectId, 'p1');
      assert.match(result.projectFailures[0].reason, /Unconfirmed or changed project mapping: p1/);
    }
    assert.equal(h.files.get(path), JSON.stringify(saved));
  }
});

test('legacy thread mappings cannot borrow another thread receipt and Hermes mappings require published bot authority', async () => {
  const thread = harness('native'); legacyActivation(thread, 'different-thread');
  assert.match((await thread.service.snapshot('bot1')).projectFailures[0].reason, /Unconfirmed or changed project mapping/);
  for (const invalid of ['bot', 'state', 'approval', 'missing'] as const) {
    const h = harness('hermes-bot'); const legacy = legacyActivation(h, 'earlier-bot-chat');
    const key = `knowledge/proposal/${legacy.proposal.id}`;
    const authority = z.object({ botId: z.string(), state: z.string(), approval: z.object({ id: z.string() }).passthrough() }).passthrough().parse(h.values.get(key));
    if (invalid === 'missing') h.values.delete(key);
    else {
      if (invalid === 'bot') authority.botId = 'other-bot';
      if (invalid === 'state') authority.state = 'draft';
      if (invalid === 'approval') authority.approval.id = 'different-receipt';
      h.values.set(key, authority);
    }
    const snapshot = await h.service.snapshot('bot1');
    assert.deepEqual(snapshot.mappings, []);
    assert.match(snapshot.projectFailures[0].reason, /Unconfirmed or changed project mapping/);
  }
});

test('checkout additions, removals and identical paths on different hosts preserve confirmed mapping and plan authority', async () => {
  const h = harness('native'); await activate(h);
  const original = h.files.get('orchestrator/projects/p1/mapping.json');
  const plan = await h.service.draftPlan('main', { projectId: 'p1', title: 'Stable knowledge', changes: [create] });
  const first = h.projects[0].sources[0];
  const inventories = [
    [first, { ...first, id: 'source2', path: '/another', hostId: 'travel-host' }],
    [{ ...first, id: 'source3', hostId: 'travel-host' }],
    [first, { ...first, id: 'source4', hostId: 'travel-host' }],
    [],
  ];
  for (const sources of inventories) {
    h.projects[0].sources = sources;
    const snapshot = await h.service.sync('bot1');
    assert.deepEqual(snapshot.mappings, [mapping()]);
    assert.equal(sourceVersion(snapshot.mappings[0]), plan.baseMappingDigest);
    assert.equal(h.files.get('orchestrator/projects/p1/mapping.json'), original);
  }
  assert.equal((await h.service.approveAndPublish('main', plan.id)).state, 'published');
  assert.equal(h.writes(), 1);
});

test('mapping proposals retain their digest and can be confirmed after checkout changes', async () => {
  const h = harness('native'); await activate(h);
  const revised = { ...mapping(), evidence: ['Reviewed GitHub scope again'] };
  const proposal = await h.service.proposeMapping('main', revised);
  h.projects[0].sources = [{ ...h.projects[0].sources[0], path: '/replacement', hostId: 'travel-host' }];
  const listed = (await h.service.listProposals('bot1')).find(row => row.id === proposal.id);
  assert.equal(listed?.changed, false);
  assert.equal(listed?.digest, sourceVersion(revised));
  assert.equal((await h.service.confirmMapping('main', proposal.id)).state, 'published');
  assert.deepEqual((await h.service.snapshot('bot1')).mappings, [revised]);
});

test('legacy mapping drafts and plans bound to historic checkout digests are safely rejected without invalidating mappings', async () => {
  const h = harness('native'); const legacy = legacyActivation(h);
  const key = `knowledge/proposal/${legacy.proposal.id}`;
  const authority = z.record(z.string(), z.unknown()).parse(h.values.get(key));
  h.values.set(key, { ...authority, state: 'draft', approval: null });
  await assert.rejects(h.service.confirmMapping('main', legacy.proposal.id), /checkoutPaths/);
  const plan = await h.service.draftPlan('main', { projectId: 'p1', title: 'Historic plan', changes: [create] });
  const planPath = `orchestrator/projects/p1/proposals/${plan.id}.json`;
  const saved = JSON.parse(h.files.get(planPath)!);
  saved.baseMappingDigest = legacy.proposal.digest;
  h.files.set(planPath, JSON.stringify(saved));
  const planKey = `knowledge/proposal/${plan.id}`;
  h.values.set(planKey, { ...z.record(z.string(), z.unknown()).parse(h.values.get(planKey)), digest: sourceVersion(saved) });
  await assert.rejects(h.service.approveAndPublish('main', plan.id), /changed confirmed source boundary/);
  assert.deepEqual((await h.service.snapshot('bot1')).mappings, [mapping()]);
  assert.equal(h.files.get('orchestrator/projects/p1/mapping.json'), legacy.raw);
  assert.equal(h.writes(), 0);
});

test('memory reads project current host-aware sources for old and new stored formats without rewriting old files', async () => {
  const h = harness();
  const path = 'orchestrator/projects/p1/memory.json';
  const old = JSON.stringify({ projectId: 'p1', text: 'Remember the project', evidence: ['Operator'], checkoutPaths: ['/historic'], reviewedAt: 'earlier', callerThreadId: 'main' });
  h.files.set(path, old);
  const first = h.projects[0].sources[0];
  h.projects[0].sources.push({ ...first, id: 'source2', hostId: 'travel-host' });
  const memory = (await h.service.snapshot('bot1')).memories[0];
  assert.deepEqual(memory.checkouts, [{ path: '/checkout', hostId: 'build-host' }, { path: '/checkout', hostId: 'travel-host' }]);
  assert.equal('checkoutPaths' in memory, false);
  assert.equal(h.files.get(path), old);
  const written = await h.service.writeMemory('main', { projectId: 'p1', text: 'Current memory', evidence: ['Operator'] });
  assert.deepEqual(written.checkouts, projectCheckouts(h.projects[0]));
  assert.equal('checkoutPaths' in JSON.parse(h.files.get(path)!), false);
  h.projects[0].sources = [{ ...first, path: '/moved', hostId: 'travel-host' }];
  assert.deepEqual((await h.service.snapshot('bot1')).memories[0].checkouts, [{ path: '/moved', hostId: 'travel-host' }]);
  h.projects[0].sources = [];
  assert.deepEqual((await h.service.snapshot('bot1')).memories[0].checkouts, []);
});

test('unrelated invalid mappings pause only their project while healthy knowledge and plans continue', async () => {
  for (const invalid of ['scope', 'receipt', 'project', 'json'] as const) {
    const h = harness('native'); const legacy = legacyActivation(h);
    h.projects.push({ ...h.projects[0], id: 'p2', name: 'Other project', sources: [] });
    const second = { ...mapping('p2'), scopes: [{ kind: 'repository' as const, repository: 'exampleorg/other', milestone: 2, labels: ['sprint'] }] };
    const proposal = await h.service.proposeMapping('main', second);
    await h.service.confirmMapping('main', proposal.id);
    const path = 'orchestrator/projects/p2/mapping.json';
    const valid = h.files.get(path)!;
    const initial = await h.service.sync('bot1');
    assert.deepEqual(initial.projectFailures, []);
    const pending = await h.service.draftPlan('main', { projectId: 'p2', title: 'Before mapping damage', changes: [{ ...create, repository: 'exampleorg/other' }] });
    const previousOther = structuredClone(h.values.get('knowledge/source/bot1/repository%3Aexampleorg%2Fother'));
    const saved = JSON.parse(valid);
    if (invalid === 'scope') saved.mapping.scopes[0].repository = 'invalid';
    if (invalid === 'receipt') saved.receipt.id = 'forged';
    if (invalid === 'project') saved.mapping.projectId = 'p1';
    const damaged = invalid === 'json' ? '{invalid' : JSON.stringify(saved);
    h.files.set(path, damaged);
    await h.service.writeMemory('main', { projectId: 'p1', text: 'Healthy memory', evidence: ['Operator'] });
    await h.service.publishCurated('main', { projectId: 'p1', kind: 'briefing', title: 'Healthy briefing', text: 'Current status', evidence: [{ source: item().id, version: 'v1' }] });
    const readsBefore = h.reads.length;
    for (const result of [await h.service.snapshot('bot1'), await h.service.sync('bot1')]) {
      assert.deepEqual(result.mappings, [mapping()]);
      assert.deepEqual(result.projectFailures.map(value => value.projectId), ['p2']);
      assert.ok(result.projectFailures[0].reason.length > 0);
      assert.deepEqual(result.work.map(value => value.projectIds), [['p1']]);
      assert.equal(result.memories[0].text, 'Healthy memory');
      assert.equal(result.curated[0].title, 'Healthy briefing');
    }
    assert.ok(h.reads.slice(readsBefore).every(endpoint => !endpoint.includes('exampleorg/other')));
    assert.deepEqual(h.values.get('knowledge/source/bot1/repository%3Aexampleorg%2Fother'), previousOther);
    assert.equal(h.files.get(path), damaged);
    assert.equal(h.files.get('orchestrator/projects/p1/mapping.json'), legacy.raw);
    await assert.rejects(h.service.approveAndPublish('main', pending.id), /Project p2 is paused/);
    assert.equal(h.writes(), 0);
    const revised = await h.service.proposeMapping('main', { ...mapping(), evidence: ['Healthy revision'] });
    await h.service.confirmMapping('main', revised.id);
    const plan = await h.service.draftPlan('main', { projectId: 'p1', title: 'Healthy plan', changes: [create] });
    assert.equal((await h.service.approveAndPublish('main', plan.id)).state, 'published');
    await assert.rejects(h.service.draftPlan('main', { projectId: 'p2', title: 'Paused plan', changes: [{ ...create, repository: 'exampleorg/other' }] }), /Project p2 is paused/);
    assert.ok((await h.service.listProposals('bot1')).some(value => value.id === plan.id));
    h.files.set(path, valid);
    const recovered = await h.service.sync('bot1');
    assert.deepEqual(recovered.projectFailures, []);
    assert.equal(recovered.mappings.length, 2);
    assert.equal(recovered.work.length, 2);
  }
});
const create = { kind: 'create' as const, repository: 'exampleorg/repo', fields: { title: 'Agreed issue', body: 'Agreed work\n\n> AGENT GENERATED', labels: ['sprint'], assignees: [], milestone: 2 } };

test('scopes use complete repository identities, conjunctive filters, and explicit exclusions', () => {
  assert.equal(mappingContains(mapping(), item('other/repo')), false);
  assert.equal(mappingContains(mapping(), { ...item(), milestone: 3 }), false);
  assert.equal(mappingContains(mapping(), { ...item(), labels: [] }), false);
  const setup = { ...mapping(), include: ['https://github.com/other/repo/issues/1'], exclude: [item().id] };
  assert.equal(mappingContains(setup, item('other/repo')), true);
  assert.equal(mappingContains(setup, item()), false);
});
test('overlapping scopes stay unresolved unless every project explicitly declares the item shared', () => {
  const first = mapping('p1'); const second = mapping('p2');
  assert.equal(assignWork([first, second], [item()])[0].resolution, 'unresolved');
  first.shared = [item().id];
  assert.equal(assignWork([first, second], [item()])[0].resolution, 'unresolved');
  second.shared = [item().id];
  assert.equal(assignWork([first, second], [item()])[0].resolution, 'shared');
});
test('Project item exceptions match source-qualified aliases and issue edit versions exclude Project fields', () => {
  const sourceItem = { ...item(), projectIds: ['PVT_a'], projectItems: [{ projectId: 'PVT_a', itemId: 'PVTI_b', archived: false, updatedAt: 'now', fields: [] }] };
  assert.equal(mappingContains({ ...mapping(), scopes: [], include: ['github-project:PVT_a:PVTI_b'] }, sourceItem), true);
  assert.equal(issueVersion(sourceItem), issueVersion(item()));
});
test('mapping activation rejects cancellation and forged receipt, and bot-home writes reject untrusted caller', async () => {
  const h = harness(); const proposal = await h.service.proposeMapping('main', mapping());
  h.setConfirmed(false); await assert.rejects(h.service.confirmMapping('main', proposal.id), /did not confirm/);
  assert.equal(h.files.has('orchestrator/projects/p1/mapping.json'), false);
  h.setConfirmed(true); h.setForged(true); await assert.rejects(h.service.confirmMapping('main', proposal.id), /did not confirm/);
  await assert.rejects(h.service.writeMemory('foreign', { projectId: 'p1', text: 'x', evidence: ['x'] }), /Unauthorized/);
});
test('changed and stale source-bound proposals cannot be approved', async () => {
  const h = harness(); await activate(h);
  const proposal = await h.service.draftPlan('main', { projectId: 'p1', title: 'Sprint', changes: [create] });
  const path = `orchestrator/projects/p1/proposals/${proposal.id}.json`;
  const raw = JSON.parse(h.files.get(path)!); raw.content.changes[0].fields.title = 'Unagreed'; h.files.set(path, JSON.stringify(raw));
  await assert.rejects(h.service.approveAndPublish('main', proposal.id), /changed/);
  assert.equal(h.writes(), 0);
  const clean = await h.service.draftPlan('main', { projectId: 'p1', title: 'Sprint', changes: [create] });
  const boundary = await h.service.proposeMapping('main', { ...mapping(), include: ['https://github.com/exampleorg/repo/issues/3'] });
  await h.service.confirmMapping('main', boundary.id);
  await assert.rejects(h.service.approveAndPublish('main', clean.id), /changed confirmed source boundary/);
  assert.equal(h.writes(), 0);
});
test('issue edit staleness is checked again after drafting', async () => {
  const h = harness(); await activate(h);
  const proposal = await h.service.draftPlan('main', { projectId: 'p1', title: 'Edit', changes: [{ kind: 'edit', itemId: item().id, expectedVersion: issueVersion(h.issue()), fields: { title: 'Agreed' } }] });
  h.mutateIssue(); await assert.rejects(h.service.approveAndPublish('main', proposal.id), /Issue changed/);
  assert.equal(h.writes(), 0);
});
test('approved sprint publishes exactly once and uncertain create is never blindly retried', async () => {
  const h = harness(); await activate(h);
  const proposal = await h.service.draftPlan('main', { projectId: 'p1', title: 'Sprint', changes: [create] });
  assert.equal((await h.service.approveAndPublish('main', proposal.id)).state, 'published');
  await assert.rejects(h.service.approveAndPublish('main', proposal.id), /published/);
  assert.equal(h.writes(), 1);
  const uncertain = await h.service.draftPlan('main', { projectId: 'p1', title: 'Sprint', changes: [create] });
  h.setFailWrite(true);
  const result = await h.service.approveAndPublish('main', uncertain.id);
  assert.equal(result.state, 'uncertain'); assert.equal(result.results[0].state, 'uncertain');
  await assert.rejects(h.service.approveAndPublish('main', uncertain.id), /do not retry/);
  assert.equal(h.writes(), 2);
});
test('ordinary unchanged sync does not add work deltas, and curated publications cannot alter observed fields', async () => {
  const h = harness(); await activate(h);
  const first = await h.service.sync('bot1'); const second = await h.service.sync('bot1');
  assert.equal(first.changes.entries.length, second.changes.entries.length);
  await assert.rejects(h.service.publishCurated('main', { projectId: 'p1', kind: 'briefing', title: 'Summary', text: 'Done', evidence: [{ source: item().id, version: 'v1' }], state: 'closed' }));
  await h.service.writeMemory('main', { projectId: 'p1', text: 'Project goals', evidence: ['Operator'] });
  assert.equal((await h.service.snapshot('bot1')).memories[0].text, 'Project goals');
});

test('approval receipts cannot be replayed onto another proposal with identical issue-create content', async () => {
  const h = harness(); await activate(h);
  const first = await h.service.draftPlan('main', { projectId: 'p1', title: 'Sprint', changes: [create] });
  await h.service.approveAndPublish('main', first.id);
  const second = await h.service.draftPlan('main', { projectId: 'p1', title: 'Sprint', changes: [create] });
  assert.equal(first.digest, second.digest);
  h.replayLastReceipt();
  await assert.rejects(h.service.approveAndPublish('main', second.id), /exact proposal/);
  assert.equal(h.writes(), 1);
});

test('source failure retains explicitly stale work without inventing removal events', async () => {
  const h = harness(); await activate(h);
  const initial = await h.service.sync('bot1');
  h.setFailRead(true);
  const stale = await h.service.sync('bot1');
  assert.equal(stale.work.length, initial.work.length);
  assert.equal(stale.sources[0].complete, false);
  assert.equal(stale.sources[0].succeededAt, initial.sources[0].succeededAt);
  assert.equal(stale.sources[0].version, initial.sources[0].version);
  assert.match(stale.sources[0].error!, /offline/);
  assert.equal(stale.changes.entries.length, initial.changes.entries.length);
  assert.deepEqual(stale.projectFailures.map(value => value.projectId), ['p1']);
  assert.match(stale.projectFailures[0].reason, /repository:exampleorg\/repo.*offline/);
  await assert.rejects(h.service.draftPlan('main', { projectId: 'p1', title: 'Unavailable source', changes: [create] }), /Project p1 is paused/);
  h.setFailRead(false);
  assert.deepEqual((await h.service.sync('bot1')).projectFailures, []);
});

test('a project GitHub failure persists across readers without blocking healthy refresh, memory, briefing or plans', async () => {
  const h = harness('native'); await activate(h);
  h.projects.push({ ...h.projects[0], id: 'p2', name: 'Other project', sources: [] });
  const second = { ...mapping('p2'), scopes: [{ kind: 'repository' as const, repository: 'exampleorg/other', milestone: 2, labels: ['sprint'] }] };
  const proposal = await h.service.proposeMapping('main', second);
  await h.service.confirmMapping('main', proposal.id);
  const mappingBytes = h.files.get('orchestrator/projects/p2/mapping.json');
  const pending = await h.service.draftPlan('main', { projectId: 'p2', title: 'Before outage', changes: [{ ...create, repository: 'exampleorg/other' }] });
  const initial = await h.service.sync('bot1');
  h.failedRepositories.add('exampleorg/other');
  h.mutateIssue();
  await h.service.writeMemory('main', { projectId: 'p1', text: 'Healthy memory during outage', evidence: ['Operator'] });
  await h.service.publishCurated('main', { projectId: 'p1', kind: 'briefing', title: 'Healthy briefing during outage', text: 'Updated', evidence: [{ source: item().id, version: 'v2' }] });
  const refreshed = await h.service.sync('bot1');
  assert.deepEqual(refreshed.projectFailures.map(value => value.projectId), ['p2']);
  assert.match(refreshed.projectFailures[0].reason, /repository:exampleorg\/other.*offline/);
  assert.equal(refreshed.work.find(value => value.projectIds.includes('p1'))?.item.title, 'Changed remotely');
  assert.equal(refreshed.work.find(value => value.projectIds.includes('p2'))?.item.title, 'Work');
  assert.equal(refreshed.memories[0].text, 'Healthy memory during outage');
  assert.equal(refreshed.curated[0].title, 'Healthy briefing during outage');
  assert.ok(refreshed.changes.entries.length > initial.changes.entries.length);
  assert.ok(refreshed.changes.entries.slice(initial.changes.entries.length).every(value => value.source === 'repository:exampleorg/repo'));
  const reloaded = createKnowledgeService(h.bb, h.bots, { confirmation: h.confirmation });
  assert.deepEqual((await reloaded.snapshot('bot1')).projectFailures, refreshed.projectFailures);
  await assert.rejects(h.service.approveAndPublish('main', pending.id), /Project p2 is paused/);
  await assert.rejects(h.service.draftPlan('main', { projectId: 'p2', title: 'During outage', changes: [{ ...create, repository: 'exampleorg/other' }] }), /Project p2 is paused/);
  assert.equal(h.writes(), 0);
  const healthy = await h.service.draftPlan('main', { projectId: 'p1', title: 'Healthy work', changes: [create] });
  assert.equal((await h.service.approveAndPublish('main', healthy.id)).state, 'published');
  assert.equal(h.files.get('orchestrator/projects/p2/mapping.json'), mappingBytes);
  h.failedRepositories.clear();
  const recovered = await h.service.sync('bot1');
  assert.deepEqual(recovered.projectFailures, []);
  assert.equal(recovered.sources.find(value => value.source === 'repository:exampleorg/other')?.complete, true);
  assert.equal((await h.service.approveAndPublish('main', pending.id)).state, 'published');
});

test('shared failing sources pause every dependent project, not just the first mapping', async () => {
  const h = harness('native'); await activate(h);
  h.projects.push({ ...h.projects[0], id: 'p2', name: 'Shared project', sources: [] });
  const proposal = await h.service.proposeMapping('main', mapping('p2'));
  await h.service.confirmMapping('main', proposal.id);
  h.setFailRead(true);
  const failed = await h.service.sync('bot1');
  assert.deepEqual(failed.projectFailures.map(value => value.projectId), ['p1', 'p2']);
  assert.equal(failed.sources.length, 1);
  assert.ok(failed.projectFailures.every(value => value.reason.includes('repository:exampleorg/repo')));
  h.setFailRead(false);
  assert.deepEqual((await h.service.sync('bot1')).projectFailures, []);
});

test('bot operation authority failures remain fatal rather than being downgraded to a project warning', async () => {
  const h = harness('native'); await activate(h);
  h.bots.withAuthority = async () => { throw new Error('Bot operation authority changed'); };
  await assert.rejects(h.service.snapshot('bot1'), /Bot operation authority changed/);
  await assert.rejects(h.service.sync('bot1'), /Bot operation authority changed/);
});

test('unchanged blocker endings update source freshness without waking the main bot again', async () => {
  const h = harness();
  const signal = { id: 'thread:permission', threadId: 'thread', projectId: 'p1', revision: 'run1', text: 'Need operator permission', source: 'bb:thread:thread', observedAt: 'first' };
  assert.equal(await h.service.recordBlocker(signal), true);
  assert.equal(await h.service.recordBlocker({ ...signal, revision: 'run2', observedAt: 'second' }), false);
  assert.equal(await h.service.recordBlocker({ ...signal, text: 'Need a different permission', revision: 'run3' }), true);
});

test('resolved blockers leave the active index, retain bookkeeping, and can recur as a new lifecycle', async () => {
  const h = harness();
  const signal = { id: 'thread:permission', threadId: 'thread', projectId: 'p1', revision: 'run1', text: 'Need operator permission', source: 'bb:thread:thread', observedAt: 'first' };
  assert.equal(await h.service.recordBlocker(signal), true);
  assert.equal(await h.service.clearBlocker(signal.id), true);
  assert.equal((await h.service.snapshot('bot1')).blockers.length, 0);
  assert.equal(await h.service.clearBlocker(signal.id), false);
  const history = h.values.get('knowledge/blocker-history/thread%3Apermission');
  assert.ok(history && typeof history === 'object' && 'signal' in history);
  assert.deepEqual(history.signal, signal);
  assert.equal(await h.service.recordBlocker({ ...signal, revision: 'run2' }), true);
  assert.equal((await h.service.snapshot('bot1')).blockers.length, 1);
});

test('an unchanged blocker report and an unchanged sync rewrite no stored items; changed items replace their generation', async () => {
  const h = harness(); await activate(h);
  const signal = { id: 'thread:permission', threadId: 'thread', projectId: 'p1', revision: 'run1', text: 'Need operator permission', source: 'bb:thread:thread', observedAt: 'first' };
  await h.service.recordBlocker(signal);
  await h.service.sync('bot1');
  const writes: string[] = [];
  const set = h.values.set.bind(h.values);
  h.values.set = (key, value) => { writes.push(key); return set(key, value); };
  await h.service.recordBlocker(signal);
  await h.service.sync('bot1');
  // Only the source's attempt metadata may move.
  assert.deepEqual(writes.filter(key => !key.startsWith('knowledge/source/bot1/')), []);
  h.mutateIssue();
  const changed = await h.service.sync('bot1');
  assert.ok(writes.some(key => key.startsWith('knowledge/items/')));
  assert.ok(writes.includes('knowledge/changes/bot1'));
  assert.equal([...h.values.keys()].filter(key => key.startsWith('knowledge/items/')).length, 1);
  assert.equal(changed.work[0]?.item.title, 'Changed remotely');
});

test('clearing a blocker prunes cleared-blocker bookkeeping past retention', async () => {
  const h = harness();
  const signal = { id: 'thread:permission', threadId: 'thread', projectId: 'p1', revision: 'run1', text: 'Need operator permission', source: 'bb:thread:thread', observedAt: 'first' };
  const clearedAgo = (ms: number) => ({ signal: { ...signal, id: 'other' }, clearedAt: new Date(Date.now() - ms).toISOString() });
  h.values.set('knowledge/blocker-history/expired', clearedAgo(BLOCKER_HISTORY_RETENTION_MS + 60_000));
  h.values.set('knowledge/blocker-history/recent', clearedAgo(86_400_000));
  await h.service.recordBlocker(signal);
  assert.equal(await h.service.clearBlocker(signal.id), true);
  assert.deepEqual([...h.values.keys()].filter(key => key.startsWith('knowledge/blocker-history/')).sort(), ['knowledge/blocker-history/recent', 'knowledge/blocker-history/thread%3Apermission']);
});

test('issue edits cannot leave the confirmed scope through label or milestone changes', async () => {
  const h = harness(); await activate(h);
  for (const fields of [{ labels: [] }, { milestone: 3 }]) {
    await assert.rejects(h.service.draftPlan('main', {
      projectId: 'p1', title: 'Edit boundary',
      changes: [{ kind: 'edit', itemId: item().id, expectedVersion: issueVersion(h.issue()), fields }],
    }), /Edited issue would be outside or ambiguous/);
  }
  assert.equal(h.writes(), 0);
});

test('malformed persisted proposal authority cannot acquire approval or write issues', async () => {
  const h = harness(); await activate(h);
  const proposal = await h.service.draftPlan('main', { projectId: 'p1', title: 'Sprint', changes: [create] });
  const key = `knowledge/proposal/${proposal.id}`;
  const authority = h.values.get(key);
  assert.ok(authority && typeof authority === 'object');
  h.values.set(key, { ...authority, approval: { id: 'forged' }, results: [{ index: -1, state: 'written' }] });
  await assert.rejects(h.service.approveAndPublish('main', proposal.id));
  assert.equal(h.writes(), 0);
});

test('full-size evidence pages respect native history limits and retain both cursor directions', async () => {
  const h = harness();
  type EventRow = Awaited<ReturnType<BbPluginApi['sdk']['threads']['events']['list']>>[number];
  const history: EventRow[] = Array.from({ length: 101 }, (_, index) => ({
    id: `event-${index + 1}`, threadId: 'worker', seq: index + 1, createdAt: index + 1,
    scope: { kind: 'turn', turnId: 'run' }, type: 'item/completed',
    data: { providerThreadId: 'native', item: { id: `message-${index + 1}`, type: 'agentMessage', text: `Evidence ${index + 1}` } },
  }));
  h.bb.sdk.threads.events.list = async args => {
    const limit = Number(args.limit ?? 100);
    if (limit > 100) throw new Error('Native history request exceeds its public page limit');
    const selected = history.filter(row => row.seq > Number(args.afterSeq ?? -1) && row.seq < Number(args.beforeSeq ?? Infinity));
    return (args.order === 'desc' ? selected.reverse() : selected).slice(0, limit);
  };
  const pageSchema = z.object({
    events: z.array(z.object({ seq: z.number() })), hasMore: z.boolean(),
    next: z.object({ afterSeq: z.number().optional(), beforeSeq: z.number().optional() }).nullable(),
  });
  const descending = pageSchema.parse(await h.service.readEvidence('main', { projectId: 'p1', threadId: 'worker', reason: 'Inspect the specific execution evidence', limit: 100 }));
  assert.deepEqual(descending.events.map(row => row.seq), Array.from({ length: 100 }, (_, index) => 101 - index));
  assert.equal(descending.hasMore, true);
  assert.deepEqual(descending.next, { beforeSeq: 2 });
  const oldest = pageSchema.parse(await h.service.readEvidence('main', { projectId: 'p1', threadId: 'worker', reason: 'Read the omitted oldest evidence', limit: 100, beforeSeq: 2 }));
  assert.deepEqual(oldest.events.map(row => row.seq), [1]);
  assert.equal(oldest.hasMore, false);
  assert.equal(oldest.next, null);
  const ascendingPage = pageSchema.parse(await h.service.readEvidence('main', { projectId: 'p1', threadId: 'worker', reason: 'Read the newer continuation of this evidence', limit: 100, afterSeq: 0 }));
  assert.deepEqual(ascendingPage.events.map(row => row.seq), Array.from({ length: 100 }, (_, index) => index + 1));
  assert.equal(ascendingPage.hasMore, true);
  assert.deepEqual(ascendingPage.next, { afterSeq: 100 });
  const newest = pageSchema.parse(await h.service.readEvidence('main', { projectId: 'p1', threadId: 'worker', reason: 'Read the omitted newest evidence', limit: 100, afterSeq: 100 }));
  assert.deepEqual(newest.events.map(row => row.seq), [101]);
  assert.equal(newest.hasMore, false);
  assert.equal(newest.next, null);
  const ascending = pageSchema.parse(await h.service.readEvidence('main', { projectId: 'p1', threadId: 'worker', reason: 'Read the bounded evidence range', limit: 100, afterSeq: 0, beforeSeq: 101 }));
  assert.deepEqual(ascending.events.map(row => row.seq), Array.from({ length: 100 }, (_, index) => index + 1));
  assert.equal(ascending.hasMore, false);
  assert.equal(ascending.next, null);
});

async function until(predicate: () => boolean | Promise<boolean>): Promise<void> {
  for (let attempt = 0; attempt < 1000; attempt++) {
    if (await predicate()) return;
    await setImmediate();
  }
  assert.fail('Expected the scheduled confirmation operation to settle');
}

/** Real SDK native interactions and reload lifecycle; only GitHub and the confined bot filesystem are substitutes. */
function reloadApprovals() {
  const h = harness('hermes-bot');
  h.bot.selectionRevision = 7;
  const reopened: Array<{ botId: string; threadId: string; proposalId: string; kind: 'mapping' | 'plan' }> = [];
  let mappingWrites = 0;
  let abortAfterReceipt = false;
  let abortAfterApproved = false;
  let interruptMappingCommit = false;
  let caseCaller: string | null = null;
  let writePause: { started: () => void; done: Promise<void> } | null = null;
  let owner: { controller: AbortController; service: KnowledgeService; confirmation: OperatorConfirmation };
  const assertAuthority = (profile: BotProfile) => assert.equal(sourceVersion(profile), sourceVersion(h.bot), 'Revoked selection authority');
  const bots: BotRuntime = {
    list: async () => [structuredClone(h.bot)],
    get: async id => { assert.equal(id, h.bot.id); return structuredClone(h.bot); },
    forCaller: async caller => { if (caller !== h.bot.threadId && caller !== caseCaller) throw new Error('Revoked caller authority'); return structuredClone(h.bot); },
    readFiles: async (profile, paths) => { assertAuthority(profile); return paths.map(path => h.files.get(path) ?? null); },
    writeFile: async (profile, path, text) => { assertAuthority(profile); if (path.endsWith('/mapping.json')) mappingWrites++; h.files.set(path, text); },
    withAuthority: async (profile, commit) => { assertAuthority(profile); return commit(); },
  };
  const github: GitHubTransport = { request: async (endpoint, method, body) => {
    const result = await h.github.request(endpoint, method, body);
    if (method && method !== 'GET' && writePause) {
      const pause = writePause; writePause = null; pause.started(); await pause.done;
    }
    return result;
  } };
  function install(bb: BbPluginApi) {
    const controller = new AbortController();
    bb.onDispose(() => { controller.abort(new Error('Plugin lifetime ended for reload')); });
    const native = createOperatorConfirmation(bb, async () => 60_000);
    const confirmation: OperatorConfirmation = {
      verify: native.verify,
      confirm: async input => {
        const receipt = await native.confirm(input);
        if (receipt && abortAfterReceipt) { abortAfterReceipt = false; controller.abort(new Error('Reload after durable receipt')); }
        return receipt;
      },
    };
    const set = bb.storage.kv.set.bind(bb.storage.kv);
    bb.storage.kv.set = async (key, value) => {
      if (interruptMappingCommit && key.startsWith('knowledge/proposal/') && typeof value === 'object' && value !== null && 'state' in value && value.state === 'published' && 'kind' in value && value.kind === 'mapping') {
        interruptMappingCommit = false; controller.abort(new Error('Reload after exact mapping write')); throw new Error('Mapping authority commit interrupted');
      }
      await set(key, value);
      if (abortAfterApproved && key.startsWith('knowledge/proposal/') && typeof value === 'object' && value !== null && 'state' in value && value.state === 'approved') {
        abortAfterApproved = false; controller.abort(new Error('Reload before first GitHub write'));
      }
    };
    const service = createKnowledgeService(bb, bots, { signal: controller.signal, confirmation, github, onConfirmationReopened: async input => { reopened.push(input); } });
    return { controller, service, confirmation };
  }
  let host: FakePluginHost = createFakePluginHost({ pluginId: 'orchestrator', sdk: { projects: { list: async () => structuredClone(h.projects) } } });
  owner = install(host.bb);
  return {
    h, reopened, get owner() { return owner; }, get host() { return host; },
    mappingWrites: () => mappingWrites,
    abortAfterReceipt: () => { abortAfterReceipt = true; },
    abortAfterApproved: () => { abortAfterApproved = true; },
    interruptMappingCommit: () => { interruptMappingCommit = true; },
    allowCaseCaller: (caller: string) => { caseCaller = caller; },
    pauseNextWrite() {
      let started!: () => void; let release!: () => void;
      const dispatched = new Promise<void>(resolve => { started = resolve; });
      const done = new Promise<void>(resolve => { release = resolve; });
      writePause = { started, done };
      return { dispatched, release };
    },
    async reload() { host = await host.harness.lifecycle.reload(bb => { owner = install(bb); }); },
    async form() { await until(() => host.harness.inspection.pendingInteractions.length === 1); return host.harness.inspection.pendingInteractions[0]!; },
    async approve() {
      const form = await this.form();
      const payload = confirmationPayloadSchema.parse(form.payload);
      host.harness.behavior.submitInteraction(form.id, { nonce: payload.nonce, decision: 'approve' });
      return payload;
    },
    async completed(id: string) {
      await until(async () => (await host.bb.storage.kv.get<{ state: string }>(`knowledge/confirmation/${id}`))?.state === 'completed');
    },
  };
}

for (const kind of ['mapping', 'plan'] as const) test(`reload recovers the SAME pending ${kind} proposal through a real native submission once`, async t => {
  const f = reloadApprovals();
  t.after(async () => f.host.harness.lifecycle.dispose());
  if (kind === 'plan') {
    const scope = await f.owner.service.proposeMapping('main', mapping());
    const activation = f.owner.service.confirmMapping('main', scope.id);
    await f.approve(); await activation;
  }
  const proposal = kind === 'mapping'
    ? await f.owner.service.proposeMapping('main', mapping())
    : await f.owner.service.draftPlan('main', { projectId: 'p1', title: 'Exact sprint', changes: [create] });
  const proposalPath = `orchestrator/projects/p1/proposals/${proposal.id}.json`;
  const originalDraft = f.h.files.get(proposalPath);
  const pending = kind === 'mapping' ? f.owner.service.confirmMapping('main', proposal.id) : f.owner.service.approveAndPublish('main', proposal.id);
  const rejected = assert.rejects(pending, /lifetime ended|reload/i);
  const original = await f.form();
  const payload = confirmationPayloadSchema.parse(original.payload);
  const requestKey = `confirmation/proposals/main/${proposal.id}`;
  const request = await f.host.bb.storage.kv.get<{ deadline: number; createdAt: number }>(requestKey);
  const operation = z.object({ proposalId: z.string(), kind: z.string(), botId: z.string(), callerThreadId: z.string(), digest: z.string() }).parse(await f.host.bb.storage.kv.get(`knowledge/confirmation/${proposal.id}`));
  assert.equal(operation.proposalId, proposal.id);
  assert.equal(operation.kind, kind);
  assert.equal(operation.botId, f.h.bot.id);
  assert.equal(operation.callerThreadId, 'main');
  assert.equal(operation.digest, proposal.digest);
  await f.reload(); await rejected;
  await Promise.all([f.owner.service.resumePendingConfirmations(), f.owner.service.resumePendingConfirmations()]);
  const recovered = await f.form();
  assert.deepEqual(recovered.payload, payload);
  assert.ok(recovered.timeoutMs! <= original.timeoutMs!);
  const retained = await f.host.bb.storage.kv.get<{ deadline: number; createdAt: number }>(requestKey);
  assert.deepEqual(retained && { deadline: retained.deadline, createdAt: retained.createdAt }, request && { deadline: request.deadline, createdAt: request.createdAt });
  assert.deepEqual(f.reopened, [{ botId: 'bot1', threadId: 'main', proposalId: proposal.id, kind }]);
  await f.approve(); await f.completed(proposal.id);
  const authority = await f.host.bb.storage.kv.get<{ state: string; approval: OperatorReceipt; results: unknown[] }>(`knowledge/proposal/${proposal.id}`);
  assert.equal(authority?.state, 'published');
  assert.ok(authority?.approval);
  assert.equal(await f.owner.confirmation.verify(authority.approval, { threadId: 'main', proposalId: proposal.id, digest: proposal.digest }), true);
  assert.equal(f.h.files.get(proposalPath), originalDraft, 'The original signed proposal bytes must not change');
  assert.equal(f.h.writes(), kind === 'plan' ? 1 : 0);
  assert.equal(f.mappingWrites(), 1);
  assert.equal((await f.host.bb.storage.kv.list('knowledge/proposal/')).length, kind === 'plan' ? 2 : 1);
  await f.owner.service.resumePendingConfirmations();
  assert.equal(f.host.harness.inspection.pendingInteractions.length, 0);
  assert.equal(f.reopened.length, 1);
});

for (const kind of ['mapping', 'plan'] as const) test(`durably accepted ${kind} receipt survives unload without demanding a second approval`, async t => {
  const f = reloadApprovals(); t.after(async () => f.host.harness.lifecycle.dispose());
  if (kind === 'plan') {
    const scope = await f.owner.service.proposeMapping('main', mapping());
    const pending = f.owner.service.confirmMapping('main', scope.id); await f.approve(); await pending;
  }
  const proposal = kind === 'mapping' ? await f.owner.service.proposeMapping('main', mapping())
    : await f.owner.service.draftPlan('main', { projectId: 'p1', title: 'Receipt recovery', changes: [create] });
  f.abortAfterReceipt();
  const pending = kind === 'mapping' ? f.owner.service.confirmMapping('main', proposal.id) : f.owner.service.approveAndPublish('main', proposal.id);
  const rejected = assert.rejects(pending, /Reload after durable receipt/);
  await f.approve(); await rejected;
  const accepted = await f.host.bb.storage.kv.get<{ receipt: OperatorReceipt }>(`confirmation/proposals/main/${proposal.id}`);
  assert.ok(accepted?.receipt);
  await f.reload(); await f.owner.service.resumePendingConfirmations(); await f.completed(proposal.id);
  const authority = await f.host.bb.storage.kv.get<{ approval: OperatorReceipt }>(`knowledge/proposal/${proposal.id}`);
  assert.deepEqual(authority?.approval, accepted.receipt);
  assert.equal(f.host.harness.inspection.pendingInteractions.length, 0);
  assert.equal(f.reopened.length, 0);
  assert.equal(f.h.writes(), kind === 'plan' ? 1 : 0);
});

test('approved plan with zero dispatched writes resumes using its exact receipt, never an uncertain publication', async t => {
  const f = reloadApprovals(); t.after(async () => f.host.harness.lifecycle.dispose());
  const scope = await f.owner.service.proposeMapping('main', mapping());
  const activation = f.owner.service.confirmMapping('main', scope.id); await f.approve(); await activation;
  const proposal = await f.owner.service.draftPlan('main', { projectId: 'p1', title: 'Approved before reload', changes: [create] });
  f.abortAfterApproved();
  const pending = f.owner.service.approveAndPublish('main', proposal.id);
  const rejected = assert.rejects(pending, /Reload before first GitHub write/);
  await f.approve(); await rejected;
  assert.equal(f.h.writes(), 0);
  await f.reload(); await f.owner.service.resumePendingConfirmations(); await f.completed(proposal.id);
  assert.equal(f.h.writes(), 1);
  assert.equal(f.reopened.length, 0);
  const uncertain = await f.owner.service.draftPlan('main', { projectId: 'p1', title: 'Uncertain dispatch', changes: [create] });
  f.h.setFailWrite(true);
  const publishing = f.owner.service.approveAndPublish('main', uncertain.id);
  await f.approve(); assert.equal((await publishing).state, 'uncertain');
  await f.reload(); await f.owner.service.resumePendingConfirmations();
  assert.equal(f.h.writes(), 2, 'An uncertain create must never be dispatched twice');
  assert.equal(f.host.harness.inspection.pendingInteractions.length, 0);
});

for (const cancellation of ['native', 'signal', 'decline'] as const) test(`explicit ${cancellation} cancellation does not auto-reopen after reload`, async t => {
  const f = reloadApprovals(); t.after(async () => f.host.harness.lifecycle.dispose());
  const proposal = await f.owner.service.proposeMapping('main', mapping());
  const call = new AbortController();
  const pending = f.owner.service.confirmMapping('main', proposal.id, { signal: call.signal });
  const rejected = assert.rejects(pending, /did not confirm|explicit cancellation|does not match/);
  const form = await f.form();
  if (cancellation === 'native') f.host.harness.behavior.cancelInteraction(form.id);
  else if (cancellation === 'signal') call.abort(new Error('explicit cancellation'));
  else f.host.harness.behavior.submitInteraction(form.id, { nonce: confirmationPayloadSchema.parse(form.payload).nonce, decision: 'decline' });
  await rejected;
  await f.reload(); await f.owner.service.resumePendingConfirmations();
  assert.equal(f.host.harness.inspection.pendingInteractions.length, 0);
  assert.equal(f.reopened.length, 0);
  assert.equal(f.mappingWrites(), 0);
});

for (const mutation of ['selection', 'profile', 'caller', 'digest', 'boundary'] as const) test(`reload recovery explicitly blocks ${mutation} mutation instead of changing approval authority`, async t => {
  const f = reloadApprovals(); t.after(async () => f.host.harness.lifecycle.dispose());
  if (mutation === 'boundary') {
    const scope = await f.owner.service.proposeMapping('main', mapping());
    const activation = f.owner.service.confirmMapping('main', scope.id); await f.approve(); await activation;
  }
  const proposal = mutation === 'boundary' ? await f.owner.service.draftPlan('main', { projectId: 'p1', title: 'Original boundary', changes: [create] })
    : await f.owner.service.proposeMapping('main', mapping());
  const pending = mutation === 'boundary' ? f.owner.service.approveAndPublish('main', proposal.id) : f.owner.service.confirmMapping('main', proposal.id);
  const rejected = assert.rejects(pending, /lifetime ended|reload/i); await f.form();
  await f.reload(); await rejected;
  if (mutation === 'selection') f.h.bot.selectionRevision!++;
  else if (mutation === 'profile') f.h.bot.homePath = '/different-profile';
  else if (mutation === 'caller') f.h.bot.threadId = 'other-bot-chat';
  else if (mutation === 'digest') {
    const path = `orchestrator/projects/p1/proposals/${proposal.id}.json`;
    const changed = JSON.parse(f.h.files.get(path)!); changed.content.evidence = ['Changed'];
    f.h.files.set(path, JSON.stringify(changed));
  } else {
    const boundary = await f.owner.service.proposeMapping('main', { ...mapping(), include: ['https://github.com/exampleorg/repo/issues/3'] });
    const activation = f.owner.service.confirmMapping('main', boundary.id); await f.approve(); await activation;
  }
  await f.owner.service.resumePendingConfirmations();
  await until(async () => (await f.host.bb.storage.kv.get<{ state: string }>(`knowledge/confirmation/${proposal.id}`))?.state === 'blocked');
  const operation = await f.host.bb.storage.kv.get<{ error: string }>(`knowledge/confirmation/${proposal.id}`);
  assert.match(operation!.error, /revoked|changed|authority|boundary/i);
  assert.equal(f.host.harness.inspection.pendingInteractions.length, 0);
  assert.equal(f.reopened.length, 0);
  assert.equal(f.h.writes(), 0);
});

test('case-proposed mapping retains its source caller but validates its canonical Bot Chat receipt', async t => {
  const f = reloadApprovals(); t.after(async () => f.host.harness.lifecycle.dispose());
  f.allowCaseCaller('case-thread');
  const proposal = await f.owner.service.proposeMapping('case-thread', mapping());
  assert.equal(proposal.callerThreadId, 'case-thread');
  const pending = f.owner.service.confirmMapping('case-thread', proposal.id);
  const form = await f.form(); assert.equal(form.threadId, 'main');
  await f.approve(); const result = await pending;
  const saved = JSON.parse(f.h.files.get('orchestrator/projects/p1/mapping.json')!);
  assert.equal(saved.callerThreadId, 'main');
  assert.equal(saved.receipt.threadId, 'main');
  assert.equal(result.approval?.threadId, 'main');
  const operation = await f.host.bb.storage.kv.get<{ callerThreadId: string; threadId: string }>(`knowledge/confirmation/${proposal.id}`);
  assert.equal(operation?.callerThreadId, 'case-thread');
  assert.equal(operation?.threadId, 'main');
  await f.owner.service.draftPlan('case-thread', { projectId: 'p1', title: 'Still valid scoped authority', changes: [create] });
  const key = `knowledge/proposal/${proposal.id}`;
  const authority = await f.host.bb.storage.kv.get<object>(key); assert.ok(authority);
  await f.host.bb.storage.kv.set(key, { ...authority, botId: 'foreign-bot' });
  await assert.rejects(f.owner.service.draftPlan('case-thread', { projectId: 'p1', title: 'Cannot borrow another bot receipt', changes: [create] }), /paused|Unconfirmed/);
  assert.equal(f.h.writes(), 0);
});

test('mapping written immediately before unload is reconciled by its exact receipt without a duplicate write', async t => {
  const f = reloadApprovals(); t.after(async () => f.host.harness.lifecycle.dispose());
  const proposal = await f.owner.service.proposeMapping('main', mapping());
  f.interruptMappingCommit();
  const pending = f.owner.service.confirmMapping('main', proposal.id);
  const rejected = assert.rejects(pending, /Mapping authority commit interrupted/);
  await f.approve(); await rejected;
  const original = f.h.files.get('orchestrator/projects/p1/mapping.json');
  assert.ok(original);
  assert.equal(f.mappingWrites(), 1);
  await f.reload(); await f.owner.service.resumePendingConfirmations(); await f.completed(proposal.id);
  assert.equal(f.mappingWrites(), 1);
  assert.equal(f.h.files.get('orchestrator/projects/p1/mapping.json'), original);
  assert.equal(f.reopened.length, 0);
});

test('selection revoked after recovery opens a native form still fences exact-response publication', async t => {
  const f = reloadApprovals(); t.after(async () => f.host.harness.lifecycle.dispose());
  const proposal = await f.owner.service.proposeMapping('main', mapping());
  const pending = f.owner.service.confirmMapping('main', proposal.id);
  const rejected = assert.rejects(pending, /lifetime ended|reload/i);
  await f.form(); await f.reload(); await rejected;
  await f.owner.service.resumePendingConfirmations(); await f.form();
  f.h.bot.selectionRevision!++;
  await f.approve();
  await until(async () => (await f.host.bb.storage.kv.get<{ state: string }>(`knowledge/confirmation/${proposal.id}`))?.state === 'blocked');
  assert.equal(f.mappingWrites(), 0);
  assert.equal(f.h.writes(), 0);
  await f.reload(); await f.owner.service.resumePendingConfirmations();
  assert.equal(f.host.harness.inspection.pendingInteractions.length, 0);
});

test('recovered issue-edit approval still requires the original source version before reopening', async t => {
  const f = reloadApprovals(); t.after(async () => f.host.harness.lifecycle.dispose());
  const scope = await f.owner.service.proposeMapping('main', mapping());
  const activation = f.owner.service.confirmMapping('main', scope.id); await f.approve(); await activation;
  const proposal = await f.owner.service.draftPlan('main', { projectId: 'p1', title: 'Exact issue edit', changes: [{ kind: 'edit', itemId: item().id, expectedVersion: issueVersion(f.h.issue()), fields: { title: 'Approved edit' } }] });
  const pending = f.owner.service.approveAndPublish('main', proposal.id);
  const rejected = assert.rejects(pending, /lifetime ended|reload/i);
  await f.form(); await f.reload(); await rejected;
  f.h.mutateIssue();
  await f.owner.service.resumePendingConfirmations();
  await until(async () => (await f.host.bb.storage.kv.get<{ state: string }>(`knowledge/confirmation/${proposal.id}`))?.state === 'blocked');
  assert.equal(f.host.harness.inspection.pendingInteractions.length, 0);
  assert.equal(f.reopened.length, 0);
  assert.equal(f.h.writes(), 0);
});

test('reload during a dispatched GitHub create preserves uncertainty and never republishes the approved plan', async t => {
  const f = reloadApprovals(); t.after(async () => f.host.harness.lifecycle.dispose());
  const scope = await f.owner.service.proposeMapping('main', mapping());
  const activation = f.owner.service.confirmMapping('main', scope.id); await f.approve(); await activation;
  const proposal = await f.owner.service.draftPlan('main', { projectId: 'p1', title: 'Dispatch in flight at unload', changes: [create] });
  const gate = f.pauseNextWrite(); t.after(() => { gate.release(); });
  const pending = f.owner.service.approveAndPublish('main', proposal.id);
  const rejected = assert.rejects(pending, /stale|disposed|reload|context/i);
  await f.approve(); await gate.dispatched;
  assert.equal(f.h.writes(), 1);
  await f.reload(); await f.owner.service.resumePendingConfirmations();
  await until(async () => (await f.host.bb.storage.kv.get<{ state: string }>(`knowledge/confirmation/${proposal.id}`))?.state === 'uncertain');
  gate.release(); await rejected;
  await f.owner.service.resumePendingConfirmations();
  assert.equal(f.h.writes(), 1);
  assert.equal(f.host.harness.inspection.pendingInteractions.length, 0);
  assert.equal(f.reopened.length, 0);
});
