import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { watch } from 'node:fs';
import { on } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createGhTransport, createGitHubService, mappingSources, parseIssueId, type GitHubTransport } from '../src/github.js';
import type { ProjectMapping } from '../src/knowledge-contract.js';
import { z } from 'zod';
import { assignWork, mappingContains } from '../src/knowledge.js';

const repositoryMapping: ProjectMapping = { projectId: 'bb-project', scopes: [{ kind: 'repository', repository: 'exampleorg/repo', labels: [], milestone: null }], include: [], exclude: [], shared: [], evidence: ['Operator-confirmed'] };
function issue(number: number) {
  return { node_id: `I_${number}`, number, html_url: `https://github.com/ExampleOrg/repo/issues/${number}`, title: `Issue ${number}`, state: 'open', updated_at: '2026-10-07T00:00:00Z', labels: [], assignees: [], milestone: null };
}
test('repository baseline traverses every page rather than a first-page work guess', async () => {
  const requests: string[] = [];
  const service = createGitHubService({ request: async endpoint => {
    requests.push(endpoint);
    return endpoint.endsWith('page=1') ? Array.from({ length: 100 }, (_, index) => issue(index + 1)) : [issue(101)];
  } });
  const result = await service.synchronize([repositoryMapping]);
  assert.equal(result[0].complete, true); assert.equal(result[0].items.length, 101);
  // Page 1 is read alone; after a full page the next three are read together and the walk ends at the first short page.
  assert.deepEqual(requests.map(request => /page=(\d+)$/.exec(request)?.[1]), ['1', '2', '3', '4']);
});
test('pull enrichment is batched and reuses check runs and statuses only while the CI fingerprint is unchanged', async () => {
  let runStatus = 'in_progress';
  const reads: string[] = [];
  const transport: GitHubTransport = { request: async (endpoint, _method, body) => {
    reads.push(endpoint);
    if (endpoint.startsWith('repos/exampleorg/repo/issues?state=all')) return [{ ...issue(1), html_url: 'https://github.com/ExampleOrg/repo/pull/1', node_id: 'PR_1', pull_request: {} }];
    if (endpoint.startsWith('repos/exampleorg/repo/pulls?state=all')) return [{ number: 1, head: { sha: 'head1' }, draft: false, merged_at: null }];
    if (endpoint.startsWith('repos/exampleorg/repo/commits/head1/check-runs')) return { check_runs: [{ id: 7, name: 'build', status: runStatus, conclusion: null, started_at: null, completed_at: null, details_url: null, app: { id: 1, slug: 'ci' } }] };
    if (endpoint.startsWith('repos/exampleorg/repo/commits/head1/statuses')) return [];
    assert.equal(endpoint, 'graphql');
    const { variables } = z.object({ variables: z.object({ ids: z.array(z.string()) }) }).parse(body);
    const pageInfo = { hasNextPage: false, endCursor: null };
    return { data: { nodes: variables.ids.map(id => ({ id, reviewDecision: null, mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN', reviews: { nodes: [], pageInfo }, commits: { nodes: [{ commit: { oid: 'head1', status: null, checkSuites: { pageInfo, nodes: [{ app: { databaseId: 1, slug: 'ci' }, checkRuns: { pageInfo, nodes: [{ databaseId: 7, name: 'build', status: runStatus.toUpperCase() }] } }] } } }] } })) } };
  } };
  const service = createGitHubService(transport);
  const ciReads = () => reads.filter(endpoint => endpoint.includes('/commits/head1/')).length;
  const first = await service.synchronize([repositoryMapping]);
  assert.equal(first[0].complete, true);
  assert.equal(first[0].items[0].pull?.headSha, 'head1');
  assert.equal(first[0].items[0].pull?.mergeStateStatus, 'CLEAN');
  assert.equal(ciReads(), 2);
  const unchanged = await service.synchronize([repositoryMapping]);
  assert.equal(ciReads(), 2);
  assert.equal(unchanged[0].version, first[0].version);
  runStatus = 'completed';
  const changed = await service.synchronize([repositoryMapping]);
  assert.equal(ciReads(), 4);
  assert.notEqual(changed[0].version, first[0].version);
  assert.equal(z.object({ status: z.string() }).parse(changed[0].items[0].pull?.checks[0]).status, 'completed');
});
test('GraphQL Project item and field-value pagination retain drafts, archived items and redaction', async () => {
  const requests: Array<{ query: string; variables: { id: string; cursor: string | null } }> = [];
  const transport: GitHubTransport = { request: async (_endpoint, _method, body) => {
    const input = body as { query: string; variables: { id: string; cursor: string | null } }; requests.push(input);
    const pageInfo = { hasNextPage: false, endCursor: null };
    if (input.query.includes('items(first:')) {
      if (input.variables.cursor === null) return { data: { node: { items: { nodes: [{ id: 'PVTI_draft', type: 'DRAFT_ISSUE', isArchived: true, updatedAt: 'now', content: { id: 'DI_a', title: 'Draft work', updatedAt: 'now' } }], pageInfo: { hasNextPage: true, endCursor: 'next-items' } } } } };
      return { data: { node: { items: { nodes: [{ id: 'PVTI_redacted', type: 'REDACTED', isArchived: false, updatedAt: 'now', content: null }], pageInfo } } } };
    }
    if (input.variables.id === 'PVTI_draft' && input.variables.cursor === null) return { data: { node: { fieldValues: { nodes: [{ __typename: 'ProjectV2ItemFieldSingleSelectValue', name: 'In Progress', optionId: 'opt', field: { id: 'field', name: 'Status' } }], pageInfo: { hasNextPage: true, endCursor: 'next-fields' } } } } };
    return { data: { node: { fieldValues: { nodes: [], pageInfo } } } };
  } };
  const result = await createGitHubService(transport).synchronize([{ ...repositoryMapping, scopes: [{ kind: 'project', projectId: 'PVT_test' }] }]);
  assert.equal(result[0].complete, true); assert.equal(result[0].items.length, 2);
  assert.equal(result[0].items[0].kind, 'draft'); assert.equal(result[0].items[0].projectItems[0].archived, true);
  assert.equal(result[0].items[1].kind, 'redacted'); assert.equal(result[0].items[1].title, null);
  assert.ok(requests.some(request => request.variables.cursor === 'next-items'));
  assert.ok(requests.some(request => request.variables.cursor === 'next-fields'));
  assert.ok(requests[0].query.includes('includeArchived:true'));
});
test('inaccessible and partial-error sources are unavailable, not fabricated empty work', async () => {
  const rest = await createGitHubService({ request: async () => { throw new Error('GitHub 404 or unauthorized'); } }).synchronize([repositoryMapping]);
  assert.equal(rest[0].complete, false); assert.equal(rest[0].succeededAt, null); assert.match(rest[0].error!, /unauthorized/);
  const project = await createGitHubService({ request: async () => ({ data: { node: null }, errors: [{ message: 'redacted access' }] }) }).synchronize([{ ...repositoryMapping, scopes: [{ kind: 'project', projectId: 'PVT_test' }] }]);
  assert.equal(project[0].complete, false); assert.match(project[0].error!, /redacted access/);
});
test('mapping source dependencies include canonical items and every Project exception without duplicate reads', async () => {
  const mapped: ProjectMapping = {
    ...repositoryMapping,
    scopes: [...repositoryMapping.scopes, { kind: 'project', projectId: 'PVT_scope' }],
    include: ['https://github.com/ExampleOrg/repo/pull/1', 'github-project:PVT_included:PVTI_one'],
    exclude: ['github-project:PVT_excluded:PVTI_two'],
    shared: ['github-project:PVT_shared:PVTI_three', 'github-project:PVT_scope:PVTI_four'],
  };
  const expected = [
    'repository:exampleorg/repo', 'project:PVT_scope', 'item:https://github.com/exampleorg/repo/issues/1',
    'project:PVT_included', 'project:PVT_excluded', 'project:PVT_shared',
  ];
  assert.deepEqual(mappingSources(mapped), expected);
  const reads: string[] = [];
  const service = createGitHubService({ request: async (endpoint, _method, body) => {
    reads.push(endpoint);
    if (endpoint === 'graphql') {
      const input = z.object({ variables: z.object({ id: z.string() }) }).parse(body);
      if (input.variables.id === 'PVT_excluded') throw new Error('Exception source offline');
      return { data: { node: { items: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } } } } };
    }
    return endpoint.includes('state=all') ? [issue(1)] : issue(1);
  } });
  const observations = await service.synchronize([mapped, { ...mapped, projectId: 'second-project' }]);
  assert.deepEqual(observations.map(value => value.source), expected);
  assert.deepEqual(observations.filter(value => !value.complete).map(value => value.source), ['project:PVT_excluded']);
  assert.equal(reads.length, expected.length);
});
test('issue targets cannot be guessed from a bare number or repository basename', () => {
  assert.throws(() => parseIssueId('#12'), /qualified/);
  assert.throws(() => parseIssueId('repo#12'), /qualified/);
  assert.deepEqual(parseIssueId('https://github.com/ExampleOrg/repo/issues/12'), { repository: 'exampleorg/repo', number: 12 });
});

test('Project-qualified exclusions and shared exceptions load their alias evidence for repository scopes', async () => {
  const pageInfo = { hasNextPage: false, endCursor: null };
  const transport: GitHubTransport = { request: async (endpoint, _method, body) => {
    if (endpoint !== 'graphql') return endpoint.includes('state=all') ? [issue(1)] : issue(1);
    const input = z.object({ query: z.string(), variables: z.object({ id: z.string() }) }).parse(body);
    if (input.query.includes('items(first:')) return { data: { node: { items: {
      nodes: [{ id: 'PVTI_one', type: 'ISSUE', isArchived: false, updatedAt: 'now', content: { url: issue(1).html_url } }], pageInfo,
    } } } };
    return { data: { node: { fieldValues: { nodes: [], pageInfo } } } };
  } };
  const service = createGitHubService(transport);
  const excluded = { ...repositoryMapping, exclude: ['github-project:PVT_test:PVTI_one'] };
  const observed = await service.synchronize([excluded]);
  const aliased = observed.flatMap(source => source.items).find(item => item.projectItems.length);
  assert.ok(aliased);
  assert.equal(mappingContains(excluded, aliased), false);
  assert.equal(mappingContains(excluded, await service.readScopedItem(issue(1).html_url, [excluded])), false);
  const first = { ...repositoryMapping, shared: ['github-project:PVT_test:PVTI_one'] };
  const second = { ...first, projectId: 'another-project' };
  const shared = await service.readScopedItem(issue(1).html_url, [first, second]);
  assert.equal(assignWork([first, second], [shared])[0].resolution, 'shared');
});

async function ghFixture(t: TestContext): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'orchestrator-gh-'));
  await writeFile(join(directory, 'gh'), `#!${process.execPath}
const { writeFileSync, renameSync } = require('node:fs');
const { join } = require('node:path');
const endpoint = process.argv[3];
process.on('SIGTERM', () => {});
const marker = join(${JSON.stringify(directory)}, endpoint);
writeFileSync(marker + '.starting', String(process.pid));
renameSync(marker + '.starting', marker);
if (endpoint === 'pending') Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
else if (endpoint === 'denied') { console.error('GitHub authorization denied'); process.exitCode = 1; }
else if (endpoint === 'invalid') console.log('not JSON');
else console.log(JSON.stringify({ endpoint }));
`, { mode: 0o700 });
  const previousPath = process.env.PATH;
  process.env.PATH = directory;
  t.after(async () => {
    if (previousPath === undefined) delete process.env.PATH; else process.env.PATH = previousPath;
    await rm(directory, { recursive: true, force: true });
  });
  return directory;
}

test('GitHub lifetime abort kills an owned read before rejecting and refuses new subprocesses', { timeout: 10000 }, async t => {
  const directory = await ghFixture(t);
  const controller = new AbortController();
  t.after(() => controller.abort());
  const reason = new Error('Source service stopped');
  const transport = createGhTransport({ signal: controller.signal });
  const watcher = watch(directory);
  t.after(() => watcher.close());
  const started = (async () => {
    for await (const [, filename] of on(watcher, 'change')) {
      if (filename === 'pending') return Number(await readFile(join(directory, 'pending'), 'utf8'));
    }
    throw new Error('Owned gh process did not start');
  })();
  const rejected = assert.rejects(transport.request('pending'), error => error === reason);
  const pid = await started;
  assert.ok(pid, 'Owned gh process did not publish its PID');
  controller.abort(reason);
  await rejected;
  assert.throws(() => process.kill(pid, 0), (error: unknown) => (error as NodeJS.ErrnoException).code === 'ESRCH');
  await assert.rejects(transport.request('never-started'), error => error === reason);
  await assert.rejects(readFile(join(directory, 'never-started')), { code: 'ENOENT' });
});

test('GitHub transport without a lifetime signal preserves JSON and authorization failures', async t => {
  await ghFixture(t);
  const transport = createGhTransport();
  assert.deepEqual(await transport.request('success'), { endpoint: 'success' });
  await assert.rejects(transport.request('denied'), /GitHub request failed \(1\): GitHub authorization denied/);
  await assert.rejects(transport.request('invalid'), /GitHub returned invalid JSON/);
});

test('GET reads revalidate with their ETag: an unchanged resource answers 304 and the kept body is reused', async () => {
  const sent: string[][] = [];
  let resource = { etag: '"v1"', body: '[{"number":1}]' };
  const transport = createGhTransport({ async run(args) {
    sent.push(args);
    if (!args.includes('--include')) return { code: 0, stdout: '{"ok":true}', stderr: '' };
    if (args.includes(`If-None-Match: ${resource.etag}`)) return { code: 1, stdout: `HTTP/2.0 304 Not Modified\nEtag: ${resource.etag}\r\n\r\n`, stderr: 'gh: HTTP 304' };
    return { code: 0, stdout: `HTTP/2.0 200 OK\nContent-Type: application/json\r\nEtag: ${resource.etag}\r\n\r\n${resource.body}`, stderr: '' };
  } });
  const first = await transport.request('repos/o/r/milestones');
  assert.deepEqual(first, [{ number: 1 }]);
  assert.ok(!sent[0]!.some(arg => arg.startsWith('If-None-Match')));
  const unchanged = await transport.request('repos/o/r/milestones');
  assert.deepEqual(unchanged, [{ number: 1 }]);
  assert.notEqual(unchanged, first, 'each read gets its own copy');
  assert.ok(sent[1]!.includes('If-None-Match: "v1"'));
  resource = { etag: '"v2"', body: '[{"number":2}]' };
  assert.deepEqual(await transport.request('repos/o/r/milestones'), [{ number: 2 }]);
  assert.ok(sent[2]!.includes('If-None-Match: "v1"'));
  // Writes are never conditional and never include headers.
  assert.deepEqual(await transport.request('repos/o/r/issues', 'POST', { title: 'x' }), { ok: true });
  assert.ok(!sent[3]!.includes('--include') && !sent[3]!.some(arg => arg.startsWith('If-None-Match')));
});
