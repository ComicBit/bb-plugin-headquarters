import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BbPluginApi } from '@get-bb/plugin-sdk';
import { createRepoRemotes, githubRepository, redactRemoteUrl, REPO_REMOTES_TTL_MS } from '../src/repo-remotes.js';
import { readCheckoutRemotes } from '../src/repo-remotes-host.js';
import type { CheckoutRemoteRead } from '../src/host-contract.js';

test('GitHub remote URLs normalize to case-preserving owner/repo; others are null', () => {
  const cases: Array<[string | null, string | null]> = [
    ['https://github.com/ExampleOrg/widget-kit.git', 'ExampleOrg/widget-kit'],
    ['https://github.com/ExampleOrg/widget-kit/', 'ExampleOrg/widget-kit'],
    ['https://github.com/ExampleOrg/widget-kit.git/', 'ExampleOrg/widget-kit'],
    ['http://www.github.com/Owner/Repo', 'Owner/Repo'],
    ['https://user:token@github.com/Owner/Repo.git', 'Owner/Repo'],
    ['git@github.com:ExampleOrg/research-lab.git', 'ExampleOrg/research-lab'],
    ['github.com:Owner/repo.name', 'Owner/repo.name'],
    ['ssh://git@github.com/Owner/Repo', 'Owner/Repo'],
    ['ssh://git@github.com:22/Owner/Repo.git', 'Owner/Repo'],
    ['git://github.com/Owner/Repo.git', 'Owner/Repo'],
    ['  https://GitHub.com/Owner/Repo.git\n', 'Owner/Repo'],
    ['https://gitlab.com/Owner/Repo.git', null],
    ['git@gitlab.com:Owner/Repo.git', null],
    ['https://github.com/Owner', null],
    ['https://github.com/Owner/Repo/tree/main', null],
    ['https://github.com.evil.example/Owner/Repo', null],
    ['file:///Users/me/Repo', null],
    ['/Users/me/Repo', null],
    ['', null],
    [null, null],
  ];
  for (const [url, expected] of cases) assert.equal(githubRepository(url), expected, String(url));
  assert.equal(redactRemoteUrl('https://user:token@github.com/Owner/Repo.git'), 'https://github.com/Owner/Repo.git');
  assert.equal(redactRemoteUrl('git@github.com:Owner/Repo.git'), 'git@github.com:Owner/Repo.git');
});

type Project = { id: string; gitRemoteUrl: string | null; sources: Array<{ hostId: string; path: string }> };
function fixture(options: { projects: Project[]; hosts: Array<{ id: string; status: string }>; call?: (hostId: string, paths: string[]) => Promise<{ remotes: CheckoutRemoteRead[] }> }) {
  const counts = { projects: 0, hosts: 0, calls: [] as Array<{ hostId: string; paths: string[]; timeoutMs?: number }> };
  let clock = 1_000_000;
  const bb = { sdk: {
    projects: { list: async () => { counts.projects++; return options.projects; } },
    hosts: { list: async () => { counts.hosts++; return options.hosts; } },
  } } as unknown as BbPluginApi;
  const host = { call: async (method: string, input: { paths: string[] }, callOptions: { hostId: string; timeoutMs?: number }) => {
    assert.equal(method, 'checkoutRemotes');
    counts.calls.push({ hostId: callOptions.hostId, paths: input.paths, timeoutMs: callOptions.timeoutMs });
    if (!options.call) throw new Error('No host call expected');
    return options.call(callOptions.hostId, input.paths);
  } };
  const remotes = createRepoRemotes({ bb, host: host as never, signal: new AbortController().signal, now: () => clock });
  return { remotes, counts, advance: (ms: number) => { clock += ms; } };
}

test('offline host falls back to the BB project remote without a host call', async () => {
  const h = fixture({ projects: [{ id: 'p', gitRemoteUrl: 'https://github.com/Owner/Repo.git', sources: [{ hostId: 'offline', path: '/repo' }] }], hosts: [{ id: 'offline', status: 'disconnected' }] });
  const [row] = await h.remotes.list(['p']);
  assert.deepEqual(row, { projectId: 'p', suggestedRepositories: ['Owner/Repo'], remotes: [{ hostId: 'offline', path: '/repo', url: 'https://github.com/Owner/Repo.git', repository: 'Owner/Repo', source: 'project', error: 'Host is not connected' }] });
  assert.equal(h.counts.calls.length, 0);
});

test('checkout origin wins over a stale project remote; no-remote and failed hosts fall back', async () => {
  const h = fixture({
    projects: [
      { id: 'widget-kit', gitRemoteUrl: 'https://github.com/Old/stale.git', sources: [{ hostId: 'mac', path: '/Projects/WidgetKit' }, { hostId: 'mac', path: '/Projects/WidgetKit-copy' }] },
      { id: 'catalog', gitRemoteUrl: null, sources: [{ hostId: 'mac', path: '/Projects/Catalog' }] },
      { id: 'remote', gitRemoteUrl: 'git@github.com:Owner/Remote.git', sources: [{ hostId: 'flaky', path: '/srv/remote' }] },
      { id: 'nosources', gitRemoteUrl: 'https://github.com/Owner/Bare', sources: [] },
    ],
    hosts: [{ id: 'mac', status: 'connected' }, { id: 'flaky', status: 'connected' }],
    call: async (hostId, paths) => {
      if (hostId === 'flaky') throw new Error('timed out');
      const known: Record<string, CheckoutRemoteRead> = {
        '/Projects/WidgetKit': { path: '/Projects/WidgetKit', url: 'https://github.com/ExampleOrg/widget-kit.git', remoteName: 'origin', error: null },
        '/Projects/WidgetKit-copy': { path: '/Projects/WidgetKit-copy', url: null, remoteName: null, error: null },
        '/Projects/Catalog': { path: '/Projects/Catalog', url: null, remoteName: null, error: null },
      };
      return { remotes: paths.map(path => known[path]!) };
    },
  });
  const rows = await h.remotes.list();
  assert.equal(h.counts.calls.length, 2, 'one host call per connected host');
  assert.ok(h.counts.calls.every(call => call.timeoutMs === 8000));
  assert.deepEqual(h.counts.calls.find(call => call.hostId === 'mac')!.paths, ['/Projects/WidgetKit', '/Projects/WidgetKit-copy', '/Projects/Catalog']);
  const byId = Object.fromEntries(rows.map(row => [row.projectId, row]));
  assert.deepEqual(byId['widget-kit']!.remotes.map(row => [row.source, row.repository, row.error]), [['checkout', 'ExampleOrg/widget-kit', null], ['project', 'Old/stale', null]]);
  assert.deepEqual(byId['widget-kit']!.suggestedRepositories, ['ExampleOrg/widget-kit', 'Old/stale']);
  assert.deepEqual(byId.catalog, { projectId: 'catalog', suggestedRepositories: [], remotes: [{ hostId: 'mac', path: '/Projects/Catalog', url: null, repository: null, source: 'checkout', error: null }] });
  assert.equal(byId.remote!.remotes[0]!.source, 'project');
  assert.match(byId.remote!.remotes[0]!.error!, /timed out/);
  assert.deepEqual(byId.remote!.suggestedRepositories, ['Owner/Remote']);
  assert.deepEqual(byId.nosources, { projectId: 'nosources', remotes: [], suggestedRepositories: ['Owner/Bare'] });
});

test('suggested repositories dedupe case-insensitively, checkout origins first', async () => {
  const h = fixture({
    projects: [{ id: 'p', gitRemoteUrl: 'https://github.com/owner/repo', sources: [{ hostId: 'mac', path: '/a' }, { hostId: 'mac', path: '/b' }] }],
    hosts: [{ id: 'mac', status: 'connected' }],
    call: async () => ({ remotes: [{ path: '/a', url: 'git@github.com:Owner/Repo.git', remoteName: 'origin', error: null }, { path: '/b', url: 'https://github.com/Owner/Other.git', remoteName: 'upstream', error: null }] }),
  });
  const [row] = await h.remotes.list(['p']);
  assert.deepEqual(row!.suggestedRepositories, ['Owner/Repo', 'Owner/Other']);
});

test('remotes are cached per project for five minutes and concurrent reads share one in-flight read', async () => {
  const gate = Promise.withResolvers<void>();
  const h = fixture({
    projects: [{ id: 'p', gitRemoteUrl: null, sources: [{ hostId: 'mac', path: '/a' }] }],
    hosts: [{ id: 'mac', status: 'connected' }],
    call: async () => { await gate.promise; return { remotes: [{ path: '/a', url: 'git@github.com:Owner/Repo.git', remoteName: 'origin', error: null }] }; },
  });
  const first = h.remotes.list(['p']); const second = h.remotes.list(); const third = h.remotes.list(['p']);
  await new Promise(resolve => setImmediate(resolve));
  gate.resolve();
  const results = await Promise.all([first, second, third]);
  assert.ok(results.every(rows => rows.length === 1 && rows[0]!.suggestedRepositories[0] === 'Owner/Repo'));
  assert.equal(h.counts.projects, 1); assert.equal(h.counts.calls.length, 1);
  h.advance(REPO_REMOTES_TTL_MS - 1);
  await h.remotes.list(['p']);
  assert.equal(h.counts.projects, 1, 'fresh cache needs no BB or host read');
  await h.remotes.list();
  assert.equal(h.counts.calls.length, 1, 'listing all re-reads BB projects but not fresh checkouts');
  h.advance(1);
  await h.remotes.list(['p']);
  assert.equal(h.counts.calls.length, 2, 'expired entry is re-read from its host');
  assert.deepEqual(await h.remotes.list(['unknown']), []);
});

test('host reader returns origin, else first remote, and per-path errors for bad paths', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hq-remotes-'));
  try {
    const repo = (name: string, remotes: Array<[string, string]>) => {
      const path = join(root, name); mkdirSync(path);
      execFileSync('git', ['init', '-q', path]);
      for (const [remote, url] of remotes) execFileSync('git', ['-C', path, 'remote', 'add', remote, url]);
      return path;
    };
    const withOrigin = repo('origin', [['upstream', 'https://github.com/Up/Stream.git'], ['origin', 'git@github.com:Owner/Repo.git']]);
    const upstreamOnly = repo('upstream', [['upstream', 'https://github.com/Up/Stream.git']]);
    const noRemote = repo('none', []);
    const plain = join(root, 'plain'); mkdirSync(plain);
    const corrupt = join(root, 'corrupt'); mkdirSync(corrupt);
    writeFileSync(join(corrupt, '.git'), 'invalid git file');
    const { remotes } = await readCheckoutRemotes({ paths: [withOrigin, upstreamOnly, noRemote, 'relative/path', join(root, 'missing'), plain, corrupt] }, { signal: new AbortController().signal });
    assert.deepEqual(remotes.slice(0, 3), [
      { path: withOrigin, url: 'git@github.com:Owner/Repo.git', remoteName: 'origin', error: null },
      { path: upstreamOnly, url: 'https://github.com/Up/Stream.git', remoteName: 'upstream', error: null },
      { path: noRemote, url: null, remoteName: null, error: null },
    ]);
    assert.equal(remotes[3]!.error, 'Checkout path is not absolute');
    assert.equal(remotes[4]!.error, 'Checkout path does not exist');
    assert.deepEqual(remotes[5], { path: plain, url: null, remoteName: null, error: null });
    assert.equal(remotes[6]!.url, null); assert.ok(remotes[6]!.error, 'corrupt Git metadata remains unavailable, not no remote');
  } finally { rmSync(root, { recursive: true, force: true }); }
});
