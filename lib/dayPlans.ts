import { prisma } from "@/lib/prisma";
import { normalizeDayPlan, type DayPlan } from "@/lib/dayPlanTypes";

export async function getDayPlan(date: string): Promise<DayPlan> {
  const record = await prisma.appDayPlan.findUnique({ where: { date } });
  return normalizeDayPlan(date, record as { notes?: unknown; items?: unknown } | null);
}

/** Saves the day's notes and planned tasks; an empty plan is removed. */
export async function saveDayPlan(plan: DayPlan): Promise<DayPlan> {
  const normalized = normalizeDayPlan(plan.date, plan);
  if (!normalized.notes.trim() && !normalized.items.length) {
    await prisma.appDayPlan.deleteMany({ where: { date: normalized.date } });
    return normalized;
  }
  await prisma.appDayPlan.upsert({
    where: { date: normalized.date },
    update: { notes: normalized.notes, items: normalized.items as never },
    create: { date: normalized.date, notes: normalized.notes, items: normalized.items as never },
  });
  return normalized;
}

export async function loadAllDayPlans(): Promise<DayPlan[]> {
  const records = await prisma.appDayPlan.findMany({ orderBy: { date: "asc" } });
  return records.map((record) => normalizeDayPlan(record.date, record as { notes?: unknown; items?: unknown }));
}
