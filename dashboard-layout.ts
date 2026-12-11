import { widgetIds, type WidgetId } from "./dashboard-contract.js";

export type ColumnIndex = 0 | 1 | 2;
export interface DashboardLayout {
  columns: [WidgetId[], WidgetId[], WidgetId[]];
  hidden: WidgetId[];
}

const isWidget = (value: unknown): value is WidgetId => typeof value === "string" && (widgetIds as readonly string[]).includes(value);

export function defaultLayout(columnOf: (id: WidgetId) => ColumnIndex): DashboardLayout {
  const columns: DashboardLayout["columns"] = [[], [], []];
  for (const id of widgetIds) columns[columnOf(id)].push(id);
  return { columns, hidden: [] };
}

/** Untrusted persisted input: keep each known card exactly once; cards added later appear in their default column. */
export function normalizeLayout(raw: unknown, columnOf: (id: WidgetId) => ColumnIndex): DashboardLayout {
  const seen = new Set<WidgetId>();
  const take = (values: unknown): WidgetId[] => (Array.isArray(values) ? values : []).filter((id): id is WidgetId => {
    if (!isWidget(id) || seen.has(id)) return false;
    seen.add(id);
    return true;
  });
  const record = raw !== null && typeof raw === "object" ? raw as { columns?: unknown; hidden?: unknown } : {};
  const storedColumns = Array.isArray(record.columns) ? record.columns : [];
  const columns: DashboardLayout["columns"] = [take(storedColumns[0]), take(storedColumns[1]), take(storedColumns[2])];
  const hidden = take(record.hidden);
  for (const id of widgetIds) if (!seen.has(id)) columns[columnOf(id)].push(id);
  return { columns, hidden };
}

function without(layout: DashboardLayout, id: WidgetId): DashboardLayout {
  return {
    columns: layout.columns.map(column => column.filter(value => value !== id)) as DashboardLayout["columns"],
    hidden: layout.hidden.filter(value => value !== id),
  };
}

/** `index` addresses the target column as currently displayed, including the moved card. */
export function moveWidget(layout: DashboardLayout, id: WidgetId, column: ColumnIndex, index: number): DashboardLayout {
  const sourceIndex = layout.columns[column].indexOf(id);
  const next = without(layout, id);
  const adjusted = sourceIndex !== -1 && sourceIndex < index ? index - 1 : index;
  const target = next.columns[column];
  target.splice(Math.max(0, Math.min(adjusted, target.length)), 0, id);
  return next;
}

export function hideWidget(layout: DashboardLayout, id: WidgetId): DashboardLayout {
  const next = without(layout, id);
  next.hidden.push(id);
  return next;
}

export function restoreWidget(layout: DashboardLayout, id: WidgetId, columnOf: (id: WidgetId) => ColumnIndex): DashboardLayout {
  const column = columnOf(id);
  return moveWidget(layout, id, column, layout.columns[column].length);
}
