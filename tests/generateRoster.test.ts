import { describe, expect, it } from "vitest";
import { generateAutofillRoster, type AutofillInput } from "@/lib/autofill/generateRoster";
import { defaultSchedule, type Person } from "@/lib/people";
import { createRosterTimeline } from "@/lib/rosterTimeline";
import type { GridTask } from "@/lib/rosterTypes";
import type { TaskTemplate } from "@/lib/taskTemplates";

const WEEKDAYS = ["Mon", "Tue", "Wed", "Thu", "Fri"];
// A Wednesday.
const ROSTER_DATE = new Date(2026, 8, 30);

function person(id: string, start = "09:00", end = "17:00"): Person {
  const schedule = defaultSchedule(WEEKDAYS);
  WEEKDAYS.forEach((day) => {
    schedule[day as keyof typeof schedule] = { enabled: true, start, end };
  });
  return { id, name: `Person ${id}`, schedule };
}

function template(overrides: Partial<TaskTemplate> & { id: string }): TaskTemplate {
  return { name: overrides.id, description: "", regularDays: WEEKDAYS, color: "#cccccc", ...overrides };
}

function run(overrides: Partial<AutofillInput> = {}) {
  let id = 0;
  const people = overrides.people ?? [person("1"), person("2"), person("3")];
  return generateAutofillRoster({
    employees: people.map((p) => ({ id: p.id, name: p.name })),
    people,
    templates: [],
    schoolTours: [],
    rosterDate: ROSTER_DATE,
    timeline: createRosterTimeline("09:00", "17:00"),
    variant: 0,
    createId: () => `task-${++id}`,
    ...overrides,
  });
}

function overlapsInSameColumn(tasks: GridTask[]) {
  return tasks.some((a, i) =>
    tasks.some(
      (b, j) => i < j && a.col === b.col && a.startRow < b.startRow + b.span && b.startRow < a.startRow + a.span
    )
  );
}

function rowsCoveredBy(tasks: GridTask[], type: string) {
  const rows = new Set<number>();
  tasks.filter((t) => t.type === type).forEach((t) => {
    for (let r = t.startRow; r < t.startRow + t.span; r += 1) rows.add(r);
  });
  return rows;
}

describe("generateAutofillRoster", () => {
  it("returns no tasks and leaves the notice alone when nobody is rostered", () => {
    const result = run({ employees: [], templates: [template({ id: "desk", mustManned: true })] });
    expect(result).toEqual({ tasks: [] });
  });

  it("keeps a must-be-manned task covered for the whole day without overlaps", () => {
    const result = run({
      templates: [template({ id: "desk", mustManned: true }), template({ id: "gallery" })],
    });
    const timeline = createRosterTimeline("09:00", "17:00");
    const deskRows = rowsCoveredBy(result.tasks, "desk");
    for (let row = 2; row < timeline.maxRowEx; row += 1) expect(deskRows.has(row)).toBe(true);
    expect(overlapsInSameColumn(result.tasks)).toBe(false);
    expect(result.notice).toBeNull();
  });

  it("lets spare people join a must-be-manned task alongside other floor tasks", () => {
    const people = [person("1"), person("2"), person("3"), person("4")];
    const result = run({
      people,
      templates: [template({ id: "desk", mustManned: true }), template({ id: "gallery" })],
    });
    const timeline = createRosterTimeline("09:00", "17:00");
    let peak = 0;
    for (let row = 2; row < timeline.maxRowEx; row += 1) {
      peak = Math.max(peak, result.tasks.filter((t) => t.type === "desk" && row >= t.startRow && row < t.startRow + t.span).length);
    }
    expect(peak).toBeGreaterThan(1);
    expect(result.tasks.some((t) => t.type === "gallery")).toBe(true);
    expect(overlapsInSameColumn(result.tasks)).toBe(false);
  });

  it("rotates people off desk and gallery after an hour when no limit is set", () => {
    const people = [person("1"), person("2"), person("3"), person("4")];
    for (const variant of [0, 1, 2]) {
      const result = run({
        people,
        variant,
        templates: [template({ id: "desk", mustManned: true }), template({ id: "gallery" })],
      });
      expect(result.tasks.filter((t) => t.span > 4)).toEqual([]);
      expect(result.notice).toBeNull();
    }
  });

  it("keeps the only person on cover past an hour rather than leave it unmanned", () => {
    const result = run({ people: [person("1")], templates: [template({ id: "desk", mustManned: true })] });
    const timeline = createRosterTimeline("09:00", "17:00");
    const deskRows = rowsCoveredBy(result.tasks, "desk");
    for (let row = 2; row < timeline.maxRowEx; row += 1) expect(deskRows.has(row)).toBe(true);
    expect(result.notice).toBeNull();
  });

  describe("tasks that go with another task", () => {
    const lunch = template({
      id: "lunch",
      durationMinutes: 30,
      minPerEmployeePerDay: 1,
      maxPerEmployeePerDay: 1,
      autogenStart: "12:00",
      autogenEnd: "14:00",
    });

    it("places the paired task straight after every block of its partner, for the same person", () => {
      const result = run({
        templates: [
          lunch,
          template({ id: "admin", durationMinutes: 30, pairedWithTaskId: "lunch", pairedPosition: "after" }),
          template({ id: "gallery" }),
        ],
      });
      const lunches = result.tasks.filter((t) => t.type === "lunch");
      const admins = result.tasks.filter((t) => t.type === "admin");
      expect(lunches).toHaveLength(3);
      expect(admins).toHaveLength(3);
      for (const block of lunches) {
        expect(
          admins.some((a) => a.employeeId === block.employeeId && a.startRow === block.startRow + block.span && a.span === 2)
        ).toBe(true);
      }
      expect(overlapsInSameColumn(result.tasks)).toBe(false);
    });

    describe("with a choice of partners", () => {
      const morningBreak = template({
        id: "morning",
        durationMinutes: 15,
        minPerEmployeePerDay: 1,
        maxPerEmployeePerDay: 1,
        autogenStart: "10:00",
        autogenEnd: "11:00",
      });
      const afternoonBreak = template({
        id: "afternoon",
        durationMinutes: 15,
        minPerEmployeePerDay: 1,
        maxPerEmployeePerDay: 1,
        autogenStart: "14:30",
        autogenEnd: "15:30",
      });
      const emails = template({
        id: "emails",
        durationMinutes: 30,
        pairedWithTaskId: "morning",
        pairedWithTaskIds: ["morning", "afternoon"],
        pairedPosition: "after",
      });

      it("places it once per person, after the first partner in the list", () => {
        for (const variant of [0, 1, 2]) {
          const result = run({ variant, templates: [afternoonBreak, morningBreak, emails, template({ id: "gallery" })] });
          const emailBlocks = result.tasks.filter((t) => t.type === "emails");
          expect(emailBlocks).toHaveLength(3);
          for (const block of emailBlocks) {
            const morning = result.tasks.find((t) => t.type === "morning" && t.employeeId === block.employeeId)!;
            expect(block.startRow).toBe(morning.startRow + morning.span);
          }
          expect(overlapsInSameColumn(result.tasks)).toBe(false);
        }
      });

      it("uses the next partner when there's no room after the first", () => {
        const people = [person("1")];
        // A set-time tour fills the time straight after the only morning break slot.
        const result = run({
          people,
          templates: [
            template({ ...morningBreak, autogenStart: "10:00", autogenEnd: "10:15" }),
            afternoonBreak,
            emails,
            template({ id: "talk", durationMinutes: 60, regularTimes: ["10:15"], mustManned: true }),
            template({ id: "gallery" }),
          ],
        });
        const emailBlocks = result.tasks.filter((t) => t.type === "emails");
        expect(emailBlocks).toHaveLength(1);
        const afternoon = result.tasks.find((t) => t.type === "afternoon")!;
        expect(emailBlocks[0].startRow).toBe(afternoon.startRow + afternoon.span);
        expect(overlapsInSameColumn(result.tasks)).toBe(false);
      });

      it("keeps room by the first partner that runs that day, so other tasks don't take it", () => {
        // Like admin before "afternoon break (weekdays) or weekend break" on a weekend,
        // with surveys and tours that would otherwise land straight before the break.
        const tour = { durationMinutes: 45, waitingMinutes: 15, category: "Tours", mustManned: true, overwriteExistingTasks: true };
        const templates = [
          template({ id: "weekday-break", durationMinutes: 15, minPerEmployeePerDay: 1, regularDays: ["Mon"] }),
          template({
            id: "break",
            durationMinutes: 15,
            minPerEmployeePerDay: 1,
            maxPerEmployeePerDay: 1,
            regularDayWindows: { Wed: { start: "11:00", end: "11:45" } },
            extraDayWindows: { Wed: [{ start: "13:45", end: "15:00" }] },
          }),
          template({
            id: "admin",
            durationMinutes: 15,
            pairedWithTaskId: "weekday-break",
            pairedWithTaskIds: ["weekday-break", "break"],
            pairedPosition: "before",
          }),
          template({
            id: "survey",
            durationMinutes: 30,
            minPerEmployeePerDay: 1,
            maxPerEmployeePerDay: 1,
            autogenStart: "11:00",
            autogenEnd: "16:00",
          }),
          template({ id: "tour", ...tour, regularTimes: ["13:00", "14:00"] }),
          template({ id: "desk", mustManned: true }),
          template({ id: "gallery" }),
        ];
        const people = [person("1"), person("2"), person("3"), person("4")];
        for (const variant of [0, 1, 2, 3, 4, 5]) {
          const { tasks } = run({ people, variant, templates });
          for (const p of people) {
            const brk = tasks.find((t) => t.type === "break" && t.employeeId === p.id);
            const admin = tasks.filter((t) => t.type === "admin" && t.employeeId === p.id);
            expect(brk, `variant ${variant}, person ${p.id}: break`).toBeDefined();
            expect(admin, `variant ${variant}, person ${p.id}: admin`).toHaveLength(1);
            expect(admin[0].startRow + admin[0].span).toBe(brk!.startRow);
          }
          expect(overlapsInSameColumn(tasks)).toBe(false);
        }
      });
    });

    it("can go straight before its partner instead", () => {
      const result = run({
        templates: [
          lunch,
          template({ id: "admin", durationMinutes: 15, pairedWithTaskId: "lunch", pairedPosition: "before" }),
          template({ id: "gallery" }),
        ],
      });
      const lunches = result.tasks.filter((t) => t.type === "lunch");
      const admins = result.tasks.filter((t) => t.type === "admin");
      expect(admins).toHaveLength(lunches.length);
      for (const block of lunches) {
        expect(admins.some((a) => a.employeeId === block.employeeId && a.startRow + a.span === block.startRow)).toBe(true);
      }
    });

    it("isn't placed on its own when its partner isn't running", () => {
      const result = run({
        templates: [
          { ...lunch, enabled: false },
          template({ id: "admin", durationMinutes: 30, pairedWithTaskId: "lunch" }),
          template({ id: "gallery" }),
        ],
      });
      expect(result.tasks.some((t) => t.type === "admin")).toBe(false);
    });
  });

  describe("more than one time range in a day", () => {
    const timeline = createRosterTimeline("09:00", "17:00");
    const ranges = {
      regularDayWindows: { Wed: { start: "10:00", end: "12:00" } },
      extraDayWindows: { Wed: [{ start: "14:00", end: "16:00" }] },
    };
    const outsideRanges = (tasks: GridTask[], type: string) =>
      tasks
        .filter((t) => t.type === type)
        .some((t) => {
          const start = t.startRow;
          const end = t.startRow + t.span;
          const inFirst = start >= timeline.rowFromTime("10:00")! && end <= timeline.rowFromTime("12:00")!;
          const inSecond = start >= timeline.rowFromTime("14:00")! && end <= timeline.rowFromTime("16:00")!;
          return !inFirst && !inSecond;
        });

    it("only fills spare time inside the ranges, never the gap between them", () => {
      const result = run({ timeline, templates: [template({ id: "kids", ...ranges }), template({ id: "gallery" })] });
      expect(result.tasks.some((t) => t.type === "kids")).toBe(true);
      expect(outsideRanges(result.tasks, "kids")).toBe(false);
    });

    it("covers a must-be-manned task in each range and doesn't report the gap as unmanned", () => {
      const result = run({
        timeline,
        templates: [template({ id: "desk", name: "Front Desk", mustManned: true, ...ranges }), template({ id: "gallery" })],
      });
      const deskRows = rowsCoveredBy(result.tasks, "desk");
      for (const [from, to] of [["10:00", "12:00"], ["14:00", "16:00"]]) {
        for (let row = timeline.rowFromTime(from)!; row < timeline.rowFromTime(to)!; row += 1) {
          expect(deskRows.has(row)).toBe(true);
        }
      }
      expect(outsideRanges(result.tasks, "desk")).toBe(false);
      expect(result.notice).toBeNull();
    });

    it("runs only in the other ranges when the first one is empty", () => {
      const result = run({
        timeline,
        templates: [
          template({ id: "kids", regularDayWindows: {}, extraDayWindows: { Wed: [{ start: "14:00", end: "16:00" }] } }),
          template({ id: "gallery" }),
        ],
      });
      const kids = result.tasks.filter((t) => t.type === "kids");
      expect(kids.length).toBeGreaterThan(0);
      expect(kids.every((t) => t.startRow >= timeline.rowFromTime("14:00")!)).toBe(true);
    });

    it("keeps a per-person task like a break inside one of the ranges", () => {
      const result = run({
        timeline,
        templates: [
          template({ id: "break", durationMinutes: 30, minPerEmployeePerDay: 1, maxPerEmployeePerDay: 1, ...ranges }),
          template({ id: "gallery" }),
        ],
      });
      expect(result.tasks.filter((t) => t.type === "break")).toHaveLength(3);
      expect(outsideRanges(result.tasks, "break")).toBe(false);
    });
  });

  it("gives every employee their minimum of a task", () => {
    const result = run({
      templates: [
        template({ id: "lunch", durationMinutes: 30, minPerEmployeePerDay: 1, maxPerEmployeePerDay: 1, autogenStart: "12:00", autogenEnd: "14:00" }),
        template({ id: "gallery" }),
      ],
    });
    const lunches = result.tasks.filter((t) => t.type === "lunch");
    expect(lunches.map((t) => t.employeeId).sort()).toEqual(["1", "2", "3"]);
    expect(lunches.every((t) => t.span === 2)).toBe(true);
  });

  it("only places tasks inside each employee's shift", () => {
    const people = [person("1", "09:00", "12:00"), person("2", "13:00", "17:00")];
    const timeline = createRosterTimeline("09:00", "17:00");
    const result = run({ people, timeline, templates: [template({ id: "gallery" })] });
    const noon = timeline.rowFromTime("12:00")!;
    const onePm = timeline.rowFromTime("13:00")!;
    for (const task of result.tasks) {
      if (task.employeeId === "1") expect(task.startRow + task.span).toBeLessThanOrEqual(noon);
      if (task.employeeId === "2") expect(task.startRow).toBeGreaterThanOrEqual(onePm);
    }
  });

  it("places fixed-time tasks at their set time, including the waiting lead-in", () => {
    const timeline = createRosterTimeline("09:00", "17:00");
    const result = run({
      timeline,
      templates: [template({ id: "tour", durationMinutes: 60, waitingMinutes: 15, regularTimes: ["11:00"] })],
    });
    const tours = result.tasks.filter((t) => t.type === "tour");
    expect(tours).toHaveLength(1);
    expect(tours[0].startRow).toBe(timeline.rowFromTime("10:45"));
    expect(tours[0].span).toBe(5);
  });

  it("reports cover it could not provide", () => {
    const result = run({
      people: [person("1", "10:00", "17:00")],
      templates: [template({ id: "desk", name: "Front Desk", mustManned: true })],
    });
    expect(result.notice?.messages).toEqual(["Autofill could not fully man: Front Desk 09:00-10:00"]);
  });

  it("numbers imported school tours in start-time order", () => {
    const timeline = createRosterTimeline("09:00", "17:00");
    const result = run({
      timeline,
      templates: [template({ id: "school", durationMinutes: 60, schoolTourImportTarget: true })],
      schoolTours: [
        { id: "s2", rosterDateId: "2026-09-30", startTime: "13:30", schoolName: "Dominic College", studentCount: 42 },
        { id: "s1", rosterDateId: "2026-09-30", startTime: "09:30", schoolName: "Perth College", studentCount: 25 },
      ],
    });
    const first = result.tasks.find((t) => t.label === "School Tour 1");
    const second = result.tasks.find((t) => t.label === "School Tour 2");
    expect(first?.startRow).toBe(timeline.rowFromTime("09:30"));
    expect(second?.startRow).toBe(timeline.rowFromTime("13:30"));
    expect(first?.type).toBe("school");
  });

  it("gives different but equally valid rosters for different variants", () => {
    const templates = [template({ id: "desk", mustManned: true }), template({ id: "gallery" })];
    const first = run({ templates, variant: 0 });
    const second = run({ templates, variant: 1 });
    expect(first.tasks).not.toEqual(second.tasks);
    expect(overlapsInSameColumn(second.tasks)).toBe(false);
  });

  describe("floor time", () => {
    const floor = [
      template({ id: "gallery", maxConcurrentPerTimeslot: 1 }),
      template({ id: "kids", maxConcurrentPerTimeslot: 1 }),
      template({ id: "flex" }),
    ];
    const people = [person("1"), person("2"), person("3"), person("4")];
    const timeline = createRosterTimeline("09:00", "17:00");

    const peakAt = (tasks: GridTask[], type: string) => {
      let peak = 0;
      for (let row = 2; row < timeline.maxRowEx; row += 1) {
        peak = Math.max(peak, tasks.filter((t) => t.type === type && row >= t.startRow && row < t.startRow + t.span).length);
      }
      return peak;
    };

    it("never puts more people on a floor task than its cap", () => {
      const { tasks } = run({ people, timeline, templates: floor });
      expect(peakAt(tasks, "gallery")).toBe(1);
      expect(peakAt(tasks, "kids")).toBe(1);
      expect(overlapsInSameColumn(tasks)).toBe(false);
    });

    it("keeps capped floor tasks staffed and only overflows into uncapped ones", () => {
      const { tasks } = run({ people, timeline, templates: floor });
      for (let row = 2; row < timeline.maxRowEx; row += 1) {
        const at = (type: string) => tasks.some((t) => t.type === type && row >= t.startRow && row < t.startRow + t.span);
        expect(at("gallery") && at("kids")).toBe(true);
      }
    });

    it("moves people on after an hour and shares the tasks around", () => {
      const { tasks } = run({ people, timeline, templates: floor });
      // Uncapped overflow time is merged into one block per person, so check the capped tasks.
      const capped = tasks.filter((t) => t.type === "gallery" || t.type === "kids");
      expect(Math.max(...capped.map((t) => t.span))).toBeLessThanOrEqual(4);
      for (const p of people) {
        const kinds = new Set(tasks.filter((t) => t.employeeId === p.id).map((t) => t.type));
        expect(kinds.size).toBeGreaterThan(1);
      }
    });

    it("uses a task's own time limit as the stint length", () => {
      const { tasks } = run({
        people: [person("1")],
        timeline,
        templates: [template({ id: "gallery", maxConsecutiveMinutes: 30 }), template({ id: "kids", maxConsecutiveMinutes: 30 })],
      });
      expect(tasks.every((t) => t.span <= 2)).toBe(true);
    });
  });

  describe("regressions found with real rosters", () => {
    const timeline = createRosterTimeline("08:00", "17:00");

    it("places a tour whose block (with waiting time) is longer than its time-in-one-go limit", () => {
      const result = run({
        people: [person("1", "08:00", "17:00")],
        timeline,
        templates: [
          template({
            id: "school",
            mustManned: true,
            overwriteExistingTasks: true,
            durationMinutes: 60,
            waitingMinutes: 15,
            maxConsecutiveMinutes: 60,
            schoolTourImportTarget: true,
          }),
        ],
        schoolTours: [{ id: "s1", rosterDateId: "2026-09-30", startTime: "10:00", schoolName: "Hill School", studentCount: 30 }],
      });
      expect(result.tasks.some((t) => t.label === "School Tour 1")).toBe(true);
      expect(result.notice?.messages.join(" ") ?? "").not.toMatch(/school tours/);
    });

    it("still gives others their break when someone's shift ends before the break window", () => {
      const result = run({
        people: [person("1", "08:00", "16:00"), person("2", "08:00", "16:00"), person("3", "08:00", "14:30")],
        timeline,
        templates: [
          template({
            id: "afternoon",
            minPerEmployeePerDay: 1,
            maxPerEmployeePerDay: 1,
            maxConsecutiveMinutes: 15,
            regularDayWindows: { Wed: { start: "14:30", end: "16:00" } },
          }),
          template({ id: "gallery" }),
        ],
      });
      const breaks = result.tasks.filter((t) => t.type === "afternoon").map((t) => t.employeeId).sort();
      expect(breaks).toEqual(["1", "2"]);
      expect(result.notice).toBeNull();
    });

    it("covers the desk right up to an all-staff briefing and doesn't report the briefing as a gap", () => {
      const result = run({
        people: [person("1", "08:00", "17:00"), person("2", "08:00", "17:00")],
        timeline,
        templates: [
          template({ id: "desk", name: "Front Desk", mustManned: true, regularDayWindows: { Wed: { start: "08:30", end: "17:00" } } }),
          template({ id: "briefing", attendedByAll: true, overwriteExistingTasks: true, durationMinutes: 15, regularTimesByDay: { Wed: ["09:00"] } }),
          template({ id: "gallery" }),
        ],
      });
      const eightThirty = timeline.rowFromTime("08:30")!;
      expect(result.tasks.some((t) => t.type === "desk" && t.startRow === eightThirty)).toBe(true);
      expect(result.notice).toBeNull();
    });
  });

  describe("waiting time that can be covered", () => {
    const timeline = createRosterTimeline("09:00", "17:00");
    const tour = (overrides: Partial<TaskTemplate> = {}) =>
      template({
        id: "tour",
        name: "Public Tour",
        category: "Tours",
        mustManned: true,
        overwriteExistingTasks: true,
        durationMinutes: 45,
        waitingMinutes: 15,
        waitingCanBeCovered: true,
        ...overrides,
      });
    const briefing = template({
      id: "briefing",
      attendedByAll: true,
      overwriteExistingTasks: true,
      durationMinutes: 15,
      regularTimesByDay: { Wed: ["10:15"] },
    });

    it("lets an all-staff briefing keep the waiting time so the tour starts on time", () => {
      const result = run({
        people: [person("1"), person("2")],
        timeline,
        templates: [briefing, tour({ regularTimes: ["10:30"] }), template({ id: "gallery" })],
      });
      const tours = result.tasks.filter((t) => t.type === "tour");
      expect(tours).toHaveLength(1);
      expect(tours[0].startRow).toBe(timeline.rowFromTime("10:30"));
      expect(tours[0].waitingMinutes).toBe(0);
      expect(result.tasks.filter((t) => t.type === "briefing")).toHaveLength(2);
      expect(overlapsInSameColumn(result.tasks)).toBe(false);
      expect(result.notice).toBeNull();
    });

    it("still reports the clash when the waiting time can't be covered", () => {
      const result = run({
        people: [person("1"), person("2")],
        timeline,
        templates: [briefing, tour({ regularTimes: ["10:30"], waitingCanBeCovered: false }), template({ id: "gallery" })],
      });
      expect(result.tasks.some((t) => t.type === "tour")).toBe(false);
      expect(result.notice?.messages.join(" ")).toContain("Public Tour 10:15-11:15");
    });

    it("keeps the only person on the front desk through the waiting time", () => {
      const result = run({
        people: [person("1")],
        timeline,
        templates: [template({ id: "desk", name: "Front Desk", mustManned: true }), tour({ regularTimes: ["11:00"] })],
      });
      const tourTask = result.tasks.find((t) => t.type === "tour");
      expect(tourTask?.startRow).toBe(timeline.rowFromTime("11:00"));
      expect(tourTask?.waitingMinutes).toBe(0);
      const deskRows = rowsCoveredBy(result.tasks, "desk");
      expect(deskRows.has(timeline.rowFromTime("10:45")!)).toBe(true);
      expect(overlapsInSameColumn(result.tasks)).toBe(false);
    });
  });

  it("shares tours of every kind out so nobody gets a second until everyone has had one", () => {
    const people = [person("1"), person("2"), person("3"), person("4"), person("5")];
    const tour = { mustManned: true, overwriteExistingTasks: true, durationMinutes: 45, waitingMinutes: 15, category: "Tours" };
    for (const variant of [0, 1, 2, 3]) {
      const { tasks } = run({
        people,
        variant,
        timeline: createRosterTimeline("09:00", "17:00"),
        templates: [
          template({ id: "public", ...tour, regularTimes: ["10:00", "11:00", "14:00"] }),
          template({ id: "school", ...tour, durationMinutes: 60, schoolTourImportTarget: true, enabled: false }),
          template({ id: "gallery" }),
        ],
        schoolTours: ["09:30", "12:00", "13:00"].map((startTime, i) => ({
          id: `s${i}`,
          rosterDateId: "2026-09-30",
          startTime,
          schoolName: `School ${i}`,
          studentCount: 20,
        })),
      });
      const perPerson = people.map((p) => tasks.filter((t) => t.employeeId === p.id && ["public", "school"].includes(t.type)).length);
      expect(perPerson.reduce((a, b) => a + b, 0)).toBe(6);
      expect(Math.max(...perPerson) - Math.min(...perPerson)).toBeLessThanOrEqual(1);
    }
  });

  it("only gives a task to the people who can do it", () => {
    const people = [person("1"), person("2"), person("3")];
    const tour = { mustManned: true, overwriteExistingTasks: true, durationMinutes: 45, waitingMinutes: 15, category: "Tours" };
    for (const variant of [0, 1, 2]) {
      const { tasks } = run({
        people,
        variant,
        templates: [
          template({ id: "public", ...tour, regularTimes: ["10:00", "11:00", "14:00"], qualifiedPersonIds: ["2", "3"] }),
          template({ id: "desk", mustManned: true, qualifiedPersonIds: ["1"] }),
          template({ id: "gallery", qualifiedPersonIds: ["2", "3"] }),
        ],
      });
      const owners = (type: string) => new Set(tasks.filter((t) => t.type === type).map((t) => String(t.employeeId)));
      expect(owners("public").size).toBeGreaterThan(0);
      expect(owners("public").has("1")).toBe(false);
      expect([...owners("desk")]).toEqual(["1"]);
      expect(owners("gallery").has("1")).toBe(false);
      expect(overlapsInSameColumn(tasks)).toBe(false);
    }
  });

  it("reports a minimum it can't meet only for the people who can do the task", () => {
    const { notice } = run({
      templates: [template({ id: "break", minPerEmployeePerDay: 1, durationMinutes: 30, qualifiedPersonIds: ["1"] })],
    });
    expect(notice).toBeNull();
  });

  it("keeps locked blocks exactly where they are and plans around them", () => {
    const people = [person("1"), person("2")];
    const locked: GridTask = {
      id: "locked-1",
      type: "gallery",
      label: "gallery",
      col: 2,
      startRow: 6,
      span: 8,
      color: "#cccccc",
      employeeId: "1",
      locked: true,
    };
    for (const variant of [0, 1, 2]) {
      const { tasks } = run({
        people,
        variant,
        lockedTasks: [locked],
        templates: [
          template({ id: "desk", mustManned: true, overwriteExistingTasks: true }),
          template({ id: "gallery" }),
        ],
      });
      expect(tasks.filter((t) => t.id === "locked-1")).toEqual([locked]);
      expect(overlapsInSameColumn(tasks)).toBe(false);
    }
  });

  it("returns locked blocks even when there is nothing else to schedule", () => {
    const locked: GridTask = { id: "keep", type: "custom", label: "Custom", col: 3, startRow: 4, span: 2, employeeId: "2", locked: true };
    const { tasks } = run({ lockedTasks: [locked] });
    expect(tasks).toEqual([locked]);
  });

  it("doesn't place a locked school tour a second time", () => {
    const tour = { mustManned: true, overwriteExistingTasks: true, durationMinutes: 60, waitingMinutes: 15, category: "Tours" };
    const lockedTour: GridTask = {
      id: "locked-tour",
      type: "school",
      label: "School Tour 1",
      col: 4,
      startRow: 6,
      span: 5,
      employeeId: "3",
      waitingMinutes: 15,
      locked: true,
    };
    const { tasks } = run({
      lockedTasks: [lockedTour],
      templates: [template({ id: "school", ...tour, schoolTourImportTarget: true, enabled: false }), template({ id: "gallery" })],
      schoolTours: [{ id: "s1", rosterDateId: "2026-09-30", startTime: "10:00", schoolName: "A", studentCount: 20 }],
    });
    expect(tasks.filter((t) => t.type === "school")).toEqual([lockedTour]);
  });

  it("leaves the only people who can do a tour free for it, and still shares tours out evenly", () => {
    const people = [person("1"), person("2"), person("3"), person("4"), person("5")];
    const tour = { mustManned: true, overwriteExistingTasks: true, durationMinutes: 45, waitingMinutes: 15, category: "Tours" };
    for (const variant of [0, 1, 2, 3, 4]) {
      const { tasks, notice } = run({
        people,
        variant,
        templates: [
          template({ id: "songlines", ...tour, mustManned: true, overwriteExistingTasks: false, regularTimes: ["11:00"], qualifiedPersonIds: ["1"] }),
          template({ id: "public", ...tour, regularTimes: ["10:30", "13:00"], qualifiedPersonIds: ["1", "2"] }),
          template({ id: "school", ...tour, durationMinutes: 60, schoolTourImportTarget: true, enabled: false }),
          template({ id: "gallery" }),
        ],
        schoolTours: ["09:30", "10:30", "11:00", "13:30"].map((startTime, i) => ({
          id: `s${i}`,
          rosterDateId: "2026-09-30",
          startTime,
          schoolName: `School ${i}`,
          studentCount: 20,
        })),
      });
      const tourTypes = ["songlines", "public", "school"];
      expect(tasks.filter((t) => t.type === "songlines").map((t) => t.employeeId)).toEqual(["1"]);
      expect(tasks.filter((t) => t.type === "public")).toHaveLength(2);
      expect(tasks.filter((t) => t.type === "school")).toHaveLength(4);
      const perPerson = people.map((p) => tasks.filter((t) => t.employeeId === p.id && tourTypes.includes(t.type)).length);
      expect(Math.max(...perPerson)).toBeLessThanOrEqual(2);
      expect(notice?.messages.join(" ") ?? "").not.toMatch(/songlines|public|school/i);
    }
  });

  it("keeps one person's tours at least an hour apart when someone else can take one", () => {
    const people = [person("1"), person("2")];
    const tour = { mustManned: true, overwriteExistingTasks: true, durationMinutes: 45, waitingMinutes: 15, category: "Tours" };
    for (const variant of [0, 1, 2, 3]) {
      const { tasks } = run({
        people,
        variant,
        templates: [
          template({ id: "public", ...tour, regularTimes: ["11:00"] }),
          template({ id: "school", ...tour, durationMinutes: 60, schoolTourImportTarget: true, enabled: false }),
          template({ id: "gallery" }),
        ],
        schoolTours: ["09:30", "14:00"].map((startTime, i) => ({
          id: `s${i}`,
          rosterDateId: "2026-09-30",
          startTime,
          schoolName: `School ${i}`,
          studentCount: 20,
        })),
      });
      for (const p of people) {
        const mine = tasks
          .filter((t) => t.employeeId === p.id && ["public", "school"].includes(t.type))
          .sort((a, b) => a.startRow - b.startRow);
        for (let i = 1; i < mine.length; i += 1) {
          expect(mine[i].startRow - (mine[i - 1].startRow + mine[i - 1].span)).toBeGreaterThanOrEqual(4);
        }
      }
    }
  });

  it("uses the tour gap from settings, and keeps tours as far apart as it can when the gap can't be met", () => {
    const people = [person("1"), person("2")];
    const tour = { mustManned: true, overwriteExistingTasks: true, durationMinutes: 45, waitingMinutes: 15, category: "Tours" };
    const shortestGap = (minTourGapMinutes: number, variant: number) => {
      const { tasks } = run({
        people,
        variant,
        minTourGapMinutes,
        templates: [
          template({ id: "public", ...tour, regularTimes: ["11:00"] }),
          template({ id: "school", ...tour, durationMinutes: 60, schoolTourImportTarget: true, enabled: false }),
          template({ id: "gallery" }),
        ],
        schoolTours: ["09:30", "14:00"].map((startTime, i) => ({
          id: `s${i}`,
          rosterDateId: "2026-09-30",
          startTime,
          schoolName: `School ${i}`,
          studentCount: 20,
        })),
      });
      let shortest = Infinity;
      for (const p of people) {
        const mine = tasks
          .filter((t) => t.employeeId === p.id && ["public", "school"].includes(t.type))
          .sort((a, b) => a.startRow - b.startRow);
        for (let i = 1; i < mine.length; i += 1) {
          shortest = Math.min(shortest, mine[i].startRow - (mine[i - 1].startRow + mine[i - 1].span));
        }
      }
      return shortest;
    };
    for (const variant of [0, 1, 2, 3]) {
      // Off: back-to-back tours are allowed.
      expect(shortestGap(0, variant)).toBeLessThan(4);
      // Three hours can't be met here, so the wider of the two pairs (two hours) is used.
      expect(shortestGap(180, variant)).toBeGreaterThanOrEqual(8);
    }
  });

  it("uses the tour gap from settings", () => {
    const people = [person("1"), person("2")];
    const tour = { mustManned: true, overwriteExistingTasks: true, durationMinutes: 45, category: "Tours" };
    const shortestGaps = (minTourGapMinutes: number) =>
      [0, 1, 2, 3, 4, 5].map((variant) => {
        const { tasks } = run({
          people,
          variant,
          minTourGapMinutes,
          templates: [
            template({ id: "public", ...tour, regularTimes: ["10:00", "11:00", "13:30"] }),
            template({ id: "gallery" }),
          ],
        });
        let shortest = Infinity;
        for (const p of people) {
          const mine = tasks.filter((t) => t.employeeId === p.id && t.type === "public").sort((a, b) => a.startRow - b.startRow);
          for (let i = 1; i < mine.length; i += 1) {
            shortest = Math.min(shortest, mine[i].startRow - (mine[i - 1].startRow + mine[i - 1].span));
          }
        }
        return shortest;
      });
    // Two hours apart: whoever takes two tours gets the 10:00 and the 14:00.
    for (const gap of shortestGaps(120)) expect(gap).toBeGreaterThanOrEqual(8);
  });

  describe("shift edges, stints and sitting between", () => {
    const VARIANTS = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9];
    const timeline = createRosterTimeline("09:00", "17:00");
    const rowOf = (time: string) => timeline.rowFromTime(time)!;
    const desk = template({ id: "desk", mustManned: true, maxConsecutiveMinutes: 30, maxConcurrentPerTimeslot: 2 });
    const gallery = template({ id: "gallery", maxConsecutiveMinutes: 30 });

    /** Each person's longest unbroken run of the task, in rows. */
    const longestRun = (tasks: GridTask[], type: string) => {
      let longest = 0;
      for (const col of new Set(tasks.map((t) => t.col))) {
        let run = 0;
        let end = -1;
        for (const t of tasks.filter((x) => x.col === col && x.type === type).sort((a, b) => a.startRow - b.startRow)) {
          run = t.startRow === end ? run + t.span : t.span;
          end = t.startRow + t.span;
          longest = Math.max(longest, run);
        }
      }
      return longest;
    };
    const typeAt = (tasks: GridTask[], col: number, row: number) =>
      tasks.find((t) => t.col === col && row >= t.startRow && row < t.startRow + t.span)?.type;

    it("keeps breaks away from the start and end of a shift when the task asks", () => {
      const people = [person("1", "09:00", "17:00"), person("2", "10:00", "15:30"), person("3", "09:00", "14:00")];
      for (const variant of VARIANTS) {
        const { tasks } = run({
          people,
          variant,
          templates: [
            template({ id: "break", durationMinutes: 15, minPerEmployeePerDay: 1, maxPerEmployeePerDay: 1, maxConcurrentPerTimeslot: 1, shiftEdgeMinutes: 45 }),
            desk,
            gallery,
          ],
        });
        for (const p of people) {
          const day = p.schedule.Wed;
          const [mine] = tasks.filter((t) => t.employeeId === p.id && t.type === "break");
          expect(mine).toBeDefined();
          expect(mine.startRow).toBeGreaterThanOrEqual(rowOf(day.start) + 3);
          expect(mine.startRow + mine.span).toBeLessThanOrEqual(rowOf(day.end) - 3);
        }
      }
    });

    it("keeps a required distance from the shift edge, but still gives early finishers their break", () => {
      // Person 2 finishes at 14:30, so their only spot is 14:15, at the very end of the shift.
      const people = [person("1", "09:00", "17:00"), person("2", "09:00", "14:30"), person("3", "09:00", "16:00")];
      const afternoon = template({
        id: "afternoon",
        name: "Afternoon Break",
        durationMinutes: 15,
        minPerEmployeePerDay: 1,
        maxPerEmployeePerDay: 1,
        maxConcurrentPerTimeslot: 1,
        regularDayWindows: { Wed: { start: "14:15", end: "16:00" } },
        shiftEdgeMinutes: 45,
        shiftEdgeRequired: true,
      });
      for (const variant of VARIANTS) {
        const { tasks, notice } = run({ people, variant, templates: [afternoon, desk, gallery] });
        const breakOf = (id: string) => tasks.find((t) => t.type === "afternoon" && t.employeeId === id);
        expect(breakOf("2")?.startRow).toBe(rowOf("14:15"));
        // Everyone whose shift has room keeps the full 45 minutes.
        expect(breakOf("1")!.startRow + 1).toBeLessThanOrEqual(rowOf("17:00") - 3);
        expect(breakOf("3")!.startRow + 1).toBeLessThanOrEqual(rowOf("16:00") - 3);
        expect(notice?.messages.join(" ") ?? "").not.toContain("Afternoon Break");
      }
    });

    it("keeps Front Desk stints to their time in one go when someone else can take over", () => {
      const people = [person("1"), person("2"), person("3"), person("4")];
      const tour = { mustManned: true, overwriteExistingTasks: true, durationMinutes: 45, waitingMinutes: 15, category: "Tours" };
      for (const variant of VARIANTS) {
        const { tasks, notice } = run({
          people,
          variant,
          templates: [
            template({ id: "public", ...tour, regularTimes: ["10:30", "11:30", "13:00", "14:00"] }),
            template({ id: "lunch", durationMinutes: 30, minPerEmployeePerDay: 1, maxPerEmployeePerDay: 1, maxConcurrentPerTimeslot: 2, regularDayWindows: { Wed: { start: "12:00", end: "14:00" } } }),
            desk,
            gallery,
          ],
        });
        expect(notice).toBeNull();
        expect(longestRun(tasks, "desk")).toBeLessThanOrEqual(2);
      }
    });

    it("places a task between the tasks it should sit between", () => {
      const people = [person("1"), person("2"), person("3"), person("4")];
      for (const variant of VARIANTS) {
        const { tasks, notice } = run({
          people,
          variant,
          templates: [
            template({ id: "break", durationMinutes: 15, minPerEmployeePerDay: 1, maxPerEmployeePerDay: 1, maxConcurrentPerTimeslot: 2, regularDayWindows: { Wed: { start: "10:00", end: "15:00" } } }),
            template({ id: "survey", durationMinutes: 30, minPerEmployeePerDay: 1, maxPerEmployeePerDay: 1, regularDayWindows: { Wed: { start: "11:00", end: "16:00" } }, betweenTaskIds: ["desk", "break"] }),
            desk,
            gallery,
          ],
        });
        expect(notice).toBeNull();
        const surveys = tasks.filter((t) => t.type === "survey");
        expect(surveys).toHaveLength(people.length);
        for (const survey of surveys) {
          expect(["desk", "break"]).toContain(typeAt(tasks, survey.col, survey.startRow - 1));
          expect(["desk", "break"]).toContain(typeAt(tasks, survey.col, survey.startRow + survey.span));
        }
        expect(longestRun(tasks, "desk")).toBeLessThanOrEqual(2);
        expect(overlapsInSameColumn(tasks)).toBe(false);
      }
    });

    it("leaves a task out and says so when it must sit between others and can't", () => {
      const { tasks, notice } = run({
        templates: [
          template({ id: "survey", durationMinutes: 30, minPerEmployeePerDay: 1, maxPerEmployeePerDay: 1, betweenTaskIds: ["break"], betweenRequired: true }),
          gallery,
        ],
      });
      expect(tasks.some((t) => t.type === "survey")).toBe(false);
      expect(notice?.messages.join(" ")).toContain("No spot between the tasks they must sit between, so left out: survey: Person 1, survey: Person 2, survey: Person 3");
      // The freed time is filled rather than left empty.
      expect(rowsCoveredBy(tasks, "gallery").size).toBe(timeline.maxRowEx - 2);
    });
  });

  describe("shortest time in one go, floor switch and start order", () => {
    const VARIANTS = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9];
    const timeline = createRosterTimeline("09:00", "17:00");
    const rowOf = (time: string) => timeline.rowFromTime(time)!;
    const stint = { maxConsecutiveMinutes: 30, minConsecutiveMinutes: 30, maxConcurrentPerTimeslot: 2 };

    /** Every person's stints of these tasks, back-to-back blocks of one task joined. */
    const stints = (tasks: GridTask[], types: string[]) => {
      const runs: { type: string; col: number; start: number; span: number }[] = [];
      for (const t of [...tasks].sort((a, b) => a.col - b.col || a.startRow - b.startRow)) {
        const last = runs[runs.length - 1];
        if (last && last.col === t.col && last.type === t.type && last.start + last.span === t.startRow) last.span += t.span;
        else runs.push({ type: t.type, col: t.col, start: t.startRow, span: t.span });
      }
      return runs.filter((run) => types.includes(run.type));
    };

    it("leaves no 15-minute scraps of tasks with a shortest time in one go", () => {
      const people = [person("1"), person("2"), person("3"), person("4")];
      for (const variant of VARIANTS) {
        const { tasks, notice } = run({
          people,
          variant,
          templates: [
            template({ id: "desk", mustManned: true, ...stint }),
            template({ id: "coin", ...stint }),
            template({ id: "factory", ...stint }),
            template({ id: "stories", ...stint }),
          ],
        });
        expect(notice).toBeNull();
        expect(stints(tasks, ["desk", "coin", "factory", "stories"]).filter((run) => run.span < 2)).toEqual([]);
      }
    });

    it("never runs past the longest time in one go, even to avoid a 15-minute scrap", () => {
      const people = [person("1"), person("2"), person("3"), person("4")];
      const breaks = { durationMinutes: 15, minPerEmployeePerDay: 1, maxPerEmployeePerDay: 1, maxConcurrentPerTimeslot: 2 };
      const templates = (longest: number) => [
        template({ id: "morning", ...breaks, regularDayWindows: { Wed: { start: "10:15", end: "11:15" } } }),
        template({ id: "afternoon", ...breaks, regularDayWindows: { Wed: { start: "14:15", end: "15:15" } } }),
        template({ id: "desk", mustManned: true, ...stint, maxConsecutiveMinutes: longest }),
        template({ id: "coin", ...stint, maxConsecutiveMinutes: longest }),
        template({ id: "factory", ...stint, maxConsecutiveMinutes: longest }),
      ];
      const floor = ["desk", "coin", "factory"];
      let scraps45 = 0;
      for (const variant of VARIANTS) {
        const at30 = run({ people, variant, templates: templates(30) });
        expect(at30.notice).toBeNull();
        expect(stints(at30.tasks, floor).filter((r) => r.span > 2)).toEqual([]);

        const at45 = run({ people, variant, templates: templates(45) });
        expect(at45.notice).toBeNull();
        expect(stints(at45.tasks, floor).filter((r) => r.span > 3)).toEqual([]);
        scraps45 += stints(at45.tasks, floor).filter((r) => r.span < 2).length;
      }
      // With room for a 45-minute stint, nearly every scrap joins up.
      expect(scraps45).toBeLessThanOrEqual(1);
    });

    it("moves a break a slot along so the time either side holds whole stints", () => {
      const people = [person("1")];
      const templates = [
        template({
          id: "lunch",
          durationMinutes: 30,
          minPerEmployeePerDay: 1,
          maxPerEmployeePerDay: 1,
          regularDayWindows: { Wed: { start: "12:15", end: "13:15" } },
        }),
        template({ id: "coin", ...stint, maxConcurrentPerTimeslot: 0 }),
        template({ id: "factory", ...stint, maxConcurrentPerTimeslot: 0 }),
      ];
      for (const variant of VARIANTS) {
        const { tasks, notice } = run({ people, variant, templates });
        expect(notice).toBeNull();
        const runs = stints(tasks, ["coin", "factory"]);
        expect(runs.filter((r) => r.span !== 2)).toEqual([]);
      }
    });

    it("says so when nobody is free to take over before a stint's longest time", () => {
      // One person must keep the desk manned all day, so the 30-minute limit can't hold.
      const { tasks, notice } = run({
        people: [person("1", "09:00", "11:00")],
        templates: [template({ id: "desk", mustManned: true, ...stint })],
      });
      expect(rowsCoveredBy(tasks, "desk").size).toBe(8);
      expect(notice?.messages).toContain(
        "Longer than its longest time in one go, as nobody else was free to take over: Person 1, desk 09:00-11:00"
      );
    });

    it("shares the desk fairly and mixes positions up", () => {
      const people = [person("1"), person("2"), person("3"), person("4"), person("5")];
      const breaks = { durationMinutes: 15, minPerEmployeePerDay: 1, maxPerEmployeePerDay: 1, maxConcurrentPerTimeslot: 2 };
      const templates = [
        template({ id: "morning", ...breaks, regularDayWindows: { Wed: { start: "10:15", end: "11:15" } } }),
        template({ id: "afternoon", ...breaks, regularDayWindows: { Wed: { start: "14:15", end: "15:15" } } }),
        template({ id: "desk", mustManned: true, ...stint }),
        template({ id: "coin", ...stint }),
        template({ id: "factory", ...stint }),
        template({ id: "stories", ...stint }),
      ];
      let worstSpread = 0;
      let repeats = 0;
      for (const variant of VARIANTS) {
        const { tasks } = run({ people, variant, templates });
        const runs = stints(tasks, ["desk", "coin", "factory", "stories"]);
        const deskRows = people.map((_, i) => runs.filter((r) => r.col === i + 2 && r.type === "desk").reduce((sum, r) => sum + r.span, 0));
        worstSpread = Math.max(worstSpread, Math.max(...deskRows) - Math.min(...deskRows));
        runs.forEach((r, index) => {
          const last = runs.slice(0, index).reverse().find((earlier) => earlier.col === r.col && earlier.type === r.type);
          if (last && r.start - (last.start + last.span) < 4) repeats += 1;
        });
      }
      // Nobody does more than an hour of desk beyond anyone else.
      expect(worstSpread).toBeLessThanOrEqual(4);
      // Few people get the same position back within the hour (275 before mixing).
      expect(repeats).toBeLessThan(120);
    });

    it("aims for the desk's preferred number of people when they are free", () => {
      const people = [person("1"), person("2"), person("3"), person("4")];
      const breaks = { durationMinutes: 15, minPerEmployeePerDay: 1, maxPerEmployeePerDay: 1, maxConcurrentPerTimeslot: 2 };
      const base = [
        template({ id: "morning", ...breaks, regularDayWindows: { Wed: { start: "10:15", end: "11:15" } } }),
        template({ id: "afternoon", ...breaks, regularDayWindows: { Wed: { start: "14:15", end: "15:15" } } }),
        template({ id: "coin", ...stint }),
        template({ id: "factory", ...stint }),
        template({ id: "stories", ...stint }),
      ];
      const rowsWithTwo = (preferred: number) => {
        const desk = template({ id: "desk", mustManned: true, floorTask: true, ...stint, preferredConcurrentPerTimeslot: preferred });
        const { tasks } = run({ people, templates: [...base, desk] });
        const counts = new Map<number, number>();
        tasks.filter((t) => t.type === "desk").forEach((t) => {
          for (let r = t.startRow; r < t.startRow + t.span; r += 1) counts.set(r, (counts.get(r) ?? 0) + 1);
        });
        return [...counts.values()].filter((count) => count >= 2).length;
      };
      expect(rowsWithTwo(2)).toBeGreaterThan(rowsWithTwo(0) + 8);
    });

    it("only fills spare time with tasks switched on as floor tasks", () => {
      const people = [person("1"), person("2")];
      const { tasks } = run({
        people,
        templates: [template({ id: "gallery", floorTask: true }), template({ id: "study", floorTask: false })],
      });
      expect(tasks.some((t) => t.type === "study")).toBe(false);
      expect(rowsCoveredBy(tasks, "gallery").size).toBe(timeline.maxRowEx - 2);
    });

    it("gives earlier starters their lunch first", () => {
      const people = [
        person("1", "08:00", "16:00"),
        person("2", "08:15", "16:15"),
        person("3", "09:00", "17:00"),
        person("4", "09:00", "17:00"),
        person("5", "08:00", "16:00"),
      ];
      const early = createRosterTimeline("08:00", "17:00");
      for (const variant of VARIANTS) {
        const { tasks } = run({
          people,
          variant,
          timeline: early,
          templates: [
            template({
              id: "lunch",
              durationMinutes: 30,
              minPerEmployeePerDay: 1,
              maxPerEmployeePerDay: 1,
              maxConcurrentPerTimeslot: 2,
              orderByShiftStart: true,
              regularDayWindows: { Wed: { start: "12:00", end: "14:00" } },
            }),
            template({ id: "desk", mustManned: true, maxConsecutiveMinutes: 30, maxConcurrentPerTimeslot: 2 }),
            template({ id: "gallery", maxConsecutiveMinutes: 30 }),
          ],
        });
        const lunchOf = (id: string) => tasks.find((t) => t.employeeId === id && t.type === "lunch")!.startRow;
        const starts: Record<string, string> = { "1": "08:00", "2": "08:15", "3": "09:00", "4": "09:00", "5": "08:00" };
        for (const a of Object.keys(starts)) {
          for (const b of Object.keys(starts)) {
            if (starts[a] < starts[b]) expect(lunchOf(a)).toBeLessThanOrEqual(lunchOf(b));
          }
        }
      }
    });

    it("can place a task straight after one of its tasks rather than between two", () => {
      const people = [person("1"), person("2"), person("3"), person("4")];
      for (const variant of VARIANTS) {
        const { tasks } = run({
          people,
          variant,
          templates: [
            template({
              id: "survey",
              durationMinutes: 30,
              minPerEmployeePerDay: 1,
              maxPerEmployeePerDay: 1,
              maxConcurrentPerTimeslot: 1,
              betweenTaskIds: ["desk", "lunch"],
              betweenSide: "after",
              regularDayWindows: { Wed: { start: "11:00", end: "16:00" } },
            }),
            template({ id: "lunch", durationMinutes: 30, minPerEmployeePerDay: 1, maxPerEmployeePerDay: 1, maxConcurrentPerTimeslot: 2, regularDayWindows: { Wed: { start: "12:00", end: "14:00" } } }),
            template({ id: "desk", mustManned: true, maxConsecutiveMinutes: 30, maxConcurrentPerTimeslot: 2 }),
            template({ id: "gallery", maxConsecutiveMinutes: 30 }),
          ],
        });
        for (const survey of tasks.filter((t) => t.type === "survey")) {
          const before = tasks.find((t) => t.col === survey.col && t.startRow + t.span === survey.startRow);
          expect(["desk", "lunch"]).toContain(before?.type);
        }
      }
      expect(rowOf("11:00")).toBeGreaterThan(0);
    });
  });
});
