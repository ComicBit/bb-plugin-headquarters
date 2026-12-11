import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { gardeningCounts, seriesRanges, type DashboardCard, type DashboardRow, type DashboardSeries, type SeriesPoint, type SeriesRange, type WidgetId } from "./dashboard-contract.js";
import { RANGE_LENGTHS } from "./dashboard-series.js";
import { formatUsd, JEV_USD_PER_MILLION_INPUT_TOKENS } from "./jev-pricing.js";
import { ReferenceIcon, type ReferenceIconName } from "./reference-icons.js";
import type { ProjectOnboardingAction, ProjectOnboardingPage, ProjectOnboardingRow } from "./project-onboarding-contract.js";
import "./reference-cards.css";

export const referenceWidgets: Record<WidgetId, { title: string; column: 0 | 1 | 2; icon: ReferenceIconName }> = {
  attention: { title: "Needs your attention", column: 0, icon: "messages-square" },
  commits: { title: "Pushed commits", column: 0, icon: "git-commit-horizontal" },
  slaps: { title: "Nudges", column: 0, icon: "hand" },
  working: { title: "Working now", column: 0, icon: "activity" },
  activity: { title: "Git activity", column: 0, icon: "chart-no-axes-column" },
  milestones: { title: "Upcoming milestones", column: 0, icon: "flag" },
  boundaries: { title: "Autonomy boundaries", column: 0, icon: "shield-check" },
  machines: { title: "Machines", column: 1, icon: "server" },
  projects: { title: "Under Headquarters’ supervision", column: 1, icon: "building-2" },
  newProjects: { title: "New projects", column: 1, icon: "building-2" },
  usage: { title: "Budget & usage", column: 1, icon: "wallet" },
  costs: { title: "Jev costs", column: 1, icon: "coins" },
  scheduled: { title: "Scheduled work", column: 1, icon: "calendar-clock" },
  memory: { title: "Project memory", column: 1, icon: "notebook-tabs" },
  briefing: { title: "Assistant briefing", column: 2, icon: "sparkles" },
  pulls: { title: "Pull requests", column: 2, icon: "git-pull-request" },
  roster: { title: "Live agent roster", column: 2, icon: "users" },
  deliveries: { title: "Recent deliveries", column: 2, icon: "package-check" },
  gardening: { title: "Gardening", column: 2, icon: "sprout" },
  forwarded: { title: "Forwarded to assistant", column: 0, icon: "chart-no-axes-column" },
};

/** Operator actions a card row can take; the app runs each through its RPC, then syncs. */
export type CardAction = { kind: "attention_dismiss"; fingerprint: string } | { kind: "gardening_seen"; profile: string };
export interface ProjectOnboardingControls {
  list(): Promise<ProjectOnboardingPage>;
  act(input: ProjectOnboardingAction): Promise<ProjectOnboardingPage>;
}
interface CardProps { card: DashboardCard; open: (row: DashboardRow) => void; act?: (action: CardAction) => Promise<void>; onboarding?: ProjectOnboardingControls; pluginId: string }
interface RowActionProps { row: DashboardRow; open: CardProps["open"]; className?: string; children: ReactNode }
/** Collapsed row counts; the gardening card caps findings per gardener instead (`gardeningCollapsed`). */
const initialRows: Record<Exclude<WidgetId, "gardening" | "newProjects">, number> = { attention: 3, commits: 2, slaps: 0, working: Infinity, activity: 0, milestones: 3, boundaries: 4, machines: 4, projects: 4, usage: 3, costs: 0, scheduled: 3, memory: 3, briefing: 3, pulls: 6, roster: 4, deliveries: 2, forwarded: 0 };
/** Above this many working threads across more than one project, the card lists them under project headings. */
const WORKING_GROUP_THRESHOLD = 4;

// Route targets remain real anchors; the host owns project/thread/external navigation.
function RowAction({ row, open, className = "", children }: RowActionProps) {
  const description = [row.detail, row.status].filter(Boolean).join("\n");
  if (row.target?.kind === "route") return <a className={`ref-action ${className}`} href={row.target.path} title={description}>{children}</a>;
  if (row.target) return <button type="button" className={`ref-action ${className}`} onClick={() => open(row)} title={description}>{children}</button>;
  return <div className={className} title={description}>{children}</div>;
}

const localStamp = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });
const stamp = (iso: string) => Number.isNaN(Date.parse(iso)) ? iso : localStamp.format(Date.parse(iso));

function Provenance({ card }: { card: DashboardCard }) {
  return <details className="ref-provenance"><summary aria-label={`Sources and timestamps for ${referenceWidgets[card.id].title}`}><ReferenceIcon name="chevron-right" size={11} /></summary><div><p>{card.source}</p><p>{card.observedAt ? `Observed ${stamp(card.observedAt)}` : "No observation timestamp"}</p>{card.reviewedAt && <p>Reviewed {stamp(card.reviewedAt)}</p>}{card.message && card.state === "ready" && <p>{card.message}</p>}</div></details>;
}

function CardHeading({ card, metadata, controls }: { card: DashboardCard; metadata?: ReactNode; controls?: ReactNode }) {
  const definition = referenceWidgets[card.id];
  return <header className="ref-heading"><ReferenceIcon name={definition.icon} size={14} /><h2 id={`ref-heading-${card.id}`}>{definition.title}</h2>{metadata !== undefined && <span className="ref-heading-meta">{metadata}</span>}{controls}<Provenance card={card} /></header>;
}

function StatusBadge({ row }: { row: DashboardRow }) {
  return row.status ? <span className={`ref-status ref-tone-${row.tone}`}>{row.status}</span> : null;
}

function Metric({ measurement, label }: { measurement: DashboardRow["measurements"][number] | undefined; label?: string }) {
  return <span className="ref-meter-cell" title={measurement?.label}><span>{measurement?.value ?? "Unavailable"}</span>{measurement?.fraction !== null && measurement?.fraction !== undefined && <meter min={0} max={1} value={measurement.fraction} aria-label={label ?? measurement.label} />}</span>;
}

/** `code` spans render in monospace (memory text, crons shown as written). */
function InlineCode({ text }: { text: string }) {
  return <>{text.split(/(`[^`\n]+`)/g).map((part, index) => part.startsWith("`") && part.endsWith("`") ? <code key={index}>{part.slice(1, -1)}</code> : part)}</>;
}

const rangeText: Record<SeriesRange, { button: string; span: string; current: string }> = {
  day: { button: "Day", span: "last 14 days", current: "today" },
  week: { button: "Week", span: "last 12 weeks", current: "this week" },
  month: { button: "Month", span: "last 6 months", current: "this month" },
};
const utcMonthDay = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
const utcMonth = new Intl.DateTimeFormat("en-US", { month: "short", timeZone: "UTC" });
const utcMonthYear = new Intl.DateTimeFormat("en-US", { month: "long", year: "numeric", timeZone: "UTC" });
const utcWeekday = new Intl.DateTimeFormat("en-US", { weekday: "narrow", timeZone: "UTC" });
const utcWeekdayLong = new Intl.DateTimeFormat("en-US", { weekday: "short", month: "short", day: "numeric", timeZone: "UTC" });
const count = new Intl.NumberFormat(undefined);
const DAY_MS = 86_400_000;
const utcDate = (day: string) => new Date(`${day}T00:00:00Z`);
const outcomeKinds = ["unblocked", "closed", "pending"] as const;
const outcomeLabels = { unblocked: "Unblocked", closed: "Closed", pending: "Pending" };
const outcomeMeaning = { unblocked: "The source thread started a new turn after forwarding", closed: "The source thread finished or was archived without resuming", pending: "No new source turn or closure recorded yet" };

/** "Oct 2" when the source starts inside the range, so missing periods never read as zeros; null when it covers the whole range. */
function coverageSince(series: DashboardSeries, range: SeriesRange): string | null {
  const points = series[range];
  const { coverageStart } = series;
  const truncated = coverageStart !== null && (points.length < RANGE_LENGTHS[range] || coverageStart > points[0]!.start);
  return truncated ? utcMonthDay.format(utcDate(coverageStart)) : null;
}
function rangeSpan(series: DashboardSeries, range: SeriesRange): string {
  const since = coverageSince(series, range);
  return since ? `since ${since}` : rangeText[range].span;
}

function periodTitle(start: string, range: SeriesRange): string {
  if (range === "week") return `Week of ${utcMonthDay.format(utcDate(start))}`;
  if (range === "month") return utcMonthYear.format(utcDate(start));
  return utcWeekdayLong.format(utcDate(start));
}

/** Per card and device; Day until the operator picks another range. */
function useStoredRange(pluginId: string, id: WidgetId): [SeriesRange, (range: SeriesRange) => void] {
  const key = `${pluginId}:range:${id}`;
  const [range, setRange] = useState<SeriesRange>(() => {
    try {
      const stored = localStorage.getItem(key);
      return seriesRanges.find(value => value === stored) ?? "day";
    } catch { return "day"; }
  });
  return [range, next => {
    setRange(next);
    try { localStorage.setItem(key, next); } catch { /* The choice still applies for this view. */ }
  }];
}

function RangeSwitch({ id, range, choose }: { id: WidgetId; range: SeriesRange; choose: (range: SeriesRange) => void }) {
  return <div className="ref-range" role="group" aria-label={`${referenceWidgets[id].title} chart range`}>
    {seriesRanges.map(value => <button key={value} type="button" aria-pressed={range === value} onClick={() => choose(value)}>{rangeText[value].button}</button>)}
  </div>;
}

/**
 * Every period of the range, oldest first, ending with the current one. Periods before the source's
 * coverage have no point: they render as "No data yet", never as zero.
 */
function rangeSlots(points: SeriesPoint[], range: SeriesRange): Array<{ start: string; point: SeriesPoint | null }> {
  const length = RANGE_LENGTHS[range];
  const last = utcDate(points.at(-1)!.start);
  const byStart = new Map(points.map(point => [point.start, point]));
  return Array.from({ length }, (_unused, index) => {
    const back = length - 1 - index;
    const date = range === "month" ? new Date(Date.UTC(last.getUTCFullYear(), last.getUTCMonth() - back, 1)) : new Date(last.getTime() - back * (range === "week" ? 7 : 1) * DAY_MS);
    const start = date.toISOString().slice(0, 10);
    return { start, point: byStart.get(start) ?? null };
  });
}

function axisLabel(start: string, range: SeriesRange, fromEnd: number): string {
  if (range === "day") return utcWeekday.format(utcDate(start));
  if (range === "month") return utcMonth.format(utcDate(start));
  // Twelve week dates crowd a card column: every third week, ending on the current one.
  return fromEnd % 3 === 0 ? utcMonthDay.format(utcDate(start)) : "";
}

/** Fixed slots for the whole range; the value shows above the tallest bar and on hover or focus of any bar. */
function RangeChart({ id, series, range, value, detail, tone }: { id: WidgetId; series: DashboardSeries; range: SeriesRange; value: (point: SeriesPoint) => string; detail: (point: SeriesPoint) => string; tone: "slaps" | "git" | "forwarded" }) {
  const points = series[range];
  if (!points.length) return null;
  const slots = rangeSlots(points, range);
  let maximum = 0;
  let peak = -1;
  slots.forEach(({ point }, index) => {
    if (point && point.value > maximum) { maximum = point.value; peak = index; }
  });
  return <div className={`ref-chart ref-chart-${tone}`} role="group" aria-label={`${referenceWidgets[id].title}, ${rangeSpan(series, range)}, counted in UTC`} style={{ gridTemplateColumns: `repeat(${slots.length}, minmax(0, 1fr))` }}>
    {slots.map(({ start, point }, index) => {
      const fromEnd = slots.length - 1 - index;
      const description = `${periodTitle(start, range)}: ${point ? detail(point) : "No data yet"}`;
      const className = ["ref-chart-slot", point ? "" : "ref-chart-empty", fromEnd === 0 ? "ref-chart-current" : "", index === peak ? "ref-chart-peak" : ""].filter(Boolean).join(" ");
      return <span key={start} className={className} role="img" aria-label={description} title={description} tabIndex={point ? 0 : undefined}>
        <span className="ref-chart-track">
          {point && <span className={`ref-chart-bar${point.value > 0 ? " ref-chart-filled" : ""}`} style={{ height: maximum > 0 ? `${point.value / maximum * 100}%` : "0%" }}>
            {point.outcomes && <span className="ref-chart-stack" aria-hidden="true">{outcomeKinds.map(outcome => <span key={outcome} className={`ref-outcome-${outcome}`} style={{ height: point.value > 0 ? `${point.outcomes![outcome] / point.value * 100}%` : "0%" }} />)}</span>}
            <span className="ref-chart-value" aria-hidden="true">{value(point)}</span>
          </span>}
          {(!point || point.value === 0) && <span className="ref-chart-tick" aria-hidden="true" />}
        </span>
        {point?.outcomes && <span className="ref-chart-breakdown" aria-hidden="true"><strong>{periodTitle(start, range)}</strong>{outcomeKinds.map(outcome => <span key={outcome}>{count.format(point.outcomes![outcome])} {outcomeLabels[outcome].toLowerCase()}</span>)}</span>}
        <span className="ref-chart-label" aria-hidden="true">{axisLabel(start, range, fromEnd)}</span>
      </span>;
    })}
  </div>;
}

const relativeTime = new Intl.RelativeTimeFormat(undefined, { numeric: "auto", style: "short" });
function ago(iso: string | null | undefined): string | null {
  const time = iso ? Date.parse(iso) : NaN;
  if (Number.isNaN(time)) return null;
  const minutes = Math.round((time - Date.now()) / 60_000);
  if (Math.abs(minutes) < 60) return relativeTime.format(minutes, "minute");
  if (Math.abs(minutes) < 60 * 36) return relativeTime.format(Math.round(minutes / 60), "hour");
  return relativeTime.format(Math.round(minutes / 1440), "day");
}
const attentionIcon: Record<string, ReferenceIconName> = { Permission: "shield-check", "Needs input": "message-circle", Failed: "circle-alert", "Decision needed": "flag", Blocked: "hand", "Assistant review": "sparkles" };

function AttentionRows({ rows, open, act }: { rows: DashboardRow[]; open: CardProps["open"]; act: CardProps["act"] }) {
  return <ul className="ref-attention-list">{rows.map(row => {
    const meta = [row.context, ago(row.observedAt)].filter(Boolean).join(" · ");
    return <li key={row.id} className="ref-attention-row" data-kind={row.status ?? undefined}>
      <span className="ref-attention-mark" aria-hidden="true"><ReferenceIcon name={attentionIcon[row.status ?? ""] ?? "message-circle"} size={14} /></span>
      <span className="ref-copy">
        <span className="ref-attention-top"><span className="ref-subject">{row.title}</span>{row.status && <span className="ref-attention-kind">{row.status}</span>}</span>
        {meta && <span className="ref-attention-meta">{meta}</span>}
        {row.detail && <span className="ref-attention-summary" title={row.detail}>{row.detail}</span>}
      </span>
      {(row.target || row.dismissal && act) && <span className="ref-attention-actions">
        {row.target && <RowAction row={row} open={open} className="ref-thread-button ref-attention-open">{row.target.kind === "thread" ? "Open" : "Review"}</RowAction>}
        {row.dismissal && act && <button type="button" className="ref-reference-button" title="Hide until this thread ends differently" onClick={() => { void act({ kind: "attention_dismiss", fingerprint: row.dismissal! }); }}>Dismiss</button>}
      </span>}
    </li>;
  })}</ul>;
}

function CommitRows({ rows, open }: { rows: DashboardRow[]; open: CardProps["open"] }) {
  return <ul className="ref-commit-list">{rows.map(row => {
    const sha = /:([0-9a-f]{7,40})$/i.exec(row.id)?.[1];
    const repository = sha ? row.id.slice(0, -(sha.length + 1)) : null;
    return <li key={row.id}><RowAction row={row} open={open} className="ref-commit-row"><span className="ref-commit-sha">{sha?.slice(0, 7) ?? row.id}</span><span className="ref-commit-subject">{row.title}</span><span className="ref-commit-repository">{repository ?? row.status}</span><span className="ref-visually-hidden">{row.detail}{row.status && ` · Author: ${row.status}`}</span></RowAction></li>;
  })}</ul>;
}

function WorkingRow({ row, open, withProject }: { row: DashboardRow; open: CardProps["open"]; withProject: boolean }) {
  const detail = withProject && row.group ? [row.group, row.detail].filter(Boolean).join(" · ") : row.detail;
  return <li><RowAction row={row} open={open} className="ref-working-row"><ReferenceIcon name="loader-circle" size={14} color="#7EA7E6" className="ref-spinner" /><span className="ref-working-task">{row.title}</span>{row.status && <span className="ref-context">{row.status}</span>}</RowAction>{detail && <p className="ref-working-context">{detail}</p>}</li>;
}

function WorkingRows({ rows, open }: { rows: DashboardRow[]; open: CardProps["open"] }) {
  const groups = new Map<string, DashboardRow[]>();
  for (const row of rows) groups.set(row.group ?? "", [...groups.get(row.group ?? "") ?? [], row]);
  if (rows.length <= WORKING_GROUP_THRESHOLD || groups.size < 2) return <ul className="ref-working-list">{rows.map(row => <WorkingRow key={row.id} row={row} open={open} withProject />)}</ul>;
  return <div className="ref-working-groups">{[...groups].map(([project, members]) => <section key={project} className="ref-working-group">
    <h3 className="ref-working-project">{project || "Other"}<span>{members.length}</span></h3>
    <ul className="ref-working-list">{members.map(row => <WorkingRow key={row.id} row={row} open={open} withProject={false} />)}</ul>
  </section>)}</div>;
}

function MilestoneRows({ rows, open }: { rows: DashboardRow[]; open: CardProps["open"] }) {
  return <ul className="ref-milestone-list">{rows.map(row => <li key={row.id}><RowAction row={row} open={open} className="ref-milestone-row"><span className="ref-copy"><span className="ref-milestone-title">{row.title}</span>{row.detail && <span className="ref-milestone-detail">{row.detail}</span>}</span>{row.status && <span className={`ref-text-status ref-tone-${row.tone}`}>{row.status}</span>}</RowAction></li>)}</ul>;
}

function BoundaryRows({ rows }: { rows: DashboardRow[] }) {
  return <ul className="ref-boundary-list">{rows.map(row => <li key={row.id}><div className="ref-boundary-line"><span>{row.title}</span>{row.status && <span className={`ref-text-status ref-tone-${row.tone}`}>{row.status}</span>}</div>{row.detail && <p>{row.detail}</p>}</li>)}</ul>;
}

function MachineRows({ rows }: { rows: DashboardRow[] }) {
  return <div className="ref-machine-table"><div className="ref-machine-labels"><span>MACHINE</span><span>RAM</span><span>CPU</span><span>SPACE</span></div><ul>{rows.map(row => {
    const ram = row.measurements.find(item => item.label === "RAM available");
    const cpu = row.measurements.find(item => item.label === "CPU");
    const storage = row.measurements.find(item => item.label.startsWith("Storage · "));
    return <li key={row.id} className="ref-machine-row"><div className="ref-machine-identity">{row.detail ? <details className="ref-machine-detail"><summary title={row.status ?? undefined} aria-label={`${row.title}, ${row.status ?? "status unavailable"}. Machine details.`}>{row.title}</summary><p>{row.status}</p><p>{row.detail}</p>{ram && <p>{ram.label}: {ram.value}</p>}{storage && <p>{storage.label}: {storage.value}</p>}</details> : <span title={row.status ?? undefined}>{row.title}</span>}</div><Metric measurement={ram} label={`${row.title}: RAM available; meter shows RAM used`} /><Metric measurement={cpu} label={`${row.title}: CPU utilization`} /><Metric measurement={storage} label={`${row.title}: storage available; meter shows storage used`} /></li>;
  })}</ul></div>;
}

function ProjectRows({ rows, open }: { rows: DashboardRow[]; open: CardProps["open"] }) {
  return <ul className="ref-project-list">{rows.map(row => <li key={row.id}><RowAction row={row} open={open} className="ref-project-row"><span className="ref-copy"><span className="ref-subject">{row.title}</span>{row.detail && <span className="ref-context">{row.detail}</span>}{row.measurements.map(item => <span className="ref-project-progress" key={item.label}><span>{item.label} · {item.value}</span>{item.fraction !== null && <meter min={0} max={1} value={item.fraction} aria-label={`${row.title}: ${item.label}`} />}</span>)}</span><StatusBadge row={row} /></RowAction></li>)}</ul>;
}

function UsageAccount({ account }: { account: DashboardRow }) {
  const severity = account.detail || account.measurements.some(item => item.severity === "danger") ? "danger" : account.measurements.some(item => item.severity === "warning") ? "warning" : "normal";
  return <li className="ref-usage-account">
    <div className="ref-usage-account-head"><span>{account.title}</span>{account.status && <span className={`ref-usage-account-status ref-usage-${severity}`}>{account.status}</span>}</div>
    {account.detail && <p className="ref-context">{account.detail}</p>}
    <div className="ref-usage-account-windows">{account.measurements.map(item => {
      const [value, ...details] = item.value.split(" · ");
      return <div className={`ref-usage-account-window ref-usage-${item.severity ?? "normal"}`} key={item.label}>
        <div className="ref-usage-account-label"><span>{item.label}</span><strong>{value}</strong></div>
        {item.fraction !== null && <meter min={0} max={1} value={item.fraction} aria-label={`${account.title}: ${item.label}`} aria-valuetext={`${value} used${item.severity === "danger" ? ", at limit" : item.severity === "warning" ? ", near limit" : ""}`} />}
        {details.length > 0 && <span className="ref-usage-detail">{details.join(" · ")}</span>}
      </div>;
    })}</div>
  </li>;
}

/** Provider rows with their window meters; a pooled row's accounts (rows nested under it) fold into a compact list, closed by default. */
function UsageRows({ rows }: { rows: DashboardRow[] }) {
  return <ul className="ref-usage-list">{rows.filter(row => !row.parentId).map(row => {
    const accounts = rows.filter(account => account.parentId === row.id);
    return <li key={row.id}><div className="ref-usage-provider"><span>{row.title}</span>{row.status && <span className={`ref-text-status ref-tone-${row.tone}`}>{row.status}</span>}</div>{row.detail && <p className="ref-context">{row.detail}</p>}{row.measurements.length > 0 && <div className="ref-usage-totals">{row.measurements.map(item => {
      const [value, ...details] = item.value.split(" · ");
      return <div className="ref-usage-window" key={item.label}><span className="ref-usage-label">{item.label}</span><span className="ref-usage-value">{value}</span>{item.fraction !== null && <meter min={0} max={1} value={item.fraction} aria-label={`${row.title}: ${item.label}`} />}{details.length > 0 && <span className="ref-usage-detail">{details.join(" · ")}</span>}</div>;
    })}</div>}{accounts.length > 0 && <details className="ref-usage-accounts"><summary><ReferenceIcon name="chevron-right" size={11} />Per account</summary><ul>{accounts.map(account => <UsageAccount key={account.id} account={account} />)}</ul></details>}</li>;
  })}</ul>;
}

function ScheduledRows({ rows, open }: { rows: DashboardRow[]; open: CardProps["open"] }) {
  return <ul className="ref-schedule-list">{rows.map(row => <li key={row.id}><RowAction row={row} open={open} className="ref-schedule-row"><span className="ref-schedule-line"><span>{row.title}</span>{row.status && <span className={`ref-text-status ref-tone-${row.tone}`}>{row.status}</span>}</span>{row.detail && <span className="ref-schedule-scope"><InlineCode text={row.detail} /></span>}{row.target && <span className="ref-manage-link">{row.target.kind === "route" ? "Manage schedule" : "View scheduled work"}<ReferenceIcon name="arrow-up-right" size={13} /></span>}</RowAction></li>)}</ul>;
}

/** Long assistant prose: three lines, with More/Less when it is cut. */
function ClampedText({ text, className }: { text: string; className: string }) {
  const [open, setOpen] = useState(false);
  const [cut, setCut] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => { const node = ref.current; if (node && !open) setCut(node.scrollHeight > node.clientHeight + 1); }, [text, open]);
  return <>
    <div ref={ref} className={`${className}${open ? "" : " ref-clamped"}`}><InlineCode text={text} /></div>
    {(cut || open) && <button type="button" className="ref-more" aria-expanded={open} onClick={() => setOpen(value => !value)}>{open ? "Less" : "More"}</button>}
  </>;
}

function MemoryRows({ rows, open }: { rows: DashboardRow[]; open: CardProps["open"] }) {
  return <ul className="ref-memory-list">{rows.map(row => <li key={row.id}><span className="ref-memory-head"><RowAction row={row} open={open} className="ref-memory-title">{row.title}</RowAction>{row.status && <span className="ref-memory-tag">{row.status}</span>}</span>{row.detail && <ClampedText text={row.detail} className="ref-memory-text" />}</li>)}</ul>;
}

function BriefingRows({ rows, open }: { rows: DashboardRow[]; open: CardProps["open"] }) {
  return <div className="ref-briefing-content">{rows.map((row, index) => <article key={row.id} className="ref-briefing-entry">{index > 0 && <hr />}<span className="ref-briefing-label">{row.status ?? row.title}</span><h3>{row.title}</h3>{row.detail && <ClampedText text={row.detail} className="ref-briefing-text" />}{row.target && <RowAction row={row} open={open} className="ref-reference-button">{row.target.kind === "project" ? "Open project" : "Read full briefing"}<ReferenceIcon name="arrow-up-right" size={13} /></RowAction>}</article>)}</div>;
}

function PullRows({ rows, open }: { rows: DashboardRow[]; open: CardProps["open"] }) {
  return <ul className="ref-pull-list">{rows.map(row => {
    const divider = row.detail?.indexOf(" · ") ?? -1;
    const reference = row.detail && divider >= 0 ? row.detail.slice(0, divider) : row.detail;
    const evidence = row.detail && divider >= 0 ? row.detail.slice(divider + 3) : null;
    return <li key={row.id}><RowAction row={row} open={open} className="ref-pull-row"><ReferenceIcon name="git-pull-request" size={13} color={row.status?.toLowerCase() === "draft" ? "#969CAA" : row.status?.toLowerCase() === "open" ? "#7EBB93" : "#969CAA"} /><span className="ref-copy"><span className="ref-pull-title">{row.title}</span>{reference && <span className="ref-pull-reference">{reference}</span>}</span><StatusBadge row={row} /></RowAction>{evidence && <p className="ref-pull-evidence">{evidence}</p>}</li>;
  })}</ul>;
}

function RosterRows({ rows, open }: { rows: DashboardRow[]; open: CardProps["open"] }) {
  return <ul className="ref-roster-list">{rows.map(row => <li key={row.id} className={row.parentId ? "ref-roster-step" : undefined}><RowAction row={row} open={open} className="ref-roster-row"><span className="ref-copy"><span className="ref-roster-name">{row.title}</span>{row.detail && <span className="ref-roster-task">{row.detail}</span>}</span><StatusBadge row={row} /></RowAction></li>)}</ul>;
}

/** Rows kept in the collapsed view: the first `groups` top-level rows, each with the rows nested under it. */
function collapsedLength(rows: DashboardRow[], groups: number): number {
  let seen = 0;
  for (let index = 0; index < rows.length; index++) if (!rows[index]!.parentId && ++seen > groups) return index;
  return rows.length;
}

function DeliveryRows({ rows, open }: { rows: DashboardRow[]; open: CardProps["open"] }) {
  return <ul className="ref-delivery-list">{rows.map(row => <li key={row.id}><div className="ref-delivery-line"><span>{row.title}</span>{row.status && <span className={`ref-text-status ref-tone-${row.tone}`}>{row.status}</span>}</div>{row.detail && <p>{row.detail}</p>}{row.target && <RowAction row={row} open={open} className="ref-reference-button">View delivery<ReferenceIcon name="arrow-up-right" size={13} /></RowAction>}</li>)}</ul>;
}

/** Findings (single findings or groups) shown per gardener before the card's Show more. */
const GARDENING_FINDINGS_SHOWN = 3;
const isBatchLine = (row: DashboardRow) => row.id.startsWith(`${row.parentId}:batch:`);
/** A gardener row's count (`gardeningCounts`); null when its report could not be read. */
function gardeningCount(row: DashboardRow, label: string): number | null {
  const value = row.measurements.find(measurement => measurement.label === label)?.value;
  return value === undefined ? null : Number(value);
}
/** Collapsed view: every gardener and its batches awaiting approval, but only its first few findings; a shown group keeps its members. */
function gardeningCollapsed(rows: DashboardRow[]): DashboardRow[] {
  const gardeners = new Set(rows.filter(row => !row.parentId).map(row => row.id));
  const shown = new Map<string, number>();
  const kept = new Set<string>();
  return rows.filter(row => {
    if (!row.parentId || isBatchLine(row)) return true;
    if (!gardeners.has(row.parentId)) return kept.has(row.parentId);
    const seen = (shown.get(row.parentId) ?? 0) + 1;
    shown.set(row.parentId, seen);
    if (seen > GARDENING_FINDINGS_SHOWN) return false;
    kept.add(row.id);
    return true;
  });
}
/** The card's Show more label: findings the collapsed view leaves out, a hidden group counting its members, not itself. */
function gardeningShowMore(rows: DashboardRow[], collapsed: DashboardRow[]): string {
  const parents = new Set(rows.map(row => row.parentId));
  const visible = new Set(collapsed);
  const hidden = rows.filter(row => !visible.has(row) && !parents.has(row.id)).length;
  return `Show ${hidden} more ${hidden === 1 ? "finding" : "findings"}`;
}

/** A finding's explanation: its first line (the bot's summary, or the scan's facts) in two lines; More opens it whole, with the bot's reason. */
function FindingExplanation({ text, reviewed, subject }: { text: string; reviewed: boolean; subject: string }) {
  const [lead = "", ...rest] = text.split("\n");
  const [open, setOpen] = useState(false);
  const [cut, setCut] = useState(false);
  const ref = useRef<HTMLParagraphElement>(null);
  // Measured again on resize: a narrower column can cut a line that fit before.
  useLayoutEffect(() => {
    const node = ref.current;
    if (!node || open) return;
    const measure = () => setCut(node.scrollHeight > node.clientHeight + 1);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, [lead, open]);
  return <div className="ref-finding-why">
    <p ref={ref} className={open ? "ref-finding-lead" : "ref-finding-lead ref-finding-clamped"}>{lead}</p>
    {open && rest.map((line, index) => <p key={index} className="ref-finding-reason">{reviewed && index === 0 && <span className="ref-finding-label">Why: </span>}{line}</p>)}
    {(open || cut || rest.length > 0) && <button type="button" className="ref-finding-toggle" aria-expanded={open} aria-label={`${open ? "Less" : "More"} about ${subject}`} onClick={() => setOpen(value => !value)}>{open ? "Less" : "More"}</button>}
  </div>;
}

/** One finding: title and chip, where it is (with its own thread or project), then its explanation. */
function FindingBody({ row, open, chip }: { row: DashboardRow; open: CardProps["open"]; chip: ReactNode }) {
  return <>
    <div className="ref-finding-top"><span className="ref-finding-title">{row.title}</span>{chip}</div>
    {(row.context || row.target) && <div className="ref-finding-meta">{row.context && <span>{row.context}</span>}{row.target && <RowAction row={row} open={open} className="ref-finding-open">{row.target.kind === "thread" ? "Open thread" : "Open project"}<ReferenceIcon name="arrow-up-right" size={12} /></RowAction>}</div>}
    {row.detail && <FindingExplanation text={row.detail} reviewed={!!row.status} subject={row.title} />}
  </>;
}

/** Counted group: shared facts, then its members — each with its own words, place, link and explanation — on demand. */
function FindingGroup({ row, members, open, chip }: { row: DashboardRow; members: DashboardRow[]; open: CardProps["open"]; chip: ReactNode }) {
  const [shown, setShown] = useState(false);
  return <>
    <div className="ref-finding-top"><span className="ref-finding-title">{row.title}</span>{chip}</div>
    <div className="ref-finding-meta">{row.context && <span>{row.context}</span>}<button type="button" className="ref-finding-toggle" aria-expanded={shown} aria-label={`${shown ? "Hide" : "Show"} the ${members.length} findings in ${row.title}`} onClick={() => setShown(value => !value)}>{shown ? "Hide" : `Show ${members.length}`}<ReferenceIcon name="chevron-right" size={11} /></button></div>
    {shown && <ul className="ref-finding-members">{members.map(member => <li key={member.id} className="ref-finding"><FindingBody row={member} open={open} chip={null} /></li>)}</ul>}
  </>;
}

/**
 * Each gardener: a header (name, report age, counts), warnings, the bot's overall take, then only what waits on the
 * operator — batches to approve, and findings new or changed since he last looked, led by the bot's recommendation —
 * with Mark seen and the gardener's chat. Everything else stays in that chat. Encoding: see the composer in dashboard.ts.
 */
function GardeningRows({ rows, all, open, act }: { rows: DashboardRow[]; all: DashboardRow[]; open: CardProps["open"]; act: CardProps["act"] }) {
  return <div className="ref-gardening">{rows.filter(row => !row.parentId).map(gardener => {
    const children = rows.filter(row => row.parentId === gardener.id);
    const batches = children.filter(isBatchLine);
    const findings = children.filter(row => !isBatchLine(row));
    // A report without observedAt is an unreadable one: its detail is the error, not the bot's take.
    const overall = gardener.observedAt ? gardener.detail : null;
    const reviewed = !!overall || all.some(row => row.parentId === gardener.id && !isBatchLine(row) && row.status);
    const toApprove = gardeningCount(gardener, gardeningCounts.batches);
    const needYou = gardeningCount(gardener, gardeningCounts.attention);
    const quiet = gardeningCount(gardener, gardeningCounts.quiet);
    return <section key={gardener.id} className="ref-gardener" aria-label={gardener.title}>
      <header className="ref-gardener-head">
        <h3 className="ref-gardener-name">{gardener.title}</h3>
        {gardener.observedAt && <span className="ref-gardener-when">{ago(gardener.observedAt)}</span>}
        {needYou !== null && <span className="ref-gardener-counts">{!!toApprove && <><span className="ref-tone-attention">{count.format(toApprove)} to approve</span> · </>}<span className={needYou > 0 ? "ref-tone-attention" : undefined}>{count.format(needYou)} need you</span>{quiet !== null && ` · ${count.format(quiet)} quiet`}</span>}
        {gardener.status && <span className={`ref-text-status ref-tone-${gardener.tone}`}>{gardener.status}</span>}
      </header>
      {!gardener.observedAt && gardener.detail && <p className="ref-gardener-note">{gardener.detail}</p>}
      {gardener.context && <p className="ref-gardener-note">{gardener.context}</p>}
      {overall ? <ClampedText text={overall} className="ref-gardener-take" /> : gardener.observedAt && !reviewed && findings.length > 0 && <p className="ref-gardener-pending">Not reviewed by the bot yet — scan results only.</p>}
      {(batches.length > 0 || findings.length > 0) && <ul className="ref-gardening-list">
        {batches.map(batch => <li key={batch.id} className="ref-finding">
          <div className="ref-finding-top"><span className="ref-finding-title">{batch.title}</span>{batch.status && <span className={`ref-gardening-chip ref-tone-${batch.tone}`}>{batch.status}</span>}</div>
          {batch.context && <div className="ref-finding-meta"><span>{batch.context}</span></div>}
          <div className="ref-finding-why">{batch.detail && <p className="ref-finding-lead">{batch.detail}</p>}<p className="ref-finding-reason">Reply “approve {batch.title}” in the {gardener.title} chat to apply it.</p></div>
        </li>)}
        {findings.map(finding => {
          const chip = finding.status ? <span className={`ref-gardening-chip ref-tone-${finding.tone}`}>{finding.status}</span> : reviewed && <span className="ref-gardening-unreviewed">Not reviewed</span>;
          const members = rows.filter(row => row.parentId === finding.id);
          return <li key={finding.id} className="ref-finding">{members.length ? <FindingGroup row={finding} members={members} open={open} chip={chip} /> : <FindingBody row={finding} open={open} chip={chip} />}</li>;
        })}
      </ul>}
      {(gardener.target || !!needYou || !!toApprove) && <div className="ref-gardening-foot">
        {!!needYou && act && <button type="button" className="ref-reference-button" onClick={() => { void act({ kind: "gardening_seen", profile: gardener.id.slice("gardener:".length) }); }}>Mark seen</button>}
        {gardener.target ? <RowAction row={gardener} open={open} className="ref-reference-button">Open {gardener.title} chat<ReferenceIcon name="arrow-up-right" size={13} /></RowAction>
          : <p className="ref-gardening-hint">Approve batches and decide findings in the {gardener.title} chat.</p>}
      </div>}
    </section>;
  })}</div>;
}

const onboardingState: Record<ProjectOnboardingRow["state"], string> = {
  new: "Not onboarded", skipped: "Skipped", walking: "Onboarding", walked: "Onboarded", failed: "Needs review", "scope-needed": "GitHub scope needed",
};

function NewProjectRow({ project, revision, disabled, run, open }: {
  project: ProjectOnboardingRow; revision: number; disabled: boolean;
  run(input: ProjectOnboardingAction): Promise<boolean>; open: CardProps["open"];
}) {
  const [skipping, setSkipping] = useState(false);
  const [reason, setReason] = useState("");
  const canOnboard = project.state === "new" || project.state === "scope-needed";
  const reasonId = `ref-project-skip-${project.id}`;
  const submit = async (action: ProjectOnboardingAction["action"]) => {
    const accepted = await run({ version: 1, projectId: project.id, expectedSelectionRevision: revision, action, ...(action === "skip" ? { reason: reason.trim() } : {}) });
    if (accepted) { setSkipping(false); setReason(""); }
  };
  return <li className="ref-new-project">
    <div className="ref-new-project-head"><h3>{project.name}</h3><span className={`ref-text-status${project.state === "failed" || project.state === "scope-needed" ? " ref-tone-attention" : ""}`}>{onboardingState[project.state]}</span></div>
    {project.description && <p className="ref-new-project-description">{project.description}</p>}
    <ul className="ref-new-project-checkouts" aria-label={`Checkouts for ${project.name}`}>
      {project.checkouts.length ? project.checkouts.map(checkout => <li key={`${checkout.hostId}:${checkout.path}`}><span>{checkout.hostName ?? checkout.hostId}</span><code>{checkout.path}</code></li>) : <li>No checkouts reported</li>}
    </ul>
    <p className="ref-new-project-meta"><span>Created <time dateTime={project.createdAt}>{stamp(project.createdAt)}</time></span><span>{count.format(project.threadCount)} {project.threadCount === 1 ? "thread" : "threads"}</span><span>Git remote: {project.hasRemote === null ? "unavailable" : project.hasRemote ? "yes" : "no"}</span></p>
    {project.reason && <p className={`ref-new-project-note${project.state === "failed" ? " ref-new-project-error" : ""}`}>{project.reason}</p>}
    {project.summary && <p className="ref-new-project-description">{project.summary}</p>}
    {project.questions.length > 0 && <ul className="ref-new-project-questions" aria-label={`Questions for ${project.name}`}>{project.questions.map((question, index) => <li key={index}>{question}</li>)}</ul>}
    <div className="ref-new-project-actions">
      {canOnboard && <button type="button" className="ref-reference-button" disabled={disabled || skipping} onClick={() => { void submit("onboard"); }}>{project.state === "scope-needed" ? "Review scope" : "Onboard"}</button>}
      {project.state === "new" && <button type="button" className="ref-reference-button" disabled={disabled || skipping} onClick={() => setSkipping(true)}>Skip</button>}
      {project.state === "skipped" && <button type="button" className="ref-reference-button" disabled={disabled} onClick={() => { void submit("unskip"); }}>Unskip</button>}
      {project.onboardingThreadId && <RowAction row={{ id: project.id, title: project.name, detail: null, status: null, tone: "neutral", target: { kind: "thread", id: project.onboardingThreadId }, measurements: [] }} open={open} className="ref-reference-button">Open conversation<ReferenceIcon name="arrow-up-right" size={13} /></RowAction>}
    </div>
    {skipping && project.state === "new" && <form className="ref-new-project-skip" onSubmit={event => { event.preventDefault(); if (reason.trim()) void submit("skip"); }}>
      <label htmlFor={reasonId}>Why skip {project.name}?</label>
      <textarea id={reasonId} value={reason} onChange={event => setReason(event.target.value)} required maxLength={500} rows={2} disabled={disabled} autoFocus aria-describedby={`${reasonId}-hint`} />
      <p id={`${reasonId}-hint`} className="ref-new-project-note">Skipped projects stay out of future onboarding prompts. You can unskip them here.</p>
      <div className="ref-new-project-actions"><button type="submit" className="ref-reference-button" disabled={disabled || !reason.trim()}>Skip project</button><button type="button" className="ref-reference-button" disabled={disabled} onClick={() => setSkipping(false)}>Cancel</button></div>
    </form>}
  </li>;
}

function NewProjectsCard({ card, open, onboarding }: Pick<CardProps, "card" | "open" | "onboarding">) {
  const source = card.projectOnboarding ?? null;
  const [showSkipped, setShowSkipped] = useState(false);
  const [heldPage, setHeldPage] = useState<{ source: ProjectOnboardingPage; page: ProjectOnboardingPage } | null>(null);
  const [loadingSkipped, setLoadingSkipped] = useState(false);
  const [acting, setActing] = useState(false);
  const busy = loadingSkipped || acting;
  const [error, setError] = useState<string | null>(null);
  const pending = useRef(false);
  const latestSource = useRef(source);
  latestSource.current = source;
  const loadId = useRef(0);
  const page = heldPage && heldPage.source === source ? heldPage.page : source;
  useEffect(() => {
    const id = ++loadId.current;
    if (!showSkipped || !source || !onboarding) { setLoadingSkipped(false); return; }
    setLoadingSkipped(true);
    setError(null);
    void onboarding.list().then(result => {
      if (id !== loadId.current || latestSource.current !== source) return;
      if (result.botKey !== source.botKey || result.selectionRevision !== source.selectionRevision) throw new Error("The selected assistant changed. Refresh before managing projects.");
      setHeldPage({ source, page: result });
    }).catch(cause => {
      if (id === loadId.current) setError(cause instanceof Error ? cause.message : String(cause));
    }).finally(() => { if (id === loadId.current) setLoadingSkipped(false); });
    return () => { ++loadId.current; };
  }, [source, showSkipped, onboarding]);
  const run = async (input: ProjectOnboardingAction): Promise<boolean> => {
    if (!source || !onboarding || pending.current || busy) return false;
    pending.current = true;
    setActing(true);
    setError(null);
    try {
      const result = await onboarding.act(input);
      if (result.botKey !== source.botKey || result.selectionRevision !== source.selectionRevision || latestSource.current?.botKey !== source.botKey || latestSource.current.selectionRevision !== source.selectionRevision) throw new Error("The selected assistant changed. Refresh before managing projects.");
      setHeldPage({ source: latestSource.current, page: result });
      // Action results omit skipped rows by default; reload them only while the operator is managing skips.
      if (showSkipped) {
        const all = await onboarding.list();
        if (latestSource.current?.botKey === all.botKey && latestSource.current.selectionRevision === all.selectionRevision) setHeldPage({ source: latestSource.current, page: all });
      }
      return true;
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
      return false;
    } finally { pending.current = false; setActing(false); }
  };
  const projects = page?.projects.filter(project => project.state !== "walked" && (showSkipped || project.state !== "skipped")) ?? [];
  return <section className={`ref-card ref-card-newProjects ref-state-${source ? projects.length ? "ready" : "empty" : "unavailable"}`} data-widget="newProjects" aria-labelledby="ref-heading-newProjects" aria-busy={busy}>
    <CardHeading card={card} metadata={source ? `${projects.length} ${projects.length === 1 ? "project" : "projects"}` : undefined} />
    {!source && <StateMessage card={card} />}
    {source && <>
      {projects.length ? <ul className="ref-new-project-list">{projects.map(project => <NewProjectRow key={`${page!.botKey}:${page!.selectionRevision}:${project.id}`} project={project} revision={page!.selectionRevision} disabled={busy || !onboarding} run={run} open={open} />)}</ul> : <p className="ref-state-message">{showSkipped ? "No new or skipped projects." : "No projects waiting for onboarding."}</p>}
      <div className="ref-new-project-manage"><button type="button" className="ref-reference-button" disabled={busy || !onboarding} aria-expanded={showSkipped} onClick={() => setShowSkipped(value => !value)}>{showSkipped ? "Hide skipped" : "Show skipped"}</button>{busy && <span role="status" className="ref-new-project-note">Updating projects…</span>}</div>
    </>}
    {error && <p role="alert" className="ref-new-project-error">{error}</p>}
  </section>;
}

const countValue = (point: SeriesPoint) => count.format(point.value);
const costValue = (point: SeriesPoint) => formatUsd(point.value);
const costDetail = (point: SeriesPoint) => `${formatUsd(point.value)} · ${count.format(point.usage?.requests ?? 0)} ${point.usage?.requests === 1 ? "check" : "checks"}`;
const forwardedDetail = (point: SeriesPoint) => `${count.format(point.value)} forwarded stops · ${outcomeKinds.map(outcome => `${count.format(point.outcomes?.[outcome] ?? 0)} ${outcomeLabels[outcome].toLowerCase()}`).join(" · ")}`;
const utcNote: Record<SeriesRange, string> = { day: "Counted in UTC days", week: "Counted in UTC weeks starting Monday", month: "Counted in UTC calendar months" };

/** Messages may carry a secondary setup instruction after a newline. */
function StateMessage({ card }: { card: DashboardCard }) {
  const [title, ...rest] = (card.message ?? (card.state === "unavailable" ? "Source unavailable." : "Nothing here yet.")).split("\n");
  return <div className="ref-state-message" role={card.state === "unavailable" ? "status" : undefined}><p>{title}</p>{rest.length > 0 && <p className="ref-state-detail">{rest.join(" ")}</p>}</div>;
}

export function ReferenceCard({ card, open, act, onboarding, pluginId }: CardProps) {
  const [expanded, setExpanded] = useState(false);
  const [range, chooseRange] = useStoredRange(pluginId, card.id);
  if (card.id === "newProjects") return <NewProjectsCard card={card} open={open} onboarding={onboarding} />;
  const collapsed = card.id === "gardening" ? gardeningCollapsed(card.rows) : card.rows.slice(0, collapsedLength(card.rows, initialRows[card.id]));
  const rows = expanded ? card.rows : collapsed;
  const hidden = card.rows.length - collapsed.length;
  const graph = card.state === "ready" ? card.series : null;
  const points = graph?.[range] ?? [];
  const total = points.reduce((sum, point) => sum + point.value, 0);
  let metadata: ReactNode;
  if (card.state !== "unavailable") {
    switch (card.id) {
      case "attention": metadata = <span className="ref-attention-count">{card.rows.length} {card.rows.length === 1 ? "item" : "items"}</span>; break;
      case "working": case "roster": metadata = `${card.rows.length} ${card.rows.length === 1 ? "thread" : "threads"}`; break;
      case "activity": case "slaps": case "costs": metadata = graph ? rangeSpan(graph, range) : undefined; break;
      case "boundaries": metadata = "Your standing rules"; break;
      case "forwarded": metadata = undefined; break;
      case "machines": metadata = `${card.rows.filter(row => row.status === "connected").length} connected`; break;
      case "projects": metadata = `${card.rows.length} projects`; break;
      case "usage": metadata = "Provider windows"; break;
      case "memory": metadata = "Project memory"; break;
      case "briefing": metadata = card.reviewedAt ? "Last reviewed" : undefined; break;
      case "gardening": {
        const needs = card.rows.filter(row => !row.parentId).reduce((sum, row) => sum + (gardeningCount(row, gardeningCounts.batches) ?? 0) + (gardeningCount(row, gardeningCounts.attention) ?? 0), 0);
        metadata = <span className={needs ? "ref-attention-count" : undefined}>{count.format(needs)} need you</span>;
        break;
      }
      default: metadata = card.rows.length ? `${card.rows.length} ${card.id === "commits" ? "commits" : "items"}` : undefined;
    }
  }
  let content: ReactNode;
  switch (card.id) {
    case "attention": content = <AttentionRows rows={rows} open={open} act={act} />; break;
    case "commits": content = <CommitRows rows={rows} open={open} />; break;
    case "slaps": {
      const since = graph && coverageSince(graph, range);
      const sum = count.format(total);
      content = graph && <><div className="ref-slap-summary" title={utcNote[range]}><div className="ref-slap-today"><strong>{points.length ? count.format(points.at(-1)!.value) : "—"}</strong><span>{rangeText[range].current}</span></div><span className="ref-slap-total">{points.length ? since ? `${sum} since ${since}` : `${sum} in the ${rangeText[range].span}` : "No counts yet"}</span></div><RangeChart id={card.id} series={graph} range={range} value={countValue} detail={countValue} tone="slaps" />{expanded && card.rows.length > 0 && <WorkingRows rows={card.rows} open={open} />}</>;
      break;
    }
    case "forwarded": {
      const outcomes = { unblocked: 0, closed: 0, pending: 0 };
      for (const point of points) for (const outcome of outcomeKinds) outcomes[outcome] += point.outcomes?.[outcome] ?? 0;
      content = graph && <>
        <div className="ref-activity-summary" title={utcNote[range]}><strong>{count.format(total)}</strong><span>{total === 1 ? "forwarded stop" : "forwarded stops"} · {rangeSpan(graph, range)}</span></div>
        <RangeChart id={card.id} series={graph} range={range} value={countValue} detail={forwardedDetail} tone="forwarded" />
        <ul className="ref-outcome-legend" aria-label="Forwarded stop outcomes">{outcomeKinds.map(outcome => <li key={outcome} title={outcomeMeaning[outcome]} aria-label={`${outcomeLabels[outcome]}: ${count.format(outcomes[outcome])}. ${outcomeMeaning[outcome]}`}><span className={`ref-outcome-key ref-outcome-${outcome}`} aria-hidden="true" /><span>{outcomeLabels[outcome]}</span><strong>{count.format(outcomes[outcome])}</strong></li>)}</ul>
        <p className="ref-forwarded-note">Unblocked: a new source turn. Closed: finished or archived without resuming.</p>
        {card.message && <p className="ref-forwarded-note">{card.message}</p>}
      </>;
      break;
    }
    case "working": content = <WorkingRows rows={rows} open={open} />; break;
    case "activity": content = graph && <><div className="ref-activity-summary" title={utcNote[range]}><strong>{count.format(total)}</strong><span>{total === 1 ? "commit" : "commits"}</span></div><RangeChart id={card.id} series={graph} range={range} value={countValue} detail={countValue} tone="git" /></>; break;
    case "costs": {
      const requests = points.reduce((sum, point) => sum + (point.usage?.requests ?? 0), 0);
      const errors = points.reduce((sum, point) => sum + (point.usage?.errors ?? 0), 0);
      const tokens = points.reduce((sum, point) => sum + (point.usage?.inputTokens ?? 0), 0);
      content = graph && <>
        {card.rows.map(row => <div key={row.id} className="ref-cost-warning" role="status"><div className="ref-delivery-line"><span>{row.title}</span>{row.status && <span className={`ref-text-status ref-tone-${row.tone}`}>{row.status}</span>}</div>{row.detail && <p>{row.detail}</p>}{row.target && <RowAction row={row} open={open} className="ref-reference-button">Add credits<ReferenceIcon name="arrow-up-right" size={13} /></RowAction>}</div>)}
        <div className="ref-activity-summary ref-cost-summary"><strong>{formatUsd(total)}</strong><span>{count.format(requests)} {requests === 1 ? "check" : "checks"} · {count.format(tokens)} input tokens{errors > 0 && ` · ${count.format(errors)} failed`}</span></div>
        <RangeChart id={card.id} series={graph} range={range} value={costValue} detail={costDetail} tone="git" />
        <p className="ref-cost-note">Estimated from tokens at ${JEV_USD_PER_MILLION_INPUT_TOKENS} per million input tokens. TypeSafe has no billing API.</p>
      </>;
      break;
    }
    case "milestones": content = <MilestoneRows rows={rows} open={open} />; break;
    case "boundaries": content = <BoundaryRows rows={rows} />; break;
    case "machines": content = <MachineRows rows={rows} />; break;
    case "projects": content = <ProjectRows rows={rows} open={open} />; break;
    case "usage": content = <UsageRows rows={rows} />; break;
    case "scheduled": content = <ScheduledRows rows={rows} open={open} />; break;
    case "memory": content = <MemoryRows rows={rows} open={open} />; break;
    case "briefing": content = <BriefingRows rows={rows} open={open} />; break;
    case "pulls": content = <PullRows rows={rows} open={open} />; break;
    case "roster": content = <RosterRows rows={rows} open={open} />; break;
    case "deliveries": content = <DeliveryRows rows={rows} open={open} />; break;
    case "gardening": content = <GardeningRows rows={rows} all={card.rows} open={open} act={act} />; break;
  }
  const extra = hidden > 0;
  return <section className={`ref-card ref-card-${card.id} ref-state-${card.state}${expanded ? " ref-expanded" : ""}`} data-widget={card.id} aria-labelledby={`ref-heading-${card.id}`}>
    <CardHeading card={card} metadata={metadata} controls={graph && <RangeSwitch id={card.id} range={range} choose={chooseRange} />} />
    {card.state !== "ready" && <StateMessage card={card} />}
    {content}
    {extra && <button type="button" className={`ref-expand ref-expand-${card.id}`} aria-expanded={expanded} onClick={() => setExpanded(value => !value)}><span>{expanded ? "Show less" : card.id === "roster" ? `+${hidden} more threads` : card.id === "slaps" ? `Show latest ${card.rows.length} ${card.rows.length === 1 ? "nudge" : "nudges"}` : card.id === "gardening" ? gardeningShowMore(card.rows, collapsed) : `Show all ${card.rows.filter(row => !row.parentId).length}`}</span><span>{card.id === "roster" ? expanded ? "Collapse roster" : "View roster" : <ReferenceIcon name="chevron-right" size={13} />}</span></button>}
  </section>;
}
