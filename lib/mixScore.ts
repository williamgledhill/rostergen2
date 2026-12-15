import { SLOT_MINUTES } from "@/lib/taskSegments";
import { isFloorTemplate, type TaskTemplate } from "@/lib/taskTemplates";

type ScoredTask = { col: number; type: string; startRow: number; span: number };

/** A stint back on the same position within this long counts as a repeat. */
const REPEAT_WITHIN_ROWS = 60 / SLOT_MINUTES;

/**
 * How well a roster is mixed, from 0 to 100 (higher is better).
 *
 * Only floor time counts (Front Desk, Gallery and the like). Tours, breaks,
 * lunch, admin and Survey are left out, so nobody is marked down for having
 * less floor time because of them. It's the average of:
 *
 * - **Cover:** how much of the time a task with "Aim for this many on it at
 *   once" has that many, or as many as are on the floor when fewer are.
 * - **Fair share:** how close each person's split of their floor time is to
 *   the day's split, so everyone gets a similar mix whatever their hours.
 * - **Variety:** how many stints aren't the same position again within the
 *   hour. When only two positions are running, going back and forth is fine.
 *
 * Returns null when there's no floor time to score.
 */
export function mixScorePercent(tasks: ScoredTask[], templates: TaskTemplate[]): number | null {
  const floorTemplates = new Map(
    templates.filter((template) => template.enabled !== false && isFloorTemplate(template)).map((template) => [template.id, template])
  );
  const floor = tasks.filter((task) => floorTemplates.has(task.type) && task.span > 0);
  if (!floor.length) return null;

  const parts: number[] = [];

  // Cover: rows with floor time, checked against each task's aim.
  const peopleOnFloor = new Map<number, number>();
  const onTypeAt = new Map<string, Map<number, number>>();
  for (const task of floor) {
    const byRow = onTypeAt.get(task.type) ?? new Map<number, number>();
    onTypeAt.set(task.type, byRow);
    for (let row = task.startRow; row < task.startRow + task.span; row += 1) {
      peopleOnFloor.set(row, (peopleOnFloor.get(row) ?? 0) + 1);
      byRow.set(row, (byRow.get(row) ?? 0) + 1);
    }
  }
  let coverChecks = 0;
  let coverMet = 0;
  for (const [type, byRow] of onTypeAt) {
    const template = floorTemplates.get(type)!;
    const aim = template.preferredConcurrentPerTimeslot ?? 0;
    if (aim <= 0) continue;
    const most = (template.maxConcurrentPerTimeslot ?? 0) > 0 ? template.maxConcurrentPerTimeslot! : Infinity;
    for (const [row, people] of peopleOnFloor) {
      const target = Math.min(aim, most, people);
      coverChecks += 1;
      coverMet += Math.min(1, (byRow.get(row) ?? 0) / target);
    }
  }
  if (coverChecks) parts.push(coverMet / coverChecks);

  // Fair share: each person's floor split against the day's, weighted by their floor time.
  const dayRows = new Map<string, number>();
  const rowsByCol = new Map<number, Map<string, number>>();
  for (const task of floor) {
    dayRows.set(task.type, (dayRows.get(task.type) ?? 0) + task.span);
    const mine = rowsByCol.get(task.col) ?? new Map<string, number>();
    rowsByCol.set(task.col, mine);
    mine.set(task.type, (mine.get(task.type) ?? 0) + task.span);
  }
  const allFloorRows = [...dayRows.values()].reduce((sum, rows) => sum + rows, 0);
  let fairSum = 0;
  for (const mine of rowsByCol.values()) {
    const myRows = [...mine.values()].reduce((sum, rows) => sum + rows, 0);
    let overlap = 0;
    for (const [type, rows] of dayRows) overlap += Math.min((mine.get(type) ?? 0) / myRows, rows / allFloorRows);
    fairSum += overlap * myRows;
  }
  parts.push(fairSum / allFloorRows);

  // Variety: stints that don't go straight back to a recent position.
  const lookBack = Math.min(2, dayRows.size - 1);
  let stints = 0;
  let repeats = 0;
  for (const col of rowsByCol.keys()) {
    const runs: { type: string; startRow: number; endRow: number }[] = [];
    for (const task of floor.filter((entry) => entry.col === col).sort((a, b) => a.startRow - b.startRow)) {
      const last = runs[runs.length - 1];
      if (last && last.type === task.type && last.endRow === task.startRow) last.endRow += task.span;
      else runs.push({ type: task.type, startRow: task.startRow, endRow: task.startRow + task.span });
    }
    runs.forEach((run, index) => {
      stints += 1;
      if (lookBack <= 0) return;
      const recent = runs.slice(Math.max(0, index - lookBack), index);
      if (recent.some((earlier) => earlier.type === run.type && run.startRow - earlier.endRow < REPEAT_WITHIN_ROWS)) {
        repeats += 1;
      }
    });
  }
  if (stints) parts.push(1 - repeats / stints);

  return (100 * parts.reduce((sum, part) => sum + part, 0)) / parts.length;
}
