import type { BbPluginApi } from '@get-bb/plugin-sdk';
import { z } from 'zod';

/**
 * Account Pooler usage, read through its discoverable `provider-usage.v1` protocol and summed per provider.
 * Enabled/routing facts come from the pool's `status.get` (not part of the protocol); without them every listed
 * account counts and routing is unknown.
 */
export const POOL_PLUGIN_ID = 'account-pool';
export const POOL_REFRESH_MS = 60_000;
/** Turn ends move pooled usage (the pool reads response headers); bursts coalesce into one reading per gap. */
export const POOL_EVENT_GAP_MS = 10_000;
/** An account at or above this share of any window is "near limit". */
export const NEAR_LIMIT_PERCENT = 80;
const LIST_METHOD = 'provider-usage.v1.listResources';
const GET_METHOD = 'provider-usage.v1.getResource';
const STATUS_METHOD = 'status.get';
const REMOVED = 'Usage resource no longer exists.';

const listSchema = z.object({ label: z.string().optional(), resources: z.array(z.object({ id: z.string(), providerId: z.string(), label: z.string() })) });
const windowSchema = z.object({ id: z.string(), label: z.string(), usedPercent: z.number(), resetsAt: z.string().nullable() });
const measurementSchema = z.object({
  observedAt: z.number().nullable(),
  usage: z.object({ status: z.enum(['ok', 'not_installed', 'unauthenticated', 'expired', 'error']), windows: z.array(windowSchema).optional(), message: z.string().optional() }),
});
/** Only the fields used here; the pool's status carries much more. */
const statusSchema = z.object({ routing: z.record(z.string(), z.boolean()), accounts: z.array(z.object({ id: z.string(), label: z.string().nullable().optional(), enabled: z.boolean(), status: z.string() })) });
type Measurement = z.infer<typeof measurementSchema>;
type PoolStatus = z.infer<typeof statusSchema>;

export interface PoolAccountWindow { id: string; label: string; usedPercent: number; resetsAt: string | null }
export interface PoolAccountUsage {
  id: string;
  label: string;
  state: 'ok' | 'near-limit' | 'at-limit' | 'failed';
  /** Why a failed account is excluded from the average; null otherwise. */
  reason: string | null;
  windows: PoolAccountWindow[];
}
export interface PoolWindowUsage {
  id: string;
  label: string;
  /** sum(used%) / accounts, each account capped at 100%. */
  usedPercent: number;
  /** Accounts that report this window. */
  accounts: number;
}
export interface PoolProviderUsage {
  providerId: string;
  /** Whether the pool routes this provider's threads; null when the pool's status is unreadable. */
  routed: boolean | null;
  /** Enabled accounts, failed ones included. */
  accounts: PoolAccountUsage[];
  /** Accounts behind the averages (enabled, usage readable). */
  counted: number;
  disabled: number;
  atLimit: number;
  nearLimit: number;
  /** Soonest time an at-limit account gets its capacity back. */
  soonestReset: string | null;
  windows: PoolWindowUsage[];
}
export interface PoolUsage {
  label: string;
  /** Newest successful measurement; excluded from change detection. */
  observedAt: string | null;
  providers: PoolProviderUsage[];
}
export interface PoolUsageSource {
  /** Latest reading; waits only for the first one. Null when the pool is absent, disabled or unreadable. */
  read(): Promise<PoolUsage | null>;
  /** Fires only when the reading's content changed. */
  subscribe(listener: () => void): () => void;
  /** Runs a reading that came due while no one was watching; otherwise nothing. */
  resume(): void;
}

/** Card times are shown to the minute; rounding keeps header jitter from looking like a change. */
function minute(iso: string | null): string | null {
  if (iso === null) return null;
  const time = Date.parse(iso);
  return Number.isNaN(time) ? iso : new Date(Math.round(time / 60_000) * 60_000).toISOString();
}
function readable(error: unknown): string {
  const text = (error instanceof Error ? error.message : String(error)).split('\n')[0]!.trim();
  return text.length > 160 ? `${text.slice(0, 157)}…` : text || 'Unknown error';
}
const statusReasons: Record<string, string> = { unauthenticated: 'Not signed in', expired: 'Sign-in expired', not_installed: 'Not installed' };

/** A measurement taken before a window's reset that has since passed is known to be wrong. */
function predatesReset(measurement: Measurement, now: number): string | null {
  if (measurement.observedAt === null) return null;
  for (const window of measurement.usage.windows ?? []) {
    const reset = window.resetsAt === null ? NaN : Date.parse(window.resetsAt);
    if (reset <= now && measurement.observedAt < reset) return window.resetsAt;
  }
  return null;
}

export function aggregatePool(label: string, resources: z.infer<typeof listSchema>['resources'], measurements: ReadonlyMap<string, Measurement | { failure: string }>, status: PoolStatus | null): PoolUsage {
  const statusById = new Map(status?.accounts.map(account => [account.id, account]));
  const providers = new Map<string, PoolProviderUsage>();
  let observedAt: number | null = null;
  for (const resource of resources) {
    let provider = providers.get(resource.providerId);
    if (!provider) {
      const routed = status?.routing[resource.providerId === 'claude-code' ? 'claude' : resource.providerId];
      provider = { providerId: resource.providerId, routed: routed ?? null, accounts: [], counted: 0, disabled: 0, atLimit: 0, nearLimit: 0, soonestReset: null, windows: [] };
      providers.set(resource.providerId, provider);
    }
    const known = statusById.get(resource.id);
    if (known && !known.enabled) { provider.disabled++; continue; }
    const name = known?.label || resource.label;
    const measurement = measurements.get(resource.id);
    if (!measurement) continue; // removed between list and fetch
    if ('failure' in measurement) { provider.accounts.push({ id: resource.id, label: name, state: 'failed', reason: measurement.failure, windows: [] }); continue; }
    const { usage } = measurement;
    if (usage.status !== 'ok') { provider.accounts.push({ id: resource.id, label: name, state: 'failed', reason: usage.message ?? statusReasons[usage.status] ?? usage.status, windows: [] }); continue; }
    if (measurement.observedAt !== null) observedAt = Math.max(observedAt ?? 0, measurement.observedAt);
    const windows = (usage.windows ?? []).map(window => ({ id: window.id, label: window.label, usedPercent: window.usedPercent, resetsAt: minute(window.resetsAt) }));
    const peak = Math.max(0, ...windows.map(window => window.usedPercent));
    const atLimit = known ? known.status === 'exhausted' : peak >= 100;
    provider.accounts.push({ id: resource.id, label: name, state: atLimit ? 'at-limit' : peak >= NEAR_LIMIT_PERCENT ? 'near-limit' : 'ok', reason: null, windows });
  }
  for (const provider of providers.values()) {
    const sums = new Map<string, { label: string; total: number; accounts: number }>();
    for (const account of provider.accounts) {
      if (account.state === 'failed') continue;
      provider.counted++;
      if (account.state === 'near-limit') provider.nearLimit++;
      if (account.state === 'at-limit') {
        provider.atLimit++;
        // Capacity returns when the fullest windows reset.
        const peak = Math.max(...account.windows.map(window => window.usedPercent));
        const back = account.windows.filter(window => window.usedPercent === peak && window.resetsAt !== null).map(window => window.resetsAt!).sort().at(-1);
        if (back && (provider.soonestReset === null || back < provider.soonestReset)) provider.soonestReset = back;
      }
      for (const window of account.windows) {
        const sum = sums.get(window.id) ?? { label: window.label, total: 0, accounts: 0 };
        sum.total += Math.min(100, window.usedPercent); sum.accounts++;
        sums.set(window.id, sum);
      }
    }
    provider.windows = [...sums].map(([id, sum]) => ({ id, label: sum.label, usedPercent: sum.total / sum.accounts, accounts: sum.accounts }));
  }
  return { label, observedAt: observedAt === null ? null : new Date(observedAt).toISOString(), providers: [...providers.values()].filter(provider => provider.accounts.length > 0 || provider.disabled > 0) };
}

export interface PoolUsageOptions {
  bb: BbPluginApi;
  signal: AbortSignal;
  /** Whether anyone is watching. While false, timed and event readings are skipped and remembered as due. */
  active?: () => boolean;
}

export function createPoolUsage({ bb, signal, active = () => true }: PoolUsageOptions): PoolUsageSource {
  const listeners = new Set<() => void>();
  /** Last raw measurement per account, to spot readings that predate a passed reset. */
  const previous = new Map<string, Measurement>();
  /** The reset each account was last force-refreshed for; at most one forced collection per reset. */
  const forced = new Map<string, string>();
  let current: PoolUsage | null = null;
  let currentKey = '';
  let loading: Promise<void> | null = null;
  let lastStart = -Infinity;
  let timer: NodeJS.Timeout | undefined;
  let failure: string | null = null;
  /** A timed or event reading was skipped while inactive. */
  let due = false;
  const call = <T>(method: string, input: { resourceId: string; refresh: boolean } | Record<string, never> | null, outputSchema: z.ZodType<T>) => bb.sdk.plugins.callRpc({ pluginId: POOL_PLUGIN_ID, method, input, outputSchema, signal });

  async function measure(id: string): Promise<Measurement | { failure: string } | null> {
    const now = Date.now();
    const before = previous.get(id);
    const stale = before ? predatesReset(before, now) : null;
    // refresh:false already lets the pool re-collect on its own 5-minute policy; forcing is only worth a provider
    // call when the cached reading is provably wrong (its window reset after it was taken), once per reset.
    const refresh = stale !== null && forced.get(id) !== stale;
    if (refresh) forced.set(id, stale);
    try {
      const measurement = await call(GET_METHOD, { resourceId: id, refresh }, measurementSchema);
      previous.set(id, measurement);
      return measurement;
    } catch (error) {
      signal.throwIfAborted();
      const reason = readable(error);
      return reason.includes(REMOVED) ? null : { failure: `Couldn't read usage: ${reason}` };
    }
  }
  async function load(): Promise<void> {
    lastStart = Date.now();
    let next: PoolUsage | null;
    try {
      const [list, status] = await Promise.all([call(LIST_METHOD, {}, listSchema), call(STATUS_METHOD, null, statusSchema).catch(() => null)]);
      const enabled = new Set(status?.accounts.filter(account => account.enabled).map(account => account.id));
      const wanted = list.resources.filter(resource => status === null || enabled.has(resource.id) || !status.accounts.some(account => account.id === resource.id));
      const measurements = new Map<string, Measurement | { failure: string }>();
      await Promise.all(wanted.map(async resource => { const value = await measure(resource.id); if (value) measurements.set(resource.id, value); }));
      signal.throwIfAborted();
      for (const id of previous.keys()) if (!measurements.has(id)) { previous.delete(id); forced.delete(id); }
      next = aggregatePool(list.label ?? 'Account Pooler', list.resources, measurements, status);
      failure = null;
    } catch (error) {
      signal.throwIfAborted();
      const reason = readable(error);
      if (reason !== failure) bb.log.warn(`Account Pooler usage unavailable: ${reason}`);
      failure = reason;
      next = null;
    }
    const key = next === null ? '' : JSON.stringify({ ...next, observedAt: null });
    current = next;
    if (key === currentKey) return;
    currentKey = key;
    for (const listener of listeners) listener();
  }
  function run(): Promise<void> {
    if (signal.aborted) return Promise.resolve();
    clearTimeout(timer);
    due = false;
    loading ??= load().catch(() => undefined).finally(() => {
      loading = null;
      if (!signal.aborted) timer = setTimeout(tick, POOL_REFRESH_MS);
    });
    return loading;
  }
  /** Timed and event readings; while inactive the cadence stops until `resume`. */
  function tick() {
    if (active()) void run();
    else due = true;
  }
  /** The next reading at the end of the event gap: pulled forward, never pushed back. */
  function soon() {
    const wait = lastStart + POOL_EVENT_GAP_MS - Date.now();
    if (wait <= 0) { tick(); return; }
    clearTimeout(timer);
    timer = setTimeout(tick, wait);
  }
  const first = run();
  signal.addEventListener('abort', () => { clearTimeout(timer); listeners.clear(); }, { once: true });
  bb.events.on('thread.idle', ({ thread }) => {
    if (signal.aborted || loading || !current?.providers.some(provider => provider.providerId === thread.providerId)) return;
    if (active()) soon();
    else due = true;
  });
  return {
    async read() { await first; return current; },
    subscribe(listener) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    resume() { if (due && !loading && !signal.aborted) soon(); },
  };
}
