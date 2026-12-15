import { getDayScheduleForDate, type Person } from "@/lib/people";
import {
  compareFutureMinimumAvailability,
  getAutofillTemplatePriority,
  getFeasiblePlacementRows,
  getPreferredConcurrentLimit,
  isAutofillFillerTemplate,
  isAutofillMinimumTemplate,
  resolveAutofillPlacementSpan,
} from "@/lib/rosterAutofill";
import { isMergeableTask, mergeAdjacentTasks, schoolTourLabel, sortSchoolTours } from "@/lib/rosterGrid";
import { MIN_ROW, clampNumber, parseTimeToMinutes, type RosterTimeline } from "@/lib/rosterTimeline";
import {
  FIRST_EMPLOYEE_COL,
  createId as defaultCreateId,
  isTaskLocked,
  type AutofillNotice,
  type GridTask,
  type RosterEmployee,
  type SchoolTourEntry,
} from "@/lib/rosterTypes";
import { SLOT_MINUTES, getTaskSegmentRows } from "@/lib/taskSegments";
import { getBetweenTaskIds, getPairedTaskIds, isQualifiedFor, isTourTemplate, type TaskTemplate } from "@/lib/taskTemplates";
import { PlacementBoard, rangesOverlap, type RowRange } from "./placementBoard";
import { buildTemplateMeta, templateAppliesOnDay, windowEndAt, type RowWindow, type TemplateMeta } from "./templateMeta";

export type AutofillInput = {
  employees: RosterEmployee[];
  people: Person[];
  templates: TaskTemplate[];
  schoolTours: SchoolTourEntry[];
  rosterDate: Date;
  timeline: RosterTimeline;
  /** Rotates tie-breaks so pressing Autofill again gives a different, equally valid roster. */
  variant: number;
  /** Blocks the user locked: they stay exactly where they are and everything else is placed around them. */
  lockedTasks?: GridTask[];
  /** Keeps one person's tours at least this far apart where someone else can take one. Defaults to an hour. */
  minTourGapMinutes?: number;
  createId?: () => string;
};

export type AutofillResult = {
  tasks: GridTask[];
  /** `undefined` means there was nothing to schedule and any existing notice should stay. */
  notice?: AutofillNotice | null;
};

type EmployeeId = string | number;

type CoverageAvailability = {
  blockedRows: number;
  tightestCoverage: number;
  totalOptions: number;
};

type PlacementCandidate = {
  meta: TemplateMeta;
  emp: RosterEmployee;
  row: number;
  span: number;
  col: number;
  futureAvailability: number[];
  coverageAvailability: CoverageAvailability;
  activeCount: number;
  empCount: number;
  totalCount: number;
  centerDistance: number;
  edgePenalty: number;
  transitionPenalty: number;
  gapPenalty: number;
  rowRank: number;
};

type PlacementOptions = {
  /** Minimum-per-employee templates still to be scheduled after this one. */
  futureMinimumMetas?: TemplateMeta[];
  /** Must-be-manned templates whose cover this placement should not starve. */
  coverageMetas?: TemplateMeta[];
  concurrentLimit?: number;
  /** Lets a stint run past the task's time-in-one-go limit, as a last resort for cover. */
  ignoreConsecutiveLimit?: boolean;
};

const DAY_KEYS_BY_WEEKDAY = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
/** Default gap between one person's tours, when the settings don't give one. */
export const MIN_TOUR_GAP_MINUTES = 60;
/**
 * How much a too-close tour counts against someone, in tours. Below one, so
 * nobody is given an extra tour just to keep a gap.
 */
const TOUR_GAP_WEIGHT = 0.75;
const DEFAULT_TASK_COLOR = "#e2e8f0";

function getRotatedRank(index: number, total: number, offset: number) {
  if (total <= 0) return 0;
  const normalizedOffset = ((offset % total) + total) % total;
  return (index - normalizedOffset + total) % total;
}

/** Whether one placement leaves cover without anyone, or with fewer people to call on at its tightest. */
function compareCoverageRisk(a: CoverageAvailability, b: CoverageAvailability) {
  if (a.blockedRows !== b.blockedRows) return a.blockedRows - b.blockedRows;
  if (a.tightestCoverage !== b.tightestCoverage) return b.tightestCoverage - a.tightestCoverage;
  return 0;
}

function compareCoverageAvailability(a: CoverageAvailability, b: CoverageAvailability) {
  return compareCoverageRisk(a, b) || b.totalOptions - a.totalOptions;
}

function rowsBetween(startRow: number, endRow: number) {
  return Array.from({ length: Math.max(0, endRow - startRow) }, (_, index) => startRow + index);
}

/**
 * Builds a full day's roster from the task templates. Placement runs in passes:
 * imported school tours, fixed-time blocks, per-employee minimums, must-be-manned
 * cover, other scheduled tasks, all-hands and overriding tasks, then fillers in
 * whatever gaps remain.
 */
export function generateAutofillRoster(input: AutofillInput): AutofillResult {
  // A task with a choice of partners (admin after the morning or the afternoon
  // break) does best with room kept beside the first partner, or with a partner
  // moved to make room. Neither is worth a missed break or less cover, so the day
  // is also built without them, and the version with the fewest problems is used
  // (then the one with fewest tours too close together, then the first).
  let best: ReturnType<typeof buildRoster> | null = null;
  // A stint left past its longest time in one go (when few people are free, as
  // on a weekend) can often be avoided by starting people in a different order,
  // so a couple more orders are tried when that happens.
  for (const extra of [0, 1, 2]) {
    if (extra > 0 && best!.longRows === 0) break;
    for (const options of CHOICE_PAIRING_OPTIONS) {
      const attempt = buildRoster({ ...input, variant: input.variant + extra }, options);
      if (
        !best ||
        attempt.problems < best.problems ||
        (attempt.problems === best.problems && attempt.closeTours < best.closeTours)
      ) {
        best = attempt;
      }
      if (!attempt.hasChoicePairs || (best.problems === 0 && best.closeTours === 0)) break;
    }
  }
  return best!.result;
}

type ChoicePairingOptions = { keepRoom: boolean; moveToMakeRoom: boolean };
const CHOICE_PAIRING_OPTIONS: ChoicePairingOptions[] = [
  { keepRoom: true, moveToMakeRoom: true },
  { keepRoom: false, moveToMakeRoom: true },
  { keepRoom: false, moveToMakeRoom: false },
];

function buildRoster(
  input: AutofillInput,
  { keepRoom: keepChoiceRoom, moveToMakeRoom }: ChoicePairingOptions
): { result: AutofillResult; problems: number; closeTours: number; hasChoicePairs: boolean; longRows: number } {
  const { employees, people, templates, schoolTours, rosterDate, timeline, variant } = input;
  const { maxRowEx, rowFromTime, timeRangeForSpan } = timeline;
  if (!employees.length) return { result: { tasks: [] }, problems: 0, closeTours: 0, hasChoicePairs: false, longRows: 0 };

  const dayKey = DAY_KEYS_BY_WEEKDAY[rosterDate.getDay()];
  const board = new PlacementBoard(input.createId ?? defaultCreateId);
  const templateById = new Map(templates.map((template) => [template.id, template]));
  const colorForType = (type: string) => templateById.get(type)?.color || DEFAULT_TASK_COLOR;

  // ---- Paired tasks ----
  // A task that goes with another (like admin straight after a break) isn't
  // scheduled on its own: it's placed beside every block of that task instead.
  // One that goes with any of several (admin after the morning or the afternoon
  // break) is placed once per person, beside the first of them with room.

  const pairedAnchorIds = (template: TaskTemplate) => getPairedTaskIds(template).filter((id) => templateById.has(id));
  const isPairedTemplate = (template: TaskTemplate) => pairedAnchorIds(template).length > 0;
  const pairedMetasByAnchor = new Map<string, TemplateMeta[]>();
  const eitherPairedMetas: { meta: TemplateMeta; anchorIds: string[] }[] = [];
  for (const template of templates) {
    if (template.enabled === false || !isPairedTemplate(template)) continue;
    // It runs whenever its partner does, so its own days and time range don't apply.
    const meta = buildTemplateMeta(
      { ...template, regularDayWindows: {}, extraDayWindows: {}, autogenStart: "", autogenEnd: "" },
      dayKey,
      timeline
    );
    if (!meta) continue;
    const anchorIds = pairedAnchorIds(template);
    if (anchorIds.length > 1) {
      const runsToday = anchorIds.filter((id) => {
        const anchor = templateById.get(id);
        return !!anchor && anchor.enabled !== false && templateAppliesOnDay(anchor, dayKey);
      });
      if (runsToday.length === 0) continue;
      eitherPairedMetas.push({ meta, anchorIds: runsToday });
      continue;
    }
    pairedMetasByAnchor.set(anchorIds[0], [...(pairedMetasByAnchor.get(anchorIds[0]) ?? []), meta]);
  }
  /** Tasks placed alongside each anchor block, so they can be undone together. */
  const pairedTasksByAnchor = new Map<GridTask["id"], { meta: TemplateMeta; task: GridTask }[]>();

  const pairedSpan = (meta: TemplateMeta) => (meta.allowShrink && meta.maxConsecutiveSpan > 0 ? meta.maxConsecutiveSpan : meta.span);

  /**
   * Tasks that go beside a block of this one. For a task with a choice of
   * partners, room is kept beside the first partner that runs today, for each
   * person who doesn't have it yet; later partners are a fallback.
   */
  const pairedMetasFor = (meta: TemplateMeta, empId?: EmployeeId) => [
    ...(pairedMetasByAnchor.get(meta.id) ?? []),
    ...eitherPairedMetas
      .filter((entry) => keepChoiceRoom && entry.anchorIds[0] === meta.id)
      .filter((entry) => empId === undefined || board.getEmpCount(entry.meta.id, empId) === 0)
      .map((entry) => entry.meta),
  ];

  /** Where the tasks that go with this one sit around a block of it. */
  const getPairedRanges = (meta: TemplateMeta, range: RowRange, empId?: EmployeeId) => {
    let before = range.startRow;
    let after = range.startRow + range.span;
    return pairedMetasFor(meta, empId).map((paired) => {
      const span = pairedSpan(paired);
      if (paired.template.pairedPosition === "before") {
        before -= span;
        return { meta: paired, range: { startRow: before, span } };
      }
      const pairedRange = { startRow: after, span };
      after += span;
      return { meta: paired, range: pairedRange };
    });
  };

  const pairedRowsAfter = (meta: TemplateMeta, empId?: EmployeeId) =>
    pairedMetasFor(meta, empId)
      .filter((paired) => paired.template.pairedPosition !== "before")
      .reduce((sum, paired) => sum + pairedSpan(paired), 0);

  // ---- Employees ----

  const employeeColById = new Map(employees.map((emp, index) => [emp.id, index + FIRST_EMPLOYEE_COL]));
  const employeeOrder = new Map(employees.map((emp, index) => [emp.id, index]));
  const peopleById = new Map(people.map((person) => [String(person.id), person]));
  const peopleByName = new Map(people.map((person) => [person.name.toLowerCase(), person]));
  const employeeWindows = new Map<EmployeeId, RowWindow | null>();
  const fullDay: RowWindow = { startRow: MIN_ROW, endRow: maxRowEx };

  const colOf = (emp: RosterEmployee) => employeeColById.get(emp.id)!;
  const compareRotation = (a: RosterEmployee, b: RosterEmployee) =>
    getRotatedRank(employeeOrder.get(a.id) ?? 0, employees.length, variant) -
    getRotatedRank(employeeOrder.get(b.id) ?? 0, employees.length, variant);

  const resolveEmployeeWindow = (emp: RosterEmployee): RowWindow | null => {
    const overrideStart = parseTimeToMinutes(emp.startTime);
    const overrideEnd = parseTimeToMinutes(emp.endTime);
    if (overrideStart !== null && overrideEnd !== null && overrideStart < overrideEnd) {
      const startRaw = rowFromTime(emp.startTime as string, "ceil");
      const endRaw = rowFromTime(emp.endTime as string, "floor");
      if (startRaw !== null && endRaw !== null) {
        const startRow = clampNumber(startRaw, MIN_ROW, maxRowEx - 1);
        const endRow = clampNumber(endRaw, MIN_ROW + 1, maxRowEx);
        if (endRow > startRow) return { startRow, endRow };
      }
    }

    const person = peopleById.get(String(emp.id)) || peopleByName.get(String(emp.name || "").toLowerCase());
    // Employees who aren't saved people have no schedule, so they cover the whole day.
    if (!person) return fullDay;
    const schedule = getDayScheduleForDate(person, rosterDate);
    if (!schedule.enabled) return null;
    const startRaw = rowFromTime(schedule.start, "ceil");
    const endRaw = rowFromTime(schedule.end, "floor");
    if (startRaw === null || endRaw === null) return null;
    const startRow = clampNumber(startRaw, MIN_ROW, maxRowEx - 1);
    const endRow = clampNumber(endRaw, MIN_ROW + 1, maxRowEx);
    return endRow > startRow ? { startRow, endRow } : null;
  };

  // Roster employees are usually saved people, but older rosters may only match by name.
  const personIdByEmp = new Map(
    employees.map((emp) => {
      const person = peopleById.get(String(emp.id)) || peopleByName.get(String(emp.name || "").toLowerCase());
      return [emp.id, String(person?.id ?? emp.id)];
    })
  );
  /** Only the people listed on a task (if any are) may be given it. */
  const isQualified = (meta: TemplateMeta, empId: EmployeeId) =>
    isQualifiedFor(meta.template, personIdByEmp.get(empId) ?? empId);

  /** Rows the employee is working, or null when they are off. */
  const getEmployeeWindow = (emp: RosterEmployee) => {
    if (!employeeWindows.has(emp.id)) employeeWindows.set(emp.id, resolveEmployeeWindow(emp));
    return employeeWindows.get(emp.id)!;
  };

  const isWithinShift = (emp: RosterEmployee, range: RowRange) => {
    const window = getEmployeeWindow(emp);
    return !!window && range.startRow >= window.startRow && range.startRow + range.span <= window.endRow;
  };

  /**
   * How far (in rows) a block reaches into the stretch at the start or end of the
   * person's shift that the task asks to stay out of, e.g. a break in the first
   * or last 45 minutes. 0 when it's clear of both, or the task doesn't mind.
   */
  const getShiftEdgePenalty = (meta: TemplateMeta, emp: RosterEmployee, range: RowRange) => {
    const edgeRows = Math.ceil((Number(meta.template.shiftEdgeMinutes) || 0) / SLOT_MINUTES);
    const window = getEmployeeWindow(emp);
    if (edgeRows <= 0 || !window) return 0;
    const intoStart = edgeRows - (range.startRow - window.startRow);
    const intoEnd = edgeRows - (window.endRow - (range.startRow + range.span));
    return Math.max(0, intoStart) + Math.max(0, intoEnd);
  };

  /**
   * Whether the person's shift has any time in the task's range far enough from
   * both ends, so a required distance can be kept. Someone on a short shift (like
   * one finishing soon after the afternoon break starts) still gets the task.
   */
  const shiftEdgeRoomCache = new Map<string, boolean>();
  const hasRoomAwayFromShiftEdges = (meta: TemplateMeta, emp: RosterEmployee) => {
    const key = `${meta.id}\u0000${emp.id}`;
    const cached = shiftEdgeRoomCache.get(key);
    if (cached !== undefined) return cached;
    const room = meta.windows.some((window) => {
      for (let row = window.startRow; row + meta.span <= window.endRow; row += 1) {
        const range = { startRow: row, span: meta.span };
        if (isWithinShift(emp, range) && getShiftEdgePenalty(meta, emp, range) === 0) return true;
      }
      return false;
    });
    shiftEdgeRoomCache.set(key, room);
    return room;
  };

  /** The task must stay out of the start and end of the shift, and this block doesn't though it could. */
  /** People who'd otherwise miss the task altogether, so get it nearer the edge. */
  const shiftEdgeRelaxed = new Set<string>();
  const breaksRequiredShiftEdge = (meta: TemplateMeta, emp: RosterEmployee, range: RowRange) =>
    meta.template.shiftEdgeRequired === true &&
    getShiftEdgePenalty(meta, emp, range) > 0 &&
    !shiftEdgeRelaxed.has(`${meta.id}\u0000${emp.id}`) &&
    hasRoomAwayFromShiftEdges(meta, emp);

  /**
   * The employee is on shift for the whole range and their column is empty there,
   * along with room for any tasks that go with the template.
   */
  const isFree = (emp: RosterEmployee, range: RowRange, meta?: TemplateMeta): boolean =>
    (!meta || isQualified(meta, emp.id)) &&
    isWithinShift(emp, range) &&
    board.isRangeFree(colOf(emp), range) &&
    (!meta || !breaksRequiredShiftEdge(meta, emp, range)) &&
    (!meta ||
      getPairedRanges(meta, range, emp.id)
        .filter((paired) => isQualified(paired.meta, emp.id))
        .every((paired) => isFree(emp, paired.range)));

  const getEligibleEmployeesForRow = (meta: TemplateMeta, row: number, span: number) =>
    employees.filter((emp) => isQualified(meta, emp.id) && isWithinShift(emp, { startRow: row, span }));

  // ---- Template limits ----

  const exceedsConsecutiveLimit = (meta: TemplateMeta, col: number, range: RowRange) =>
    meta.maxConsecutiveSpan > 0 && board.consecutiveSpan(col, meta.id, range) > meta.maxConsecutiveSpan;

  /** The employee could take this placement without breaking any limit of the template. */
  const canTakePlacement = (
    meta: TemplateMeta,
    emp: RosterEmployee,
    range: RowRange,
    concurrentLimit = meta.maxConcurrentPerTimeslot
  ) =>
    board.getEmpCount(meta.id, emp.id) < meta.maxPerEmp &&
    isFree(emp, range, meta) &&
    !board.exceedsConcurrentLimit(meta.id, range, concurrentLimit) &&
    !exceedsConsecutiveLimit(meta, colOf(emp), range);

  /** Largest span the template can take starting at the row, or 0 when it doesn't fit. */
  const spanAt = (meta: TemplateMeta, row: number, endRow = meta.window?.endRow ?? maxRowEx) =>
    resolveAutofillPlacementSpan({
      baseSpan: meta.span,
      // Blocks stay inside the time range the row is in, never crossing into a gap between ranges.
      availableSpan: Math.min(endRow, windowEndAt(meta, row) ?? row, maxRowEx) - row,
      allowShrink: meta.allowShrink,
      minSpan: meta.minSpan,
      maxConsecutiveSpan: meta.maxConsecutiveSpan,
    });

  const getCandidateRowsForMeta = (meta: TemplateMeta) => {
    if (!meta.window) return [];
    if (meta.regularTimeRows.length > 0) return meta.regularTimeRows;
    if (meta.hasFixedTimes) return [];
    return rowsBetween(meta.window.startRow, meta.window.endRow).filter((row) => spanAt(meta, row) > 0);
  };

  const getDesiredPlacements = (meta: TemplateMeta, candidateRows: number[]) => {
    let desiredCount = 1;
    if (meta.hasFixedTimes || meta.mustManned) {
      desiredCount = candidateRows.length;
    } else if (Number.isFinite(meta.template.limitPerDay) && (meta.template.limitPerDay ?? 0) > 0) {
      desiredCount = meta.template.limitPerDay as number;
    } else if (meta.minPerEmp > 0) {
      desiredCount = meta.minPerEmp * employees.length;
    }
    return Math.min(desiredCount, meta.limitPerDay);
  };

  const isMinimumMeta = (meta: TemplateMeta) =>
    isAutofillMinimumTemplate({
      mustManned: meta.mustManned,
      minPerEmp: meta.minPerEmp,
      attendedByAll: meta.attendedByAll,
      overwriteExistingTasks: meta.overwriteExistingTasks,
    });

  // ---- Protected tasks ----
  // Must-be-manned tasks that overwrite others (tours) protect their main body:
  // nothing else may be placed over it, though their buffers can be shared.

  const getProtectedRangeForMeta = (meta: TemplateMeta, startRow: number, span: number): RowRange => {
    if (!meta.protectsTourWindow) return { startRow, span };
    const { waitingRows, mainRows } = getTaskSegmentRows({
      span,
      waitingMinutes: meta.waitingMinutes,
      packingMinutes: meta.packingMinutes,
    });
    return { startRow: startRow + waitingRows, span: mainRows };
  };

  const getSupportRangesForProtectedMeta = (meta: TemplateMeta, startRow: number, span: number) => {
    if (!meta.protectsTourWindow) return [];
    const { waitingRows, mainRows, packingRows } = getTaskSegmentRows({
      span,
      waitingMinutes: meta.waitingMinutes,
      packingMinutes: meta.packingMinutes,
    });
    const ranges: RowRange[] = [];
    if (waitingRows > 0) ranges.push({ startRow, span: waitingRows });
    if (packingRows > 0) ranges.push({ startRow: startRow + waitingRows + mainRows, span: packingRows });
    return ranges;
  };

  const getProtectedRangeForTask = (task: GridTask): RowRange | null => {
    const template = templateById.get(task.type);
    if (!template || !template.mustManned || !template.overwriteExistingTasks) return null;
    const { waitingRows, mainRows } = getTaskSegmentRows({
      span: task.span,
      waitingMinutes: task.waitingMinutes ?? template.waitingMinutes,
      packingMinutes: task.packingMinutes ?? template.packingMinutes,
    });
    return { startRow: task.startRow + waitingRows, span: mainRows };
  };

  const isProtectedMinimumTask = (task: GridTask) => {
    const template = templateById.get(task.type);
    if (!template) return false;
    return isAutofillMinimumTemplate({
      mustManned: !!template.mustManned,
      minPerEmp: Number(template.minPerEmployeePerDay) || 0,
      attendedByAll: !!template.attendedByAll,
      overwriteExistingTasks: !!template.overwriteExistingTasks,
    });
  };

  /** Label of a protected task in the column that overlaps the range, if any. */
  const getProtectedTaskConflict = (col: number, blockedRange: RowRange) => {
    const task = board.column(col).find((entry) => {
      const protectedRange = getProtectedRangeForTask(entry);
      return protectedRange ? rangesOverlap(blockedRange, protectedRange) : false;
    });
    return task ? `${task.label} ${timeRangeForSpan(task.startRow, task.span)}` : null;
  };

  const hasProtectedMinimumConflict = (col: number, blockedRange: RowRange) =>
    board.column(col).some((task) => isProtectedMinimumTask(task) && rangesOverlap(blockedRange, task));

  /** Prefers columns where the placement sits right next to a protected task. */
  const getProtectedAdjacencyScore = (col: number, range: RowRange) => {
    const endRow = range.startRow + range.span;
    let score = 0;
    for (const task of board.column(col)) {
      const protectedRange = getProtectedRangeForTask(task);
      if (!protectedRange) continue;
      const protectedEnd = protectedRange.startRow + protectedRange.span;
      if (protectedEnd === range.startRow || protectedRange.startRow === endRow) score += 1000;
      const gap =
        protectedEnd <= range.startRow
          ? range.startRow - protectedEnd
          : protectedRange.startRow >= endRow
            ? protectedRange.startRow - endRow
            : 0;
      score += Math.max(0, 8 - gap);
    }
    return score;
  };

  // ---- Sharing tours out ----
  // Every tour, of any kind, goes to whoever has the fewest tours, counting the
  // share they're likely to get of set-time tours still to come. That matters
  // when only some people can do those: school tours placed first shouldn't use
  // them up. Tours for one person are also kept apart where someone else can
  // take one, and nobody is given a tour that leaves a set-time tour with no one.

  const tourTemplateIds = new Set(templates.filter(isTourTemplate).map((template) => template.id));
  const isTourMeta = (meta: TemplateMeta) => tourTemplateIds.has(meta.id);
  const tourLoad = (emp: RosterEmployee) =>
    board.column(colOf(emp)).filter((task) => tourTemplateIds.has(task.type)).length;
  const minTourGapRows = Math.ceil(Math.max(0, input.minTourGapMinutes ?? MIN_TOUR_GAP_MINUTES) / SLOT_MINUTES);

  /** 0 when the range is far enough from this person's other tours, rising to 1 when it touches one. */
  const tourCloseness = (emp: RosterEmployee, range: RowRange) => {
    if (minTourGapRows <= 0) return 0;
    const endRow = range.startRow + range.span;
    let closeness = 0;
    for (const task of board.column(colOf(emp))) {
      if (!tourTemplateIds.has(task.type)) continue;
      const taskEnd = task.startRow + task.span;
      const gap = taskEnd <= range.startRow ? range.startRow - taskEnd : task.startRow >= endRow ? task.startRow - endRow : 0;
      if (gap < minTourGapRows) closeness = Math.max(closeness, 1 - gap / (minTourGapRows + 1));
    }
    return closeness;
  };

  /** How strongly the tour should go to someone else: lower is better. */
  const tourPressure = (meta: TemplateMeta, emp: RosterEmployee, range: RowRange) => {
    let reserved = 0;
    let starvesTour = false;
    for (const slot of pendingTourSlots) {
      if (slot.meta.id === meta.id && slot.range.startRow === range.startRow) continue;
      if (hasBlockForTime(slot.meta, slot.range.startRow)) continue;
      if (!isQualified(slot.meta, emp.id) || !isWithinShift(emp, slot.range)) continue;
      const others = employees.filter(
        (other) => other.id !== emp.id && isQualified(slot.meta, other.id) && isWithinShift(other, slot.range)
      );
      reserved += 1 / (others.length + 1);
      if (rangesOverlap(slot.range, range) && !others.some((other) => isFree(other, slot.range, slot.meta))) {
        starvesTour = true;
      }
    }
    return {
      starvesTour,
      score: tourLoad(emp) + reserved + tourCloseness(emp, range) * TOUR_GAP_WEIGHT,
    };
  };

  const compareTourPressure = (
    meta: TemplateMeta,
    a: { emp: RosterEmployee; range: RowRange },
    b: { emp: RosterEmployee; range: RowRange }
  ) => {
    const pa = tourPressure(meta, a.emp, a.range);
    const pb = tourPressure(meta, b.emp, b.range);
    if (pa.starvesTour !== pb.starvesTour) return pa.starvesTour ? 1 : -1;
    return pa.score - pb.score;
  };

  const compareByAdjacencyThenLoad = (meta: TemplateMeta, range: RowRange) => (a: RosterEmployee, b: RosterEmployee) => {
    if (isTourMeta(meta)) {
      const tourDiff = compareTourPressure(meta, { emp: a, range }, { emp: b, range });
      if (tourDiff !== 0) return tourDiff;
      return compareRotation(a, b);
    }
    const adjacencyDiff =
      getProtectedAdjacencyScore(colOf(a), range) - getProtectedAdjacencyScore(colOf(b), range);
    if (adjacencyDiff !== 0) return adjacencyDiff;
    const countDiff = board.getEmpCount(meta.id, a.id) - board.getEmpCount(meta.id, b.id);
    if (countDiff !== 0) return countDiff;
    return compareRotation(a, b);
  };

  // ---- Placement ----

  const placeTask = (
    meta: TemplateMeta,
    col: number,
    startRow: number,
    span: number,
    empId: EmployeeId,
    overrides?: { label?: string; type?: string; color?: string; waitingMinutes?: number }
  ) => {
    const label = overrides?.label || meta.template.name || "Task";
    const type = overrides?.type || meta.template.id || label;
    const placed = board.add(
      {
        type,
        label,
        col,
        startRow,
        span,
        color: overrides?.color || meta.template.color || colorForType(type),
        waitingMinutes: overrides?.waitingMinutes ?? meta.waitingMinutes,
        packingMinutes: meta.packingMinutes,
        employeeId: empId,
      },
      { templateId: meta.id, empId }
    );

    const paired = getPairedRanges(meta, { startRow, span }, empId)
      .filter(({ range }) => range.startRow >= MIN_ROW && range.startRow + range.span <= maxRowEx)
      .filter(({ meta: pairedMeta, range }) => isQualified(pairedMeta, empId) && board.isRangeFree(col, range))
      .map(({ meta: pairedMeta, range }) => ({
        meta: pairedMeta,
        task: placeTask(pairedMeta, col, range.startRow, range.span, empId),
      }));
    if (paired.length) pairedTasksByAnchor.set(placed.id, paired);
    return placed;
  };

  /** Takes a block back off the board, with any tasks placed alongside it. */
  const removeTask = (meta: TemplateMeta, task: GridTask, empId: EmployeeId) => {
    for (const paired of pairedTasksByAnchor.get(task.id) ?? []) removeTask(paired.meta, paired.task, empId);
    pairedTasksByAnchor.delete(task.id);
    board.remove(task, { templateId: meta.id, empId });
  };

  // ---- Handing over waiting time ----
  // A task whose waiting lead-in can be covered may start late when nobody is free
  // for the whole block: the all-staff task (like the briefing), or the only person
  // on a must-be-manned task (like Front Desk), keeps those rows instead.

  /** The row is taken by an all-staff task, or by the only person covering a must-be-manned task. */
  const canKeepWaitingRow = (col: number, row: number) =>
    board.column(col).some((task) => {
      if (row < task.startRow || row >= task.startRow + task.span) return false;
      const template = templateById.get(task.type);
      if (!template) return false;
      if (template.attendedByAll) return true;
      return (
        !!template.mustManned &&
        !isTourTemplate(template) &&
        board.peakConcurrency(task.type, { startRow: row, span: 1 }) === 1
      );
    });

  /** The block trimmed so its waiting lead-in starts after the rows other work keeps, or null. */
  const findWaitingHandOver = (meta: TemplateMeta, emp: RosterEmployee, row: number, span: number) => {
    const col = colOf(emp);
    for (let kept = 1; kept <= meta.coverableWaitingRows && kept < span; kept += 1) {
      if (!canKeepWaitingRow(col, row + kept - 1)) break;
      const range = { startRow: row + kept, span: span - kept };
      if (isFree(emp, range, meta)) {
        return { ...range, waitingMinutes: (meta.coverableWaitingRows - kept) * SLOT_MINUTES };
      }
    }
    return null;
  };

  /** Places the block for the first employee who can take it with part of the waiting time handed over. */
  const placeWithWaitingHandOver = (
    meta: TemplateMeta,
    candidates: RosterEmployee[],
    row: number,
    span: number,
    overrides?: { label?: string; type?: string; color?: string }
  ) => {
    for (const emp of candidates) {
      const handOver = findWaitingHandOver(meta, emp, row, span);
      if (!handOver) continue;
      placeTask(meta, colOf(emp), handOver.startRow, handOver.span, emp.id, {
        ...overrides,
        waitingMinutes: handOver.waitingMinutes,
      });
      return true;
    }
    return false;
  };

  /** A block of the task was placed for this set time, even if its waiting time was handed over. */
  const hasBlockForTime = (meta: TemplateMeta, row: number) =>
    board.generated.some(
      (task) => task.type === meta.id && task.startRow >= row && task.startRow <= row + meta.coverableWaitingRows
    );

  /**
   * When nobody can cover a must-be-manned row, someone whose tour is still in its
   * waiting lead-in there stays on cover instead and their tour starts later.
   */
  const coverFromTourWaiting = (meta: TemplateMeta, row: number) => {
    for (const emp of [...employees].sort(compareRotation)) {
      if (!isQualified(meta, emp.id) || !isWithinShift(emp, { startRow: row, span: 1 })) continue;
      if (board.getEmpCount(meta.id, emp.id) >= meta.maxPerEmp) continue;
      const col = colOf(emp);
      const tour = board.column(col).find((task) => {
        const template = templateById.get(task.type);
        if (!template?.waitingCanBeCovered || isTaskLocked(task)) return false;
        const { waitingRows } = getTaskSegmentRows(task);
        return row >= task.startRow && row < task.startRow + waitingRows;
      });
      if (!tour) continue;
      const cover = { startRow: tour.startRow, span: row + 1 - tour.startRow };
      if (board.exceedsConcurrentLimit(meta.id, cover, meta.maxConcurrentPerTimeslot)) continue;

      const countAs = { templateId: tour.type, empId: tour.employeeId ?? emp.id };
      const { id: _id, ...rest } = tour;
      board.remove(tour, countAs);
      board.add(
        {
          ...rest,
          startRow: row + 1,
          span: tour.span - cover.span,
          waitingMinutes: Math.max(0, (tour.waitingMinutes ?? 0) - cover.span * SLOT_MINUTES),
        },
        countAs
      );
      placeTask(meta, col, cover.startRow, cover.span, emp.id);
      return true;
    }
    return false;
  };

  const getRowVariantRank = (rows: number[], row: number) => {
    const index = rows.indexOf(row);
    return getRotatedRank(index < 0 ? 0 : index, rows.length, variant);
  };

  /** How many placements each future minimum template would still have for the employee. */
  const getFutureMinimumAvailabilityCounts = (
    emp: RosterEmployee,
    blockedRange: RowRange | null,
    futureMinimumMetas: TemplateMeta[]
  ) => {
    if (!futureMinimumMetas.length) return [];
    const employeeWindow = getEmployeeWindow(emp);
    if (!employeeWindow) return futureMinimumMetas.map(() => 0);
    const occupiedRanges = board.column(colOf(emp)).map((task) => ({ startRow: task.startRow, span: task.span }));

    return futureMinimumMetas.map((futureMeta) => {
      if (!isQualified(futureMeta, emp.id)) return Number.POSITIVE_INFINITY;
      if (board.getEmpCount(futureMeta.id, emp.id) >= futureMeta.minPerEmp) return Number.POSITIVE_INFINITY;
      if (!futureMeta.window) return 0;
      const overlapWindow = {
        startRow: Math.max(employeeWindow.startRow, futureMeta.window.startRow),
        endRow: Math.min(employeeWindow.endRow, futureMeta.window.endRow),
      };
      if (overlapWindow.endRow <= overlapWindow.startRow) return 0;
      return getFeasiblePlacementRows({
        candidateRows: getCandidateRowsForMeta(futureMeta),
        span: futureMeta.span,
        employeeWindow: overlapWindow,
        occupiedRanges,
        blockedRange,
      }).length;
    });
  };

  /** How well the other employees could still cover must-be-manned work if this range is taken. */
  const getCoverageAvailabilityStats = (
    emp: RosterEmployee,
    blockedRange: RowRange,
    coverageMetas: TemplateMeta[]
  ): CoverageAvailability => {
    const stats = { blockedRows: 0, tightestCoverage: Number.POSITIVE_INFINITY, totalOptions: 0 };
    for (const coverageMeta of coverageMetas) {
      if (!coverageMeta.window) continue;
      const overlapStart = Math.max(blockedRange.startRow, coverageMeta.window.startRow);
      const overlapEnd = Math.min(blockedRange.startRow + blockedRange.span, coverageMeta.window.endRow);
      for (let row = overlapStart; row < overlapEnd; row += 1) {
        const requiredSpan = spanAt(coverageMeta, row, coverageMeta.window.endRow);
        if (!requiredSpan) continue;
        const availableEmployees = employees.filter(
          (other) => other.id !== emp.id && canTakePlacement(coverageMeta, other, { startRow: row, span: requiredSpan })
        ).length;
        stats.blockedRows += availableEmployees === 0 ? 1 : 0;
        stats.tightestCoverage = Math.min(stats.tightestCoverage, availableEmployees);
        stats.totalOptions += availableEmployees;
      }
    }
    return stats;
  };

  /** Distance from the middle of the rows both the employee and the template allow. */
  const getPlacementCenterDistance = (meta: TemplateMeta, emp: RosterEmployee, row: number, span: number) => {
    const employeeWindow = getEmployeeWindow(emp);
    const windowStart = Math.max(employeeWindow?.startRow ?? MIN_ROW, meta.window?.startRow ?? MIN_ROW);
    const windowEnd = Math.min(employeeWindow?.endRow ?? maxRowEx, meta.window?.endRow ?? maxRowEx);
    const latestStart = Math.max(windowStart, windowEnd - span);
    const center = windowStart <= latestStart ? (windowStart + latestStart) / 2 : windowStart;
    return Math.abs(row - center);
  };

  /** Penalises leaving single-slot gaps that nothing useful could fill. */
  const getPlacementGapPenalty = (emp: RosterEmployee, col: number, range: RowRange) => {
    const employeeWindow = getEmployeeWindow(emp);
    if (!employeeWindow) return Number.POSITIVE_INFINITY;
    const { prev, next } = board.neighbours(col, range);
    const prevEnd = prev ? prev.startRow + prev.span : employeeWindow.startRow;
    const nextStart = next ? next.startRow : employeeWindow.endRow;
    let penalty = 0;
    if (range.startRow - prevEnd === 1) penalty += 6;
    if (nextStart - (range.startRow + range.span) === 1) penalty += 6;
    return penalty;
  };

  /** Prefers extending runs of the same task over switching between tasks. */
  const getPlacementTransitionPenalty = (meta: TemplateMeta, col: number, range: RowRange) => {
    const { prev, next } = board.neighbours(col, range);
    let penalty = 0;
    if (prev?.type === meta.id) penalty -= 1;
    else if (prev) penalty += 0.5;
    if (next?.type === meta.id) penalty -= 1;
    else if (next) penalty += 0.5;
    if (prev && next && prev.type === next.type && prev.type !== meta.id) penalty += 1;
    return penalty;
  };

  const buildPlacementCandidate = (
    meta: TemplateMeta,
    emp: RosterEmployee,
    row: number,
    span: number,
    candidateRows: number[],
    options: PlacementOptions & { ignoreEmpLimit?: boolean } = {}
  ): PlacementCandidate | null => {
    const col = colOf(emp);
    const range = { startRow: row, span };
    if (!options.ignoreEmpLimit && board.getEmpCount(meta.id, emp.id) >= meta.maxPerEmp) return null;
    if (meta.protectsTourWindow && getProtectedTaskConflict(col, getProtectedRangeForMeta(meta, row, span))) return null;
    if (!isFree(emp, range, meta)) return null;
    if (board.exceedsConcurrentLimit(meta.id, range, options.concurrentLimit ?? meta.maxConcurrentPerTimeslot)) return null;
    if (!options.ignoreConsecutiveLimit && exceedsConsecutiveLimit(meta, col, range)) return null;

    return {
      meta,
      emp,
      row,
      span,
      col,
      futureAvailability: getFutureMinimumAvailabilityCounts(emp, range, options.futureMinimumMetas ?? []),
      coverageAvailability: getCoverageAvailabilityStats(emp, range, options.coverageMetas ?? []),
      activeCount: board.peakConcurrency(meta.id, range),
      empCount: board.getEmpCount(meta.id, emp.id),
      totalCount: board.getTotal(meta.id),
      centerDistance: getPlacementCenterDistance(meta, emp, row, span),
      edgePenalty: getShiftEdgePenalty(meta, emp, range),
      transitionPenalty: getPlacementTransitionPenalty(meta, col, range),
      gapPenalty: getPlacementGapPenalty(emp, col, range),
      rowRank: getRowVariantRank(candidateRows, row),
    };
  };

  const comparePlacementCandidates = (a: PlacementCandidate, b: PlacementCandidate) => {
    if (isTourMeta(a.meta)) {
      const tourDiff = compareTourPressure(
        a.meta,
        { emp: a.emp, range: { startRow: a.row, span: a.span } },
        { emp: b.emp, range: { startRow: b.row, span: b.span } }
      );
      if (tourDiff !== 0) return tourDiff;
    }
    const riskDiff = compareCoverageRisk(a.coverageAvailability, b.coverageAvailability);
    if (riskDiff !== 0) return riskDiff;
    if (a.edgePenalty !== b.edgePenalty) return a.edgePenalty - b.edgePenalty;
    const coverageDiff = compareCoverageAvailability(a.coverageAvailability, b.coverageAvailability);
    if (coverageDiff !== 0) return coverageDiff;
    const futureDiff = compareFutureMinimumAvailability(a.futureAvailability, b.futureAvailability);
    if (futureDiff !== 0) return futureDiff;
    if (a.gapPenalty !== b.gapPenalty) return a.gapPenalty - b.gapPenalty;
    if (a.transitionPenalty !== b.transitionPenalty) return a.transitionPenalty - b.transitionPenalty;
    if (a.activeCount !== b.activeCount) return a.activeCount - b.activeCount;
    if (a.empCount !== b.empCount) return a.empCount - b.empCount;
    if (a.totalCount !== b.totalCount) return a.totalCount - b.totalCount;
    if (a.centerDistance !== b.centerDistance) return a.centerDistance - b.centerDistance;
    if (a.rowRank !== b.rowRank) return a.rowRank - b.rowRank;
    return compareRotation(a.emp, b.emp);
  };

  const pickPlacementForRow = (
    meta: TemplateMeta,
    row: number,
    span: number,
    candidateRows: number[],
    options: PlacementOptions
  ) =>
    employees
      .map((emp) => buildPlacementCandidate(meta, emp, row, span, candidateRows, options))
      .filter((candidate): candidate is PlacementCandidate => !!candidate)
      .sort(comparePlacementCandidates)[0] ?? null;

  const collectPlacementCandidatesForMeta = (
    meta: TemplateMeta,
    candidateRows: number[],
    options: PlacementOptions & { singlePerRow?: boolean }
  ) => {
    const candidates: PlacementCandidate[] = [];
    for (const row of candidateRows) {
      const span = spanAt(meta, row);
      if (!span) continue;
      if (options.singlePerRow && board.hasTaskStartingAt(meta.id, row)) continue;
      for (const emp of employees) {
        const candidate = buildPlacementCandidate(meta, emp, row, span, candidateRows, options);
        if (candidate) candidates.push(candidate);
      }
    }
    return candidates.sort(comparePlacementCandidates);
  };

  // ---- Template selection ----

  const templatesToSchedule = templates
    .filter((template) => template.enabled !== false && !isPairedTemplate(template))
    .filter((template) => templateAppliesOnDay(template, dayKey))
    .map((template) => buildTemplateMeta(template, dayKey, timeline))
    .filter((meta): meta is TemplateMeta => !!meta)
    .sort((a, b) => getAutofillTemplatePriority(b) - getAutofillTemplatePriority(a));
  const finalPassTemplates = templatesToSchedule.filter(
    (meta) => !meta.fixedTimeBlock && (meta.attendedByAll || meta.overwriteExistingTasks)
  );
  const templatesForPrimaryPass = templatesToSchedule.filter(
    (meta) => !meta.attendedByAll && !meta.overwriteExistingTasks
  );

  /** Set-time tours yet to be placed, so earlier tours can leave room for them. */
  const pendingTourSlots = templatesToSchedule
    .filter((meta) => isTourMeta(meta) && meta.regularTimeRows.length > 0)
    .flatMap((meta) => meta.regularTimeRows.map((row) => ({ meta, range: { startRow: row, span: spanAt(meta, row) } })))
    .filter((slot) => slot.range.span > 0);

  const schoolTourTemplate = templates.find((template) => template.schoolTourImportTarget) || null;
  const schoolTourMeta = schoolTourTemplate ? buildTemplateMeta(schoolTourTemplate, dayKey, timeline) : null;

  // ---- Locked blocks ----
  // They go on the board first, exactly as they are, and count towards each
  // task's limits, so the rest of the day is planned around them.

  const employeeByCol = new Map(employees.map((emp) => [colOf(emp), emp]));
  const lockedTasks = (input.lockedTasks ?? []).filter((task) => isTaskLocked(task) && employeeByCol.has(task.col));
  for (const task of lockedTasks) {
    const emp = employeeByCol.get(task.col)!;
    board.addExisting({ ...task, employeeId: emp.id }, { templateId: task.type, empId: emp.id });
  }

  if (!templatesToSchedule.length) return { result: { tasks: [...board.generated] }, problems: 0, closeTours: 0, hasChoicePairs: false, longRows: 0 };

  const unmetMinimums: string[] = [];
  const protectedTaskFailures: string[] = [];
  const importedSchoolTourFailures: string[] = [];

  // ---- Pass 1: imported school tours at their booked times ----

  const placeSchoolTour = (meta: TemplateMeta, schoolTour: SchoolTourEntry, index: number) => {
    // Blocks are numbered by start time; the school names are listed under the roster.
    const tourLabel = schoolTourLabel(index);
    const failed = () =>
      importedSchoolTourFailures.push(schoolTour.schoolName ? `${tourLabel} (${schoolTour.schoolName})` : tourLabel);
    const mainStartRow = rowFromTime(schoolTour.startTime, "floor");
    if (mainStartRow === null) return failed();
    const startRow = mainStartRow - Math.max(0, Math.round((meta.waitingMinutes || 0) / 15));
    const span = meta.span;
    if (!span || startRow < MIN_ROW || startRow + span > maxRowEx) return failed();
    const range = { startRow, span };
    const protectedRange = getProtectedRangeForMeta(meta, startRow, span);
    // The user already locked this tour in place.
    if (lockedTasks.some((task) => task.type === meta.id && task.label === tourLabel)) return;

    const picked = employees
      .filter((emp) => {
        const hasProtectedConflict = meta.protectsTourWindow && !!getProtectedTaskConflict(colOf(emp), protectedRange);
        return !hasProtectedConflict && canTakePlacement(meta, emp, range);
      })
      .sort(compareByAdjacencyThenLoad(meta, range))[0];
    const overrides = { label: tourLabel, type: meta.id, color: meta.template.color || colorForType(meta.id) };
    if (!picked) {
      const candidates = employees
        .filter((emp) => board.getEmpCount(meta.id, emp.id) < meta.maxPerEmp)
        .sort(compareByAdjacencyThenLoad(meta, range));
      if (!placeWithWaitingHandOver(meta, candidates, startRow, span, overrides)) failed();
      return;
    }

    placeTask(meta, colOf(picked), startRow, span, picked.id, overrides);
  };

  const placeImportedSchoolTours = () => {
    if (!schoolTourMeta) {
      if (schoolTours.length) importedSchoolTourFailures.push("no task is marked as the imported school tours target");
      return;
    }
    sortSchoolTours([...schoolTours]).forEach((schoolTour, index) => placeSchoolTour(schoolTourMeta, schoolTour, index));
  };

  // ---- Pass 2: fixed-time blocks ----

  const getFixedBlockCandidateRows = (meta: TemplateMeta) => {
    if (meta.regularTimeRows.length > 0) return meta.regularTimeRows;
    if (!meta.window) return [];
    if (meta.mustManned) return rowsBetween(meta.window.startRow, meta.window.endRow);
    return getCandidateRowsForMeta(meta);
  };

  const reserveFixedTimeBlocks = (metas: TemplateMeta[]) => {
    for (const meta of metas) {
      const candidateRows = getFixedBlockCandidateRows(meta);
      const desiredPlacements = Math.min(
        meta.hasFixedTimes || meta.mustManned ? candidateRows.length : 1,
        meta.limitPerDay
      );
      let placementsMade = 0;

      for (const row of candidateRows) {
        if (placementsMade >= desiredPlacements) break;
        if (board.getTotal(meta.id) >= meta.limitPerDay) break;
        const span = spanAt(meta, row);
        if (!span) continue;
        const range = { startRow: row, span };

        const sortedEmployees = employees
          .filter((emp) => isWithinShift(emp, range))
          .filter(
            (emp) =>
              board.getEmpCount(meta.id, emp.id) < meta.maxPerEmp && !exceedsConsecutiveLimit(meta, colOf(emp), range)
          )
          .sort(compareByAdjacencyThenLoad(meta, range));

        if (meta.attendedByAll) {
          const attendees = sortedEmployees.filter(
            (emp) => isFree(emp, range, meta) && !exceedsConsecutiveLimit(meta, colOf(emp), range)
          );
          if (!attendees.length) {
            protectedTaskFailures.push(`${meta.template.name} ${timeRangeForSpan(row, span)}`);
            continue;
          }
          attendees.forEach((emp) => placeTask(meta, colOf(emp), row, span, emp.id));
          placementsMade += 1;
          continue;
        }

        const picked = sortedEmployees.find((emp) => isFree(emp, range, meta));
        if (!picked && placeWithWaitingHandOver(meta, sortedEmployees, row, span)) {
          placementsMade += 1;
          continue;
        }
        if (!picked) {
          protectedTaskFailures.push(`${meta.template.name} ${timeRangeForSpan(row, span)}`);
          continue;
        }
        placeTask(meta, colOf(picked), row, span, picked.id);
        placementsMade += 1;
      }
    }
  };

  // ---- Pass 3: minimums, cover and other scheduled tasks ----

  /** Whether the employee can do the task and their shift overlaps its window by enough to fit one block. */
  const shiftCanFit = (meta: TemplateMeta, emp: RosterEmployee) => {
    const window = getEmployeeWindow(emp);
    if (!window || !isQualified(meta, emp.id)) return false;
    const overlap =
      Math.min(window.endRow, meta.window?.endRow ?? window.endRow) - Math.max(window.startRow, meta.window?.startRow ?? window.startRow);
    return overlap >= (meta.allowShrink ? meta.minSpan : meta.span);
  };

  /**
   * Where a task that goes in order of shift start (like lunch) would ideally go
   * for this person: the earliest starters at the start of its time range, the
   * latest at the end, everyone else spread between in start order.
   */
  const orderedIdealRow = (emp: RosterEmployee, earliest: number, latest: number) => {
    const starts = Array.from(new Set(employees.map((other) => getEmployeeWindow(other)?.startRow ?? 0))).sort((a, b) => a - b);
    const rank = starts.indexOf(getEmployeeWindow(emp)?.startRow ?? 0);
    const share = starts.length > 1 ? rank / (starts.length - 1) : 0.5;
    return latest >= earliest ? earliest + share * (latest - earliest) : earliest;
  };
  const orderedIdealRowFor = (meta: TemplateMeta, emp: RosterEmployee) => {
    const window = getEmployeeWindow(emp);
    const start = Math.max(window?.startRow ?? MIN_ROW, meta.window?.startRow ?? MIN_ROW);
    const end = Math.min(window?.endRow ?? maxRowEx, meta.window?.endRow ?? maxRowEx);
    return orderedIdealRow(emp, start, end - meta.span);
  };

  /**
   * Gives every employee their minimum number of this task, backtracking when an
   * early choice would leave someone without a slot.
   */
  const assignMinimumsForMeta = (
    meta: TemplateMeta,
    candidateRows: number[],
    futureMinimumMetas: TemplateMeta[],
    coverageMetas: TemplateMeta[]
  ) => {
    // Someone whose shift doesn't reach the task's window (e.g. finishing before the
    // afternoon break) can't have one, and mustn't stop everyone else getting theirs.
    const pendingEmployees = employees
      .filter((emp) => shiftCanFit(meta, emp))
      .flatMap((emp) => Array.from({ length: Math.max(0, meta.minPerEmp - board.getEmpCount(meta.id, emp.id)) }, () => emp));

    // Where the task goes in order of shift start (like lunch), first look for an
    // arrangement that keeps that order exactly.
    let keepStartOrder = !!meta.template.orderByShiftStart;
    const fitsStartOrder = (emp: RosterEmployee, row: number) => {
      if (!keepStartOrder) return true;
      const myStart = getEmployeeWindow(emp)?.startRow ?? 0;
      return employees.every((other) => {
        if (other.id === emp.id) return true;
        const theirStart = getEmployeeWindow(other)?.startRow ?? 0;
        if (theirStart === myStart) return true;
        return board
          .column(colOf(other))
          .filter((task) => task.type === meta.id)
          .every((task) => (theirStart < myStart ? row >= task.startRow : row <= task.startRow));
      });
    };

    const getCandidateRowsForEmployee = (emp: RosterEmployee, concurrentLimit: number) => {
      const window = getEmployeeWindow(emp);
      if (!window) return [];
      const col = colOf(emp);
      const overlapStart = Math.max(window.startRow, meta.window?.startRow ?? window.startRow);
      const overlapEnd = Math.min(window.endRow, meta.window?.endRow ?? window.endRow);
      const latestStart = Math.max(overlapStart, overlapEnd - meta.span);
      const idealRow = meta.template.orderByShiftStart
        ? orderedIdealRow(emp, overlapStart, latestStart)
        : overlapStart <= latestStart
          ? (overlapStart + latestStart) / 2
          : overlapStart;
      const edgeAt = (row: number) => getShiftEdgePenalty(meta, emp, { startRow: row, span: spanAt(meta, row) || meta.span });
      const peakAt = (row: number) => {
        const span = spanAt(meta, row);
        return span ? board.peakConcurrency(meta.id, { startRow: row, span }) : Number.POSITIVE_INFINITY;
      };

      return candidateRows
        .filter((row) => {
          const span = spanAt(meta, row);
          if (!span) return false;
          const range = { startRow: row, span };
          return (
            isFree(emp, range, meta) &&
            !board.exceedsConcurrentLimit(meta.id, range, concurrentLimit) &&
            !exceedsConsecutiveLimit(meta, col, range) &&
            fitsStartOrder(emp, row)
          );
        })
        .sort((a, b) => {
          const peakA = peakAt(a);
          const peakB = peakAt(b);
          if (peakA !== peakB) return peakA - peakB;
          const edgeDiff = edgeAt(a) - edgeAt(b);
          if (edgeDiff !== 0) return edgeDiff;
          if (meta.template.orderByShiftStart) {
            const orderDiff = Math.abs(a - idealRow) - Math.abs(b - idealRow);
            if (orderDiff !== 0) return orderDiff;
          }
          const variantDiff = getRowVariantRank(candidateRows, a) - getRowVariantRank(candidateRows, b);
          if (variantDiff !== 0) return variantDiff;
          const distanceDiff = Math.abs(a - idealRow) - Math.abs(b - idealRow);
          if (distanceDiff !== 0) return distanceDiff;
          return a - b;
        });
    };

    const backtrack = (remaining: RosterEmployee[], concurrentLimit: number): boolean => {
      if (!remaining.length) return true;

      // Place the most constrained employee first.
      let bestIndex = -1;
      let bestRows: number[] | null = null;
      for (let index = 0; index < remaining.length; index += 1) {
        const rows = getCandidateRowsForEmployee(remaining[index], concurrentLimit);
        if (rows.length === 0) return false;
        if (bestRows === null || rows.length < bestRows.length) {
          bestRows = rows;
          bestIndex = index;
        }
      }
      if (bestIndex < 0 || !bestRows) return false;

      const emp = remaining[bestIndex];
      const col = colOf(emp);
      const nextRemaining = remaining.slice(0, bestIndex).concat(remaining.slice(bestIndex + 1));
      const rankedRows = bestRows
        .map((row) => {
          const span = spanAt(meta, row);
          if (!span) return null;
          const blockedRange = { startRow: row, span };
          return {
            row,
            span,
            edgePenalty: getShiftEdgePenalty(meta, emp, blockedRange),
            orderDistance: meta.template.orderByShiftStart ? Math.abs(row - orderedIdealRowFor(meta, emp)) : 0,
            futureAvailability: getFutureMinimumAvailabilityCounts(emp, blockedRange, futureMinimumMetas),
            coverageAvailability: getCoverageAvailabilityStats(emp, blockedRange, coverageMetas),
          };
        })
        .filter((entry): entry is NonNullable<typeof entry> => !!entry)
        .sort((a, b) => {
          const riskDiff = compareCoverageRisk(a.coverageAvailability, b.coverageAvailability);
          if (riskDiff !== 0) return riskDiff;
          // Away from the very start and end of the shift, where the task asks for that.
          if (a.edgePenalty !== b.edgePenalty) return a.edgePenalty - b.edgePenalty;
          if (a.orderDistance !== b.orderDistance) return a.orderDistance - b.orderDistance;
          const coverageDiff = compareCoverageAvailability(a.coverageAvailability, b.coverageAvailability);
          if (coverageDiff !== 0) return coverageDiff;
          const futureDiff = compareFutureMinimumAvailability(a.futureAvailability, b.futureAvailability);
          if (futureDiff !== 0) return futureDiff;
          const variantDiff = getRowVariantRank(candidateRows, a.row) - getRowVariantRank(candidateRows, b.row);
          if (variantDiff !== 0) return variantDiff;
          return a.row - b.row;
        });

      for (const { row, span } of rankedRows) {
        const task = placeTask(meta, col, row, span, emp.id);
        if (backtrack(nextRemaining, concurrentLimit)) return true;
        removeTask(meta, task, emp.id);
      }
      return false;
    };

    // Optional tasks first try to avoid doubling up, then accept the template's real limit.
    const preferredConcurrentLimit = getPreferredConcurrentLimit(meta.maxConcurrentPerTimeslot, {
      preferSolo: !meta.mustManned,
    });
    const tryLimits = () =>
      backtrack(pendingEmployees, preferredConcurrentLimit) ||
      (preferredConcurrentLimit !== meta.maxConcurrentPerTimeslot && backtrack(pendingEmployees, meta.maxConcurrentPerTimeslot));
    if (tryLimits()) return true;
    if (keepStartOrder) {
      keepStartOrder = false;
      if (tryLimits()) return true;
    }

    // No arrangement suits everyone, so give as many people as possible their slot,
    // most constrained first, rather than nobody.
    const remaining = [...pendingEmployees];
    while (remaining.length) {
      const options = remaining.map((emp) => ({ emp, rows: getCandidateRowsForEmployee(emp, meta.maxConcurrentPerTimeslot) }));
      options.sort((a, b) => (a.rows.length || Infinity) - (b.rows.length || Infinity));
      const next = options.find((option) => option.rows.length > 0);
      if (!next) {
        // Rather than miss a break, whoever has no spot far enough from the ends of
        // their shift gets it as far from them as it can go.
        const stuck = remaining.filter((emp) => !shiftEdgeRelaxed.has(`${meta.id}\u0000${emp.id}`));
        if (meta.template.shiftEdgeRequired && stuck.length) {
          stuck.forEach((emp) => shiftEdgeRelaxed.add(`${meta.id}\u0000${emp.id}`));
          continue;
        }
        break;
      }
      const span = spanAt(meta, next.rows[0]);
      placeTask(meta, colOf(next.emp), next.rows[0], span, next.emp.id);
      remaining.splice(remaining.indexOf(next.emp), 1);
    }
    return remaining.length === 0;
  };

  /** Covers every row of a must-be-manned template's window, one employee at a time. */
  const scheduleCoverage = (meta: TemplateMeta, window: RowWindow, futureMinimumMetas: TemplateMeta[]) => {
    const requiredRows = meta.hasFixedTimes ? meta.regularTimeRows : rowsBetween(window.startRow, window.endRow);
    const feasibleEmployeeCount = (row: number) => {
      const span = spanAt(meta, row, window.endRow);
      if (!span) return Number.POSITIVE_INFINITY;
      return employees.filter((emp) => canTakePlacement(meta, emp, { startRow: row, span })).length;
    };
    // With a daily limit that can't cover every row, spend placements on the hardest rows first.
    const orderedRequiredRows =
      meta.regularTimeRows.length === 0 && Number.isFinite(meta.limitPerDay) && meta.limitPerDay < requiredRows.length
        ? [...requiredRows].sort((a, b) => {
            const feasibleA = feasibleEmployeeCount(a);
            const feasibleB = feasibleEmployeeCount(b);
            return feasibleA !== feasibleB ? feasibleA - feasibleB : b - a;
          })
        : requiredRows;

    for (const row of orderedRequiredRows) {
      if (board.getTotal(meta.id) >= meta.limitPerDay) break;
      const requiredSpan = spanAt(meta, row, window.endRow);
      if (!requiredSpan) continue;
      const alreadyCovered =
        meta.regularTimeRows.length > 0 ? hasBlockForTime(meta, row) : board.isTypeCoveredAt(meta.id, row);
      if (alreadyCovered) continue;
      // If nobody is free for a full block (a briefing may be in the way), cover with a shorter one.
      const spans = meta.allowShrink
        ? rowsBetween(meta.minSpan, requiredSpan + 1).reverse()
        : [requiredSpan];
      // Rotate people off after a stint; only keep someone on longer if nobody else can cover.
      let placed = false;
      for (const ignoreConsecutiveLimit of [false, true]) {
        for (const span of spans) {
          const picked = pickPlacementForRow(meta, row, span, orderedRequiredRows, {
            futureMinimumMetas,
            ignoreConsecutiveLimit,
          });
          if (!picked) continue;
          placeTask(meta, picked.col, row, span, picked.emp.id);
          placed = true;
          break;
        }
        if (placed) break;
      }
      if (!placed && meta.regularTimeRows.length === 0 && meta.allowShrink) coverFromTourWaiting(meta, row);
    }
  };

  const schedulePrimaryMeta = (
    meta: TemplateMeta,
    futureMinimumMetas: TemplateMeta[] = [],
    coverageMetas: TemplateMeta[] = []
  ) => {
    const window = meta.window;
    if (!window) return;

    // Cover comes first; any spare time on the task is shared out with the floor tasks later.
    if (meta.mustManned) {
      scheduleCoverage(meta, window, futureMinimumMetas);
      return;
    }
    if (isAutofillFillerTemplate(meta)) return;
    // Switched off as a floor task with nothing else saying when: only added by hand.
    if (meta.floorTask === false && !meta.hasFixedTimes && meta.minPerEmp <= 0 && !Number.isFinite(meta.limitPerDay)) return;

    const candidateRows =
      meta.regularTimeRows.length > 0
        ? meta.regularTimeRows
        : rowsBetween(window.startRow, window.endRow).filter((row) => !!spanAt(meta, row, window.endRow));
    if (candidateRows.length === 0) return;

    if (meta.minPerEmp > 0 && !assignMinimumsForMeta(meta, candidateRows, futureMinimumMetas, coverageMetas)) {
      const unmetEmployees = employees
        .filter((emp) => shiftCanFit(meta, emp) && board.getEmpCount(meta.id, emp.id) < meta.minPerEmp)
        .map((emp) => emp.name);
      if (unmetEmployees.length) unmetMinimums.push(`${meta.template.name}: ${unmetEmployees.join(", ")}`);
      return;
    }

    const desiredCount = getDesiredPlacements(meta, candidateRows);
    while (board.getTotal(meta.id) < desiredCount && board.getTotal(meta.id) < meta.limitPerDay) {
      const picked = collectPlacementCandidatesForMeta(meta, candidateRows, {
        futureMinimumMetas,
        coverageMetas,
        singlePerRow: meta.hasFixedTimes,
      })[0];
      if (!picked) break;
      placeTask(meta, picked.col, picked.row, picked.span, picked.emp.id);
    }
  };

  // ---- Pass 4: all-hands and overriding tasks ----

  /** Places a task that may clear other work out of its way, unless that work is protected. */
  const placeFinalTask = (meta: TemplateMeta, emp: RosterEmployee, row: number, span: number) => {
    const col = colOf(emp);
    const range = { startRow: row, span };
    const blockedRange = getProtectedRangeForMeta(meta, row, span);
    if (!isQualified(meta, emp.id) || exceedsConsecutiveLimit(meta, col, range)) return false;
    // Nothing is placed over a locked block, not even a task that takes priority.
    if (board.column(col).some((task) => isTaskLocked(task) && rangesOverlap(range, task))) return false;
    if (meta.overwriteExistingTasks) {
      if (hasProtectedMinimumConflict(col, blockedRange)) return false;
      if (meta.protectsTourWindow && getProtectedTaskConflict(col, blockedRange)) return false;
      if (!meta.protectsTourWindow && board.column(col).some((task) => {
        const protectedRange = getProtectedRangeForTask(task);
        return !!protectedRange && rangesOverlap(blockedRange, protectedRange);
      })) {
        return false;
      }
      const supportBlocked =
        meta.protectsTourWindow &&
        getSupportRangesForProtectedMeta(meta, row, span).some((supportRange) => !board.isRangeFree(col, supportRange));
      if (supportBlocked) return false;
      board.clipColumnAround(col, blockedRange);
    } else if (!isFree(emp, range, meta)) {
      return false;
    }
    placeTask(meta, col, row, span, emp.id);
    return true;
  };

  const scheduleAttendedByAllMeta = (meta: TemplateMeta) => {
    const candidateRows = getCandidateRowsForMeta(meta);
    const desiredPlacements = getDesiredPlacements(meta, candidateRows);
    let placementsMade = 0;

    for (const row of candidateRows) {
      if (placementsMade >= desiredPlacements) break;
      const span = spanAt(meta, row);
      if (!span) continue;
      const attendees = getEligibleEmployeesForRow(meta, row, span);
      if (!attendees.length) continue;
      if (!meta.overwriteExistingTasks && attendees.some((emp) => !isFree(emp, { startRow: row, span }, meta))) continue;
      attendees.forEach((emp) => placeFinalTask(meta, emp, row, span));
      placementsMade += 1;
    }
  };

  const scheduleOverrideMeta = (meta: TemplateMeta) => {
    const candidateRows = getCandidateRowsForMeta(meta);
    const desiredPlacements = getDesiredPlacements(meta, candidateRows);

    for (const row of candidateRows) {
      if (board.getTotal(meta.id) >= desiredPlacements) break;
      if (board.getTotal(meta.id) >= meta.limitPerDay) break;
      const span = spanAt(meta, row);
      if (!span) continue;
      const range = { startRow: row, span };

      const sortedEmployees = getEligibleEmployeesForRow(meta, row, span)
        .filter((emp) => board.getEmpCount(meta.id, emp.id) < meta.maxPerEmp)
        .sort((a, b) => {
          if (isTourMeta(meta)) {
            const tourDiff = compareTourPressure(meta, { emp: a, range }, { emp: b, range });
            if (tourDiff !== 0) return tourDiff;
          }
          const conflictDiff = board.conflictCount(colOf(a), range) - board.conflictCount(colOf(b), range);
          if (conflictDiff !== 0) return conflictDiff;
          const countDiff = board.getEmpCount(meta.id, a.id) - board.getEmpCount(meta.id, b.id);
          if (countDiff !== 0) return countDiff;
          return compareRotation(a, b);
        });

      let placed = false;
      for (const emp of sortedEmployees) {
        if (!meta.overwriteExistingTasks && !isFree(emp, range, meta)) continue;
        if (placeFinalTask(meta, emp, row, span)) {
          placed = true;
          break;
        }
      }
      if (!placed) placeWithWaitingHandOver(meta, sortedEmployees, row, span);

      if (meta.protectsTourWindow && !hasBlockForTime(meta, row)) {
        protectedTaskFailures.push(`${meta.template.name} ${timeRangeForSpan(row, span)}`);
      }
    }
  };

  // ---- Tasks that go with one of several others ----

  /** Once per person, beside the first of its partners (in the order listed) that has room. */
  const placeEitherPairedTasks = () => {
    for (const { meta, anchorIds } of eitherPairedMetas) {
      const span = pairedSpan(meta);
      const before = meta.template.pairedPosition === "before";
      for (const emp of employees) {
        if (!isQualified(meta, emp.id) || board.getEmpCount(meta.id, emp.id) > 0) continue;
        const col = colOf(emp);
        const spot = anchorIds
          .flatMap((anchorId) =>
            board
              .column(col)
              .filter((task) => task.type === anchorId)
              .sort((a, b) => a.startRow - b.startRow)
              .map((task) => ({ startRow: before ? task.startRow - span : task.startRow + task.span, span }))
          )
          .find((range) => isWithinShift(emp, range) && board.isRangeFree(col, range) && !breaksRequiredShiftEdge(meta, emp, range));
        if (spot) placeTask(meta, col, spot.startRow, spot.span, emp.id);
        else if (moveToMakeRoom) moveAnchorToMakeRoom(meta, anchorIds, emp, span, before);
      }
    }
  };

  /**
   * When there's no room beside any of a person's partner blocks, moves one of
   * them (within its own time range, into free time only) to where there is.
   * Blocks at set times, locked blocks and ones with their own paired tasks stay put.
   */
  const moveAnchorToMakeRoom = (
    meta: TemplateMeta,
    anchorIds: string[],
    emp: RosterEmployee,
    span: number,
    before: boolean
  ) => {
    const col = colOf(emp);
    for (const anchorId of anchorIds) {
      const anchorMeta = templatesToSchedule.find((entry) => entry.id === anchorId);
      if (!anchorMeta || anchorMeta.hasFixedTimes) continue;
      const anchorTasks = board
        .column(col)
        .filter((task) => task.type === anchorId && !isTaskLocked(task) && !pairedTasksByAnchor.get(task.id)?.length);
      for (const task of anchorTasks) {
        const countAs = { templateId: anchorId, empId: emp.id };
        board.remove(task, countAs);
        const candidates = anchorMeta.windows
          .flatMap((window) => rowsBetween(window.startRow, window.endRow - task.span + 1))
          .map((row) => ({
            anchor: { startRow: row, span: task.span },
            both: { startRow: before ? row - span : row, span: task.span + span },
          }))
          .filter(
            ({ anchor, both }) =>
              both.startRow >= MIN_ROW &&
              isWithinShift(emp, both) &&
              board.isRangeFree(col, both) &&
              !breaksRequiredShiftEdge(anchorMeta, emp, anchor) &&
              !board.exceedsConcurrentLimit(anchorId, anchor, anchorMeta.maxConcurrentPerTimeslot)
          )
          .sort(
            (a, b) =>
              getShiftEdgePenalty(anchorMeta, emp, a.anchor) - getShiftEdgePenalty(anchorMeta, emp, b.anchor) ||
              Math.abs(a.anchor.startRow - task.startRow) - Math.abs(b.anchor.startRow - task.startRow) ||
              a.anchor.startRow - b.anchor.startRow
          );
        const best = candidates[0];
        if (!best) {
          board.addExisting(task, countAs);
          continue;
        }
        placeTask(anchorMeta, col, best.anchor.startRow, best.anchor.span, emp.id);
        if (board.getEmpCount(meta.id, emp.id) === 0) {
          const pairedStart = before ? best.anchor.startRow - span : best.anchor.startRow + best.anchor.span;
          placeTask(meta, col, pairedStart, span, emp.id);
        }
        return;
      }
    }
  };

  // ---- Pass 5: spread spare time across floor tasks ----
  // Works through the day slot by slot for everyone at once, so floor tasks are
  // shared out instead of the first person in each column taking the best one.

  const fillTemplates = templatesForPrimaryPass.filter(isAutofillFillerTemplate);
  const floorRowsByEmp = new Map<EmployeeId, number>();
  /** Time on capped floor tasks, which are scarce and so shared out in turn. */
  const cappedRowsByEmp = new Map<EmployeeId, number>();
  const floorRowsByEmpTask = new Map<string, number>();
  const floorKey = (empId: EmployeeId, metaId: string) => `${empId}\u0000${metaId}`;

  const floorOptionsFor = (
    emp: RosterEmployee,
    row: number,
    freeUntil: number,
    ignoreEmpLimit: boolean,
    ignoreConsecutiveLimit = false
  ) => {
    const col = colOf(emp);
    return fillTemplates.flatMap((meta) => {
      if (!isQualified(meta, emp.id)) return [];
      if (board.getTotal(meta.id) >= meta.limitPerDay) return [];
      const rangeEnd = windowEndAt(meta, row);
      if (rangeEnd === null) return [];
      if (!ignoreEmpLimit && board.getEmpCount(meta.id, emp.id) >= meta.maxPerEmp) return [];
      const span = resolveAutofillPlacementSpan({
        baseSpan: meta.allowShrink ? meta.maxConsecutiveSpan : meta.span,
        availableSpan: Math.min(freeUntil - pairedRowsAfter(meta, emp.id), rangeEnd) - row,
        allowShrink: meta.allowShrink,
        minSpan: meta.minSpan,
        maxConsecutiveSpan: meta.maxConsecutiveSpan,
      });
      if (!span) return [];
      if (!ignoreConsecutiveLimit && exceedsConsecutiveLimit(meta, col, { startRow: row, span })) return [];
      // Don't leave a single slot before the next fixed thing, too short for any
      // task with a shortest time in one go: run one slot longer instead, as long
      // as that stays within the task's longest time in one go.
      const freeAfter = Math.min(freeUntil - pairedRowsAfter(meta, emp.id), rangeEnd) - (row + span);
      const canRunLonger =
        meta.allowShrink &&
        meta.minConsecutiveSpan > 1 &&
        freeAfter === 1 &&
        !exceedsConsecutiveLimit(meta, col, { startRow: row, span: span + 1 });
      const fullSpan = canRunLonger ? span + 1 : span;
      const range = { startRow: row, span: fullSpan };
      if (board.exceedsConcurrentLimit(meta.id, range, meta.maxConcurrentPerTimeslot)) return [];
      if (!getPairedRanges(meta, range, emp.id).every((paired) => isFree(emp, paired.range))) return [];
      const capped = Number.isFinite(meta.maxConcurrentPerTimeslot);
      const previous = board.neighbours(col, range).prev;
      const runSoFar =
        previous?.type === meta.id && previous.startRow + previous.span === row
          ? board.consecutiveSpan(col, meta.id, previous)
          : 0;
      return [
        {
          meta,
          span: fullSpan,
          // Shorter than its shortest time in one go, and not carrying on a stint.
          short: runSoFar === 0 && fullSpan < meta.minConsecutiveSpan,
          capped,
          // They've only just started it: carry on until its shortest time in one go.
          belowMinimum: runSoFar > 0 && runSoFar < meta.minConsecutiveSpan,
          load: capped ? board.peakConcurrency(meta.id, range) / meta.maxConcurrentPerTimeslot : 0,
          headcount: board.peakConcurrency(meta.id, range),
          repeatsPrevious: board.neighbours(col, range).prev?.type === meta.id,
          doneAlready: floorRowsByEmpTask.get(floorKey(emp.id, meta.id)) ?? 0,
          order: getRotatedRank(fillTemplates.indexOf(meta), fillTemplates.length, variant),
        },
      ];
    });
  };

  type FloorOption = ReturnType<typeof floorOptionsFor>[number];
  const compareFloorOptions = (a: FloorOption, b: FloorOption) =>
    Number(b.belowMinimum) - Number(a.belowMinimum) ||
    // A slot too short for a task's shortest time in one go goes to a task without one (like Roam).
    Number(a.short) - Number(b.short) ||
    // Capped floor tasks with room come first; uncapped ones only soak up what's left.
    Number(a.capped === false) - Number(b.capped === false) ||
    a.load - b.load ||
    // Move people on after a stint rather than repeating the same task.
    Number(a.repeatsPrevious) - Number(b.repeatsPrevious) ||
    // Spread spare people across tasks rather than piling them onto one.
    a.headcount - b.headcount ||
    a.doneAlready - b.doneAlready ||
    a.order - b.order;

  const spreadFloorTime = () => {
    if (!fillTemplates.length) return;
    for (let row = MIN_ROW; row < maxRowEx; row += 1) {
      const waiting = employees
        .filter((emp) => isWithinShift(emp, { startRow: row, span: 1 }) && board.isRangeFree(colOf(emp), { startRow: row, span: 1 }))
        // Whoever has had the least time on the scarce (capped) tasks picks first.
        .sort(
          (a, b) =>
            (cappedRowsByEmp.get(a.id) ?? 0) - (cappedRowsByEmp.get(b.id) ?? 0) ||
            (floorRowsByEmp.get(a.id) ?? 0) - (floorRowsByEmp.get(b.id) ?? 0) ||
            compareRotation(a, b)
        );

      for (const emp of waiting) {
        const window = getEmployeeWindow(emp)!;
        const freeUntil = board.freeSegments(colOf(emp), row, window.endRow)[0]?.endRow ?? row;
        if (freeUntil <= row) continue;
        // Respect per-person limits and stint lengths when possible; otherwise fill anyway rather than leave a hole.
        let options = floorOptionsFor(emp, row, freeUntil, false);
        if (!options.length) options = floorOptionsFor(emp, row, freeUntil, true);
        let compare = compareFloorOptions;
        if (!options.length) {
          options = floorOptionsFor(emp, row, freeUntil, true, true);
          // Every option runs past its time in one go, so stretch a task nobody
          // relies on (like Gallery) rather than a must-be-manned one (like Front Desk).
          compare = (a, b) =>
            Number(a.meta.mustManned) - Number(b.meta.mustManned) ||
            Number(a.capped) - Number(b.capped) ||
            compareFloorOptions(a, b);
        }
        const picked = options.sort(compare)[0];
        if (!picked) continue;
        placeTask(picked.meta, colOf(emp), row, picked.span, emp.id);
        floorRowsByEmp.set(emp.id, (floorRowsByEmp.get(emp.id) ?? 0) + picked.span);
        if (picked.capped) cappedRowsByEmp.set(emp.id, (cappedRowsByEmp.get(emp.id) ?? 0) + picked.span);
        const key = floorKey(emp.id, picked.meta.id);
        floorRowsByEmpTask.set(key, (floorRowsByEmpTask.get(key) ?? 0) + picked.span);
      }
    }
  };

  // ---- Pass 6: tidy up by swapping blocks ----
  // Once the day is full, a few swaps can fix what placing one block at a time
  // can't: a stint that ran past its time in one go, or a task placed away from
  // the tasks it should sit between. A swap is only kept if every block it moves
  // still fits all its rules, and cover is never lost.

  const fillTemplateIds = new Set(fillTemplates.map((meta) => meta.id));
  const metaById = new Map(templatesToSchedule.map((meta) => [meta.id, meta]));
  /** Tasks placed beside another (like admin after a break), which only move along with it. */
  const pairedMetaById = new Map(
    [...Array.from(pairedMetasByAnchor.values()).flat(), ...eitherPairedMetas.map((entry) => entry.meta)].map((meta) => [meta.id, meta])
  );
  const anyMetaFor = (type: string) => metaById.get(type) ?? pairedMetaById.get(type);
  const empIdAt = (col: number) => employeeByCol.get(col)!.id;
  const countAs = (task: GridTask) => ({ templateId: task.type, empId: empIdAt(task.col) });

  /** A floor block autofill placed that it may move: not locked, with nothing placed alongside it. */
  const isMovableFloorBlock = (task: GridTask) =>
    fillTemplateIds.has(task.type) && !isTaskLocked(task) && !pairedTasksByAnchor.get(task.id)?.length;

  const taskAt = (col: number, row: number) =>
    board.column(col).find((task) => row >= task.startRow && row < task.startRow + task.span) ?? null;

  /**
   * Cuts a movable floor block that runs across the row into two, so part of it
   * can be swapped. Floor tasks have no set length, and pieces of the same task
   * join up again at the end.
   */
  const splitBlockAt = (col: number, row: number, movable: (task: GridTask) => boolean = isMovableFloorBlock) => {
    const task = board
      .column(col)
      .find((entry) => entry.startRow < row && entry.startRow + entry.span > row && movable(entry));
    if (!task || !metaById.get(task.type)?.allowShrink) return;
    const { id: _id, ...rest } = task;
    board.remove(task, countAs(task));
    board.add({ ...rest, span: row - task.startRow }, countAs(task));
    board.add({ ...rest, startRow: row, span: task.startRow + task.span - row }, countAs(task));
  };

  /** The blocks in the range, if every one is a movable floor block lying wholly inside it. */
  const movableBlocksIn = (col: number, range: RowRange, canMove: (task: GridTask) => boolean = isMovableFloorBlock) => {
    splitBlockAt(col, range.startRow, canMove);
    splitBlockAt(col, range.startRow + range.span, canMove);
    const blocks = board.column(col).filter((task) => rangesOverlap(range, task));
    const movable = blocks.every(
      (task) =>
        canMove(task) && task.startRow >= range.startRow && task.startRow + task.span <= range.startRow + range.span
    );
    return movable ? blocks : null;
  };

  type BlockMove = { task: GridTask; toCol: number; toRow: number };

  /** Rows of the task's stints, in these columns, past its time in one go. */
  const stintExcess = (cols: number[], type: string) => {
    const limit = metaById.get(type)?.maxConsecutiveSpan ?? 0;
    if (limit <= 0) return 0;
    let excess = 0;
    for (const col of cols) {
      let runEnd = -1;
      let runLength = 0;
      for (const task of board.column(col).filter((entry) => entry.type === type)) {
        runLength = task.startRow === runEnd ? runLength + task.span : task.span;
        runEnd = task.startRow + task.span;
        excess += Math.max(0, Math.min(task.span, runLength - limit));
      }
    }
    return excess;
  };

  /** The block keeps to its task's rules where it now sits. */
  const blockStillFits = (task: GridTask) => {
    const meta = anyMetaFor(task.type);
    const emp = employeeByCol.get(task.col);
    if (!meta || !emp) return false;
    const end = windowEndAt(meta, task.startRow);
    return (
      isQualified(meta, emp.id) &&
      isWithinShift(emp, task) &&
      !breaksRequiredShiftEdge(meta, emp, task) &&
      end !== null &&
      task.startRow + task.span <= end &&
      board.conflictCount(task.col, task) === 1 &&
      // Blocks of a task without a set length can be cut up, so only count those with one.
      (meta.allowShrink || board.getEmpCount(meta.id, emp.id) <= meta.maxPerEmp) &&
      !(Number.isFinite(meta.maxConcurrentPerTimeslot) && board.peakConcurrency(meta.id, task) > meta.maxConcurrentPerTimeslot)
    );
  };

  /** Rows of must-be-manned cover nobody is on. */
  const uncoveredCoverRows = () =>
    coverageTemplates.reduce((sum, meta) => {
      if (!meta.window || meta.hasFixedTimes) return sum;
      return (
        sum +
        rowsBetween(meta.window.startRow, meta.window.endRow).filter(
          (row) => windowEndAt(meta, row) !== null && !board.isTypeCoveredAt(meta.id, row)
        ).length
      );
    }, 0);

  // Tasks that should sit between others (like a survey between Front Desk and breaks).
  const betweenMetas = templatesToSchedule
    .map((meta) => ({ meta, ids: new Set(getBetweenTaskIds(meta.template)) }))
    .filter((entry) => entry.ids.size > 0 && !entry.meta.hasFixedTimes);
  const betweenIdsByType = new Map(betweenMetas.map((entry) => [entry.meta.id, entry.ids]));

  /** How many sides of the block (0-2) touch one of the tasks it should sit between. */
  const sidesBetween = (task: GridTask) => {
    const ids = betweenIdsByType.get(task.type);
    if (!ids) return 0;
    const side = metaById.get(task.type)?.template.betweenSide;
    const before = taskAt(task.col, task.startRow - 1);
    const after = taskAt(task.col, task.startRow + task.span);
    // "after" means it follows straight on from one of them, so only the slot before it counts.
    return (
      (side === "before" ? 0 : Number(!!before && ids.has(before.type))) +
      (side === "after" ? 0 : Number(!!after && ids.has(after.type)))
    );
  };
  /** How many sides need one of its tasks: 2 for both, 1 for straight after or before one. */
  const sidesWanted = (type: string) => {
    const side = metaById.get(type)?.template.betweenSide;
    return side === "after" || side === "before" ? 1 : 2;
  };

  /** Sides of between-tasks touching their partners, across the columns. */
  const betweenScore = (cols: number[]) =>
    cols.reduce(
      (sum, col) => sum + board.column(col).filter((task) => betweenIdsByType.has(task.type)).reduce((n, task) => n + sidesBetween(task), 0),
      0
    );

  /**
   * Makes the moves (a block may also change task on the way) if every moved
   * block still fits and cover holds. Returns how to undo them, or null when
   * they don't fit and nothing changed.
   */
  const applyMoves = (
    moves: (BlockMove & { toType?: string })[],
    /** Tasks whose stints mustn't run on past their time in one go any more than before. */
    keepsStints: (type: string) => boolean = () => true
  ) => {
    const coverBefore = uncoveredCoverRows();
    const cols = Array.from(new Set(moves.flatMap(({ task, toCol }) => [task.col, toCol])));
    const types = Array.from(new Set(moves.flatMap(({ task, toType }) => [task.type, toType ?? task.type]))).filter(keepsStints);
    const excessBefore = types.map((type) => stintExcess(cols, type));
    moves.forEach(({ task }) => board.remove(task, countAs(task)));
    const placed = moves.map(({ task, toCol, toRow, toType }) => {
      const { id: _id, ...rest } = task;
      const employeeId = empIdAt(toCol);
      const type = toType ?? task.type;
      const retyped = type !== task.type ? metaById.get(type) : null;
      return board.add(
        {
          ...rest,
          ...(retyped ? { type, label: retyped.template.name || type, color: retyped.template.color || colorForType(type) } : {}),
          col: toCol,
          startRow: toRow,
          employeeId,
        },
        { templateId: type, empId: employeeId }
      );
    });
    const undo = () => {
      placed.forEach((task) => board.remove(task, countAs(task)));
      moves.forEach(({ task }) => board.addExisting(task, countAs(task)));
    };
    // Cover holds, and no task's stints run on past their time in one go any more than before.
    const fits =
      placed.every(blockStillFits) &&
      uncoveredCoverRows() <= coverBefore &&
      types.every((type, index) => stintExcess(cols, type) <= excessBefore[index]);
    if (!fits) {
      undo();
      return null;
    }
    return undo;
  };

  /** Tries the moves, keeping them only if they fit and `better` agrees. */
  const trySwap = (moves: (BlockMove & { toType?: string })[], better: () => boolean) => {
    const undo = applyMoves(moves);
    if (!undo) return false;
    if (better()) return true;
    undo();
    return false;
  };

  const allCols = employees.map(colOf);
  /**
   * Must-be-manned stints (like Front Desk) are held to their time in one go;
   * others (like Gallery) may run a little over so a task can sit where it should.
   */
  const isMustMannedType = (type: string) => !!metaById.get(type)?.mustManned;

  /**
   * Shortens stints that ran past their time in one go by swapping part of one
   * with whatever floor task someone else has at the same time.
   */
  const splitLongStints = () => {
    for (const meta of fillTemplates) {
      if (meta.maxConsecutiveSpan <= 0) continue;
      for (const emp of employees) {
        const col = colOf(emp);
        const overLimit = () =>
          board
            .column(col)
            .filter((task) => task.type === meta.id)
            .reduce((sum, task) => sum + Math.max(0, board.consecutiveSpan(col, meta.id, task) - meta.maxConsecutiveSpan), 0);
        for (const task of board.column(col).filter((entry) => entry.type === meta.id && isMovableFloorBlock(entry))) {
          if (!board.column(col).includes(task)) continue;
          if (board.consecutiveSpan(col, meta.id, task) <= meta.maxConsecutiveSpan) continue;
          const overBefore = overLimit();
          const scoreBefore = betweenScore(allCols);
          for (const other of [...employees].sort(compareRotation)) {
            if (other.id === emp.id) continue;
            const otherCol = colOf(other);
            const theirs = movableBlocksIn(otherCol, task);
            if (!theirs || theirs.some((block) => block.type === meta.id)) continue;
            const moves = [
              { task, toCol: otherCol, toRow: task.startRow },
              ...theirs.map((block) => ({ task: block, toCol: col, toRow: block.startRow })),
            ];
            if (trySwap(moves, () => overLimit() < overBefore && betweenScore(allCols) >= scoreBefore)) break;
          }
        }
      }
    }
  };

  /**
   * Puts one of the task's partners on each side of it where there isn't one:
   * the floor block beside it becomes a partner floor task (like Front Desk)
   * if there's room on that, or swaps with someone on one at the same time.
   */
  const fillSidesWithPartners = (task: GridTask) => {
    const ids = betweenIdsByType.get(task.type)!;
    const partnerFloorTypes = fillTemplates.filter((meta) => ids.has(meta.id)).map((meta) => meta.id);
    const undos: (() => void)[] = [];
    for (const row of [task.startRow - 1, task.startRow + task.span]) {
      // Only the slot right beside it needs to change.
      splitBlockAt(task.col, row);
      splitBlockAt(task.col, row + 1);
      const beside = taskAt(task.col, row);
      if (!beside || ids.has(beside.type) || !isMovableFloorBlock(beside)) continue;
      const scoreBefore = betweenScore(allCols);
      const better = () => betweenScore(allCols) > scoreBefore;
      let done = false;
      for (const type of partnerFloorTypes) {
        const undo = applyMoves([{ task: beside, toCol: beside.col, toRow: beside.startRow, toType: type }], isMustMannedType);
        if (!undo) continue;
        if (better()) {
          undos.push(undo);
          done = true;
          break;
        }
        undo();
      }
      if (done) continue;
      for (const other of [...employees].sort(compareRotation)) {
        const otherCol = colOf(other);
        if (otherCol === task.col) continue;
        const theirs = movableBlocksIn(otherCol, beside);
        if (!theirs || !theirs.some((block) => ids.has(block.type))) continue;
        const undo = applyMoves(
          [
            { task: beside, toCol: otherCol, toRow: beside.startRow },
            ...theirs.map((block) => ({ task: block, toCol: task.col, toRow: block.startRow })),
          ],
          isMustMannedType
        );
        if (!undo) continue;
        if (better()) {
          undos.push(undo);
          break;
        }
        undo();
      }
    }
    return undos;
  };

  /**
   * Gets each task that should sit between others (like a survey between Front
   * Desk stints and breaks) touching them on as many sides as possible: first
   * where it is, then by moving it within the same person's day, swapping places
   * with the floor tasks there. Where that's required and no spot touches on
   * both sides, the task is left out.
   */
  const placeBetweenPartners = () => {
    for (const { meta } of betweenMetas) {
      for (const emp of employees) {
        const col = colOf(emp);
        for (const original of board.column(col).filter((entry) => entry.type === meta.id && !isTaskLocked(entry))) {
          if (pairedTasksByAnchor.get(original.id)?.length) continue;
          fillSidesWithPartners(original);
          let current = original;
          let bestScore = betweenScore(allCols);
          const startRows = meta.windows
            .flatMap((window) => rowsBetween(window.startRow, window.endRow - current.span + 1))
            .filter((row) => Math.abs(row - original.startRow) >= original.span)
            .filter(
              (row) =>
                isWithinShift(emp, { startRow: row, span: original.span }) &&
                !breaksRequiredShiftEdge(meta, emp, { startRow: row, span: original.span })
            )
            .sort((a, b) => Math.abs(a - original.startRow) - Math.abs(b - original.startRow) || a - b);
          for (const row of startRows) {
            if (sidesBetween(current) >= sidesWanted(current.type)) break;
            const blocks = movableBlocksIn(col, { startRow: row, span: current.span });
            if (!blocks) continue;
            const fromRow = current.startRow;
            const undoMove = applyMoves(
              [
                { task: current, toCol: col, toRow: row },
                ...blocks.map((block) => ({ task: block, toCol: col, toRow: block.startRow - row + fromRow })),
              ],
              isMustMannedType
            );
            if (!undoMove) continue;
            const moved = taskAt(col, row)!;
            const undoSides = fillSidesWithPartners(moved);
            const score = betweenScore(allCols);
            if (score > bestScore) {
              current = moved;
              bestScore = score;
            } else {
              undoSides.reverse().forEach((undo) => undo());
              undoMove();
            }
          }
          if (meta.template.betweenRequired && sidesBetween(current) < sidesWanted(current.type)) {
            board.remove(current, countAs(current));
            leftOutBetween.push(`${meta.template.name}: ${emp.name}`);
          }
        }
      }
    }
  };
  const leftOutBetween: string[] = [];

  // ---- Run the passes ----

  // Set-time tours only some people can do go first, fewest people first, so
  // school tours (which anyone can take) are fitted around them rather than
  // using up the only people who can do them.
  const fixedTimeMetas = templatesToSchedule.filter((meta) => meta.fixedTimeBlock);
  const qualifiedCount = (meta: TemplateMeta) => employees.filter((emp) => isQualified(meta, emp.id)).length;
  const restrictedTourMetas = fixedTimeMetas
    .filter((meta) => isTourMeta(meta) && (meta.template.qualifiedPersonIds?.length ?? 0) > 0)
    .sort((a, b) => qualifiedCount(a) - qualifiedCount(b));
  reserveFixedTimeBlocks(restrictedTourMetas);
  placeImportedSchoolTours();
  reserveFixedTimeBlocks(fixedTimeMetas.filter((meta) => !restrictedTourMetas.includes(meta)));

  const minimumTemplates = templatesForPrimaryPass.filter(isMinimumMeta);
  const coverageTemplates = templatesForPrimaryPass.filter((meta) => meta.mustManned);
  const otherPrimaryTemplates = templatesForPrimaryPass.filter(
    (meta) => !meta.mustManned && !isMinimumMeta(meta) && !isAutofillFillerTemplate(meta)
  );
  minimumTemplates.forEach((meta, index) =>
    schedulePrimaryMeta(meta, minimumTemplates.slice(index + 1), coverageTemplates)
  );
  // Breaks and other per-person tasks are in, so their partners go next, before cover fills the gaps.
  placeEitherPairedTasks();
  coverageTemplates.forEach((meta) => schedulePrimaryMeta(meta));
  otherPrimaryTemplates.forEach((meta) => schedulePrimaryMeta(meta));

  finalPassTemplates.forEach((meta) =>
    meta.attendedByAll ? scheduleAttendedByAllMeta(meta) : scheduleOverrideMeta(meta)
  );

  // Again, for partners placed since (like a task that takes priority).
  placeEitherPairedTasks();
  spreadFloorTime();
  splitLongStints();
  if (betweenMetas.length) {
    placeBetweenPartners();
    // Fill any time a left-out task freed up, then tidy stints the moves made.
    spreadFloorTime();
    splitLongStints();
  }

  // Floor tasks and flexible cover (like Front Desk) whose stints can be joined up.
  const joinableIds = new Set(
    templatesToSchedule
      .filter(
        (meta) =>
          fillTemplateIds.has(meta.id) ||
          (meta.mustManned && meta.allowShrink && !meta.hasFixedTimes && !meta.protectsTourWindow && !isTourMeta(meta))
      )
      .map((meta) => meta.id)
  );
  const isJoinableBlock = (task: GridTask) =>
    joinableIds.has(task.type) && !isTaskLocked(task) && !pairedTasksByAnchor.get(task.id)?.length;

  type Run = { type: string; col: number; startRow: number; span: number };
  /** Back-to-back blocks of the same task for one person, as stints. */
  const runsIn = (col: number) => {
    const runs: Run[] = [];
    for (const task of [...board.column(col)].sort((a, b) => a.startRow - b.startRow)) {
      const last = runs[runs.length - 1];
      if (last && last.type === task.type && last.startRow + last.span === task.startRow) last.span += task.span;
      else runs.push({ type: task.type, col, startRow: task.startRow, span: task.span });
    }
    return runs;
  };
  const isShortRun = (run: Run) => {
    const meta = metaById.get(run.type);
    return !!meta && joinableIds.has(run.type) && run.span < meta.minConsecutiveSpan;
  };
  /**
   * How far the day is from every stint's shortest and longest time in one go.
   * Running past the longest time counts far more than a stint cut short, so
   * nothing is ever joined into a stint longer than its task allows.
   */
  const stintScore = () => {
    let score = 0;
    for (const col of allCols) {
      for (const run of runsIn(col)) {
        if (!joinableIds.has(run.type)) continue;
        const meta = metaById.get(run.type)!;
        if (run.span < meta.minConsecutiveSpan) score += 4;
        // The longest time in one go is a firm limit: never trade it for a longer stint.
        if (meta.maxConsecutiveSpan > 0) score += 100 * Math.max(0, run.span - meta.maxConsecutiveSpan);
      }
    }
    return score;
  };

  /**
   * Joins stints shorter than their task's shortest time in one go: the scrap
   * becomes the task next to it, or swaps with what someone else is doing then.
   * A change is kept only if cover holds and the day gets closer to every
   * task's shortest and ideal times without losing a task's place between others.
   */
  const joinShortStints = () => {
    if (![...joinableIds].some((id) => (metaById.get(id)?.minConsecutiveSpan ?? 0) > 1)) return;
    for (let round = 0; round < 4; round += 1) {
      let improved = false;
      for (const col of allCols) {
        for (const run of runsIn(col)) {
          if (!isShortRun(run)) continue;
          const blocks = movableBlocksIn(col, run, isJoinableBlock);
          if (!blocks) continue;
          const scoreBefore = stintScore();
          const betweenBefore = betweenScore(allCols);
          const better = () => stintScore() < scoreBefore && betweenScore(allCols) >= betweenBefore;
          const neighbourTypes = [taskAt(col, run.startRow - 1), taskAt(col, run.startRow + run.span)]
            .filter((task): task is GridTask => !!task && joinableIds.has(task.type) && task.type !== run.type)
            .map((task) => task.type);
          const options: (BlockMove & { toType?: string })[][] = [
            ...Array.from(new Set(neighbourTypes)).map((type) =>
              blocks.map((task) => ({ task, toCol: col, toRow: task.startRow, toType: type }))
            ),
          ];
          // Or the slot beside it becomes this task, if that one's stint is long enough to spare it.
          for (const row of [run.startRow - 1, run.startRow + run.span]) {
            const beside = movableBlocksIn(col, { startRow: row, span: 1 }, isJoinableBlock);
            if (beside?.length === 1 && beside[0].type !== run.type) {
              options.push([{ task: beside[0], toCol: col, toRow: row, toType: run.type }]);
            }
          }
          // Or swap it, alone or with the slot either side, for what someone else is doing then.
          const windows: RowRange[] = [
            run,
            { startRow: run.startRow - 1, span: run.span + 1 },
            { startRow: run.startRow, span: run.span + 1 },
            { startRow: run.startRow - 1, span: run.span + 2 },
            // Just the slot beside it, for someone else's slot of this task.
            { startRow: run.startRow - 1, span: 1 },
            { startRow: run.startRow + run.span, span: 1 },
          ];
          for (const window of windows) {
            const mine = window === run ? blocks : movableBlocksIn(col, window, isJoinableBlock);
            if (!mine?.length) continue;
            for (const other of [...employees].sort(compareRotation)) {
              const otherCol = colOf(other);
              if (otherCol === col) continue;
              const theirs = movableBlocksIn(otherCol, window, isJoinableBlock);
              if (!theirs?.length) continue;
              options.push([
                ...mine.map((task) => ({ task, toCol: otherCol, toRow: task.startRow })),
                ...theirs.map((task) => ({ task, toCol: col, toRow: task.startRow })),
              ]);
            }
          }
          for (const option of options) {
            // An undone move puts back a copy of each block, so find them again by id.
            const moves = option.map((move) => ({
              ...move,
              task: board.column(move.task.col).find((task) => task.id === move.task.id)!,
            }));
            if (moves.some(({ task }) => !task)) continue;
            const undo = applyMoves(moves, () => false);
            if (!undo) continue;
            if (better()) {
              improved = true;
              break;
            }
            undo();
          }
        }
      }
      if (!improved) break;
    }
  };

  /**
   * For tasks that go in order of shift start (like lunch): where someone who
   * started earlier has theirs later than someone who started after them, the
   * two swap times, each swapping with the floor tasks at the other time.
   */
  const orderByShiftStart = () => {
    for (const meta of templatesToSchedule.filter((entry) => entry.template.orderByShiftStart)) {
      const startOf = (emp: RosterEmployee) => getEmployeeWindow(emp)?.startRow ?? 0;
      const blockOf = (emp: RosterEmployee) => board.column(colOf(emp)).find((task) => task.type === meta.id && !isTaskLocked(task));
      const outOfOrder = () => {
        let count = 0;
        for (const a of employees) {
          for (const b of employees) {
            const blockA = blockOf(a);
            const blockB = blockOf(b);
            if (blockA && blockB && startOf(a) < startOf(b) && blockA.startRow > blockB.startRow) count += 1;
          }
        }
        return count;
      };
      for (let round = 0; round < 3 && outOfOrder() > 0; round += 1) {
        // Move one person's to a time that puts them more in order, swapping with the floor tasks there.
        for (const emp of employees) {
          const block = blockOf(emp);
          if (!block) continue;
          const col = colOf(emp);
          const ideal = orderedIdealRowFor(meta, emp);
          const rows = meta.windows
            .flatMap((window) => rowsBetween(window.startRow, window.endRow - block.span + 1))
            .filter((row) => row !== block.startRow)
            .sort((a, b) => Math.abs(a - ideal) - Math.abs(b - ideal) || a - b);
          for (const row of rows) {
            const current = blockOf(emp);
            if (!current) break;
            const range = { startRow: row, span: current.span };
            if (rangesOverlap(range, current)) continue;
            const before = outOfOrder();
            const scoreBefore = stintScore();
            const betweenBefore = betweenScore(allCols);
            const there = movableBlocksIn(col, range, isJoinableBlock);
            if (!there) continue;
            const undo = applyMoves(
              [
                { task: current, toCol: col, toRow: row },
                ...there.map((task) => ({ task, toCol: col, toRow: task.startRow - row + current.startRow })),
              ],
              () => false
            );
            if (!undo) continue;
            if (outOfOrder() < before && betweenScore(allCols) >= betweenBefore && stintScore() <= scoreBefore + 4) break;
            undo();
          }
        }
        for (const early of employees) {
          for (const late of employees) {
            const mine = blockOf(early);
            const theirs = blockOf(late);
            if (!mine || !theirs || startOf(early) >= startOf(late) || mine.startRow <= theirs.startRow) continue;
            if (mine.span !== theirs.span) continue;
            const before = outOfOrder();
            const scoreBefore = stintScore();
            const betweenBefore = betweenScore(allCols);
            // Each person takes the other's time, and whatever they had then moves to their old time.
            const swapIn = (emp: RosterEmployee, block: GridTask, toRow: number) => {
              const col = colOf(emp);
              const range = { startRow: toRow, span: block.span };
              if (rangesOverlap(range, block)) return null;
              const there = movableBlocksIn(col, range, isJoinableBlock);
              if (!there) return null;
              return [
                { task: block, toCol: col, toRow },
                ...there.map((task) => ({ task, toCol: col, toRow: task.startRow - toRow + block.startRow })),
              ];
            };
            const earlyMoves = swapIn(early, mine, theirs.startRow);
            const lateMoves = swapIn(late, theirs, mine.startRow);
            if (!earlyMoves || !lateMoves) continue;
            const undo = applyMoves([...earlyMoves, ...lateMoves], () => false);
            if (!undo) continue;
            if (outOfOrder() < before && betweenScore(allCols) >= betweenBefore && stintScore() <= scoreBefore + 4) continue;
            undo();
          }
        }
      }
    }
  };

  /** Pairs of people whose order-by-shift-start tasks (like lunch) are the wrong way round. */
  const startOrderScore = () => {
    let count = 0;
    for (const meta of templatesToSchedule.filter((entry) => entry.template.orderByShiftStart)) {
      const placed = employees
        .map((emp) => ({
          start: getEmployeeWindow(emp)?.startRow ?? 0,
          block: board.column(colOf(emp)).find((task) => task.type === meta.id && !isTaskLocked(task)),
        }))
        .filter((entry) => entry.block);
      for (const a of placed) for (const b of placed) if (a.start < b.start && a.block!.startRow > b.block!.startRow) count += 1;
    }
    return count;
  };

  /** A block that may be moved a slot or two along to make room: not a floor task, tour, set-time or all-staff one. */
  const isNudgeableBlock = (task: GridTask) => {
    const meta = anyMetaFor(task.type);
    return (
      !!meta &&
      !isTaskLocked(task) &&
      !joinableIds.has(task.type) &&
      !meta.hasFixedTimes &&
      !meta.fixedTimeBlock &&
      !meta.attendedByAll &&
      !meta.overwriteExistingTasks &&
      !meta.protectsTourWindow &&
      !isTourMeta(meta)
    );
  };

  /** Groups of back-to-back nudgeable blocks in the column (like admin and a break), which move as one. */
  const nudgeUnitsIn = (col: number) => {
    const units: GridTask[][] = [];
    for (const task of [...board.column(col)].sort((a, b) => a.startRow - b.startRow)) {
      if (!isNudgeableBlock(task)) continue;
      const last = units[units.length - 1];
      const lastTask = last?.[last.length - 1];
      if (lastTask && lastTask.startRow + lastTask.span === task.startRow) last.push(task);
      else units.push([task]);
    }
    return units;
  };
  const NUDGE_SHIFTS = [-1, 1, -2, 2];

  /**
   * Moves the group of blocks along by `shift` slots, swapping with the floor
   * blocks there (which may change task, so they join up well where they land).
   * Keeps the move if it fits every rule and `accept` agrees; otherwise undoes it.
   */
  const tryNudge = (col: number, unit: GridTask[], shift: number, accept: () => boolean) => {
    const emp = employeeByCol.get(col)!;
    const start = unit[0].startRow;
    const end = unit[unit.length - 1].startRow + unit[unit.length - 1].span;
    // The slots the group moves into; their floor blocks move to the slots it leaves.
    const entered = shift > 0 ? { startRow: end, span: shift } : { startRow: start + shift, span: -shift };
    const there = movableBlocksIn(col, entered, isJoinableBlock);
    if (!there) return false;
    const edgeOf = (task: GridTask, row: number) =>
      getShiftEdgePenalty(anyMetaFor(task.type)!, emp, { startRow: row, span: task.span });
    const edgeBefore = unit.reduce((sum, task) => sum + edgeOf(task, task.startRow), 0);
    const edgeAfter = unit.reduce((sum, task) => sum + edgeOf(task, task.startRow + shift), 0);
    if (edgeAfter > edgeBefore) return false;
    const offset = shift > 0 ? start - end : end - start;
    for (const toType of [undefined, ...joinableIds]) {
      if (toType !== undefined && there.every((task) => task.type === toType)) continue;
      // After an earlier try was undone, the same blocks are back under the same ids.
      const current = (task: GridTask) => board.column(col).find((entry) => entry.id === task.id) ?? task;
      const undo = applyMoves([
        ...unit.map((task) => ({ task: current(task), toCol: col, toRow: task.startRow + shift })),
        ...there.map((task) => ({ task: current(task), toCol: col, toRow: task.startRow + offset, toType })),
      ]);
      if (!undo) continue;
      if (!accept()) {
        undo();
        continue;
      }
      // Keep the record of what was placed alongside each moved block.
      const find = (type: string, row: number) => board.column(col).find((entry) => entry.type === type && entry.startRow === row);
      for (const task of unit) {
        const paired = pairedTasksByAnchor.get(task.id);
        if (!paired) continue;
        pairedTasksByAnchor.delete(task.id);
        const moved = find(task.type, task.startRow + shift);
        if (!moved) continue;
        pairedTasksByAnchor.set(
          moved.id,
          paired.flatMap((entry) => {
            const placedPair = find(entry.task.type, entry.task.startRow + shift);
            return placedPair ? [{ meta: entry.meta, task: placedPair }] : [];
          })
        );
      }
      return true;
    }
    return false;
  };

  // Floor time between fixed blocks, re-cut into whole stints.
  const joinableMetas = () => [...joinableIds].map((id) => metaById.get(id)!).filter(Boolean);
  /** Shortest and longest stints any floor task allows, in rows. */
  const stintRange = () => {
    const metas = joinableMetas();
    return {
      shortest: Math.min(...metas.map((meta) => Math.max(1, meta.minConsecutiveSpan))),
      longest: Math.max(...metas.map((meta) => (meta.maxConsecutiveSpan > 0 ? meta.maxConsecutiveSpan : Infinity))),
    };
  };
  /** How many stints a stretch of floor time splits into, or null if it can't be split into whole ones. */
  const stintCountFor = (length: number) => {
    const { shortest, longest } = stintRange();
    for (let count = 1; count <= length; count += 1) {
      if (count * longest >= length) return count * shortest <= length ? count : null;
    }
    return null;
  };
  /** Stretches of the person's day filled with floor blocks autofill may change. */
  const floorStretchesIn = (col: number) => {
    const stretches: RowRange[] = [];
    const window = getEmployeeWindow(employeeByCol.get(col)!);
    if (!window) return stretches;
    for (let row = window.startRow; row < window.endRow; row += 1) {
      const task = taskAt(col, row);
      if (!task || !isJoinableBlock(task)) continue;
      const last = stretches[stretches.length - 1];
      if (last && last.startRow + last.span === row) last.span += 1;
      else stretches.push({ startRow: row, span: 1 });
    }
    return stretches;
  };
  const unsplittableStretches = (col: number) => floorStretchesIn(col).filter((stretch) => stintCountFor(stretch.span) === null).length;

  /**
   * Re-cuts a stretch of floor time into whole stints, each a task that allows
   * its length and has room then, keeping as much of what each slot was as it
   * can. Returns how to undo it, or null if it can't be done.
   */
  const recutStretch = (col: number, stretch: RowRange) => {
    const count = stintCountFor(stretch.span);
    if (count === null) return null;
    const emp = employeeByCol.get(col)!;
    if (!movableBlocksIn(col, stretch, isJoinableBlock)) return null;
    for (let row = stretch.startRow + 1; row < stretch.startRow + stretch.span; row += 1) splitBlockAt(col, row, isJoinableBlock);
    const slots = rowsBetween(stretch.startRow, stretch.startRow + stretch.span).map((row) => taskAt(col, row));
    if (slots.some((task) => !task || task.span !== 1)) return null;
    const undos: (() => void)[] = [];
    const undoAll = () => undos.reverse().forEach((undo) => undo());
    let previousType = taskAt(col, stretch.startRow - 1)?.type;
    let offset = 0;
    for (let index = 0; index < count; index += 1) {
      const length = Math.floor(stretch.span / count) + (index < stretch.span % count ? 1 : 0);
      const stintRows = rowsBetween(stretch.startRow + offset, stretch.startRow + offset + length);
      offset += length;
      // What each slot is now (earlier stints may have changed under new ids).
      const stintSlots = stintRows.map((row) => taskAt(col, row)!);
      const rowsOf = (type: string) => stintSlots.filter((task) => task.type === type).length;
      const nextType = index === count - 1 ? taskAt(col, stretch.startRow + stretch.span)?.type : undefined;
      const choices = joinableMetas()
        .filter(
          (meta) =>
            isQualified(meta, emp.id) &&
            length >= meta.minConsecutiveSpan &&
            (meta.maxConsecutiveSpan <= 0 || length <= meta.maxConsecutiveSpan) &&
            meta.id !== previousType &&
            meta.id !== nextType
        )
        .sort((a, b) => rowsOf(b.id) - rowsOf(a.id) || [...joinableIds].indexOf(a.id) - [...joinableIds].indexOf(b.id));
      let placedType: string | null = null;
      for (const meta of choices) {
        const moves = stintSlots
          .filter((task) => task.type !== meta.id)
          .map((task) => ({ task, toCol: col, toRow: task.startRow, toType: meta.id }));
        if (!moves.length) {
          placedType = meta.id;
          break;
        }
        // The stints either side aren't cut yet, so only the end result is judged on stint length.
        const undo = applyMoves(moves, () => false);
        if (undo) {
          undos.push(undo);
          placedType = meta.id;
          break;
        }
      }
      if (!placedType) {
        undoAll();
        return null;
      }
      previousType = placedType;
    }
    return undoAll;
  };

  /** Re-cuts every stretch of the person's floor time that holds a stint too short or too long. */
  const recutColumn = (col: number) => {
    const undos: (() => void)[] = [];
    for (const stretch of floorStretchesIn(col)) {
      const runs = runsIn(col).filter((run) => rangesOverlap(run, stretch));
      const untidy = runs.some((run) => {
        const meta = metaById.get(run.type);
        return !!meta && (isShortRun(run) || (meta.maxConsecutiveSpan > 0 && run.span > meta.maxConsecutiveSpan));
      });
      if (!untidy) continue;
      const undo = recutStretch(col, stretch);
      if (undo) undos.push(undo);
    }
    return () => undos.reverse().forEach((undo) => undo());
  };

  /**
   * Moves breaks and other short fixed blocks (with whatever sits against them,
   * like admin after a break) a slot or two earlier or later, so the floor time
   * between them splits into whole stints, within each task's shortest and
   * longest time in one go; then re-cuts that floor time. Sometimes two have to
   * move together (the morning break earlier and the afternoon one later). Kept
   * only if every block still fits its rules and no task loses its place
   * between others or its order.
   */
  const nudgeFixedBlocks = () => {
    if (![...joinableIds].some((id) => (metaById.get(id)?.minConsecutiveSpan ?? 0) > 1)) return;
    for (let round = 0; round < 3; round += 1) {
      let improved = false;
      for (const col of allCols) {
        if (!runsIn(col).some(isShortRun)) continue;
        for (const unit of nudgeUnitsIn(col)) {
          const scoreBefore = stintScore();
          const betweenBefore = betweenScore(allCols);
          const orderBefore = startOrderScore();
          const unsplittableBefore = unsplittableStretches(col);
          const keepsRules = () => betweenScore(allCols) >= betweenBefore && startOrderScore() <= orderBefore;
          const better = () => keepsRules() && stintScore() < scoreBefore;
          // Better as it is, or once the floor time either side is re-cut.
          const betterOnceRecut = () => {
            if (better()) return true;
            if (!keepsRules() || unsplittableStretches(col) >= unsplittableBefore) return false;
            const undo = recutColumn(col);
            if (better()) return true;
            undo();
            return false;
          };
          const movedOn = (shift: number) => (other: GridTask[]) =>
            !other.some((task) => unit.some((mine) => mine.type === task.type && mine.startRow + shift === task.startRow));
          const kept = NUDGE_SHIFTS.some((shift) =>
            tryNudge(col, unit, shift, () => {
              if (betterOnceRecut()) return true;
              // No better on its own: try moving another group as well.
              if (!keepsRules() || unsplittableStretches(col) > unsplittableBefore) return false;
              return nudgeUnitsIn(col)
                .filter(movedOn(shift))
                .some((other) => NUDGE_SHIFTS.some((second) => tryNudge(col, other, second, betterOnceRecut)));
            })
          );
          if (kept) {
            improved = true;
            break;
          }
        }
      }
      if (!improved) break;
    }
  };

  /** Re-cuts each person's floor time into whole stints where that helps. */
  const recutFloorTime = () => {
    for (const col of allCols) {
      if (!runsIn(col).some((run) => isShortRun(run))) continue;
      const scoreBefore = stintScore();
      const betweenBefore = betweenScore(allCols);
      const undo = recutColumn(col);
      if (stintScore() < scoreBefore && betweenScore(allCols) >= betweenBefore) continue;
      undo();
    }
  };

  /** Stints running past their task's longest time in one go, by person. */
  const overLongRuns = () =>
    allCols.flatMap((col) =>
      runsIn(col).filter((run) => {
        const meta = metaById.get(run.type);
        // Only a longest time set on the task, not the default rotation for tasks without one.
        return (
          !!meta &&
          joinableIds.has(run.type) &&
          Number(meta.template.maxConsecutiveMinutes) > 0 &&
          meta.maxConsecutiveSpan > 0 &&
          run.span > meta.maxConsecutiveSpan
        );
      })
    );

  /**
   * Breaks up any stint still past its longest time in one go (usually Front
   * Desk, when few people are free to take over): a slot or two of it swaps
   * with someone else's floor task at that time, or becomes another floor task
   * if cover holds without it. A 15-minute piece is better than breaking the limit.
   */
  const breakLongStints = () => {
    for (let round = 0; round < 4; round += 1) {
      let improved = false;
      for (const run of overLongRuns()) {
        const meta = metaById.get(run.type)!;
        const scoreBefore = stintScore();
        const betweenBefore = betweenScore(allCols);
        const better = () => stintScore() < scoreBefore && betweenScore(allCols) >= betweenBefore;
        // Slices just past the limit first, then the rest of the stint.
        const starts = rowsBetween(run.startRow, run.startRow + run.span).sort(
          (a, b) =>
            Math.abs(a - (run.startRow + meta.maxConsecutiveSpan)) - Math.abs(b - (run.startRow + meta.maxConsecutiveSpan)) || a - b
        );
        let done = false;
        for (const span of [2, 1]) {
          for (const startRow of starts) {
            if (startRow + span > run.startRow + run.span) continue;
            const range = { startRow, span };
            const mine = movableBlocksIn(run.col, range, isJoinableBlock);
            if (!mine) continue;
            // Someone else takes the slice and gives theirs back.
            for (const other of [...employees].sort(compareRotation)) {
              const otherCol = colOf(other);
              if (otherCol === run.col) continue;
              const theirs = movableBlocksIn(otherCol, range, isJoinableBlock);
              if (!theirs || theirs.some((block) => block.type === run.type)) continue;
              const current = (task: GridTask) => board.column(task.col).find((entry) => entry.id === task.id) ?? task;
              const swapped = trySwap(
                [
                  ...mine.map((task) => ({ task: current(task), toCol: otherCol, toRow: task.startRow })),
                  ...theirs.map((task) => ({ task: current(task), toCol: run.col, toRow: task.startRow })),
                ],
                better
              );
              if (swapped) {
                done = true;
                break;
              }
            }
            if (done) break;
            // Or the slice becomes another floor task, if cover holds without it.
            for (const type of joinableIds) {
              if (type === run.type) continue;
              const current = (task: GridTask) => board.column(task.col).find((entry) => entry.id === task.id) ?? task;
              if (trySwap(mine.map((task) => ({ task: current(task), toCol: run.col, toRow: task.startRow, toType: type })), better)) {
                done = true;
                break;
              }
            }
            if (done) break;
          }
          if (done) break;
        }
        if (done) {
          improved = true;
          break;
        }
      }
      if (!improved) break;
    }
  };

  // ---- Mixing: everyone gets a fair share of each position, without repeats ----

  /** How far each person's time on each floor task is from a fair share for their hours, plus repeats. */
  const REPEAT_GAP_ROWS = 4;
  const mixScore = () => {
    const rowsByCol = new Map<number, Map<string, number>>();
    const floorRowsByCol = new Map<number, number>();
    const totals = new Map<string, number>();
    let repeats = 0;
    for (const col of allCols) {
      const byType = new Map<string, number>();
      const runs = runsIn(col).filter((run) => joinableIds.has(run.type));
      runs.forEach((run, index) => {
        byType.set(run.type, (byType.get(run.type) ?? 0) + run.span);
        totals.set(run.type, (totals.get(run.type) ?? 0) + run.span);
        // The same position again within an hour of the last time.
        const last = runs.slice(0, index).reverse().find((earlier) => earlier.type === run.type);
        if (last && run.startRow - (last.startRow + last.span) < REPEAT_GAP_ROWS) repeats += 1;
      });
      rowsByCol.set(col, byType);
      floorRowsByCol.set(col, runs.reduce((sum, run) => sum + run.span, 0));
    }
    const allFloorRows = [...floorRowsByCol.values()].reduce((sum, rows) => sum + rows, 0) || 1;
    let unfair = 0;
    for (const col of allCols) {
      const share = (floorRowsByCol.get(col) ?? 0) / allFloorRows;
      for (const [type, total] of totals) {
        const diff = (rowsByCol.get(col)!.get(type) ?? 0) - total * share;
        unfair += diff * diff;
      }
    }
    return unfair + 6 * repeats;
  };

  /**
   * Swaps floor positions between people at the same time, so each person gets
   * a fair share of each one (Front Desk most of all) and nobody has the same
   * position again within the hour. A swap is kept only if every block still
   * fits its rules, cover holds, and no stint gets shorter or longer than its
   * task allows.
   */
  const mixPositions = () => {
    if (employees.length < 2) return;
    for (let round = 0; round < 3; round += 1) {
      let improved = false;
      for (const col of allCols) {
        for (const run of runsIn(col)) {
          if (!joinableIds.has(run.type)) continue;
          const mine = movableBlocksIn(col, run, isJoinableBlock);
          if (!mine) continue;
          const scoreBefore = mixScore();
          const stintsBefore = stintScore();
          const betweenBefore = betweenScore(allCols);
          const better = () =>
            stintScore() <= stintsBefore && betweenScore(allCols) >= betweenBefore && mixScore() < scoreBefore - 0.5;
          let changed = false;
          for (const other of [...employees].sort(compareRotation)) {
            const otherCol = colOf(other);
            if (otherCol === col) continue;
            const theirs = movableBlocksIn(otherCol, run, isJoinableBlock);
            if (!theirs || theirs.every((block) => block.type === run.type)) continue;
            const current = (task: GridTask) => board.column(task.col).find((entry) => entry.id === task.id) ?? task;
            const swapped = trySwap(
              [
                ...mine.map((task) => ({ task: current(task), toCol: otherCol, toRow: task.startRow })),
                ...theirs.map((task) => ({ task: current(task), toCol: col, toRow: task.startRow })),
              ],
              better
            );
            if (swapped) {
              changed = true;
              break;
            }
          }
          // Or this position becomes a different floor task, if cover and limits allow.
          for (const type of joinableIds) {
            if (type === run.type) continue;
            const current = (task: GridTask) => board.column(task.col).find((entry) => entry.id === task.id) ?? task;
            if (changed) break;
            if (trySwap(mine.map((task) => ({ task: current(task), toCol: col, toRow: task.startRow, toType: type })), better)) {
              changed = true;
              break;
            }
          }
          if (changed) improved = true;
        }
      }
      if (!improved) break;
    }
  };

  orderByShiftStart();
  nudgeFixedBlocks();
  recutFloorTime();
  joinShortStints();
  breakLongStints();
  joinShortStints();
  mixPositions();

  // ---- Report what couldn't be placed ----

  /** Everyone working is at an all-staff task (like the briefing), so nobody can be elsewhere. */
  const everyoneAtAllHands = (row: number) => {
    const onShift = employees.filter((emp) => isWithinShift(emp, { startRow: row, span: 1 }));
    return (
      onShift.length > 0 &&
      onShift.every((emp) =>
        board.column(colOf(emp)).some(
          (task) => row >= task.startRow && row < task.startRow + task.span && !!templateById.get(task.type)?.attendedByAll
        )
      )
    );
  };

  /** 15-minute slots of must-be-manned cover nobody is on. */
  let uncoveredRows = 0;
  const unmetCoverage = templatesForPrimaryPass
    .filter((meta) => meta.mustManned && meta.window)
    .flatMap((meta) => {
      const window = meta.window!;
      if (meta.hasFixedTimes) {
        const missed = meta.regularTimeRows.filter((row) => !hasBlockForTime(meta, row));
        uncoveredRows += 4 * missed.length;
        return missed
          .map((row) => `${meta.template.name} ${timeRangeForSpan(row, spanAt(meta, row, window.endRow) || 1)}`);
      }
      const gaps: string[] = [];
      let gapStart: number | null = null;
      for (let row = window.startRow; row < window.endRow; row += 1) {
        // Gaps between the task's time ranges don't need cover.
        const covered =
          windowEndAt(meta, row) === null || board.isTypeCoveredAt(meta.id, row) || everyoneAtAllHands(row);
        if (!covered) uncoveredRows += 1;
        if (!covered && gapStart === null) {
          gapStart = row;
        } else if (covered && gapStart !== null) {
          gaps.push(`${meta.template.name} ${timeRangeForSpan(gapStart, row - gapStart)}`);
          gapStart = null;
        }
      }
      if (gapStart !== null) gaps.push(`${meta.template.name} ${timeRangeForSpan(gapStart, window.endRow - gapStart)}`);
      return gaps;
    });

  const messages: string[] = [];
  if (unmetMinimums.length) {
    messages.push(`Autofill could not place required tasks for: ${unmetMinimums.join(", ")}`);
  }
  if (leftOutBetween.length) {
    messages.push(`No spot between the tasks they must sit between, so left out: ${leftOutBetween.join(", ")}`);
  }
  if (unmetCoverage.length) {
    messages.push(`Autofill could not fully man: ${unmetCoverage.join(", ")}`);
  }
  if (protectedTaskFailures.length) {
    messages.push(`Autofill could not place protected tasks without overlap: ${protectedTaskFailures.join(", ")}`);
  }
  if (importedSchoolTourFailures.length) {
    messages.push(`Autofill could not place school tours: ${importedSchoolTourFailures.join(", ")}`);
  }
  // Only left when nobody else was free to take over (like the desk on a short-staffed day).
  const longRuns = overLongRuns();
  const longRows = longRuns.reduce((sum, run) => sum + run.span - metaById.get(run.type)!.maxConsecutiveSpan, 0);
  if (longRuns.length) {
    messages.push(
      `Longer than its longest time in one go, as nobody else was free to take over: ${longRuns
        .map((run) => `${employeeByCol.get(run.col)!.name}, ${metaById.get(run.type)!.template.name} ${timeRangeForSpan(run.startRow, run.span)}`)
        .join("; ")}`
    );
  }

  return {
    result: {
      tasks: mergeAdjacentTasks(board.generated, (task) => isMergeableTask(task, templateById.get(task.type))),
      notice: messages.length ? { title: "Autofill note", messages } : null,
    },
    // Anything left out counts as much as an hour without cover.
    longRows: longRows,
    problems:
      uncoveredRows +
      longRows +
      4 * (unmetMinimums.length + leftOutBetween.length + protectedTaskFailures.length + importedSchoolTourFailures.length),
    closeTours: employees.reduce((sum, emp) => {
      const tours = board
        .column(colOf(emp))
        .filter((task) => tourTemplateIds.has(task.type))
        .sort((a, b) => a.startRow - b.startRow);
      return sum + tours.slice(1).filter((task, i) => task.startRow - (tours[i].startRow + tours[i].span) < minTourGapRows).length;
    }, 0),
    hasChoicePairs: eitherPairedMetas.length > 0,
  };
}
