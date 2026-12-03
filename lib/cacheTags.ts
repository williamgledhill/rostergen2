export const CACHE_TAGS = {
  people: "people",
  rosters: "rosters",
  settings: "settings",
  tasks: "tasks",
} as const;

/**
 * For revalidateTag after an edit: the cached copy expires at once, so the next
 * load reads the change (the "max" profile would serve the old copy once more).
 */
export const EXPIRE_NOW = { expire: 0 };
