/** A task set for one person on one day, like "Leigh: meeting 10:00-11:00". */
export type PlannedTask = {
  id: string;
  personId: string;
  /** The task it is (for its colour and name); may be empty for a one-off. */
  templateId: string;
  /** What shows on the roster, e.g. "Meeting". */
  label: string;
  /** "HH:MM". */
  start: string;
  end: string;
};

/** Notes and pre-entered tasks for a day. */
export type DayPlan = { date: string; notes: string; items: PlannedTask[] };

const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;

/** Tidies a stored or posted plan, dropping items that don't make sense. */
export function normalizeDayPlan(date: string, input: { notes?: unknown; items?: unknown } | null | undefined): DayPlan {
  const items = Array.isArray(input?.items) ? input!.items : [];
  return {
    date,
    notes: typeof input?.notes === "string" ? input.notes.slice(0, 4000) : "",
    items: items
      .filter((item): item is Record<string, unknown> => !!item && typeof item === "object")
      .map((item) => ({
        id: String(item.id ?? ""),
        personId: String(item.personId ?? ""),
        templateId: typeof item.templateId === "string" ? item.templateId : "",
        label: typeof item.label === "string" ? item.label.slice(0, 120) : "",
        start: typeof item.start === "string" ? item.start : "",
        end: typeof item.end === "string" ? item.end : "",
      }))
      .filter((item) => item.id && item.personId && TIME.test(item.start) && TIME.test(item.end) && item.start < item.end),
  };
}
