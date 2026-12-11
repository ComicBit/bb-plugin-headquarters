import type { DashboardSeries, ForwardedOutcomes, SeriesPoint } from "./dashboard-contract.js";
import type { ForwardingHistory } from "./forwarded-stops.js";

/** Day = last 14 UTC days, Week = last 12 ISO (Monday) weeks, Month = last 6 calendar months; each ends with the current period. */
export const RANGE_LENGTHS = { day: 14, week: 12, month: 6 } as const;
/** The deepest daily history any range needs (six calendar months). */
export const DAILY_HISTORY_DAYS = 183;

const DAY_MS = 86_400_000;
const isoDate = (time: number) => new Date(time).toISOString().slice(0, 10);
const monthDay = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
const monthName = new Intl.DateTimeFormat("en-US", { month: "short", timeZone: "UTC" });

/**
 * Aggregates UTC daily values (keyed YYYY-MM-DD) into the three ranges ending at `now`.
 * With `coverageStart`, periods that end before the source's first covered day are omitted rather
 * than shown as zeros; the period containing it is partial.
 * Optional daily outcomes are aggregated over those exact same period boundaries.
 */
export function rangeSeries(daily: Readonly<Record<string, number>>, now: string | number, coverageStart: string | null = null, dailyOutcomes?: Readonly<Record<string, ForwardedOutcomes>>): DashboardSeries {
  const today = new Date(now);
  today.setUTCHours(0, 0, 0, 0);
  const todayMs = today.getTime();
  const sum = (from: number, to: number) => {
    let total = 0;
    const outcomes: ForwardedOutcomes | undefined = dailyOutcomes ? { unblocked: 0, closed: 0, pending: 0 } : undefined;
    for (let time = from; time <= to; time += DAY_MS) {
      const day = isoDate(time);
      total += daily[day] ?? 0;
      const breakdown = dailyOutcomes?.[day];
      if (outcomes && breakdown) {
        outcomes.unblocked += breakdown.unblocked;
        outcomes.closed += breakdown.closed;
        outcomes.pending += breakdown.pending;
      }
    }
    return { value: total, ...(outcomes ? { outcomes } : {}) };
  };
  const periods = (starts: number[], end: (start: number, index: number) => number, label: (start: number) => string): SeriesPoint[] => starts.flatMap((start, index) => {
    const last = Math.min(end(start, index), todayMs);
    if (coverageStart !== null && isoDate(last) < coverageStart) return [];
    return [{ label: label(start), ...sum(start, last), start: isoDate(start) }];
  });
  const days = Array.from({ length: RANGE_LENGTHS.day }, (_unused, index) => todayMs - (RANGE_LENGTHS.day - 1 - index) * DAY_MS);
  const monday = todayMs - ((today.getUTCDay() + 6) % 7) * DAY_MS;
  const weeks = Array.from({ length: RANGE_LENGTHS.week }, (_unused, index) => monday - (RANGE_LENGTHS.week - 1 - index) * 7 * DAY_MS);
  const months = Array.from({ length: RANGE_LENGTHS.month }, (_unused, index) => Date.UTC(today.getUTCFullYear(), today.getUTCMonth() - (RANGE_LENGTHS.month - 1 - index), 1));
  return {
    day: periods(days, start => start, start => monthDay.format(start)),
    week: periods(weeks, start => start + 6 * DAY_MS, start => monthDay.format(start)),
    month: periods(months, (_start, index) => (months[index + 1] ?? Date.UTC(today.getUTCFullYear(), today.getUTCMonth() + 1, 1)) - DAY_MS, start => monthName.format(start)),
    coverageStart,
  };
}

/** One accepted source stop per record; later outcomes change its original UTC forwarding bucket. */
export function forwardedSeries(history: ForwardingHistory, now: string | number): DashboardSeries {
  const daily: Record<string, number> = {};
  const outcomes: Record<string, ForwardedOutcomes> = {};
  const since = Date.parse(history.since);
  const until = new Date(now).getTime();
  for (const stop of history.stops) {
    const time = Date.parse(stop.forwardedAt);
    if (time < since || time > until) continue;
    const day = isoDate(time);
    daily[day] = (daily[day] ?? 0) + 1;
    const breakdown = outcomes[day] ??= { unblocked: 0, closed: 0, pending: 0 };
    breakdown[stop.outcome] += 1;
  }
  return rangeSeries(daily, now, isoDate(since), outcomes);
}
