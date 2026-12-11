import type { BbPluginApi, ExperimentalHostClient } from '@get-bb/plugin-sdk';
import { checkoutRemoteBatchLimit, type CheckoutRemoteRead, type hostContract } from './host-contract.js';

export interface CheckoutRemote {
  hostId: string; path: string; url: string | null;
  /** `owner/repo` for github.com remotes, else null. */
  repository: string | null;
  /** `checkout`: the checkout's own git remote; `project`: BB's recorded project remote, used when the checkout could not be read or has none. */
  source: 'checkout' | 'project';
  /** Why the checkout itself could not be read; null when it was read (with or without a remote). */
  error: string | null;
}
export interface ProjectRemotes {
  projectId: string; remotes: CheckoutRemote[];
  /** Unique (case-insensitive) GitHub `owner/repo`, checkout origins first, then BB's project remote. */
  suggestedRepositories: string[];
}
export interface RepoRemotes { list(projectIds?: string[]): Promise<ProjectRemotes[]> }

export const REPO_REMOTES_TTL_MS = 5 * 60_000;
const HOST_TIMEOUT_MS = 8_000;
const GITHUB_OWNER = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const GITHUB_REPO = /^[A-Za-z0-9._-]{1,100}$/;
const GIT_URL_PROTOCOLS: Record<string, true> = { 'https:': true, 'http:': true, 'ssh:': true, 'git:': true, 'git+ssh:': true, 'ssh+git:': true };

/** Drops embedded https credentials so a remote URL can be shown to models and operators. */
export function redactRemoteUrl(url: string): string {
  try {
    const parsed = new URL(url);
    if ((parsed.protocol === 'https:' || parsed.protocol === 'http:') && (parsed.username || parsed.password)) {
      parsed.username = ''; parsed.password = '';
      return parsed.toString();
    }
  } catch { /* scp-like `user@host:path` is not a URL and carries no secret */ }
  return url;
}

/** `owner/repo` for a github.com remote (https, ssh://, git://, scp-like `git@github.com:o/r.git`), case preserved; null otherwise. */
export function githubRepository(url: string | null): string | null {
  if (url === null) return null;
  const trimmed = url.trim();
  let path: string;
  const scp = /^(?:[^@/\s]+@)?github\.com:(?!\/\/)(.+)$/i.exec(trimmed);
  if (scp) path = scp[1]!;
  else {
    let parsed: URL;
    try { parsed = new URL(trimmed); } catch { return null; }
    if (!GIT_URL_PROTOCOLS[parsed.protocol]) return null;
    if (parsed.hostname.toLowerCase() !== 'github.com' && parsed.hostname.toLowerCase() !== 'www.github.com') return null;
    path = parsed.pathname;
  }
  const segments = path.replace(/^\/+/, '').replace(/\/+$/, '').replace(/\.git$/i, '').replace(/\/+$/, '').split('/');
  if (segments.length !== 2) return null;
  const [owner, repo] = segments as [string, string];
  return GITHUB_OWNER.test(owner) && GITHUB_REPO.test(repo) && repo !== '.' && repo !== '..' ? `${owner}/${repo}` : null;
}

export function createRepoRemotes({ bb, host, signal, now = Date.now }: {
  bb: BbPluginApi;
  host: Pick<ExperimentalHostClient<typeof hostContract>, 'call'>;
  signal: AbortSignal;
  /** Test seam for cache expiry. */
  now?: () => number;
}): RepoRemotes {
  const cache = new Map<string, { at: number; value: ProjectRemotes }>();
  let inFlight: Promise<void> | null = null;

  /** Refreshes every BB project whose cached remotes expired; one host call per connected host (per path batch). */
  async function read(): Promise<void> {
    const [projects, hosts] = await Promise.all([bb.sdk.projects.list({ includePersonal: true, signal }), bb.sdk.hosts.list({ signal })]);
    signal.throwIfAborted();
    const live = new Set(projects.map(project => project.id));
    for (const id of cache.keys()) if (!live.has(id)) cache.delete(id);
    const startedAt = now();
    const stale = projects.filter(project => { const entry = cache.get(project.id); return !entry || startedAt - entry.at >= REPO_REMOTES_TTL_MS; });
    const connected = new Set(hosts.filter(machine => machine.status === 'connected').map(machine => machine.id));
    const pathsByHost = new Map<string, Set<string>>();
    for (const project of stale) for (const source of project.sources) {
      if (!connected.has(source.hostId)) continue;
      const paths = pathsByHost.get(source.hostId) ?? new Set<string>();
      pathsByHost.set(source.hostId, paths.add(source.path));
    }
    // Per host/path: the checkout read, or the reason the host could not answer.
    const reads = new Map<string, CheckoutRemoteRead | string>();
    await Promise.all([...pathsByHost].map(async ([hostId, pathSet]) => {
      const paths = [...pathSet];
      for (let offset = 0; offset < paths.length; offset += checkoutRemoteBatchLimit) {
        const batch = paths.slice(offset, offset + checkoutRemoteBatchLimit);
        try {
          const { remotes } = await host.call('checkoutRemotes', { paths: batch }, { hostId, timeoutMs: HOST_TIMEOUT_MS, signal });
          batch.forEach((path, index) => reads.set(`${hostId}\0${path}`, remotes[index] ?? 'Host returned no result for this checkout'));
        } catch (cause) {
          signal.throwIfAborted();
          const reason = `Host checkout remote read failed: ${cause instanceof Error ? cause.message : String(cause)}`;
          for (const path of batch) reads.set(`${hostId}\0${path}`, reason);
        }
      }
    }));
    signal.throwIfAborted();
    const at = now();
    for (const project of stale) {
      const projectUrl = project.gitRemoteUrl ? redactRemoteUrl(project.gitRemoteUrl) : null;
      const remotes = project.sources.map((source): CheckoutRemote => {
        const result = connected.has(source.hostId) ? reads.get(`${source.hostId}\0${source.path}`) ?? 'Checkout was not read' : 'Host is not connected';
        const checkout = typeof result === 'string' ? null : result;
        if (checkout?.url) {
          const url = redactRemoteUrl(checkout.url);
          return { hostId: source.hostId, path: source.path, url, repository: githubRepository(url), source: 'checkout', error: null };
        }
        const error = typeof result === 'string' ? result : result.error;
        return projectUrl === null
          ? { hostId: source.hostId, path: source.path, url: null, repository: null, source: 'checkout', error }
          : { hostId: source.hostId, path: source.path, url: projectUrl, repository: githubRepository(projectUrl), source: 'project', error };
      });
      const seen = new Set<string>();
      const suggestedRepositories: string[] = [];
      for (const repository of [...remotes.filter(row => row.source === 'checkout'), ...remotes.filter(row => row.source === 'project')].map(row => row.repository).concat(githubRepository(projectUrl))) {
        if (repository === null || seen.has(repository.toLowerCase())) continue;
        seen.add(repository.toLowerCase());
        suggestedRepositories.push(repository);
      }
      cache.set(project.id, { at, value: { projectId: project.id, remotes, suggestedRepositories } });
    }
  }

  return {
    async list(projectIds) {
      const current = now();
      const fresh = projectIds?.every(id => { const entry = cache.get(id); return entry !== undefined && current - entry.at < REPO_REMOTES_TTL_MS; }) ?? false;
      if (!fresh) {
        inFlight ??= read().finally(() => { inFlight = null; });
        await inFlight;
      }
      return (projectIds ?? [...cache.keys()]).flatMap(id => cache.get(id)?.value ?? []);
    },
  };
}
