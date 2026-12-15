import { AppDayOfWeek } from "@prisma/client";
import { prisma } from "./prisma";
import { ensureAppPersistenceSeeded } from "./appPersistenceSeed";
import { defaultTaskTemplates, getBetweenTaskIds, getPairedTaskIds, isTourTemplate, TaskTemplate, slugifyName, TOUR_WAITING_MINUTES } from "./taskTemplates";
import { unstable_cache } from "next/cache";
import { CACHE_TAGS } from "./cacheTags";
import { runtimeSeedEnabled } from "./runtimeSeed";

let defaultTemplateSyncPromise: Promise<void> | null = null;

function applyDefaults(t: TaskTemplate): TaskTemplate {
  const minPerEmployeePerDay = Number.isFinite(t.minPerEmployeePerDay)
    ? Number(t.minPerEmployeePerDay)
    : 0;
  const maxPerEmployeePerDay = Number.isFinite(t.maxPerEmployeePerDay)
    ? Number(t.maxPerEmployeePerDay)
    : 0;
  const durationMinutes = Number.isFinite(t.durationMinutes)
    ? Number(t.durationMinutes)
    : 0;
  const maxConsecutiveMinutes = Number.isFinite(t.maxConsecutiveMinutes)
    ? Number(t.maxConsecutiveMinutes)
    : 0;
  const regularDayWindows =
    t.regularDayWindows && typeof t.regularDayWindows === "object" && !Array.isArray(t.regularDayWindows)
      ? t.regularDayWindows
      : {};
  const extraDayWindows =
    t.extraDayWindows && typeof t.extraDayWindows === "object" && !Array.isArray(t.extraDayWindows)
      ? Object.fromEntries(Object.entries(t.extraDayWindows).filter(([, ranges]) => Array.isArray(ranges) && ranges.length))
      : {};
  const regularTimesByDay =
    t.regularTimesByDay && typeof t.regularTimesByDay === "object" && !Array.isArray(t.regularTimesByDay)
      ? t.regularTimesByDay
      : {};
  // Tours always carry the standard waiting lead-in, whatever is stored.
  const waitingMinutes = isTourTemplate(t)
    ? TOUR_WAITING_MINUTES
    : Number.isFinite(t.waitingMinutes)
      ? Number(t.waitingMinutes)
      : 0;
  const packingMinutes = Number.isFinite(t.packingMinutes)
    ? Number(t.packingMinutes)
    : 0;
  const limitPerDay = Number.isFinite(t.limitPerDay)
    ? Number(t.limitPerDay)
    : 0;
  const maxConcurrentPerTimeslot = Number.isFinite(t.maxConcurrentPerTimeslot)
    ? Number(t.maxConcurrentPerTimeslot)
    : 0;
  const preferredConcurrentPerTimeslot = Number.isFinite(t.preferredConcurrentPerTimeslot)
    ? Math.max(0, Number(t.preferredConcurrentPerTimeslot))
    : 0;
  const enabled = typeof t.enabled === "boolean" ? t.enabled : true;
  const schoolTourImportTarget =
    typeof t.schoolTourImportTarget === "boolean"
      ? t.schoolTourImportTarget
      : false;
  const waitingCanBeCovered = typeof t.waitingCanBeCovered === "boolean" ? t.waitingCanBeCovered : false;
  const pairedWithTaskIds = getPairedTaskIds({
    id: t.id,
    pairedWithTaskId: typeof t.pairedWithTaskId === "string" ? t.pairedWithTaskId : "",
    pairedWithTaskIds: Array.isArray(t.pairedWithTaskIds) ? t.pairedWithTaskIds : [],
  });
  const betweenTaskIds = getBetweenTaskIds({ id: t.id, betweenTaskIds: t.betweenTaskIds });
  const shiftEdgeMinutes = Number.isFinite(t.shiftEdgeMinutes) ? Math.max(0, Number(t.shiftEdgeMinutes)) : 0;
  const qualifiedPersonIds = Array.isArray(t.qualifiedPersonIds)
    ? Array.from(new Set(t.qualifiedPersonIds.filter((id): id is string => typeof id === "string" && id.length > 0)))
    : [];
  return {
    ...t,
    color: t.color || "#e2e8f0",
    mustManned: typeof t.mustManned === "boolean" ? t.mustManned : false,
    overwriteExistingTasks:
      typeof t.overwriteExistingTasks === "boolean"
        ? t.overwriteExistingTasks
        : false,
    attendedByAll:
      typeof t.attendedByAll === "boolean"
        ? t.attendedByAll
        : false,
    autogenStart: t.autogenStart || "",
    autogenEnd: t.autogenEnd || "",
    regularDays: Array.isArray(t.regularDays) ? t.regularDays : [],
    regularTimes: Array.isArray(t.regularTimes) ? t.regularTimes : [],
    regularTimesByDay,
    regularDayWindows,
    extraDayWindows,
    minPerEmployeePerDay,
    maxPerEmployeePerDay,
    durationMinutes,
    maxConsecutiveMinutes,
    minConsecutiveMinutes: Number.isFinite(t.minConsecutiveMinutes) ? Math.max(0, Number(t.minConsecutiveMinutes)) : 0,
    ...(typeof t.floorTask === "boolean" ? { floorTask: t.floorTask } : {}),
    waitingMinutes,
    packingMinutes,
    limitPerDay,
    maxConcurrentPerTimeslot,
    preferredConcurrentPerTimeslot,
    schoolTourImportTarget,
    waitingCanBeCovered,
    pairedWithTaskId: pairedWithTaskIds[0] ?? "",
    pairedWithTaskIds,
    pairedPosition: t.pairedPosition === "before" ? "before" : "after",
    qualifiedPersonIds,
    betweenTaskIds,
    betweenRequired: betweenTaskIds.length > 0 && t.betweenRequired === true,
    betweenSide: t.betweenSide === "after" || t.betweenSide === "before" ? t.betweenSide : "both",
    orderByShiftStart: t.orderByShiftStart === true,
    shiftEdgeMinutes,
    shiftEdgeRequired: shiftEdgeMinutes > 0 && t.shiftEdgeRequired === true,
    enabled,
  };
}

export function toTemplateCreateInput(template: TaskTemplate) {
  return {
    id: template.id,
    name: template.name,
    description: template.description || "",
    category: template.category || null,
    color: template.color || null,
    mustManned: Boolean(template.mustManned),
    overwriteExistingTasks: Boolean(template.overwriteExistingTasks),
    attendedByAll: Boolean(template.attendedByAll),
    autogenStart: template.autogenStart || null,
    autogenEnd: template.autogenEnd || null,
    regularDays: template.regularDays || [],
    regularTimes: template.regularTimes || [],
    regularTimesByDay: template.regularTimesByDay || {},
    regularDayWindows: template.regularDayWindows || {},
    extraDayWindows: template.extraDayWindows || {},
    minPerEmployeePerDay: Number.isFinite(template.minPerEmployeePerDay)
      ? Number(template.minPerEmployeePerDay)
      : 0,
    maxPerEmployeePerDay: Number.isFinite(template.maxPerEmployeePerDay)
      ? Number(template.maxPerEmployeePerDay)
      : 0,
    durationMinutes: Number.isFinite(template.durationMinutes) ? Number(template.durationMinutes) : 0,
    maxConsecutiveMinutes: Number.isFinite(template.maxConsecutiveMinutes)
      ? Number(template.maxConsecutiveMinutes)
      : 0,
    minConsecutiveMinutes: Number.isFinite(template.minConsecutiveMinutes) ? Number(template.minConsecutiveMinutes) : 0,
    floorTask: typeof template.floorTask === "boolean" ? template.floorTask : null,
    waitingMinutes: Number.isFinite(template.waitingMinutes) ? Number(template.waitingMinutes) : 0,
    packingMinutes: Number.isFinite(template.packingMinutes) ? Number(template.packingMinutes) : 0,
    limitPerDay: Number.isFinite(template.limitPerDay) ? Number(template.limitPerDay) : 0,
    maxConcurrentPerTimeslot: Number.isFinite(template.maxConcurrentPerTimeslot)
      ? Number(template.maxConcurrentPerTimeslot)
      : 0,
    preferredConcurrentPerTimeslot: Number.isFinite(template.preferredConcurrentPerTimeslot)
      ? Number(template.preferredConcurrentPerTimeslot)
      : 0,
    schoolTourImportTarget: Boolean(template.schoolTourImportTarget),
    waitingCanBeCovered: Boolean(template.waitingCanBeCovered),
    pairedWithTaskId: getPairedTaskIds(template)[0] ?? null,
    pairedWithTaskIds: getPairedTaskIds(template),
    pairedPosition: template.pairedPosition || null,
    qualifiedPersonIds: template.qualifiedPersonIds || [],
    betweenTaskIds: getBetweenTaskIds(template),
    betweenRequired: Boolean(template.betweenRequired),
    betweenSide: template.betweenSide === "after" || template.betweenSide === "before" ? template.betweenSide : "both",
    orderByShiftStart: Boolean(template.orderByShiftStart),
    shiftEdgeRequired: Boolean(template.shiftEdgeRequired),
    shiftEdgeMinutes: Number.isFinite(template.shiftEdgeMinutes) ? Number(template.shiftEdgeMinutes) : 0,
    enabled: template.enabled !== false,
  };
}

export function toRelationRows(templateId: string, template: Partial<TaskTemplate>) {
  const regularDays = Array.isArray(template.regularDays) ? template.regularDays : [];
  const regularTimes = Array.isArray(template.regularTimes) ? template.regularTimes : [];
  const regularTimesByDay =
    template.regularTimesByDay && typeof template.regularTimesByDay === "object" && !Array.isArray(template.regularTimesByDay)
      ? template.regularTimesByDay
      : {};
  const regularDayWindows =
    template.regularDayWindows && typeof template.regularDayWindows === "object" && !Array.isArray(template.regularDayWindows)
      ? template.regularDayWindows
      : {};

  return {
    regularDayRules: regularDays.map((day) => ({
      templateId,
      dayOfWeek: day as AppDayOfWeek,
    })),
    timeSlots: [
      ...regularTimes.map((time) => ({
        templateId,
        dayOfWeek: null as AppDayOfWeek | null,
        time,
      })),
      ...Object.entries(regularTimesByDay).flatMap(([day, times]) =>
        (Array.isArray(times) ? times : []).map((time) => ({
          templateId,
          dayOfWeek: day as AppDayOfWeek,
          time,
        }))
      ),
    ],
    dayWindows: Object.entries(regularDayWindows).map(([day, value]) => ({
      templateId,
      dayOfWeek: day as AppDayOfWeek,
      start: value?.start || null,
      end: value?.end || null,
    })),
  };
}

async function ensureDefaultTaskTemplatesSynced() {
  if (!runtimeSeedEnabled) return;
  if (defaultTemplateSyncPromise) return defaultTemplateSyncPromise;

  defaultTemplateSyncPromise = (async () => {
    await prisma.appTaskTemplate.createMany({
      data: defaultTaskTemplates.map(toTemplateCreateInput),
      skipDuplicates: true,
    });

    for (const template of defaultTaskTemplates) {
      const relations = toRelationRows(template.id, template);
      if (relations.regularDayRules.length) {
        await prisma.appTaskTemplateRegularDay.createMany({
          data: relations.regularDayRules,
          skipDuplicates: true,
        });
      }
      if (relations.timeSlots.length) {
        await prisma.appTaskTemplateTimeSlot.createMany({
          data: relations.timeSlots,
          skipDuplicates: true,
        });
      }
      if (relations.dayWindows.length) {
        await prisma.appTaskTemplateDayWindow.createMany({
          data: relations.dayWindows,
          skipDuplicates: true,
        });
      }
    }
  })().catch((error) => {
    defaultTemplateSyncPromise = null;
    throw error;
  });

  return defaultTemplateSyncPromise;
}

export function mapLegacyTemplate(record: any): TaskTemplate {
  return applyDefaults({
    id: record.id,
    name: record.name,
    description: record.description || "",
    category: record.category || undefined,
    color: record.color || undefined,
    mustManned: record.mustManned,
    overwriteExistingTasks: record.overwriteExistingTasks,
    attendedByAll: record.attendedByAll,
    autogenStart: record.autogenStart || "",
    autogenEnd: record.autogenEnd || "",
    regularDays: Array.isArray(record.regularDays) ? record.regularDays : [],
    regularTimes: Array.isArray(record.regularTimes) ? record.regularTimes : [],
    regularTimesByDay:
      record.regularTimesByDay && typeof record.regularTimesByDay === "object"
        ? record.regularTimesByDay
        : {},
    regularDayWindows:
      record.regularDayWindows && typeof record.regularDayWindows === "object"
        ? record.regularDayWindows
        : {},
    extraDayWindows: record.extraDayWindows ?? {},
    minPerEmployeePerDay: record.minPerEmployeePerDay,
    maxPerEmployeePerDay: record.maxPerEmployeePerDay,
    durationMinutes: record.durationMinutes,
    maxConsecutiveMinutes: record.maxConsecutiveMinutes,
    minConsecutiveMinutes: Number.isFinite(record.minConsecutiveMinutes) ? record.minConsecutiveMinutes : 0,
    ...(typeof record.floorTask === "boolean" ? { floorTask: record.floorTask } : {}),
    waitingMinutes: record.waitingMinutes,
    packingMinutes: record.packingMinutes,
    limitPerDay: record.limitPerDay,
    maxConcurrentPerTimeslot: record.maxConcurrentPerTimeslot,
    preferredConcurrentPerTimeslot: record.preferredConcurrentPerTimeslot ?? 0,
    schoolTourImportTarget: record.schoolTourImportTarget,
    waitingCanBeCovered: record.waitingCanBeCovered,
    pairedWithTaskId: record.pairedWithTaskId || "",
    pairedWithTaskIds: Array.isArray(record.pairedWithTaskIds) ? record.pairedWithTaskIds : [],
    pairedPosition: record.pairedPosition || undefined,
    qualifiedPersonIds: Array.isArray(record.qualifiedPersonIds) ? record.qualifiedPersonIds : [],
    betweenTaskIds: Array.isArray(record.betweenTaskIds) ? record.betweenTaskIds : [],
    betweenRequired: record.betweenRequired === true,
    betweenSide: record.betweenSide === "after" || record.betweenSide === "before" ? record.betweenSide : "both",
    orderByShiftStart: record.orderByShiftStart === true,
    shiftEdgeRequired: record.shiftEdgeRequired === true,
    shiftEdgeMinutes: Number.isFinite(record.shiftEdgeMinutes) ? record.shiftEdgeMinutes : 0,
    enabled: record.enabled,
  });
}

function mapTemplate(record: any): TaskTemplate {
  if (!record.regularDayRules && !record.timeSlots && !record.dayWindows) {
    return mapLegacyTemplate(record);
  }

  const regularDays = (record.regularDayRules || [])
    .map((row: { dayOfWeek: AppDayOfWeek }) => row.dayOfWeek)
    .sort();
  const regularTimes = (record.timeSlots || [])
    .filter((row: { dayOfWeek: AppDayOfWeek | null }) => !row.dayOfWeek)
    .map((row: { time: string }) => row.time)
    .sort();
  const regularTimesByDay = Object.fromEntries(
    ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"].map((day) => [
      day,
      (record.timeSlots || [])
        .filter((row: { dayOfWeek: AppDayOfWeek | null; time: string }) => row.dayOfWeek === day)
        .map((row: { time: string }) => row.time)
        .sort(),
    ]).filter(([, times]) => (times as string[]).length > 0)
  );
  const regularDayWindows = Object.fromEntries(
    (record.dayWindows || []).map((row: { dayOfWeek: AppDayOfWeek; start: string | null; end: string | null }) => [
      row.dayOfWeek,
      {
        ...(row.start ? { start: row.start } : {}),
        ...(row.end ? { end: row.end } : {}),
      },
    ])
  );

  return applyDefaults({
    id: record.id,
    name: record.name,
    description: record.description || "",
    category: record.category || undefined,
    color: record.color || undefined,
    mustManned: record.mustManned,
    overwriteExistingTasks: record.overwriteExistingTasks,
    attendedByAll: record.attendedByAll,
    autogenStart: record.autogenStart || "",
    autogenEnd: record.autogenEnd || "",
    regularDays,
    regularTimes,
    regularTimesByDay,
    regularDayWindows,
    extraDayWindows: record.extraDayWindows ?? {},
    minPerEmployeePerDay: record.minPerEmployeePerDay,
    maxPerEmployeePerDay: record.maxPerEmployeePerDay,
    durationMinutes: record.durationMinutes,
    maxConsecutiveMinutes: record.maxConsecutiveMinutes,
    minConsecutiveMinutes: Number.isFinite(record.minConsecutiveMinutes) ? record.minConsecutiveMinutes : 0,
    ...(typeof record.floorTask === "boolean" ? { floorTask: record.floorTask } : {}),
    waitingMinutes: record.waitingMinutes,
    packingMinutes: record.packingMinutes,
    limitPerDay: record.limitPerDay,
    maxConcurrentPerTimeslot: record.maxConcurrentPerTimeslot,
    preferredConcurrentPerTimeslot: record.preferredConcurrentPerTimeslot ?? 0,
    schoolTourImportTarget: record.schoolTourImportTarget,
    waitingCanBeCovered: record.waitingCanBeCovered,
    pairedWithTaskId: record.pairedWithTaskId || "",
    pairedWithTaskIds: Array.isArray(record.pairedWithTaskIds) ? record.pairedWithTaskIds : [],
    pairedPosition: record.pairedPosition || undefined,
    qualifiedPersonIds: Array.isArray(record.qualifiedPersonIds) ? record.qualifiedPersonIds : [],
    betweenTaskIds: Array.isArray(record.betweenTaskIds) ? record.betweenTaskIds : [],
    betweenRequired: record.betweenRequired === true,
    betweenSide: record.betweenSide === "after" || record.betweenSide === "before" ? record.betweenSide : "both",
    orderByShiftStart: record.orderByShiftStart === true,
    shiftEdgeRequired: record.shiftEdgeRequired === true,
    shiftEdgeMinutes: Number.isFinite(record.shiftEdgeMinutes) ? record.shiftEdgeMinutes : 0,
    enabled: record.enabled,
  });
}

export async function loadTaskTemplates(): Promise<TaskTemplate[]> {
  await ensureAppPersistenceSeeded();
  await ensureDefaultTaskTemplatesSynced();
  const templates = await prisma.appTaskTemplate.findMany({
    orderBy: { name: "asc" },
    include: {
      regularDayRules: true,
      timeSlots: true,
      dayWindows: true,
    },
    relationLoadStrategy: "join",
  });
  return templates.map(mapTemplate);
}

const getTaskTemplatesCached = unstable_cache(async () => loadTaskTemplates(), ["tasks:list"], {
  tags: [CACHE_TAGS.tasks],
});

export async function getTaskTemplates(): Promise<TaskTemplate[]> {
  return getTaskTemplatesCached();
}

async function loadTaskTemplateById(id: string): Promise<TaskTemplate | null> {
  await ensureAppPersistenceSeeded();
  await ensureDefaultTaskTemplatesSynced();
  const template = await prisma.appTaskTemplate.findUnique({
    where: { id },
    include: {
      regularDayRules: true,
      timeSlots: true,
      dayWindows: true,
    },
    relationLoadStrategy: "join",
  });
  return template ? mapTemplate(template) : null;
}

const getTaskTemplateByIdCached = unstable_cache(async (id: string) => loadTaskTemplateById(id), ["tasks:by-id"], {
  tags: [CACHE_TAGS.tasks],
});

export async function getTaskTemplateById(id: string): Promise<TaskTemplate | null> {
  return getTaskTemplateByIdCached(id);
}

export async function addTaskTemplate(input: {
  name: string;
  description?: string;
  category?: string;
  color?: string;
}): Promise<TaskTemplate> {
  await ensureAppPersistenceSeeded();
  await ensureDefaultTaskTemplatesSynced();

  const templates = await prisma.appTaskTemplate.findMany({ select: { id: true } });
  const baseSlug = slugifyName(input.name);
  let slug = baseSlug;
  let counter = 1;
  while (templates.some((t) => t.id === slug)) {
    counter += 1;
    slug = `${baseSlug}-${counter}`;
  }

  const created = await prisma.appTaskTemplate.create({
    data: {
      id: slug,
      name: input.name.trim(),
      description: input.description?.trim() || "No description yet.",
      category: input.category?.trim() || "Custom",
      color: input.color?.trim() || "#e2e8f0",
      mustManned: false,
      overwriteExistingTasks: false,
      attendedByAll: false,
      autogenStart: "",
      autogenEnd: "",
      regularDays: [],
      regularTimes: [],
      regularTimesByDay: {},
      regularDayWindows: {},
      extraDayWindows: {},
      minPerEmployeePerDay: 0,
      maxPerEmployeePerDay: 0,
      durationMinutes: 0,
      maxConsecutiveMinutes: 0,
      minConsecutiveMinutes: 0,
      floorTask: false,
      waitingMinutes: isTourTemplate(input) ? TOUR_WAITING_MINUTES : 0,
      packingMinutes: 0,
      limitPerDay: 0,
      maxConcurrentPerTimeslot: 0,
      preferredConcurrentPerTimeslot: 0,
      schoolTourImportTarget: false,
      waitingCanBeCovered: false,
      enabled: true,
    },
  });

  return mapLegacyTemplate(created);
}

export async function updateTaskTemplate(
  id: string,
  input: Partial<TaskTemplate>
): Promise<TaskTemplate | null> {
  await ensureAppPersistenceSeeded();
  await ensureDefaultTaskTemplatesSynced();

  const existing = await prisma.appTaskTemplate.findUnique({ where: { id } });
  if (!existing) return null;
  const existingTemplate = mapLegacyTemplate(existing);

  const updated = await prisma.$transaction(async (tx) => {
    if (input.schoolTourImportTarget === true) {
      await tx.appTaskTemplate.updateMany({
        where: { id: { not: id }, schoolTourImportTarget: true },
        data: { schoolTourImportTarget: false },
      });
    }

    await tx.appTaskTemplate.update({
      where: { id },
      data: {
        ...(input.name !== undefined ? { name: input.name } : {}),
        ...(input.description !== undefined ? { description: input.description } : {}),
        ...(input.category !== undefined ? { category: input.category || null } : {}),
        ...(input.color !== undefined ? { color: input.color || null } : {}),
        ...(input.mustManned !== undefined ? { mustManned: input.mustManned } : {}),
        ...(input.overwriteExistingTasks !== undefined
          ? { overwriteExistingTasks: input.overwriteExistingTasks }
          : {}),
        ...(input.attendedByAll !== undefined ? { attendedByAll: input.attendedByAll } : {}),
        ...(input.autogenStart !== undefined ? { autogenStart: input.autogenStart || null } : {}),
        ...(input.autogenEnd !== undefined ? { autogenEnd: input.autogenEnd || null } : {}),
        ...(input.regularDays !== undefined ? { regularDays: input.regularDays } : {}),
        ...(input.regularTimes !== undefined ? { regularTimes: input.regularTimes } : {}),
        ...(input.regularTimesByDay !== undefined
          ? { regularTimesByDay: input.regularTimesByDay || {} }
          : {}),
        ...(input.regularDayWindows !== undefined
          ? { regularDayWindows: input.regularDayWindows || {} }
          : {}),
        ...(input.extraDayWindows !== undefined ? { extraDayWindows: input.extraDayWindows || {} } : {}),
        ...(input.minPerEmployeePerDay !== undefined
          ? { minPerEmployeePerDay: input.minPerEmployeePerDay }
          : {}),
        ...(input.maxPerEmployeePerDay !== undefined
          ? { maxPerEmployeePerDay: input.maxPerEmployeePerDay }
          : {}),
        ...(input.durationMinutes !== undefined ? { durationMinutes: input.durationMinutes } : {}),
        ...(input.maxConsecutiveMinutes !== undefined
          ? { maxConsecutiveMinutes: input.maxConsecutiveMinutes }
          : {}),
        ...(isTourTemplate({ category: input.category ?? existingTemplate.category })
          ? { waitingMinutes: TOUR_WAITING_MINUTES }
          : input.waitingMinutes !== undefined
            ? { waitingMinutes: input.waitingMinutes }
            : {}),
        ...(input.packingMinutes !== undefined ? { packingMinutes: input.packingMinutes } : {}),
        ...(input.limitPerDay !== undefined ? { limitPerDay: input.limitPerDay } : {}),
        ...(input.maxConcurrentPerTimeslot !== undefined
          ? { maxConcurrentPerTimeslot: input.maxConcurrentPerTimeslot }
          : {}),
        ...(input.preferredConcurrentPerTimeslot !== undefined
          ? { preferredConcurrentPerTimeslot: input.preferredConcurrentPerTimeslot }
          : {}),
        ...(input.schoolTourImportTarget !== undefined
          ? { schoolTourImportTarget: input.schoolTourImportTarget }
          : {}),
        ...(input.waitingCanBeCovered !== undefined ? { waitingCanBeCovered: input.waitingCanBeCovered } : {}),
        ...(input.pairedWithTaskId !== undefined || input.pairedWithTaskIds !== undefined
          ? (() => {
              const pairedIds = getPairedTaskIds({
                id,
                pairedWithTaskId: input.pairedWithTaskId,
                pairedWithTaskIds: input.pairedWithTaskIds,
              });
              return { pairedWithTaskId: pairedIds[0] ?? null, pairedWithTaskIds: pairedIds };
            })()
          : {}),
        ...(input.pairedPosition !== undefined ? { pairedPosition: input.pairedPosition } : {}),
        ...(input.qualifiedPersonIds !== undefined ? { qualifiedPersonIds: input.qualifiedPersonIds } : {}),
        ...(input.betweenTaskIds !== undefined
          ? { betweenTaskIds: getBetweenTaskIds({ id, betweenTaskIds: input.betweenTaskIds }) }
          : {}),
        ...(input.betweenRequired !== undefined ? { betweenRequired: input.betweenRequired } : {}),
        ...(input.shiftEdgeMinutes !== undefined ? { shiftEdgeMinutes: input.shiftEdgeMinutes } : {}),
        ...(input.shiftEdgeRequired !== undefined ? { shiftEdgeRequired: input.shiftEdgeRequired } : {}),
        ...(input.betweenSide !== undefined ? { betweenSide: input.betweenSide } : {}),
        ...(input.orderByShiftStart !== undefined ? { orderByShiftStart: input.orderByShiftStart } : {}),
        ...(input.minConsecutiveMinutes !== undefined ? { minConsecutiveMinutes: input.minConsecutiveMinutes } : {}),
        ...(input.floorTask !== undefined ? { floorTask: input.floorTask } : {}),
        ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
      },
    });

    const relations = toRelationRows(id, {
      regularDays: input.regularDays ?? existingTemplate.regularDays ?? [],
      regularTimes: input.regularTimes ?? existingTemplate.regularTimes ?? [],
      regularTimesByDay: input.regularTimesByDay ?? existingTemplate.regularTimesByDay ?? {},
      regularDayWindows: input.regularDayWindows ?? existingTemplate.regularDayWindows ?? {},
    });

    await tx.appTaskTemplateRegularDay.deleteMany({ where: { templateId: id } });
    await tx.appTaskTemplateTimeSlot.deleteMany({ where: { templateId: id } });
    await tx.appTaskTemplateDayWindow.deleteMany({ where: { templateId: id } });

    if (relations.regularDayRules.length) {
      await tx.appTaskTemplateRegularDay.createMany({ data: relations.regularDayRules });
    }
    if (relations.timeSlots.length) {
      await tx.appTaskTemplateTimeSlot.createMany({ data: relations.timeSlots });
    }
    if (relations.dayWindows.length) {
      await tx.appTaskTemplateDayWindow.createMany({ data: relations.dayWindows });
    }

    return tx.appTaskTemplate.findUnique({
      where: { id },
      include: {
        regularDayRules: true,
        timeSlots: true,
        dayWindows: true,
      },
    });
  });

  return updated ? mapTemplate(updated) : null;
}

/** Takes a deleted person off every task's list of who can do it. */
export async function removePersonFromQualifiedLists(personId: string) {
  const templates = await prisma.appTaskTemplate.findMany({ select: { id: true, qualifiedPersonIds: true } });
  for (const template of templates) {
    const ids = Array.isArray(template.qualifiedPersonIds) ? (template.qualifiedPersonIds as string[]) : [];
    if (!ids.includes(personId)) continue;
    await prisma.appTaskTemplate.update({
      where: { id: template.id },
      data: { qualifiedPersonIds: ids.filter((id) => id !== personId) },
    });
  }
}

export async function deleteTaskTemplate(id: string): Promise<boolean> {
  await ensureAppPersistenceSeeded();
  await ensureDefaultTaskTemplatesSynced();

  const deleted = await prisma.appTaskTemplate.deleteMany({ where: { id } });
  return deleted.count > 0;
}
