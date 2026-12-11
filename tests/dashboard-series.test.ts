import assert from "node:assert/strict";
import { test } from "node:test";
import { cardSchema, seriesPointSchema, seriesRanges } from "../src/dashboard-contract.js";
import { costsCard, forwardedCard } from "../src/dashboard.js";
import { forwardedSeries, rangeSeries } from "../src/dashboard-series.js";
import type { ForwardedStop, ForwardingHistory } from "../src/forwarded-stops.js";
import { formatUsd, jevCostUsd } from "../src/jev-pricing.js";

// Wednesday, 2026-10-08, shortly after UTC midnight.
const NOW = "2026-10-08T00:30:00.000Z";

test("day range is the last 14 UTC days ending today", () => {
  const series = rangeSeries({ "2026-10-08": 2, "2026-10-07": 1, "2026-09-25": 5, "2026-09-24": 99 }, NOW);
  assert.equal(series.day.length, 14);
  assert.deepEqual(series.day[0], { label: "Sep 25", value: 5, start: "2026-09-25" });
  assert.deepEqual(series.day.at(-1), { label: "Oct 8", value: 2, start: "2026-10-08" });
  assert.equal(series.day.reduce((sum, point) => sum + point.value, 0), 8);
  assert.equal(series.coverageStart, null);
});

test("week range is 12 ISO weeks starting on Monday, current week last", () => {
  const series = rangeSeries({ "2026-10-05": 1, "2026-10-04": 10, "2026-10-08": 3, "2026-07-20": 7, "2026-07-19": 100 }, NOW);
  assert.equal(series.week.length, 12);
  assert.deepEqual(series.week.at(-1), { label: "Oct 5", value: 4, start: "2026-10-05" });
  assert.deepEqual(series.week.at(-2), { label: "Sep 28", value: 10, start: "2026-09-28" });
  assert.deepEqual(series.week[0], { label: "Jul 20", value: 7, start: "2026-07-20" });
});

test("a Sunday belongs to the week that began the previous Monday", () => {
  const series = rangeSeries({ "2026-10-11": 1 }, "2026-10-11T23:59:59.999Z");
  assert.deepEqual(series.week.at(-1), { label: "Oct 5", value: 1, start: "2026-10-05" });
});

test("month range is 6 calendar months with month boundaries in UTC", () => {
  const series = rangeSeries({ "2026-05-01": 1, "2026-04-30": 50, "2026-09-30": 2, "2026-10-01": 3, "2026-02-28": 9 }, NOW);
  assert.deepEqual(series.month.map(point => point.label), ["May", "Jun", "Jul", "Aug", "Sep", "Oct"]);
  assert.deepEqual(series.month.map(point => point.start), ["2026-05-01", "2026-06-01", "2026-07-01", "2026-08-01", "2026-09-01", "2026-10-01"]);
  assert.deepEqual(series.month.map(point => point.value), [1, 0, 0, 0, 2, 3]);
});

test("months cross the year boundary", () => {
  const series = rangeSeries({ "2025-12-31": 4 }, "2026-02-10T12:00:00Z");
  assert.deepEqual(series.month.map(point => point.start), ["2025-09-01", "2025-10-01", "2025-11-01", "2025-12-01", "2026-01-01", "2026-02-01"]);
  assert.equal(series.month[3]!.value, 4);
});

test("periods before coverageStart are omitted instead of reported as zero", () => {
  const series = rangeSeries({ "2026-10-02": 1, "2026-10-08": 2 }, NOW, "2026-10-02");
  assert.equal(series.coverageStart, "2026-10-02");
  assert.deepEqual(series.day.map(point => point.start), ["2026-10-02", "2026-10-03", "2026-10-04", "2026-10-05", "2026-10-06", "2026-10-07", "2026-10-08"]);
  // The week of Sep 28 is partially covered and kept; earlier weeks are dropped.
  assert.deepEqual(series.week.map(point => [point.start, point.value]), [["2026-09-28", 1], ["2026-10-05", 2]]);
  assert.deepEqual(series.month.map(point => [point.label, point.value]), [["Oct", 3]]);
});

test("dollar formatting keeps small Jev costs legible", () => {
  assert.equal(formatUsd(0), "$0.00");
  assert.equal(formatUsd(0.00004), "< $0.0001");
  assert.equal(formatUsd(0.0021), "$0.0021");
  assert.equal(formatUsd(0.00214), "$0.0021");
  assert.equal(formatUsd(0.15), "$0.15");
  assert.equal(formatUsd(12.345), "$12.35");
  assert.equal(formatUsd(1234.5), "$1,234.50");
  assert.equal(jevCostUsd(1_000_000), 0.042);
  assert.equal(jevCostUsd(50_000), 0.0021);
});

test("costs card prices Jev tokens per period and keeps call counts", () => {
  const card = costsCard({ since: "2026-09-01", days: {
    "2026-10-08": { requests: 3, errors: 1, inputTokens: 50_000, outputTokens: 900 },
    "2026-09-02": { requests: 1, errors: 0, inputTokens: 1_000_000, outputTokens: 0 },
  } }, NOW);
  assert.equal(cardSchema.parse(card).state, "ready");
  assert.deepEqual(card.series?.day.at(-1), { label: "Oct 8", value: 0.0021, start: "2026-10-08", usage: { requests: 3, errors: 1, inputTokens: 50_000 } });
  assert.deepEqual(card.series?.month.map(point => point.label), ["Sep", "Oct"]);
  assert.equal(card.series?.month[0]?.value, 0.042);
  assert.equal(card.series?.coverageStart, "2026-09-01");
});

test("costs card reports an empty or unreadable ledger honestly", () => {
  const empty = costsCard({ since: "2026-10-08", days: {} }, NOW);
  assert.equal(empty.state, "empty");
  assert.equal(empty.message, "No Jev checks yet");
  const unavailable = cardSchema.parse(costsCard(null, NOW));
  assert.equal(unavailable.state, "unavailable");
  assert.equal(unavailable.series, null);
});

const forwardedStop = (id: string, forwardedAt: string, changes: Partial<ForwardedStop> = {}): ForwardedStop => ({
  id, stopId: id, forwardedAt, sourceThreadId: "source", projectId: "project", kind: "blocked",
  caseGeneration: 1, outcome: "pending", outcomeAt: null, ...changes,
});

test("forwarded outcomes remain on the original UTC day, week and month", () => {
  const now = "2026-10-06T12:00:00.000Z";
  const history: ForwardingHistory = { since: "2026-09-30T12:00:00.000Z", stops: [
    forwardedStop("september", "2026-09-30T23:59:59.999Z", { outcome: "unblocked", outcomeAt: "2026-10-06T01:00:00.000Z" }),
    forwardedStop("sunday", "2026-10-04T23:59:59.999Z", { outcome: "closed", outcomeAt: "2026-10-06T02:00:00.000Z" }),
    forwardedStop("monday", "2026-10-05T00:00:00.000Z"),
  ] };
  const series = forwardedSeries(history, now);
  assert.equal(series.coverageStart, "2026-09-30");
  assert.deepEqual(series.day[0]?.outcomes, { unblocked: 1, closed: 0, pending: 0 });
  assert.deepEqual(series.day.find(point => point.start === "2026-10-04")?.outcomes, { unblocked: 0, closed: 1, pending: 0 });
  assert.deepEqual(series.day.at(-1)?.outcomes, { unblocked: 0, closed: 0, pending: 0 });
  assert.deepEqual(series.week.map(point => [point.start, point.value, point.outcomes]), [
    ["2026-09-28", 2, { unblocked: 1, closed: 1, pending: 0 }],
    ["2026-10-05", 1, { unblocked: 0, closed: 0, pending: 1 }],
  ]);
  assert.deepEqual(series.month.map(point => [point.start, point.value, point.outcomes]), [
    ["2026-09-01", 1, { unblocked: 1, closed: 0, pending: 0 }],
    ["2026-10-01", 2, { unblocked: 0, closed: 1, pending: 1 }],
  ]);
});

test("forwarded stops count source deliveries across generations and respect exact coverage", () => {
  const history: ForwardingHistory = { since: "2026-10-07T22:00:00.000Z", stops: [
    forwardedStop("before-deployment", "2026-10-07T21:59:59.999Z"),
    forwardedStop("first", "2026-10-08T00:00:00+02:00"),
    forwardedStop("changed-stop", "2026-10-07T23:59:59.999Z", { outcome: "closed", outcomeAt: "2026-10-08T00:00:00.000Z" }),
    forwardedStop("new-generation", NOW, { caseGeneration: 2, outcome: "unblocked", outcomeAt: NOW }),
    forwardedStop("another-source", NOW, { sourceThreadId: "other-source", caseGeneration: null }),
    forwardedStop("future", "2026-10-08T00:30:00.001Z"),
  ] };
  const card = cardSchema.parse(forwardedCard(history, NOW));
  assert.equal(card.state, "ready");
  assert.deepEqual(card.series?.day.map(point => [point.start, point.value, point.outcomes]), [
    ["2026-10-07", 2, { unblocked: 0, closed: 1, pending: 1 }],
    ["2026-10-08", 2, { unblocked: 1, closed: 0, pending: 1 }],
  ]);
  for (const range of seriesRanges) {
    assert.equal(card.series![range].reduce((total, point) => total + point.value, 0), 4);
    for (const point of card.series![range]) assert.equal(point.value, point.outcomes!.unblocked + point.outcomes!.closed + point.outcomes!.pending);
  }
});

test("settling an outcome changes the original bucket breakdown without changing totals", () => {
  const stop = forwardedStop("one", "2026-10-07T23:00:00.000Z");
  const before = forwardedSeries({ since: "2026-10-07T00:00:00.000Z", stops: [stop] }, NOW);
  const after = forwardedSeries({ since: "2026-10-07T00:00:00.000Z", stops: [{ ...stop, outcome: "unblocked", outcomeAt: NOW }] }, NOW);
  for (const range of seriesRanges) {
    assert.deepEqual(before[range].map(point => [point.start, point.value]), after[range].map(point => [point.start, point.value]));
    assert.equal(before[range].reduce((total, point) => total + point.outcomes!.pending, 0), 1);
    assert.equal(after[range].reduce((total, point) => total + point.outcomes!.unblocked, 0), 1);
    assert.equal(after[range].reduce((total, point) => total + point.outcomes!.pending, 0), 0);
  }
});

test("forwarding schema rejects outcome totals that disagree with counted stops", () => {
  const point = { label: "Oct 8", start: "2026-10-08", value: 1, outcomes: { unblocked: 0, closed: 0, pending: 1 } };
  assert.equal(seriesPointSchema.safeParse(point).success, true);
  assert.equal(seriesPointSchema.safeParse({ ...point, value: 2 }).success, false);
  assert.equal(seriesPointSchema.safeParse({ ...point, outcomes: { ...point.outcomes, pending: 0.5 } }).success, false);
  assert.equal(seriesPointSchema.safeParse({ ...point, outcomes: { ...point.outcomes, closed: -1 } }).success, false);
});

test("unread forwarding has no graph, while covered empty history has explicit zero outcomes", () => {
  assert.equal(forwardedCard(null, NOW).series, null);
  assert.equal(forwardedCard(undefined, NOW).state, "unavailable");
  const empty = cardSchema.parse(forwardedCard({ since: NOW, stops: [] }, NOW));
  assert.equal(empty.state, "ready");
  for (const range of seriesRanges) {
    assert.equal(empty.series![range].length, 1);
    assert.equal(empty.series![range][0]!.value, 0);
    assert.deepEqual(empty.series![range][0]!.outcomes, { unblocked: 0, closed: 0, pending: 0 });
  }
});
