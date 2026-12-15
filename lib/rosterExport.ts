import ExcelJS from "exceljs";
import { MIN_ROW, formatShortRange } from "@/lib/rosterTimeline";
import type { GridTask } from "@/lib/rosterTypes";
import { SLOT_MINUTES, type TaskSegmentRows } from "@/lib/taskSegments";

const INVALID_FILE_NAME_CHARS = /[<>:"/\\|?*]/g;
const INVALID_SHEET_NAME_CHARS = /[:\\/?*\[\]]/g;
const MAX_SHEET_NAME_LENGTH = 31;

const FONT = { name: "Calibri", size: 12, bold: true };
const LINE_COLOR = "FF000000";
const TITLE_FILL = "FFD9D9D9";
/** Column A holds times, B is a narrow gap, employees start at C. */
const FIRST_EMPLOYEE_SHEET_COL = 3;

export function sanitizeExportFileName(value: string) {
  return value.replace(INVALID_FILE_NAME_CHARS, "").trim() || "roster";
}

export function sanitizeWorksheetName(value: string) {
  const sanitized = value.replace(INVALID_SHEET_NAME_CHARS, " ").replace(/\s+/g, " ").trim();
  return sanitized.slice(0, MAX_SHEET_NAME_LENGTH) || "Roster";
}

export function formatExportTitle(date: Date) {
  return new Intl.DateTimeFormat("en-GB", { weekday: "long", day: "numeric", month: "long" })
    .format(date)
    .replace(",", "");
}

export type RosterExportColumn = { col: number; name: string; hoursLabel: string };

export type RosterExportInput = {
  title: string;
  dayStartMin: number;
  dayEndMin: number;
  columns: RosterExportColumn[];
  tasks: GridTask[];
  colorForTask: (task: GridTask) => string;
  segmentsForTask: (task: GridTask) => TaskSegmentRows;
  waitingLabelForTask: (task: GridTask) => string;
  /**
   * The longest one position of this task lasts, in 15-minute rows (0 for no
   * limit). A longer stretch, like an hour of Gallery, prints as separate
   * positions so each one stands on its own.
   */
  positionRowsForTask?: (task: GridTask) => number;
  /** Small-print lines under the roster, such as the school tour key. */
  notes?: string[];
  /** The day's notes, one per line, printed under the roster. */
  dayNotes?: string[];
};

const thinBorder: Partial<ExcelJS.Borders> = {
  top: { style: "thin", color: { argb: LINE_COLOR } },
  left: { style: "thin", color: { argb: LINE_COLOR } },
  bottom: { style: "thin", color: { argb: LINE_COLOR } },
  right: { style: "thin", color: { argb: LINE_COLOR } },
};

/** "#abc" or "#aabbcc" → Excel's "FFAABBCC"; anything else gets no fill. */
function toArgb(color: string) {
  const hex = color.trim().replace(/^#/, "");
  const full = hex.length === 3 ? hex.replace(/(.)/g, "$1$1") : hex;
  return /^[0-9a-f]{6}$/i.test(full) ? `FF${full.toUpperCase()}` : null;
}

/**
 * Lays the roster out like the printed roster: the day in a grey bar, names
 * and hours across the top, half-hour times down the side, and each position
 * as one bordered, coloured block with its name once. Blocks are never
 * merged, so every cell stays editable. Back-to-back positions stay separate
 * blocks. Time outside someone's tasks stays blank.
 */
export function buildRosterWorksheet(workbook: ExcelJS.Workbook, input: RosterExportInput) {
  const dayNotes = input.dayNotes ?? [];
  // The day as a heading, then names and hours.
  const titleRows = 1;
  const HEADER_ROWS = titleRows + 2;
  const sheet = workbook.addWorksheet(sanitizeWorksheetName(input.title), {
    pageSetup: { orientation: "portrait", fitToPage: true, fitToWidth: 1, fitToHeight: 0 },
    views: [{ state: "frozen", xSplit: 1, ySplit: HEADER_ROWS, showGridLines: false }],
  });
  const { columns, dayStartMin, dayEndMin } = input;
  const slotCount = Math.max(1, Math.ceil((dayEndMin - dayStartMin) / SLOT_MINUTES));
  const sheetRowForSlot = (slot: number) => HEADER_ROWS + 1 + slot;

  sheet.getColumn(1).width = 14;
  sheet.getColumn(2).width = 1.5;
  columns.forEach((_, index) => {
    sheet.getColumn(FIRST_EMPLOYEE_SHEET_COL + index).width = 18;
  });
  for (let row = 1; row <= sheetRowForSlot(slotCount - 1); row += 1) {
    sheet.getRow(row).height = row === 1 ? 22 : row <= HEADER_ROWS ? 20 : 18;
  }

  const lastSheetCol = Math.max(1, FIRST_EMPLOYEE_SHEET_COL + columns.length - 1);

  const style = (
    cell: ExcelJS.Cell,
    options: { fill?: string | null; valign?: "top" | "middle"; size?: number } = {}
  ) => {
    cell.font = { ...FONT, size: options.size ?? FONT.size };
    cell.alignment = { horizontal: "center", vertical: options.valign ?? "middle", wrapText: true };
    cell.border = thinBorder;
    if (options.fill) cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: options.fill } };
  };
  /**
   * One block over rows top..bottom of a column, drawn with a border round the
   * outside only so it reads as one block, but never merged: staff can type
   * into any 15-minute cell in Excel. The label sits in the top cell.
   */
  const block = (
    top: number,
    bottom: number,
    col: number,
    value: string,
    options: { fill?: string | null; valign?: "top" | "middle"; size?: number } = {}
  ) => {
    for (let row = top; row <= bottom; row += 1) {
      const cell = sheet.getCell(row, col);
      style(cell, options);
      cell.border = {
        left: thinBorder.left,
        right: thinBorder.right,
        ...(row === top ? { top: thinBorder.top } : {}),
        ...(row === bottom ? { bottom: thinBorder.bottom } : {}),
      };
    }
    sheet.getCell(top, col).value = value;
  };

  for (let col = 1; col <= lastSheetCol; col += 1) {
    if (col !== 2) style(sheet.getCell(1, col), { fill: TITLE_FILL, size: 14 });
  }
  sheet.mergeCells(1, 1, 1, lastSheetCol);
  sheet.getCell(1, 1).value = input.title;

  columns.forEach((column, index) => {
    const sheetCol = FIRST_EMPLOYEE_SHEET_COL + index;
    const nameCell = sheet.getCell(titleRows + 1, sheetCol);
    nameCell.value = column.name;
    style(nameCell, { size: 14 });
    const hoursCell = sheet.getCell(titleRows + 2, sheetCol);
    hoursCell.value = column.hoursLabel;
    style(hoursCell);
  });

  // Half-hour labels where the day allows it, otherwise a single 15-minute slot.
  for (let slot = 0; slot < slotCount; ) {
    const startMin = dayStartMin + slot * SLOT_MINUTES;
    const span = startMin % 30 === 0 && slot + 1 < slotCount ? 2 : 1;
    const top = sheetRowForSlot(slot);
    block(top, top + span - 1, 1, formatShortRange(startMin, startMin + span * SLOT_MINUTES));
    slot += span;
  }

  const columnIndexByGridCol = new Map(columns.map((column, index) => [column.col, index]));
  for (const task of input.tasks) {
    const index = columnIndexByGridCol.get(task.col);
    const firstSlot = task.startRow - MIN_ROW;
    if (index === undefined || firstSlot < 0 || firstSlot >= slotCount) continue;
    const sheetCol = FIRST_EMPLOYEE_SHEET_COL + index;
    const fill = toArgb(input.colorForTask(task));
    const { waitingRows, mainRows, packingRows } = input.segmentsForTask(task);
    // A stretch longer than one position (like an hour of Gallery) prints as separate positions.
    const positionRows = input.positionRowsForTask?.(task) ?? 0;
    const mainPieces: number[] = [];
    if (positionRows > 0 && !waitingRows && !packingRows) {
      for (let left = mainRows; left > 0; left -= positionRows) mainPieces.push(Math.min(positionRows, left));
    } else {
      mainPieces.push(mainRows);
    }
    const segments = [
      { rows: waitingRows, label: input.waitingLabelForTask(task) },
      ...mainPieces.map((rows) => ({ rows, label: task.label })),
      { rows: packingRows, label: "Packing up" },
    ].filter((segment) => segment.rows > 0);

    let slot = firstSlot;
    for (const segment of segments) {
      const lastSlot = Math.min(slot + segment.rows, slotCount) - 1;
      if (lastSlot < slot) break;
      block(sheetRowForSlot(slot), sheetRowForSlot(lastSlot), sheetCol, segment.label, { fill, valign: "top" });
      slot += segment.rows;
    }
  }

  // The day's notes under the roster, so they print with it.
  let nextRow = sheetRowForSlot(slotCount) + 1;
  if (dayNotes.length) {
    sheet.mergeCells(nextRow, 1, nextRow, lastSheetCol);
    const label = sheet.getCell(nextRow, 1);
    label.value = "Notes";
    label.font = { ...FONT };
    label.alignment = { horizontal: "left", vertical: "middle" };
    nextRow += 1;
    for (const note of dayNotes) {
      sheet.mergeCells(nextRow, 1, nextRow, lastSheetCol);
      const cell = sheet.getCell(nextRow, 1);
      cell.value = note;
      cell.font = { ...FONT, bold: false };
      cell.alignment = { horizontal: "left", vertical: "middle", wrapText: true };
      nextRow += 1;
    }
    nextRow += 1;
  }

  const notes = input.notes ?? [];
  if (notes.length) {
    const lastCol = lastSheetCol;
    notes.forEach((note, index) => {
      const row = nextRow + index;
      sheet.mergeCells(row, 1, row, lastCol);
      const cell = sheet.getCell(row, 1);
      cell.value = note;
      cell.font = { ...FONT, bold: false, size: 10, color: { argb: "FF4B5563" } };
      cell.alignment = { horizontal: "left", vertical: "middle" };
    });
  }

  return sheet;
}

export async function buildRosterWorkbook(input: RosterExportInput) {
  const workbook = new ExcelJS.Workbook();
  workbook.creator = "Roster Generator";
  buildRosterWorksheet(workbook, input);
  return workbook.xlsx.writeBuffer();
}

/** Hands a built workbook to the browser as a download. */
export function downloadWorkbook(buffer: ArrayBuffer, title: string) {
  const blob = new Blob([buffer], {
    type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = `${sanitizeExportFileName(title)}.xlsx`;
  document.body.appendChild(link);
  link.click();
  setTimeout(() => {
    URL.revokeObjectURL(url);
    link.remove();
  }, 0);
}
