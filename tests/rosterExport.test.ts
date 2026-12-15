import ExcelJS from "exceljs";
import { describe, expect, it } from "vitest";
import { buildRosterWorkbook, sanitizeWorksheetName, type RosterExportInput } from "../lib/rosterExport";
import { getTaskSegmentRows } from "../lib/taskSegments";

const input: RosterExportInput = {
  title: "Wednesday 30 September",
  dayStartMin: 9 * 60,
  dayEndMin: 11 * 60,
  columns: [
    { col: 2, name: "Claire & <Jo>", hoursLabel: "9:00-11:00" },
    { col: 3, name: "William", hoursLabel: "10:00-11:00" },
  ],
  tasks: [
    { id: "t1", type: "desk", label: "Front Desk", col: 2, startRow: 2, span: 2 },
    { id: "t2", type: "tour", label: "Public Tour", col: 3, startRow: 6, span: 4, waitingMinutes: 15 },
  ],
  colorForTask: (task) => (task.type === "desk" ? "#FFFF00" : "#9DC3E6"),
  segmentsForTask: (task) => getTaskSegmentRows(task),
  waitingLabelForTask: (task) => (task.type === "tour" ? "Waiting for tour" : "Waiting for"),
  notes: ["School Tour 1: 9:30 Perth College (25 students)"],
};

async function readBack(overrides: Partial<RosterExportInput> = {}) {
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load((await buildRosterWorkbook({ ...input, ...overrides })) as ArrayBuffer);
  return workbook.worksheets[0];
}

describe("buildRosterWorkbook", () => {
  it("puts names and hours across the top and half-hour times down the side", async () => {
    const sheet = await readBack();
    expect(sheet.name).toBe("Wednesday 30 September");
    expect(sheet.getCell("C2").value).toBe("Claire & <Jo>");
    expect(sheet.getCell("C3").value).toBe("9:00-11:00");
    expect(sheet.getCell("A4").value).toBe("9:00-9:30");
    expect(sheet.getCell("A6").value).toBe("9:30-10:00");
    // Never merged, so staff can edit any cell.
    expect(sheet.getCell("A5").isMerged).toBe(false);
    expect(sheet.getCell("A5").value).toBeNull();
  });

  it("draws each position as one bordered, coloured block with its name once", async () => {
    const sheet = await readBack();
    const desk = sheet.getCell("C4");
    expect(desk.value).toBe("Front Desk");
    const below = sheet.getCell("C5");
    expect(below.isMerged).toBe(false);
    expect(below.value).toBeNull();
    // Same fill, border round the outside only, so it still reads as one block.
    expect(below.fill).toMatchObject({ fgColor: { argb: "FFFFFF00" } });
    expect(desk.border?.bottom).toBeUndefined();
    expect(below.border?.top).toBeUndefined();
    expect(below.border?.bottom?.style).toBe("thin");
    expect(desk.fill).toMatchObject({ pattern: "solid", fgColor: { argb: "FFFFFF00" } });
    expect(desk.border?.top?.style).toBe("thin");
    expect(desk.font?.bold).toBe(true);

    expect(sheet.getCell("D8").value).toBe("Waiting for tour");
    expect(sheet.getCell("D9").value).toBe("Public Tour");
    expect(sheet.getCell("D9").fill).toMatchObject({ fgColor: { argb: "FF9DC3E6" } });
  });

  it("prints a stretch longer than one position as separate positions", async () => {
    const sheet = await readBack({
      tasks: [{ id: "g", type: "gallery", label: "Gallery", col: 2, startRow: 2, span: 4 }],
      positionRowsForTask: (task) => (task.type === "gallery" ? 2 : 0),
    });
    expect(sheet.getCell("C4").value).toBe("Gallery");
    expect(sheet.getCell("C6").value).toBe("Gallery");
    // Two blocks: a line between them, nothing merged.
    expect(sheet.getCell("C5").border?.bottom?.style).toBe("thin");
    expect(sheet.getCell("C6").border?.top?.style).toBe("thin");
    expect(sheet.getCell("C5").isMerged).toBe(false);
  });

  it("leaves time outside tasks blank and adds the school tour key underneath", async () => {
    const sheet = await readBack();
    expect(sheet.getCell("D4").value).toBeNull();
    expect(sheet.getCell("D4").border).toBeUndefined();
    const key = sheet.getRow(13).getCell(1).value;
    expect(key).toBe("School Tour 1: 9:30 Perth College (25 students)");
  });

  it("heads the sheet with the day and prints the day's notes under the roster", async () => {
    let sheet = await readBack();
    expect(sheet.getCell("A1").value).toBe("Wednesday 30 September");
    expect(sheet.getCell("A1").font?.bold).toBe(true);
    sheet = await readBack({ dayNotes: ["Leigh in meetings all morning", "Coffee cart from 2pm"] });
    // The roster itself doesn't move.
    expect(sheet.getCell("C2").value).toBe("Claire & <Jo>");
    expect(sheet.getCell("C4").value).toBe("Front Desk");
    // Times run to row 11; after a gap come the notes, then the school tour key.
    expect(sheet.getCell("A13").value).toBe("Notes");
    expect(sheet.getCell("A14").value).toBe("Leigh in meetings all morning");
    expect(sheet.getCell("A15").value).toBe("Coffee cart from 2pm");
    expect(sheet.getCell("A17").value).toBe("School Tour 1: 9:30 Perth College (25 students)");
  });

  it("sanitizes worksheet names to valid Excel sheet names", () => {
    const sheetName = sanitizeWorksheetName("Roster: Friday / This sheet name is definitely too long*[]");
    expect(sheetName).not.toMatch(/[:\\/?*\[\]]/);
    expect(sheetName.length).toBeLessThanOrEqual(31);
  });
});
