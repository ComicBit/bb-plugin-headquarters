import assert from 'node:assert/strict';
import test from 'node:test';
import type { BbPluginApi } from '@get-bb/plugin-sdk';
import { createProjectFileReader, PROJECT_FILE_CHARACTER_LIMIT, type ProjectFileReadInput } from '../src/project-file-read.js';

function fixture() {
  const calls: Array<{ hostId: string; path: string; rootPath: string; signal: AbortSignal }> = [];
  const project = { id: 'project-a', sources: [{ hostId: 'remote-host', path: '/srv/project-a' }] };
  const response = { content: '# Actual project documentation', contentEncoding: 'utf8', path: '/srv/project-a/README.md', sha256: 'source-sha', sizeBytes: 30 };
  let failure: Error | null = null;
  let projectReads = 0;
  const bb = { sdk: {
    projects: { get: async ({ projectId, signal }: { projectId: string; signal: AbortSignal }) => { signal.throwIfAborted(); projectReads++; if (projectId !== project.id) throw new Error('Unknown project'); return project; } },
    files: { read: async (input: typeof calls[number]) => { calls.push(input); if (failure) throw failure; return response; } },
  } } as unknown as BbPluginApi;
  const reader = createProjectFileReader(bb);
  const input: ProjectFileReadInput = { projectId: 'project-a', hostId: 'remote-host', checkoutPath: '/srv/project-a', relativePath: 'README.md' };
  const signal = new AbortController().signal;
  return { reader, input, signal, calls, project, response, fail: (error: Error) => { failure = error; }, projectReads: () => projectReads };
}

test('project documentation reads route to the current checkout host with a confined root', async () => {
  const h = fixture();
  const result = await h.reader.read(h.input, { signal: h.signal });
  assert.deepEqual(h.calls, [{ hostId: 'remote-host', path: '/srv/project-a/README.md', rootPath: '/srv/project-a', signal: h.signal }]);
  assert.equal(result.content, h.response.content);
  assert.equal(result.projectId, 'project-a');
  assert.equal(result.hostId, 'remote-host');
  assert.equal(result.sha256, 'source-sha');
  assert.equal(result.status, 'available');
  assert.equal(result.reason, null);
  assert.equal(result.omittedCharacters, 0);
  assert.equal(result.truncated, false);
});

test('current project identity and the complete host-path pair are required before any file read', async () => {
  const h = fixture();
  for (const change of [
    { projectId: 'project-b' }, { hostId: 'local-host' }, { checkoutPath: '/srv/project-b' },
    { checkoutPath: '/srv/project-a/' }, { checkoutPath: '/srv/project-a/../project-b' },
  ]) await assert.rejects(h.reader.read({ ...h.input, ...change }, { signal: h.signal }));
  assert.equal(h.calls.length, 0);
  h.project.sources.push({ hostId: 'other-host', path: '/srv/other-path' });
  await assert.rejects(h.reader.read({ ...h.input, hostId: 'other-host' }, { signal: h.signal }));
  assert.equal(h.calls.length, 0, 'a host from one checkout cannot be paired with a path from another');
});

test('a previously valid checkout is revalidated rather than trusted from an earlier tool call', async () => {
  const h = fixture();
  await h.reader.read(h.input, { signal: h.signal });
  h.project.sources[0]!.hostId = 'replacement-host';
  await assert.rejects(h.reader.read(h.input, { signal: h.signal }));
  assert.equal(h.projectReads(), 2);
  assert.equal(h.calls.length, 1);
});

test('only declared project documents are accepted; root escapes and arbitrary nested files never reach the host', async () => {
  const h = fixture();
  for (const relativePath of ['../README.md', '/etc/passwd', 'docs/secrets.md', 'docs/../README.md', 'docs\\STATUS.md', 'README.md/../AGENTS.md', '.env', 'readme.md', 'README.md\0']) {
    await assert.rejects(h.reader.read({ ...h.input, relativePath } as ProjectFileReadInput, { signal: h.signal }));
  }
  assert.equal(h.calls.length, 0);
  assert.equal(h.projectReads(), 0);
  for (const relativePath of ['README.md', 'AGENTS.md', 'HANDOFF.md', 'STATUS.md', 'PLAN.md', 'IMPLEMENTATION_PLAN.md', 'package.json', 'docs/README.md', 'docs/STATUS.md', 'docs/PLAN.md', 'docs/IMPLEMENTATION_PLAN.md'] as const) {
    h.response.path = `/srv/project-a/${relativePath}`;
    const result = await h.reader.read({ ...h.input, relativePath }, { signal: h.signal });
    assert.equal(result.status, 'available');
  }
});

test('documentation output is bounded to 64,000 characters with the exact omission count', async () => {
  const h = fixture(); h.response.content = 'x'.repeat(PROJECT_FILE_CHARACTER_LIMIT + 137);
  const result = await h.reader.read(h.input, { signal: h.signal });
  assert.equal(result.content!.length, 64_000);
  assert.equal(result.totalCharacters, 64_137);
  assert.equal(result.omittedCharacters, 137);
  assert.equal(result.truncated, true);
});

test('missing and unreadable host files return explicit null evidence, never empty or local fallback content', async () => {
  const h = fixture();
  h.fail(Object.assign(new Error('ENOENT: no such file'), { code: 'ENOENT' }));
  const missing = await h.reader.read(h.input, { signal: h.signal });
  assert.equal(missing.status, 'missing');
  assert.equal(missing.content, null);
  assert.ok(missing.reason);
  assert.equal(missing.totalCharacters, null);
  h.fail(new Error('Remote host disconnected'));
  const unavailable = await h.reader.read(h.input, { signal: h.signal });
  assert.equal(unavailable.status, 'unavailable');
  assert.equal(unavailable.content, null);
  assert.ok(unavailable.reason);
  assert.equal(h.calls.length, 2);
});

test('host path substitution, non-text data and cancellation cannot be returned as project documentation', async () => {
  const h = fixture(); h.response.path = '/outside/README.md';
  await assert.rejects(h.reader.read(h.input, { signal: h.signal }));
  h.response.path = '/srv/project-a/README.md'; h.response.contentEncoding = 'base64';
  const binary = await h.reader.read(h.input, { signal: h.signal });
  assert.equal(binary.content, null); assert.equal(binary.status, 'unavailable');
  const controller = new AbortController(); controller.abort();
  await assert.rejects(h.reader.read(h.input, { signal: controller.signal }));
  assert.equal(h.calls.length, 2);
});

test('source-host Windows checkout paths are joined without using the plugin machine path syntax', async () => {
  const h = fixture(); h.project.sources[0]!.path = 'C:\\projects\\project-a'; h.response.path = 'C:\\projects\\project-a\\README.md';
  const result = await h.reader.read({ ...h.input, checkoutPath: h.project.sources[0]!.path }, { signal: h.signal });
  assert.equal(result.path, 'C:\\projects\\project-a\\README.md');
  assert.equal(h.calls[0]!.rootPath, 'C:\\projects\\project-a');
});

test('nested Windows status reads preserve source-host routing, confinement and the output bound', async () => {
  const h = fixture();
  h.project.sources[0]!.path = 'C:\\projects\\project-a';
  h.response.path = 'C:\\projects\\project-a\\docs\\STATUS.md';
  h.response.content = 's'.repeat(PROJECT_FILE_CHARACTER_LIMIT + 11);
  const result = await h.reader.read({ ...h.input, checkoutPath: h.project.sources[0]!.path, relativePath: 'docs/STATUS.md' }, { signal: h.signal });
  assert.equal(h.calls[0]!.path, h.response.path);
  assert.equal(h.calls[0]!.rootPath, 'C:\\projects\\project-a');
  assert.equal(h.calls[0]!.hostId, 'remote-host');
  assert.equal(result.content!.length, PROJECT_FILE_CHARACTER_LIMIT);
  assert.equal(result.omittedCharacters, 11);
  assert.equal(result.truncated, true);
  h.project.sources[0]!.hostId = 'replacement-host';
  await assert.rejects(h.reader.read({ ...h.input, checkoutPath: 'C:\\projects\\project-a', relativePath: 'docs/STATUS.md' }, { signal: h.signal }));
  assert.equal(h.calls.length, 1);
});
