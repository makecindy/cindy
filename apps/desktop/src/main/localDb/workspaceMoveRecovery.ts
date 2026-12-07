import fs from 'node:fs';
import Database from 'better-sqlite3';
import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { ownerScopedPath } from '../dataOwnerPath.js';
import { recoverWorkspaceMovesAtStartup } from '../workspace-migration/service.js';
import { resolveBetterSqliteNativeBinding } from './betterSqliteFactory.js';
import { ownerDatabasePath } from './modelDefaultsProfile.js';
import { botProfiles } from './schema.js';

/** Both launchers recover before opening their normal DB client. Probe only an existing owner DB. */
export async function recoverOwnerWorkspaceMoves(userData: string, ownerId: string, exclusive: boolean) {
  const filename = ownerDatabasePath(userData, ownerId);
  let db: Database.Database | undefined;
  try {
    await recoverWorkspaceMovesAtStartup(ownerScopedPath(userData, ownerId), exclusive, botId => {
      try {
        if (!db) {
          if (!fs.lstatSync(filename, { throwIfNoEntry: false })?.isFile()) return false;
          const nativeBinding = resolveBetterSqliteNativeBinding();
          db = new Database(filename, { readonly: true, fileMustExist: true, ...(nativeBinding && { nativeBinding }) });
        }
        return !drizzle(db).select({ id: botProfiles.id }).from(botProfiles).where(eq(botProfiles.id, botId)).get();
      } catch {
        // A missing table or unavailable DB is not evidence of removal. Use ordinary recovery.
        return false;
      }
    });
  } finally {
    db?.close();
  }
}
