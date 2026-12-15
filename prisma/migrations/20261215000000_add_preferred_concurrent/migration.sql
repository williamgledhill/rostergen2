-- How many people autofill aims to have on a task at once (0 = no aim).
ALTER TABLE "AppTaskTemplate" ADD COLUMN IF NOT EXISTS "preferredConcurrentPerTimeslot" INTEGER NOT NULL DEFAULT 0;
