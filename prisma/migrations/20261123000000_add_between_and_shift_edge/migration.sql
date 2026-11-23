-- IF NOT EXISTS lets the migration run against both fresh and pushed databases.
-- AlterTable
ALTER TABLE "AppTaskTemplate" ADD COLUMN IF NOT EXISTS "betweenTaskIds" JSONB;
ALTER TABLE "AppTaskTemplate" ADD COLUMN IF NOT EXISTS "betweenRequired" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "AppTaskTemplate" ADD COLUMN IF NOT EXISTS "shiftEdgeMinutes" INTEGER NOT NULL DEFAULT 0;
