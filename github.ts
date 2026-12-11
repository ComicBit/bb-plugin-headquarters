import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { repositorySchema, type ProjectMapping, type SourceObservation, type WorkItem } from './knowledge-contract.js';
export interface GitHubTransport { request(endpoint: string, method?: 'GET' | 'POST' | 'PATCH', body?: unknown): Promise<unknown> }
/** Bounds concurrent work. Wrap only leaf calls: a task that waits for a slot of the same limiter can deadlock. */
export function concurrencyLimiter(limit: number) {
  let active = 0;
  const waiting: (() => void)[] = [];
  return async function run<T>(task: () => Promise<T>): Promise<T> {
    if (active < limit) active++;
    else await new Promise<void>(resolve => waiting.push(resolve));
    try { return await task(); } finally {
      // Hand the slot directly to the next waiter so the active count never exceeds the limit.
      const next = waiting.shift();
      if (next) next(); else active--;
    }
  };
}
// Every `gh api` call is a subprocess plus a network round trip (~0.5 s). One process-wide cap bounds
// spawns across all transports (telemetry, knowledge sync, writes) while letting independent reads overlap.
const ghSlot = concurrencyLimiter(12);
/** One finished `gh` process: its exit code and captured output. */
export interface GhResult { code: number | null; stdout: string; stderr: string }
/** Runs `gh` with `args`, writing `input` to stdin; rejects on abort, timeout, oversized output or a failed spawn. */
export type GhRunner = (args: string[], input: string | undefined, signal: AbortSignal | undefined) => Promise<GhResult>;
// Revalidated GET bodies are kept up to this size, least recently used out first.
const VALIDATED_BODY_BYTES = 16 * 1024 * 1024;
export function createGhTransport(options: { signal?: AbortSignal; run?: GhRunner } = {}): GitHubTransport {
  const run = options.run ?? runGh;
  // GET responses are revalidated with their ETag: an unchanged resource answers 304 Not Modified,
  // which GitHub does not count against the rate limit and which carries no body.
  const validated = new Map<string, { etag: string; body: string }>();
  let validatedBytes = 0;
  return { request: (endpoint, method = 'GET', body) => ghSlot(async () => {
    options.signal?.throwIfAborted();
    const get = method === 'GET';
    const known = get ? validated.get(endpoint) : undefined;
    const result = await run(['api', endpoint, '--method', method, '-H', 'Accept: application/vnd.github+json', '-H', 'X-GitHub-Api-Version: 2022-11-28', ...(get ? ['--include'] : []), ...(known ? ['-H', `If-None-Match: ${known.etag}`] : []), ...(body === undefined ? [] : ['--input', '-'])], body === undefined ? undefined : JSON.stringify(body), options.signal);
    const response = get ? splitIncluded(result.stdout) : { status: null, etag: null, body: result.stdout };
    if (known && response.status === 304) {
      validated.delete(endpoint); validated.set(endpoint, known);
      return JSON.parse(known.body);
    }
    if (result.code !== 0) throw new Error(`GitHub request failed (${result.code}): ${result.stderr}`);
    if (known) { validated.delete(endpoint); validatedBytes -= known.body.length; }
    if (get && response.etag) {
      validated.set(endpoint, { etag: response.etag, body: response.body });
      validatedBytes += response.body.length;
      for (const [key, entry] of validated) {
        if (validatedBytes <= VALIDATED_BODY_BYTES) break;
        validated.delete(key); validatedBytes -= entry.body.length;
      }
    }
    try { return JSON.parse(response.body); } catch { throw new Error('GitHub returned invalid JSON'); }
  }) };
}
/** `gh api --include` output: the status line and headers, a blank line, then the body. */
function splitIncluded(output: string): { status: number | null; etag: string | null; body: string } {
  const end = /\r?\n\r?\n/.exec(output);
  if (!output.startsWith('HTTP/') || !end) return { status: null, etag: null, body: output };
  const head = output.slice(0, end.index);
  return { status: Number(/^HTTP\/\S+ (\d{3})/.exec(head)?.[1]) || null, etag: /^etag:[ \t]*(.+?)[ \t]*\r?$/im.exec(head)?.[1] ?? null, body: output.slice(end.index + end[0].length) };
}
const runGh: GhRunner = (args, input, signal) => {
  signal?.throwIfAborted();
  const { promise, resolve, reject } = Promise.withResolvers<GhResult>();
  const child = spawn('gh', args, { stdio: ['pipe', 'pipe', 'pipe'] });
  let output = ''; let error = ''; let bytes = 0; let failed = false; let failure: unknown;
  const stop = (cause: unknown) => {
    if (failed) return;
    failed = true; failure = cause;
    // Wait for close before settling: cancellation must release the owned process,
    // including a gh read that does not respond to graceful termination.
    child.kill('SIGKILL');
  };
  const onAbort = () => stop(signal!.reason);
  const timer = setTimeout(() => stop(new Error('GitHub request timed out; a write may have succeeded')), 120000);
  const onOutput = (chunk: Buffer) => {
    if (failed) return;
    bytes += chunk.length;
    if (bytes > 32 * 1024 * 1024) stop(new Error('GitHub response exceeds transport limit'));
    else output += chunk.toString();
  };
  const onStderr = (chunk: Buffer) => { if (error.length < 16000) error += chunk.toString(); };
  const onError = (cause: Error) => stop(cause);
  const onClose = (code: number | null) => {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
    child.stdout.off('data', onOutput); child.stderr.off('data', onStderr);
    child.stdout.off('error', onError); child.stderr.off('error', onError);
    child.off('error', onError); child.stdin.off('error', onError); child.off('close', onClose);
    if (failed) { reject(failure); return; }
    if (signal?.aborted) { reject(signal.reason); return; }
    resolve({ code, stdout: output, stderr: error });
  };
  child.stdout.on('data', onOutput); child.stderr.on('data', onStderr);
  child.stdout.on('error', onError); child.stderr.on('error', onError);
  child.on('error', onError); child.stdin.on('error', onError); child.on('close', onClose);
  signal?.addEventListener('abort', onAbort, { once: true });
  if (signal?.aborted) onAbort();
  if (!failed) child.stdin.end(input);
  return promise;
};
export function sourceVersion(value: unknown): string { return createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex'); }
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value !== null && typeof value === 'object') return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => [key, canonical(item)]));
  return value;
}
const issueSchema = z.object({ node_id: z.string(), number: z.number().int(), html_url: z.string(), title: z.string(), state: z.string(), updated_at: z.string(), labels: z.array(z.union([z.string(), z.object({ name: z.string() })])), assignees: z.array(z.object({ login: z.string() })), milestone: z.object({ number: z.number().int() }).nullable(), pull_request: z.object({}).passthrough().optional() }).passthrough();
const pullSchema = z.object({ head: z.object({ sha: z.string() }), draft: z.boolean(), merged_at: z.string().nullable(), mergeable: z.boolean().nullable(), mergeable_state: z.string() }).passthrough();
const checkSchema = z.object({ check_runs: z.array(z.unknown()) });
const reviewSchema = z.object({ id: z.string(), state: z.string(), submittedAt: z.string().nullable(), updatedAt: z.string(), author: z.object({ login: z.string() }).nullable(), commit: z.object({ oid: z.string() }).nullable() });
const reportSchema = z.object({ id: z.number(), name: z.string(), status: z.string(), conclusion: z.string().nullable(), started_at: z.string().nullable(), completed_at: z.string().nullable(), details_url: z.string().nullable(), app: z.object({ id: z.number(), slug: z.string().optional() }).nullable() });
const statusSchema = z.object({ id: z.number(), context: z.string(), state: z.string(), created_at: z.string(), updated_at: z.string(), target_url: z.string().nullable() });
const pageInfoSchema = z.object({ hasNextPage: z.boolean(), endCursor: z.string().nullable() });
const reviewPageSchema = z.object({ nodes: z.array(reviewSchema), pageInfo: pageInfoSchema });
/** The `pulls` list projection carries exactly the fields a work item keeps from the single-pull read. */
const pullListSchema = z.object({ number: z.number().int(), head: z.object({ sha: z.string() }), draft: z.boolean(), merged_at: z.string().nullable() }).passthrough();
// The CI fingerprint dominates query time (~0.2 s per pull), so small batches run side by side under the gh cap.
const PULL_BATCH = 5;
// One query reads review pages, merge metadata, and a CI fingerprint for up to PULL_BATCH pulls.
// checkType:ALL lists every run including re-runs, so any change to the REST `filter=latest` projection changes it too.
const pullBatchQuery = 'query($ids:[ID!]!){nodes(ids:$ids){... on PullRequest{id reviewDecision mergeable mergeStateStatus reviews(first:100){nodes{id state submittedAt updatedAt author{login} commit{oid}}pageInfo{hasNextPage endCursor}} commits(last:1){nodes{commit{oid checkSuites(first:30){pageInfo{hasNextPage} nodes{app{databaseId slug} checkRuns(first:50,filterBy:{checkType:ALL}){pageInfo{hasNextPage} nodes{databaseId name status conclusion startedAt completedAt detailsUrl}}}} status{contexts{id context state createdAt targetUrl}}}}}}}}';
const pullBatchSchema = z.object({ nodes: z.array(z.object({
  id: z.string(), reviewDecision: z.string().nullable(), mergeable: z.string(), mergeStateStatus: z.string(), reviews: reviewPageSchema,
  commits: z.object({ nodes: z.array(z.object({ commit: z.object({
    oid: z.string(),
    checkSuites: z.object({ pageInfo: z.object({ hasNextPage: z.boolean() }), nodes: z.array(z.object({ checkRuns: z.object({ pageInfo: z.object({ hasNextPage: z.boolean() }) }).passthrough() }).passthrough()) }).nullable(),
    status: z.object({ contexts: z.array(z.unknown()) }).nullable(),
  }) })) }),
})) });
/**
 * Fingerprint of every check run (all fields the REST projection keeps, plus the suite app) and the latest status per
 * context on `headSha`. Check runs only gain runs or field changes and statuses are immutable, so an equal fingerprint
 * means the REST check-run/status reads would return the same projection. Null when truncated or naming another commit.
 */
function ciFingerprint(node: z.infer<typeof pullBatchSchema>['nodes'][number], headSha: string): string | null {
  const commit = node.commits.nodes[0]?.commit;
  if (!commit || commit.oid !== headSha || !commit.checkSuites) return null;
  if (commit.checkSuites.pageInfo.hasNextPage || commit.checkSuites.nodes.some(suite => suite.checkRuns.pageInfo.hasNextPage)) return null;
  if (commit.status && commit.status.contexts.length >= 100) return null;
  return sourceVersion({ suites: commit.checkSuites.nodes, status: commit.status });
}
const CI_CACHE_LIMIT = 2000;
const supportedProjectFields: Record<string, true> = { ProjectV2ItemFieldSingleSelectValue: true, ProjectV2ItemFieldTextValue: true, ProjectV2ItemFieldNumberValue: true, ProjectV2ItemFieldDateValue: true, ProjectV2ItemFieldIterationValue: true };
function issueItem(repository: string, raw: unknown): WorkItem {
  const issue = issueSchema.parse(raw);
  return { id: issue.html_url.toLowerCase().replace('/pull/', '/issues/'), nodeId: issue.node_id, kind: issue.pull_request ? 'pull' : 'issue', repository, number: issue.number, url: issue.html_url, title: issue.title, state: issue.state, updatedAt: issue.updated_at, labels: issue.labels.map(label => typeof label === 'string' ? label : label.name).sort(), assignees: issue.assignees.map(assignee => assignee.login).sort(), milestone: issue.milestone?.number ?? null, projectIds: [], projectItems: [], pull: null };
}
export function canonicalItemId(id: string): string { return id.startsWith('https://github.com/') ? id.toLowerCase().replace('/pull/', '/issues/') : id; }
export function parseIssueId(id: string): { repository: string; number: number } {
  const match = /^https:\/\/github\.com\/([^/]+\/[^/]+)\/(?:issues|pull)\/([1-9][0-9]*)$/.exec(id);
  if (!match) throw new Error('A repository-qualified GitHub issue URL is required');
  return { repository: repositorySchema.parse(match[1]), number: Number(match[2]) };
}
/** The complete source dependency set, including Project-qualified exceptions. */
export function mappingSources(mapping: ProjectMapping): string[] {
  const sources = new Set<string>();
  for (const scope of mapping.scopes) sources.add(scope.kind === 'repository' ? `repository:${scope.repository}` : `project:${scope.projectId}`);
  for (const id of mapping.include) {
    if (id.startsWith('https://')) sources.add(`item:${canonicalItemId(id)}`);
    else if (id.startsWith('github-project:')) sources.add(`project:${id.split(':')[1]}`);
  }
  for (const id of [...mapping.exclude, ...mapping.shared]) {
    if (id.startsWith('github-project:')) sources.add(`project:${id.split(':')[1]}`);
  }
  return [...sources];
}
export function createGitHubService(transport: GitHubTransport = createGhTransport()) {
  /**
   * Reads every page in order. After a full first page, `readAhead` later pages are requested together; the result
   * still ends at the first short page, exactly as a sequential walk would, and continues if the window was all full.
   */
  async function pages(endpoint: string, readAhead = 1): Promise<unknown[]> {
    const result: unknown[] = [];
    const read = async (page: number) => z.array(z.unknown()).parse(await transport.request(`${endpoint}${endpoint.includes('?') ? '&' : '?'}per_page=100&page=${page}`));
    for (let page = 1; ;) {
      const window = page === 1 ? 1 : readAhead;
      const batches = await Promise.all(Array.from({ length: window }, (_, offset) => read(page + offset)));
      for (const rows of batches) {
        result.push(...rows);
        if (rows.length < 100) return result;
      }
      page += window;
    }
  }
  async function graphql(query: string, variables: Record<string, unknown>): Promise<unknown> {
    const result = z.object({ data: z.unknown().optional(), errors: z.array(z.unknown()).optional() }).parse(await transport.request('graphql', 'POST', { query, variables }));
    if (result.errors?.length || result.data === undefined) throw new Error(`GitHub GraphQL coverage unavailable: ${JSON.stringify(result.errors)}`);
    return result.data;
  }
  async function reviewsAfter(nodeId: string, cursor: string | null): Promise<unknown[]> {
    const reviews: unknown[] = [];
    do {
      const data = z.object({ node: z.object({ reviews: reviewPageSchema }) }).parse(await graphql('query($id:ID!,$cursor:String){node(id:$id){... on PullRequest{reviews(first:100,after:$cursor){nodes{id state submittedAt updatedAt author{login} commit{oid}}pageInfo{hasNextPage endCursor}}}}}', { id: nodeId, cursor }));
      reviews.push(...data.node.reviews.nodes); cursor = nextCursor(data.node.reviews.pageInfo);
    } while (cursor !== null);
    return reviews;
  }
  // `${repository}@${headSha}` -> REST check runs and statuses, with the fingerprint observed before they were read.
  // Reads complete after the fingerprint, so an unchanged fingerprint can only under-report freshness, never serve older data.
  const ciCache = new Map<string, { fingerprint: string; checks: unknown[]; statuses: unknown[] }>();
  async function ci(repository: string, headSha: string, fingerprint: string | null): Promise<{ checks: unknown[]; statuses: unknown[] }> {
    const key = `${repository}@${headSha}`;
    const cached = ciCache.get(key);
    if (fingerprint !== null && cached?.fingerprint === fingerprint) {
      ciCache.delete(key); ciCache.set(key, cached);
      return { checks: [...cached.checks], statuses: [...cached.statuses] };
    }
    const [checks, rawStatuses] = await Promise.all([
      (async () => {
        const result: unknown[] = [];
        for (let page = 1; ; page++) {
          const batch = checkSchema.parse(await transport.request(`repos/${repository}/commits/${headSha}/check-runs?filter=latest&per_page=100&page=${page}`)).check_runs;
          result.push(...batch.map(value => reportSchema.parse(value))); if (batch.length < 100) return result;
        }
      })(),
      pages(`repos/${repository}/commits/${headSha}/statuses`),
    ]);
    const byContext = new Map<string, z.infer<typeof statusSchema>>();
    for (const raw of rawStatuses) {
      const status = statusSchema.parse(raw);
      const previous = byContext.get(status.context);
      if (!previous || previous.id < status.id) byContext.set(status.context, status);
    }
    const statuses = [...byContext.values()];
    if (fingerprint !== null) {
      ciCache.delete(key); ciCache.set(key, { fingerprint, checks, statuses });
      if (ciCache.size > CI_CACHE_LIMIT) ciCache.delete(ciCache.keys().next().value!);
    }
    return { checks: [...checks], statuses: [...statuses] };
  }
  async function enrich(item: WorkItem): Promise<WorkItem> {
    if (item.kind !== 'pull' || !item.repository || !item.number) return item;
    const repository = item.repository;
    const [pull, reviews, metadata] = await Promise.all([
      transport.request(`repos/${repository}/pulls/${item.number}`).then(raw => pullSchema.parse(raw)),
      reviewsAfter(item.nodeId, null),
      graphql('query($id:ID!){node(id:$id){... on PullRequest{reviewDecision mergeable mergeStateStatus}}}', { id: item.nodeId }).then(raw => z.object({ node: z.object({ reviewDecision: z.string().nullable(), mergeable: z.string(), mergeStateStatus: z.string() }) }).parse(raw)),
    ]);
    const { checks, statuses } = await ci(repository, pull.head.sha, null);
    item.pull = { headSha: pull.head.sha, draft: pull.draft, mergedAt: pull.merged_at, reviews: sorted(reviews), checks: sorted(checks), statuses: sorted(statuses), ...metadata.node };
    return item;
  }
  async function readItem(id: string): Promise<WorkItem> {
    const { repository, number } = parseIssueId(id);
    return enrich(issueItem(repository, await transport.request(`repos/${repository}/issues/${number}`)));
  }
  /**
   * Pulls are enriched in bulk: one `pulls` list read for heads, one GraphQL query per PULL_BATCH pulls for reviews,
   * merge metadata and a CI fingerprint, then REST check-run/status reads only for heads whose fingerprint changed.
   */
  async function repositoryItems(repository: string): Promise<WorkItem[]> {
    // Large repositories span several issue pages; read ahead three at a time instead of one round trip per page.
    const items = (await pages(`repos/${repository}/issues?state=all&sort=created&direction=asc`, 3)).map(row => issueItem(repository, row));
    const pulls = items.filter(item => item.kind === 'pull');
    if (!pulls.length) return items;
    const [heads, batches] = await Promise.all([
      pages(`repos/${repository}/pulls?state=all&sort=created&direction=asc`).then(rows => new Map(rows.map(raw => { const pull = pullListSchema.parse(raw); return [pull.number, pull] as const; }))),
      Promise.all(Array.from({ length: Math.ceil(pulls.length / PULL_BATCH) }, async (_, index) => pullBatchSchema.parse(await graphql(pullBatchQuery, { ids: pulls.slice(index * PULL_BATCH, (index + 1) * PULL_BATCH).map(item => item.nodeId) })).nodes)),
    ]);
    const nodes = batches.flat();
    await Promise.all(pulls.map(async (item, index) => {
      const node = nodes[index];
      if (node?.id !== item.nodeId) throw new Error(`GitHub GraphQL pull coverage does not match ${item.url}`);
      // A pull opened after the list read is absent from it; read it individually like a single item.
      const pull = heads.get(item.number!) ?? pullSchema.parse(await transport.request(`repos/${repository}/pulls/${item.number}`));
      const reviewCursor = nextCursor(node.reviews.pageInfo);
      const [moreReviews, { checks, statuses }] = await Promise.all([reviewCursor === null ? [] : reviewsAfter(item.nodeId, reviewCursor), ci(repository, pull.head.sha, ciFingerprint(node, pull.head.sha))]);
      item.pull = { headSha: pull.head.sha, draft: pull.draft, mergedAt: pull.merged_at, reviews: sorted([...node.reviews.nodes, ...moreReviews]), checks: sorted(checks), statuses: sorted(statuses), reviewDecision: node.reviewDecision, mergeable: node.mergeable, mergeStateStatus: node.mergeStateStatus };
    }));
    return items;
  }
  const connectionSchema = z.object({ nodes: z.array(z.unknown()), pageInfo: z.object({ hasNextPage: z.boolean(), endCursor: z.string().nullable() }) });
  async function projectItems(projectId: string): Promise<WorkItem[]> {
    const result: WorkItem[] = []; let cursor: string | null = null;
    do {
      const data = z.object({ node: z.object({ items: connectionSchema }) }).parse(await graphql('query($id:ID!,$cursor:String){node(id:$id){... on ProjectV2{items(first:100,after:$cursor,includeArchived:true){nodes{id type isArchived updatedAt content{... on Issue{url} ... on PullRequest{url} ... on DraftIssue{id title updatedAt}}}pageInfo{hasNextPage endCursor}}}}}', { id: projectId, cursor }));
      // Items on a page are read concurrently; result order stays the Project order.
      result.push(...await Promise.all(data.node.items.nodes.map(async raw => {
        const entry = z.object({ id: z.string(), type: z.string(), isArchived: z.boolean(), updatedAt: z.string(), content: z.object({ url: z.string().optional(), id: z.string().optional(), title: z.string().optional(), updatedAt: z.string().optional() }).nullable() }).parse(raw);
        const [fields, item] = await Promise.all([
          (async () => {
            const fields: unknown[] = []; let fieldCursor: string | null = null;
            do {
              const fieldData = z.object({ node: z.object({ fieldValues: connectionSchema }) }).parse(await graphql('query($id:ID!,$cursor:String){node(id:$id){... on ProjectV2Item{fieldValues(first:100,after:$cursor){nodes{__typename ... on ProjectV2ItemFieldSingleSelectValue{optionId name updatedAt field{... on ProjectV2SingleSelectField{id name}}} ... on ProjectV2ItemFieldTextValue{text updatedAt field{... on ProjectV2Field{id name}}} ... on ProjectV2ItemFieldNumberValue{number updatedAt field{... on ProjectV2Field{id name}}} ... on ProjectV2ItemFieldDateValue{date updatedAt field{... on ProjectV2Field{id name}}} ... on ProjectV2ItemFieldIterationValue{iterationId title startDate duration updatedAt field{... on ProjectV2IterationField{id name}}}}pageInfo{hasNextPage endCursor}}}}}', { id: entry.id, cursor: fieldCursor }));
              fields.push(...fieldData.node.fieldValues.nodes.map(value => {
                const field = z.object({ __typename: z.string() }).passthrough().parse(value);
                return supportedProjectFields[field.__typename] ? field : { ...field, unavailable: 'Value not retrieved for this Project field type; issue metadata remains separately available' };
              }));
              fieldCursor = nextCursor(fieldData.node.fieldValues.pageInfo);
            } while (fieldCursor !== null);
            return fields;
          })(),
          entry.content?.url ? readItem(entry.content.url) : Promise.resolve<WorkItem>({ id: `github-project:${projectId}:${entry.id}`, nodeId: entry.content?.id ?? entry.id, kind: entry.type === 'DRAFT_ISSUE' ? 'draft' : 'redacted', repository: null, number: null, url: null, title: entry.content?.title ?? null, state: null, updatedAt: entry.content?.updatedAt ?? null, labels: [], assignees: [], milestone: null, projectIds: [], projectItems: [], pull: null, unavailableFields: ['labels', 'assignees', 'milestone', 'state', ...(entry.content ? [] : ['title', 'updatedAt'])] }),
        ]);
        item.projectIds.push(projectId); item.projectItems.push({ projectId, itemId: entry.id, archived: entry.isArchived, updatedAt: entry.updatedAt, fields: sorted(fields) });
        return item;
      })));
      cursor = nextCursor(data.node.items.pageInfo);
    } while (cursor !== null);
    return result;
  }
  async function readScopedItem(id: string, mappings: ProjectMapping[]): Promise<WorkItem> {
    const item = await readItem(id);
    const projects = new Set(mappings.flatMap(mapping => [
      ...mapping.scopes.flatMap(scope => scope.kind === 'project' ? [scope.projectId] : []),
      ...[...mapping.include, ...mapping.exclude, ...mapping.shared].flatMap(value => value.startsWith('github-project:') ? [value.split(':')[1]] : []),
    ]));
    const found = await Promise.all([...projects].map(async projectId => (await projectItems(projectId)).find(value => value.id === item.id)));
    for (const value of found) if (value) { item.projectIds.push(...value.projectIds); item.projectItems.push(...value.projectItems); }
    return item;
  }
  async function synchronize(mappings: ProjectMapping[]): Promise<SourceObservation[]> {
    const sources = new Set(mappings.flatMap(mappingSources));
    // Sources are independent; each keeps its own attempt/success/error record. Order follows source discovery.
    return Promise.all([...sources].map(async (source): Promise<SourceObservation> => {
      const attemptedAt = new Date().toISOString();
      try {
        const items = source.startsWith('repository:') ? await repositoryItems(source.slice(11)) : source.startsWith('project:') ? await projectItems(source.slice(8)) : [await readItem(source.slice(5))];
        return { source, attemptedAt, succeededAt: new Date().toISOString(), error: null, complete: true, version: sourceVersion([...items].sort((a, b) => a.id.localeCompare(b.id))), items };
      } catch (error) { return { source, attemptedAt, succeededAt: null, error: String(error), complete: false, version: null, items: [] }; }
    }));
  }
  async function writeIssue(change: { kind: 'create'; repository: string; fields: unknown } | { kind: 'edit'; itemId: string; fields: unknown }): Promise<WorkItem> {
    if (change.kind === 'create') return issueItem(change.repository, await transport.request(`repos/${change.repository}/issues`, 'POST', change.fields));
    const target = parseIssueId(change.itemId);
    return issueItem(target.repository, await transport.request(`repos/${target.repository}/issues/${target.number}`, 'PATCH', change.fields));
  }
  return { synchronize, readItem, readScopedItem, writeIssue };
}
function nextCursor(page: { hasNextPage: boolean; endCursor: string | null }): string | null {
  if (page.hasNextPage && !page.endCursor) throw new Error('GitHub pagination is incomplete');
  return page.hasNextPage ? page.endCursor : null;
}
function sorted(values: unknown[]): unknown[] { return values.sort((a, b) => JSON.stringify(canonical(a)).localeCompare(JSON.stringify(canonical(b)))); }
