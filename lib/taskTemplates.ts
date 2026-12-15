export type PairedPosition = "before" | "after";

export type TaskTemplate = {
  id: string;
  name: string;
  description: string;
  category?: string;
  color?: string;
  mustManned?: boolean;
  overwriteExistingTasks?: boolean;
  attendedByAll?: boolean;
  autogenStart?: string;
  autogenEnd?: string;
  regularDays?: string[];
  regularTimes?: string[];
  regularTimesByDay?: Record<string, string[]>;
  regularDayWindows?: Record<string, { start?: string; end?: string }>;
  /** Further time ranges on a day, after the one in regularDayWindows (e.g. 14:00-16:00 as well as 10:00-12:00). */
  extraDayWindows?: Record<string, { start?: string; end?: string }[]>;
  minPerEmployeePerDay?: number;
  maxPerEmployeePerDay?: number;
  durationMinutes?: number;
  maxConsecutiveMinutes?: number;
  /** Autofill keeps someone on it at least this long once they start, where it can (no 15-minute scraps). */
  minConsecutiveMinutes?: number;
  /**
   * Autofill may use it to fill people's spare time. Left unset, it's worked out
   * from the other rules (as before the switch existed).
   */
  floorTask?: boolean;
  waitingMinutes?: number;
  /** If nobody is free for the waiting lead-in, an all-staff task or sole cover may keep it. */
  waitingCanBeCovered?: boolean;
  /** Autofill places this straight before or after every block of that task, for the same person. */
  pairedWithTaskId?: string;
  /**
   * Every task it can go with, in order of preference; the first is also kept in
   * pairedWithTaskId. With more than one, autofill places it once a day per
   * person, beside the first of them that has room.
   */
  pairedWithTaskIds?: string[];
  pairedPosition?: PairedPosition;
  packingMinutes?: number;
  limitPerDay?: number;
  maxConcurrentPerTimeslot?: number;
  /** How many people autofill aims to have on it at once when people are free. 0 means no aim. */
  preferredConcurrentPerTimeslot?: number;
  schoolTourImportTarget?: boolean;
  /** People autofill may give this to. Empty means anyone can do it. */
  qualifiedPersonIds?: string[];
  /** Tasks autofill places this between, like a survey between Front Desk stints and breaks. */
  betweenTaskIds?: string[];
  /** Only place it between those tasks (left out if there's no such spot), rather than just preferring to. */
  betweenRequired?: boolean;
  /** Which side needs one of those tasks: both (the default), straight after one, or straight before one. */
  betweenSide?: BetweenSide;
  /** For a once-a-day task like lunch: people who start earlier get theirs earlier. */
  orderByShiftStart?: boolean;
  /** Autofill keeps it at least this long after the start and before the end of a shift, where it can. */
  shiftEdgeMinutes?: number;
  /** When true the shiftEdgeMinutes rule must hold; otherwise autofill only prefers it. */
  shiftEdgeRequired?: boolean;
  enabled?: boolean;
};

export type BetweenSide = "both" | "after" | "before";

/** Templates in this category are tours: listed separately and always preceded by a waiting block. */
export const TOUR_CATEGORY = "Tours";
/** Every tour starts with this "Waiting for" lead-in. */
export const TOUR_WAITING_MINUTES = 15;

export function isTourTemplate(template: Pick<TaskTemplate, "category"> | null | undefined) {
  const category = template?.category?.trim().toLowerCase();
  return category === "tours" || category === "tour";
}

/**
 * Whether the task can be a floor task at all: one with set times, a per-person
 * minimum, a partner task, or that everyone attends is placed by those rules instead.
 */
export function canBeFloorTemplate(template: TaskTemplate) {
  const hasSetTimes =
    (template.regularTimes?.length ?? 0) > 0 ||
    Object.values(template.regularTimesByDay ?? {}).some((times) => (times?.length ?? 0) > 0);
  return (
    !isTourTemplate(template) &&
    !template.pairedWithTaskId &&
    !(template.pairedWithTaskIds?.length ?? 0) &&
    !template.attendedByAll &&
    !template.overwriteExistingTasks &&
    !((template.minPerEmployeePerDay ?? 0) > 0) &&
    !hasSetTimes
  );
}

/**
 * Floor tasks (like Gallery or Front Desk) fill people's spare time. The task's
 * "Floor task" switch decides; tasks saved before the switch existed count when
 * they could be one.
 */
export function isFloorTemplate(template: TaskTemplate) {
  return canBeFloorTemplate(template) && template.floorTask !== false;
}

/** Whether autofill may give this task to the person. */
export function isQualifiedFor(template: Pick<TaskTemplate, "qualifiedPersonIds">, personId: string | number) {
  const ids = template.qualifiedPersonIds ?? [];
  return ids.length === 0 || ids.includes(String(personId));
}

/** The tasks this one is placed between. */
export function getBetweenTaskIds(template: Pick<TaskTemplate, "id" | "betweenTaskIds">) {
  const ids = Array.isArray(template.betweenTaskIds) ? template.betweenTaskIds : [];
  return Array.from(new Set(ids.filter((id) => typeof id === "string" && id && id !== template.id)));
}

/** The tasks this one goes with, in order of preference. */
export function getPairedTaskIds(template: Pick<TaskTemplate, "id" | "pairedWithTaskId" | "pairedWithTaskIds">) {
  const ids = template.pairedWithTaskIds?.length
    ? template.pairedWithTaskIds
    : template.pairedWithTaskId
      ? [template.pairedWithTaskId]
      : [];
  return Array.from(new Set(ids.filter((id) => typeof id === "string" && id && id !== template.id)));
}

export const TASK_TEMPLATE_REFRESH_EVENT = "task-templates-updated";
export const TASK_TEMPLATE_REFRESH_STORAGE_KEY = "rosterplanner:task-templates-updated-at";
export const TASK_TEMPLATE_DELETED_STORAGE_KEY = "rosterplanner:task-template-deleted-id";

export const defaultTaskTemplates: TaskTemplate[] = [
  {
    id: "front",
    name: "Front Desk",
    description: "Welcome visitors, manage check-ins, and handle general inquiries.",
    category: "Guest services",
    color: "#FDE68A",
    mustManned: true,
  },
  {
    id: "gallery",
    name: "Gallery Floor",
    description: "Monitor gallery spaces and provide guidance to visitors.",
    category: "Guest services",
    color: "#BBF7D0",
    mustManned: true,
  },
  {
    id: "tour",
    name: "Public Tour",
    description: "Lead scheduled tours and answer questions about exhibits.",
    category: "Programming",
    color: "#BFDBFE",
    mustManned: false,
  },
  {
    id: "school-program",
    name: "School Program",
    description: "Facilitate school group sessions and activities.",
    category: "Programming",
    color: "#BFDBFE",
    mustManned: false,
  },
  {
    id: "prep",
    name: "Prep",
    description: "Prepare materials, exhibits, or rooms ahead of scheduled programs.",
    category: "Support",
    color: "#BFDBFE",
    mustManned: false,
  },
  {
    id: "break",
    name: "Break",
    description: "Scheduled break time for staff coverage planning.",
    category: "Support",
    color: "#E9D5FF",
    mustManned: false,
    maxConcurrentPerTimeslot: 1,
  },
  {
    id: "tidy",
    name: "Finish",
    description: "End-of-day tidy and reset of spaces.",
    category: "Support",
    color: "#FED7AA",
    mustManned: false,
  },
  {
    id: "school-pre",
    name: "School Pre",
    description: "Prep tasks specifically for school visits.",
    category: "Programming",
    color: "#BFDBFE",
    mustManned: false,
  },
];

export function slugifyName(name: string) {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/(^-|-$)/g, "") || "task";
}
