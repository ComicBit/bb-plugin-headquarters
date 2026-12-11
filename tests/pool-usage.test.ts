import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import type { BbPluginApi } from '@get-bb/plugin-sdk';
import { humanTime, usageCard, type DashboardComposition } from '../src/dashboard.js';
import { createPoolUsage, POOL_EVENT_GAP_MS, POOL_REFRESH_MS, type PoolUsage } from '../src/pool-usage.js';

interface Window { id: string; label: string; usedPercent: number; resetsAt: string | null }
interface Account { id: string; label?: string; providerId?: string; enabled?: boolean; status?: string; observedAt?: number | null; windows?: Window[]; usage?: Record<string, unknown> | Error }
interface Pool { accounts: Account[]; routing?: Record<string, boolean>; status?: 'unreadable'; absent?: boolean }

const fiveHour = (usedPercent: number, resetsAt: string | null = '2026-10-09T18:30:00.000Z'): Window => ({ id: 'five-hour', label: 'Five-hour limit', usedPercent, resetsAt });
const weekly = (usedPercent: number): Window => ({ id: 'weekly', label: 'Weekly limit', usedPercent, resetsAt: '2026-10-14T09:00:00.000Z' });

/** A stand-in for the account-pool plugin as seen through `bb.sdk.plugins.callRpc`. */
function fakePool(pool: Pool) {
  /** The pool's methods take `{}`, `null` or a resource read. */
  const calls: Array<{ method: string; input: { resourceId?: string; refresh?: boolean } | null }> = [];
  const handlers = new Map<string, (payload: unknown) => void>();
  const bb = {
    log: { warn() {} },
    events: { on(event: string, handler: (payload: unknown) => void) { handlers.set(event, handler); } },
    sdk: { plugins: { async callRpc({ pluginId, method, input, outputSchema }: { pluginId: string; method: string; input: { resourceId?: string; refresh?: boolean } | null; outputSchema: { parse(value: unknown): unknown } }) {
      assert.equal(pluginId, 'account-pool');
      calls.push({ method, input });
      if (pool.absent) throw new Error('Plugin account-pool is not running');
      if (method === 'provider-usage.v1.listResources') return outputSchema.parse({ label: 'Account Pooler', resources: pool.accounts.map(account => ({ accountKey: null, id: account.id, providerId: account.providerId ?? 'claude-code', label: `${account.id}@example.com`, scope: { kind: 'shared' } })) });
      if (method === 'status.get') {
        if (pool.status === 'unreadable') throw new Error('Unknown method');
        return outputSchema.parse({ route: '/', enabledAccountCount: 0, inFlight: 0, accepting: true, hosts: [], parent: null, routing: pool.routing ?? { claude: true, codex: false }, accounts: pool.accounts.map(account => ({ id: account.id, label: account.label ?? account.id, enabled: account.enabled ?? true, status: account.status ?? 'ready', provider: 'claude' })) });
      }
      if (method === 'provider-usage.v1.getResource') {
        const account = pool.accounts.find(candidate => candidate.id === input?.resourceId);
        if (!account) throw new Error('Usage resource no longer exists.');
        if (account.usage instanceof Error) throw account.usage;
        return outputSchema.parse({ accountKey: null, observedAt: account.observedAt === undefined ? Date.parse('2026-10-09T17:00:00.000Z') : account.observedAt, usage: account.usage ?? { status: 'ok', plan: null, accountEmail: null, planLabel: 'Max (5x)', windows: account.windows ?? [] } });
      }
      throw new Error(`Unexpected method ${method}`);
    } } },
  } as unknown as BbPluginApi;
  return { bb, calls, emit: (event: string, payload: unknown) => handlers.get(event)?.(payload) };
}
const flush = async () => { for (let index = 0; index < 20; index++) await setImmediate(); };
/** One reading, then the source stops. */
async function readOnce(bb: BbPluginApi) {
  const controller = new AbortController();
  try { return await createPoolUsage({ bb, signal: controller.signal }).read(); } finally { controller.abort(); }
}

test('five accounts with one fully used pool to 20% used, with the exhausted account and its reset reported', async () => {
  const { bb } = fakePool({ accounts: [
    { id: 'a', label: 'Avery', windows: [fiveHour(0)] },
    { id: 'b', label: 'Blair', status: 'exhausted', windows: [fiveHour(100, '2026-10-09T18:30:00.123Z')] },
    { id: 'c', label: 'Mark', windows: [fiveHour(0)] },
    { id: 'd', label: 'Josh', windows: [fiveHour(0)] },
    { id: 'e', label: 'Rubin', windows: [fiveHour(0)] },
  ] });
  const usage = await readOnce(bb);
  const [claude] = usage!.providers;
  assert.equal(usage!.providers.length, 1);
  assert.equal(claude!.providerId, 'claude-code');
  assert.equal(claude!.routed, true);
  assert.deepEqual(claude!.windows, [{ id: 'five-hour', label: 'Five-hour limit', usedPercent: 20, accounts: 5 }]);
  assert.equal(claude!.accounts.length, 5);
  assert.equal(claude!.counted, 5);
  assert.equal(claude!.atLimit, 1);
  assert.equal(claude!.nearLimit, 0);
  assert.equal(claude!.soonestReset, '2026-10-09T18:30:00.000Z');
  assert.deepEqual(claude!.accounts.map(account => [account.label, account.state]), [['Avery', 'ok'], ['Blair', 'at-limit'], ['Mark', 'ok'], ['Josh', 'ok'], ['Rubin', 'ok']]);
});

test('each window averages over the accounts that report it, overage capped at a full account, providers kept apart', async () => {
  const { bb } = fakePool({ accounts: [
    { id: 'a', windows: [fiveHour(40), weekly(10)] },
    { id: 'b', windows: [fiveHour(130)] },
    { id: 'c', windows: [fiveHour(85), weekly(30)] },
    { id: 'x', providerId: 'codex', windows: [{ id: 'daily', label: 'Daily limit', usedPercent: 50, resetsAt: null }] },
  ] });
  const usage = await readOnce(bb);
  const claude = usage!.providers.find(provider => provider.providerId === 'claude-code')!;
  const codex = usage!.providers.find(provider => provider.providerId === 'codex')!;
  assert.deepEqual(claude.windows, [{ id: 'five-hour', label: 'Five-hour limit', usedPercent: 75, accounts: 3 }, { id: 'weekly', label: 'Weekly limit', usedPercent: 20, accounts: 2 }]);
  assert.equal(claude.atLimit, 0, 'Without an exhausted status, a ready account is not at limit');
  assert.equal(claude.nearLimit, 2);
  assert.equal(codex.routed, false);
  assert.deepEqual(codex.windows, [{ id: 'daily', label: 'Daily limit', usedPercent: 50, accounts: 1 }]);
});

test('errored and signed-out accounts are named, kept out of the average, and an unreadable account is reported readably', async () => {
  const { bb } = fakePool({ accounts: [
    { id: 'a', windows: [fiveHour(60)] },
    { id: 'b', label: 'Blair', usage: { status: 'error', plan: null, accountEmail: null, planLabel: null, message: 'Usage could not be collected for this account. Try refreshing usage.' } },
    { id: 'c', label: 'Mark', usage: { status: 'expired', plan: null, accountEmail: null, planLabel: null } },
    { id: 'd', label: 'Josh', usage: new Error('fetch failed\n    at Object.fetch (node:internal)') },
    { id: 'e', windows: [fiveHour(20)] },
  ] });
  const claude = (await readOnce(bb))!.providers[0]!;
  assert.equal(claude.accounts.length, 5);
  assert.equal(claude.counted, 2);
  assert.deepEqual(claude.windows, [{ id: 'five-hour', label: 'Five-hour limit', usedPercent: 40, accounts: 2 }]);
  assert.deepEqual(claude.accounts.filter(account => account.state === 'failed').map(account => [account.label, account.reason]), [
    ['Blair', 'Usage could not be collected for this account. Try refreshing usage.'],
    ['Mark', 'Sign-in expired'],
    ['Josh', "Couldn't read usage: fetch failed"],
  ]);
});

test('disabled accounts are neither read nor counted', async () => {
  const { bb, calls } = fakePool({ accounts: [
    { id: 'a', windows: [fiveHour(50)] },
    { id: 'b', enabled: false, status: 'disabled', windows: [fiveHour(100)] },
    { id: 'c', windows: [fiveHour(0)] },
  ] });
  const claude = (await readOnce(bb))!.providers[0]!;
  assert.deepEqual(claude.accounts.map(account => account.id), ['a', 'c']);
  assert.equal(claude.disabled, 1);
  assert.deepEqual(claude.windows, [{ id: 'five-hour', label: 'Five-hour limit', usedPercent: 25, accounts: 2 }]);
  assert.ok(!calls.some(call => call.method === 'provider-usage.v1.getResource' && call.input?.resourceId === 'b'));
});

test('an absent pool reads as null; an unreadable pool status counts every listed account with routing unknown', async () => {
  assert.equal(await readOnce(fakePool({ absent: true, accounts: [] }).bb), null);
  const claude = (await readOnce(fakePool({ status: 'unreadable', accounts: [{ id: 'a', windows: [fiveHour(100)] }, { id: 'b', windows: [fiveHour(0)] }] }).bb))!.providers[0]!;
  assert.equal(claude.routed, null);
  assert.equal(claude.counted, 2);
  assert.equal(claude.atLimit, 1, 'A full window is at limit when the pool status is unknown');
  assert.equal(claude.accounts[0]!.label, 'a@example.com');
});

test('listeners fire only when the reading changes, not when only the measurement time moves', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.parse('2026-10-09T17:30:00.000Z') });
  const account: Account = { id: 'a', windows: [fiveHour(10)] };
  const { bb } = fakePool({ accounts: [account] });
  const controller = new AbortController();
  t.after(() => controller.abort());
  const pool = createPoolUsage({ bb, signal: controller.signal });
  await pool.read();
  let changes = 0;
  pool.subscribe(() => changes++);
  account.observedAt = Date.parse('2026-10-09T17:20:00.000Z');
  account.windows = [fiveHour(10, '2026-10-09T18:30:00.400Z')];
  t.mock.timers.tick(POOL_REFRESH_MS); await flush();
  assert.equal(changes, 0);
  assert.equal((await pool.read())!.observedAt, '2026-10-09T17:20:00.000Z', 'The latest reading is still served');
  account.windows = [fiveHour(11)];
  t.mock.timers.tick(POOL_REFRESH_MS); await flush();
  assert.equal(changes, 1);
  assert.equal((await pool.read())!.providers[0]!.windows[0]!.usedPercent, 11);
});

test('a turn ending on a pooled provider pulls the next reading forward, coalesced to one per gap', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.parse('2026-10-09T17:30:00.000Z') });
  const { bb, calls, emit } = fakePool({ accounts: [{ id: 'a', windows: [fiveHour(10)] }] });
  const controller = new AbortController();
  t.after(() => controller.abort());
  const pool = createPoolUsage({ bb, signal: controller.signal });
  await pool.read();
  const lists = () => calls.filter(call => call.method === 'provider-usage.v1.listResources').length;
  emit('thread.idle', { thread: { providerId: 'claude-code' } });
  emit('thread.idle', { thread: { providerId: 'claude-code' } });
  emit('thread.idle', { thread: { providerId: 'pi' } });
  await flush();
  assert.equal(lists(), 1, 'Within the gap nothing is read yet');
  t.mock.timers.tick(POOL_EVENT_GAP_MS); await flush();
  assert.equal(lists(), 2);
  t.mock.timers.tick(POOL_EVENT_GAP_MS); await flush();
  assert.equal(lists(), 2, 'The regular cadence resumes after an event-driven reading');
});

test('a measurement taken before its window reset is re-collected once, other reads use the cache', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.parse('2026-10-09T18:29:30.000Z') });
  const { bb, calls } = fakePool({ accounts: [{ id: 'a', observedAt: Date.parse('2026-10-09T18:00:00.000Z'), windows: [fiveHour(98, '2026-10-09T18:30:00.000Z')] }, { id: 'b', observedAt: Date.parse('2026-10-09T18:00:00.000Z'), windows: [fiveHour(0, '2026-10-08T02:50:00.000Z')] }] });
  const controller = new AbortController();
  t.after(() => controller.abort());
  await createPoolUsage({ bb, signal: controller.signal }).read();
  t.mock.timers.tick(POOL_REFRESH_MS); await flush();
  t.mock.timers.tick(POOL_REFRESH_MS); await flush();
  const reads = calls.filter(call => call.method === 'provider-usage.v1.getResource').map(call => call.input);
  assert.deepEqual(reads, [
    { resourceId: 'a', refresh: false }, { resourceId: 'b', refresh: false },
    { resourceId: 'a', refresh: true }, { resourceId: 'b', refresh: false },
    { resourceId: 'a', refresh: false }, { resourceId: 'b', refresh: false },
  ]);
});

const now = '2026-10-09T17:55:00.000Z';
const freshness = { source: 'bb:provider-reported-usage', status: 'available' as const, attemptedAt: now, lastSuccessfulAt: now, reason: null };
const hostBudget = (providerId: string, usedPercent: number) => ({ hostId: 'host_build', hostName: 'Build host', providerId, planLabel: 'Max (5x)', freshness: { ...freshness, source: `host:host_build:provider:${providerId}` }, windows: [{ label: 'Five-hour limit', usedPercent, resetsAt: '2026-10-09T20:00:00.000Z', usedUsdCents: null, limitUsdCents: null, costReason: 'none' }] });
/** usageCard reads only `now`, the telemetry budget facts and the pool reading. */
function usageInput(poolUsage: PoolUsage | null, budgets = [hostBudget('claude-code', 7), hostBudget('codex', 12)]) {
  return { now, telemetry: { budgetUsage: { freshness, data: budgets }, costPolicy: 'Provider-reported only' }, poolUsage } as unknown as DashboardComposition;
}
const fiveAccounts = (): Account[] => [
  { id: 'a', label: 'Avery', windows: [fiveHour(0)] },
  { id: 'b', label: 'Blair', status: 'exhausted', windows: [fiveHour(100)] },
  { id: 'c', label: 'Mark', windows: [fiveHour(0)] },
  { id: 'd', label: 'Josh', windows: [fiveHour(0, '2026-10-08T02:50:00.000Z')] },
  { id: 'e', label: 'Rubin', windows: [fiveHour(0)] },
];


test('unavailable machine usage is omitted without hiding readable usage for the same provider elsewhere', () => {
  const input = usageInput(null);
  input.telemetry.budgetUsage.data = [
    hostBudget('codex', 42),
    { ...hostBudget('acp-cursor', 0), freshness: { ...freshness, status: 'unavailable', reason: 'Provider reports not_installed' }, windows: [] },
    { ...hostBudget('codex', 0), hostId: 'host_travel', hostName: 'Travel laptop', freshness: { ...freshness, status: 'unavailable', reason: 'fetch failed' }, windows: [] },
    { ...hostBudget('acp-cursor', 0), hostId: 'host_travel', hostName: 'Travel laptop', freshness: { ...freshness, status: 'unavailable', reason: 'Provider reports not_installed' }, windows: [] },
    { ...hostBudget('claude-code', 20), freshness: { ...freshness, status: 'partial', reason: 'Cached reading' } },
  ];
  assert.deepEqual(usageCard(input).rows.map(row => row.id), ['provider:codex', 'host_build:claude-code']);
  input.telemetry.budgetUsage.data[2] = { ...hostBudget('codex', 12), hostId: 'host_travel', hostName: 'Travel laptop' };
  assert.deepEqual(usageCard(input).rows.map(row => row.id), ['provider:codex', 'host_build:claude-code']);
});

test('shared Codex quota appears once and uses the newest complete reading, not a sum or an average', () => {
  const input = usageInput(null);
  const older = hostBudget('codex', 42);
  const newer = { ...hostBudget('codex', 46), hostId: 'host_travel', hostName: 'Travel laptop', freshness: { ...freshness, lastSuccessfulAt: '2026-10-09T17:56:00.000Z' } };
  input.telemetry.budgetUsage.data = [older, newer];
  const card = usageCard(input);
  assert.deepEqual(card.rows.map(row => [row.title, row.measurements[0]!.value]), [['Codex', '46%']]);
  input.telemetry.budgetUsage.data.reverse();
  assert.deepEqual(usageCard(input).rows, card.rows, 'Host ordering does not change the selected reading or row identity');
  input.telemetry.budgetUsage.data.unshift({ ...hostBudget('codex', 80), freshness: { ...freshness, status: 'partial', lastSuccessfulAt: '2026-10-09T17:57:00.000Z' } });
  assert.deepEqual(usageCard(input).rows, card.rows, 'A partial report does not replace complete quota data');
  input.telemetry.budgetUsage.data = [older, { ...newer, freshness: { ...newer.freshness, status: 'unavailable', reason: 'fetch failed' }, windows: [] }];
  assert.equal(usageCard(input).rows[0]!.measurements[0]!.value, '42%', 'A failed device does not hide the shared quota');
});

test('a routed pool replaces that provider\'s machine rows with one pooled row and a folded per-account breakdown', async () => {
  const card = usageCard(usageInput(await readOnce(fakePool({ accounts: fiveAccounts() }).bb)));
  const [pooled, ...rest] = card.rows;
  assert.equal(pooled!.title, 'Claude · 5 accounts');
  assert.equal(pooled!.status, '1 at limit');
  assert.equal(pooled!.detail, `First account back ${humanTime('2026-10-09T18:30:00.000Z', Date.parse(now))}`);
  assert.deepEqual(pooled!.measurements, [{ label: 'Five-hour limit', value: '20%', fraction: 0.2 }]);
  assert.deepEqual(rest.filter(row => row.parentId === 'pool:claude-code').map(row => [row.title, row.status, row.measurements[0]!.value.split(' · ')[0]]), [['Avery', null, '0%'], ['Blair', 'At limit', '100%'], ['Mark', null, '0%'], ['Josh', null, '0%'], ['Rubin', null, '0%']]);
  assert.equal(rest.find(row => row.title === 'Josh')!.measurements[0]!.value, '0%', 'A reset already passed is not shown');
  assert.deepEqual(rest.filter(row => !row.parentId).map(row => row.id), ['provider:codex'], 'Routed Claude logins are replaced while the shared Codex quota stays visible');
});

test('account quota warnings start at 80% and exhaustion colors only the limiting window', async () => {
  const card = usageCard(usageInput(await readOnce(fakePool({ accounts: [
    { id: 'below', windows: [fiveHour(79), weekly(0)] },
    { id: 'near', windows: [fiveHour(80), weekly(20)] },
    { id: 'exhausted', status: 'exhausted', windows: [fiveHour(98), weekly(0)] },
    { id: 'full', windows: [fiveHour(100), weekly(85)] },
  ] }).bb)));
  const warnings = (id: string) => card.rows.find(row => row.id === `pool:claude-code:${id}`)!.measurements.map(item => item.severity ?? null);
  assert.deepEqual(warnings('below'), ['normal', 'normal']);
  assert.deepEqual(warnings('near'), ['warning', 'normal']);
  assert.deepEqual(warnings('exhausted'), ['danger', 'normal']);
  assert.deepEqual(warnings('full'), ['danger', 'warning']);
});

test('an unrouted or unknown-routing pool keeps machine rows labelled as the machine login, and failures stay readable', async () => {
  const accounts = fiveAccounts();
  accounts[2]!.usage = { status: 'expired', plan: null, accountEmail: null, planLabel: null };
  const unknown = usageCard(usageInput(await readOnce(fakePool({ status: 'unreadable', accounts }).bb)));
  assert.deepEqual(unknown.rows.filter(row => !row.parentId).map(row => row.id), ['pool:claude-code', 'host_build:claude-code', 'provider:codex']);
  const unrouted = usageCard(usageInput(await readOnce(fakePool({ routing: { claude: false, codex: false }, accounts }).bb)));
  const pooled = unrouted.rows[0]!;
  assert.equal(pooled.tone, 'attention');
  assert.equal(pooled.detail, [`First account back ${humanTime('2026-10-09T18:30:00.000Z', Date.parse(now))}`, 'Not in the average: Mark (Sign-in expired)', "Claude threads use each machine's own login, not this pool"].join('\n'));
  assert.deepEqual(pooled.measurements, [{ label: 'Five-hour limit', value: '25%', fraction: 0.25 }]);
  assert.ok(unrouted.rows.some(row => row.title === "Build host · claude-code · this machine's login"));
});

test('nothing is read while no one watches; resume runs only a reading that came due', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.parse('2026-10-09T17:30:00.000Z') });
  const { bb, calls, emit } = fakePool({ accounts: [{ id: 'a', windows: [fiveHour(10)] }] });
  const controller = new AbortController();
  t.after(() => controller.abort());
  let watching = false;
  const pool = createPoolUsage({ bb, signal: controller.signal, active: () => watching });
  await pool.read();
  const lists = () => calls.filter(call => call.method === 'provider-usage.v1.listResources').length;
  assert.equal(lists(), 1, 'The first reading happens at creation');
  watching = true;
  pool.resume(); await flush();
  assert.equal(lists(), 1, 'Nothing is due yet');
  watching = false;
  t.mock.timers.tick(POOL_REFRESH_MS * 5); await flush();
  emit('thread.idle', { thread: { providerId: 'claude-code' } }); await flush();
  assert.equal(lists(), 1, 'Skipped while unwatched, and the cadence stops');
  watching = true;
  pool.resume(); await flush();
  assert.equal(lists(), 2);
  pool.resume(); await flush();
  assert.equal(lists(), 2, 'A second resume has nothing due');
  t.mock.timers.tick(POOL_REFRESH_MS); await flush();
  assert.equal(lists(), 3, 'The cadence resumes while watched');
});
