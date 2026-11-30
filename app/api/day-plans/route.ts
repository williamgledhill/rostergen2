import { NextResponse } from "next/server";
import { z } from "zod";
import { dateIdSchema, jsonError, parseJsonBody, serverError, timeSchema } from "@/lib/apiHelpers";
import { enforceSameOrigin, requireSession } from "@/lib/apiAuth";
import { parseLocalId } from "@/lib/dateUtils";
import { getDayPlan, saveDayPlan } from "@/lib/dayPlans";

const dayPlanSchema = z.object({
  date: dateIdSchema,
  notes: z.string().max(4000),
  items: z
    .array(
      z.object({
        id: z.string().min(1).max(100),
        personId: z.string().min(1).max(120),
        templateId: z.string().max(200),
        label: z.string().max(120),
        start: timeSchema,
        end: timeSchema,
      })
    )
    .max(200),
});

export async function GET(req: Request) {
  const auth = await requireSession();
  if (!auth.ok) return auth.response;
  const date = new URL(req.url).searchParams.get("date");
  if (!date || !parseLocalId(date)) return jsonError("Invalid date", 400);
  try {
    return NextResponse.json(await getDayPlan(date));
  } catch (err) {
    return serverError(err);
  }
}

export async function PUT(req: Request) {
  const auth = await requireSession();
  if (!auth.ok) return auth.response;
  const originError = enforceSameOrigin(req);
  if (originError) return originError;
  const body = await parseJsonBody(req, dayPlanSchema);
  if (!body.ok) return body.response;
  if (!parseLocalId(body.data.date)) return jsonError("Invalid date", 400);
  if (body.data.items.some((item) => item.start >= item.end)) return jsonError("Each task must end after it starts", 400);
  try {
    return NextResponse.json(await saveDayPlan(body.data));
  } catch (err) {
    return serverError(err, "Could not save the day's notes.");
  }
}
