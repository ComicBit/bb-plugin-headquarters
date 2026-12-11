/** Timers the schedule runs on; tests substitute a manual clock. */
export interface ScheduleClock {
  now(): number;
  setTimeout(run: () => void, delayMs: number): unknown;
  clearTimeout(handle: unknown): void;
}
export interface SourceOptions {
  /** Reads the source and hands its facts on. A failure is reported and retried on the next request or tick. */
  run(): Promise<void>;
  /** Re-read period; null for a source that changes only through events. */
  everyMs: number | null;
  /** Keeps refreshing with no dashboard open, because recovery or continuation depends on it. */
  always?: boolean;
}
export interface ScheduledSource {
  /**
   * Re-read within `delayMs`: the earliest pending deadline wins, so a stream of requests runs at most once per delay.
   * While no dashboard is open, a source that is not `always` only remembers that it is due.
   */
  request(delayMs?: number): void;
  /** Re-reads now, whatever the activity, and resolves once a read started after this call has finished. */
  refresh(): Promise<void>;
}
export interface SourceSchedule {
  source(name: string, options: SourceOptions): ScheduledSource;
  /** A dashboard synced: sources run while one has synced within the idle window, and paused sources that are due run now. */
  touch(): void;
  active(): boolean;
  /** Resolves once no read is running. */
  drain(): Promise<void>;
}

const systemClock: ScheduleClock = {
  now: () => Date.now(),
  setTimeout(run, delayMs) { const timer = setTimeout(run, delayMs); timer.unref?.(); return timer; },
  clearTimeout: handle => clearTimeout(handle as NodeJS.Timeout),
};
// A read this slow is reported, so a card that stays stale can be traced to its source.
const SLOW_READ_MS = 10_000;

/**
 * Each source refreshes on its own trigger or cadence, one read at a time, and never waits on another.
 * Timed and event-driven reads of dashboard-only sources pause once no dashboard has synced for `idleAfterMs`
 * and resume on the next sync.
 */
export function createSourceSchedule(options: { signal: AbortSignal; idleAfterMs: number; onError(name: string, cause: unknown): void; onSlow?(name: string, elapsedMs: number): void; clock?: ScheduleClock }): SourceSchedule {
  const clock = options.clock ?? systemClock;
  const { signal } = options;
  let touchedAt = -Infinity;
  const active = () => clock.now() - touchedAt < options.idleAfterMs;
  const resumers = new Set<() => void>();
  const running = new Set<Promise<void>>();
  return {
    active,
    touch() {
      if (signal.aborted) return;
      touchedAt = clock.now();
      for (const resume of resumers) resume();
    },
    async drain() { while (running.size) await Promise.allSettled([...running]); },
    source(name, { run, everyMs, always = false }) {
      let timer: unknown = null;
      let dueAt = Infinity;
      let current: Promise<void> | null = null;
      let againInMs: number | null = null;
      // Requested (or due) while paused: runs on the next touch.
      let dirty = false;
      let lastRunAt = -Infinity;
      const live = () => always || active();
      const schedule = (delayMs: number) => {
        const at = clock.now() + delayMs;
        if (signal.aborted || at >= dueAt) return;
        if (timer !== null) clock.clearTimeout(timer);
        dueAt = at;
        timer = clock.setTimeout(fire, delayMs);
      };
      const start = () => {
        const startedAt = lastRunAt = clock.now();
        dirty = false;
        const read = (async () => {
          try { await run(); } catch (cause) { if (!signal.aborted) options.onError(name, cause); }
        })();
        current = read;
        running.add(read);
        void read.then(() => {
          running.delete(read);
          current = null;
          if (signal.aborted) return;
          const elapsed = clock.now() - startedAt;
          if (elapsed >= SLOW_READ_MS) options.onSlow?.(name, elapsed);
          const again = againInMs;
          againInMs = null;
          if (again !== null) request(again);
          // Idle, the cadence stops here; the next touch schedules from this read.
          else if (everyMs !== null && live()) schedule(everyMs);
        });
      };
      function fire() {
        timer = null; dueAt = Infinity;
        if (signal.aborted) return;
        if (!live()) { dirty = true; return; }
        if (current) { againInMs = 0; return; }
        start();
      }
      function request(delayMs = 0) {
        if (signal.aborted) return;
        if (!live()) { dirty = true; return; }
        if (current) { againInMs = Math.min(againInMs ?? delayMs, delayMs); return; }
        schedule(delayMs);
      }
      resumers.add(() => {
        if (always || current || timer !== null) return;
        if (dirty) schedule(0);
        else if (everyMs !== null) schedule(Math.max(0, lastRunAt + everyMs - clock.now()));
      });
      signal.addEventListener("abort", () => { if (timer !== null) clock.clearTimeout(timer); timer = null; }, { once: true });
      return {
        request,
        async refresh() {
          signal.throwIfAborted();
          if (current) await current;
          if (!current) {
            if (timer !== null) { clock.clearTimeout(timer); timer = null; dueAt = Infinity; }
            start();
          }
          await current;
        },
      };
    },
  };
}
