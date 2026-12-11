import assert from "node:assert/strict";
import test from "node:test";
import { widgetIds, type WidgetId } from "../src/dashboard-contract.js";
import { hideWidget, moveWidget, normalizeLayout, restoreWidget, type ColumnIndex, type DashboardLayout } from "../src/dashboard-layout.js";

const columnOf = (id: WidgetId): ColumnIndex => (widgetIds.indexOf(id) % 3) as ColumnIndex;
const placed = (layout: DashboardLayout) => [...layout.columns.flat(), ...layout.hidden].sort();

test("untrusted stored layouts keep every known card exactly once", () => {
  const [first, second] = widgetIds;
  const layout = normalizeLayout({ columns: [[first, "removed-card", first], [second], "corrupt"], hidden: [second, 7] }, columnOf);
  assert.deepEqual(placed(layout), [...widgetIds].sort());
  assert.deepEqual(layout.columns[0].slice(0, 1), [first]);
  assert.equal(layout.hidden.includes(second!), false);
});

test("moving down within a column lands at the indicated drop position", () => {
  const layout: DashboardLayout = { columns: [["attention", "commits", "slaps"], [], []], hidden: [] };
  // Drop marker after "commits" (index 2 in the displayed column, which still contains "attention").
  assert.deepEqual(moveWidget(layout, "attention", 0, 2).columns[0], ["commits", "attention", "slaps"]);
  assert.deepEqual(moveWidget(layout, "slaps", 0, 0).columns[0], ["slaps", "attention", "commits"]);
});

test("hidden cards leave the grid and Add returns them to the end of their home column", () => {
  const layout = normalizeLayout(null, columnOf);
  const id = layout.columns[1][0]!;
  const hidden = hideWidget(layout, id);
  assert.equal(hidden.columns.flat().includes(id), false);
  assert.deepEqual(hidden.hidden, [id]);
  const restored = restoreWidget(hidden, id, columnOf);
  assert.deepEqual(restored.hidden, []);
  assert.equal(restored.columns[columnOf(id)].at(-1), id);
  assert.deepEqual(placed(restored), [...widgetIds].sort());
});

test("moving a hidden card onto the grid removes it from the hidden list", () => {
  const layout = hideWidget(normalizeLayout(null, columnOf), "memory");
  const moved = moveWidget(layout, "memory", 2, 0);
  assert.equal(moved.columns[2][0], "memory");
  assert.deepEqual(moved.hidden, []);
});

test("adding forwarding preserves every persisted placement and hidden choice", () => {
  const existing = widgetIds.filter(id => id !== "forwarded");
  const hidden: WidgetId[] = ["slaps", "memory"];
  const visible = existing.filter(id => !hidden.includes(id));
  const columns: DashboardLayout["columns"] = [visible.slice(0, 4), visible.slice(4, 9), visible.slice(9)];
  const layout = normalizeLayout({ columns, hidden }, columnOf);
  assert.deepEqual(layout.hidden, hidden);
  for (const column of [0, 1, 2] as const) {
    assert.deepEqual(layout.columns[column], [...columns[column], ...(column === columnOf("forwarded") ? ["forwarded"] : [])]);
  }
  assert.deepEqual(placed(layout), [...widgetIds].sort());
});
