import type { DbClient } from './client/DbClient.js';

type RestoreObserver = (ids: readonly string[], db: DbClient['drizzle'], assertWritable?: () => void) => Promise<void>;
let observer: RestoreObserver | null = null;
export function setSessionRestoreObserver(next: RestoreObserver | null): void {
  observer = next;
}
export async function noteSessionsRestoring(
  ids: readonly string[],
  db: DbClient['drizzle'],
  assertWritable?: () => void,
): Promise<void> {
  if (assertWritable) await observer?.(ids, db, assertWritable);
  else await observer?.(ids, db);
}
