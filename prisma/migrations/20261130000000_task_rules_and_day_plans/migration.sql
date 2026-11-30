-- IF NOT EXISTS lets the migration run against both fresh and pushed databases.
-- AlterTable
ALTER TABLE "AppTaskTemplate" ADD COLUMN IF NOT EXISTS "shiftEdgeRequired" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "AppTaskTemplate" ADD COLUMN IF NOT EXISTS "betweenSide" TEXT;
ALTER TABLE "AppTaskTemplate" ADD COLUMN IF NOT EXISTS "orderByShiftStart" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "AppTaskTemplate" ADD COLUMN IF NOT EXISTS "minConsecutiveMinutes" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "AppTaskTemplate" ADD COLUMN IF NOT EXISTS "floorTask" BOOLEAN;

-- CreateTable
CREATE TABLE IF NOT EXISTS "AppDayPlan" (
    "date" TEXT NOT NULL,
    "notes" TEXT NOT NULL DEFAULT '',
    "items" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "AppDayPlan_pkey" PRIMARY KEY ("date")
);
